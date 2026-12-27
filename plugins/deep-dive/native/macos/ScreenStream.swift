import AppKit
import AVFoundation
import CoreImage
import ScreenCaptureKit

final class ScreenStreamManager: NSObject, SCStreamOutput, SCStreamDelegate {
    private let queue = DispatchQueue(label: "io.yuzuru.dsh.deepdive.screenstream", qos: .userInteractive)
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private var stream: SCStream?
    private var currentDisplay: DisplayDescriptor?
    private var excludedApps: [String] = []
    private var excludedWindowCount: Int = 0
    private var latestImage: CGImage?
    private var latestFrameSeq: UInt64 = 0
    private var latestTimestampMs: Int64 = 0
    private var lastDirtyRatio: Double = 0
    private var lastDeltaEmitMs: Int64 = 0
    private let lock = NSLock()

    var onFrameDelta: ((_ frameSeq: UInt64, _ dirtyRatio: Double, _ displayId: UInt32) -> Void)?

    func setExclusions(_ list: [String]) {
        lock.lock()
        excludedApps = list
        lock.unlock()
    }

    @MainActor
    func resolveTargetDisplay(preferredId: UInt32?, mode: String) -> DisplayDescriptor? {
        let displays = CoordinateSpace.currentDisplays()
        guard !displays.isEmpty else { return nil }
        if let pid = preferredId, let match = displays.first(where: { $0.displayId == pid }) {
            return match
        }
        if mode == "active" {
            let mouse = NSEvent.mouseLocation
            if let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
                let key = NSDeviceDescriptionKey("NSScreenNumber")
                if let num = (screen.deviceDescription[key] as? NSNumber)?.uint32Value,
                   let match = displays.first(where: { $0.displayId == num }) {
                    return match
                }
            }
        }
        return displays.first(where: { $0.isPrimary }) ?? displays.first
    }

    func checkPermissions() -> [String: Any] {
        let screenOk = CGPreflightScreenCaptureAccess()
        let axOk = AXIsProcessTrusted()
        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        let micOk = micStatus == .authorized
        return [
            "screenRecording": screenOk,
            "accessibility": axOk,
            "microphone": micOk,
            "microphoneStatus": micStatus.rawValue,
        ]
    }

    func openPermissionSettings(kind: String) {
        let urlStr: String
        switch kind {
        case "screen":
            urlStr = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        case "accessibility":
            urlStr = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case "microphone":
            urlStr = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        default:
            urlStr = "x-apple.systempreferences:com.apple.preference.security"
        }
        if let url = URL(string: urlStr) {
            NSWorkspace.shared.open(url)
        }
    }

    func start(display: DisplayDescriptor) async throws {
        await stop()
        guard CGPreflightScreenCaptureAccess() else {
            _ = CGRequestScreenCaptureAccess()
            throw NSError(domain: "DeepDive", code: 403, userInfo: [NSLocalizedDescriptionKey: "screen_recording_required"])
        }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let scDisplay = content.displays.first(where: { $0.displayID == display.displayId }) ?? content.displays.first else {
            throw NSError(domain: "DeepDive", code: 404, userInfo: [NSLocalizedDescriptionKey: "display_not_found"])
        }
        let extra = lock.withLock { excludedApps }

        let myPid = ProcessInfo.processInfo.processIdentifier
        let excludedWindows = content.windows.filter { win in
            if let app = win.owningApplication {
                if app.processID == myPid { return true }
                if PrivacyBlocklist.isBlocked(
                    bundleId: app.bundleIdentifier,
                    appName: app.applicationName,
                    title: win.title ?? "",
                    extraExclusions: extra
                ) {
                    return true
                }
            }
            return false
        }

        let filter = SCContentFilter(display: scDisplay, excludingWindows: excludedWindows)
        let config = SCStreamConfiguration()
        config.width = Int(display.cgBounds.width * display.scaleFactor)
        config.height = Int(display.cgBounds.height * display.scaleFactor)
        config.minimumFrameInterval = CMTime(value: 1, timescale: 10) // up to 10 FPS adaptive capture
        config.queueDepth = 3
        config.showsCursor = true
        config.pixelFormat = kCVPixelFormatType_32BGRA

        let newStream = SCStream(filter: filter, configuration: config, delegate: self)
        try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await newStream.startCapture()

        lock.withLock {
            self.stream = newStream
            self.currentDisplay = display
            self.excludedWindowCount = excludedWindows.count
        }
    }

    func stop() async {
        let active: SCStream? = lock.withLock {
            let s = stream
            stream = nil
            latestImage = nil
            return s
        }
        if let active {
            try? await active.stopCapture()
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid,
              let imageBuffer = sampleBuffer.imageBuffer else { return }

        var dirtyRatio: Double = 0
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let first = attachments.first,
           let rawRects = first[.dirtyRects] as? [Any], !rawRects.isEmpty {
            let totalArea = Double(CVPixelBufferGetWidth(imageBuffer) * CVPixelBufferGetHeight(imageBuffer))
            if totalArea > 0 {
                var dirtyArea: Double = 0
                for item in rawRects {
                    if let dict = item as? NSDictionary, let r = CGRect(dictionaryRepresentation: dict as CFDictionary) {
                        dirtyArea += Double(max(0, r.width) * max(0, r.height))
                    }
                }
                dirtyRatio = min(1.0, dirtyArea / totalArea)
            }
        }

        let ciImage = CIImage(cvPixelBuffer: imageBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: ciImage.extent) else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        var emitSeq: UInt64?
        var emitDisplayId: UInt32 = 0
        lock.lock()
        latestImage = cgImage
        latestFrameSeq += 1
        latestTimestampMs = nowMs
        lastDirtyRatio = dirtyRatio
        if dirtyRatio >= 0.004 && (nowMs - lastDeltaEmitMs) >= 250 {
            lastDeltaEmitMs = nowMs
            emitSeq = latestFrameSeq
            emitDisplayId = currentDisplay?.displayId ?? 0
        }
        lock.unlock()

        if let seq = emitSeq {
            onFrameDelta?(seq, dirtyRatio, emitDisplayId)
        }
    }

    func captureEncodedFrame(maxLongEdge: Int = 1280, quality: CGFloat = 0.78, roiNorm: CGRect? = nil) -> [String: Any]? {
        lock.lock()
        let img = latestImage
        let display = currentDisplay
        let seq = latestFrameSeq
        let ts = latestTimestampMs
        let dirty = lastDirtyRatio
        let excluded = excludedWindowCount
        lock.unlock()

        guard let sourceImage = img, let disp = display else { return nil }
        let nativeW = sourceImage.width
        let nativeH = sourceImage.height

        var targetImage = sourceImage
        var actualRoi = CGRect(x: 0, y: 0, width: 1, height: 1)
        if let roi = roiNorm, roi.width > 0.01, roi.height > 0.01 {
            let rx = max(0, min(nativeW - 1, Int(roi.origin.x * CGFloat(nativeW))))
            let ry = max(0, min(nativeH - 1, Int(roi.origin.y * CGFloat(nativeH))))
            let rw = max(16, min(nativeW - rx, Int(roi.width * CGFloat(nativeW))))
            let rh = max(16, min(nativeH - ry, Int(roi.height * CGFloat(nativeH))))
            if let cropped = sourceImage.cropping(to: CGRect(x: rx, y: ry, width: rw, height: rh)) {
                targetImage = cropped
                actualRoi = CGRect(
                    x: CGFloat(rx) / CGFloat(nativeW),
                    y: CGFloat(ry) / CGFloat(nativeH),
                    width: CGFloat(rw) / CGFloat(nativeW),
                    height: CGFloat(rh) / CGFloat(nativeH)
                )
            }
        }

        let srcW = targetImage.width
        let srcH = targetImage.height
        let longEdge = max(srcW, srcH)
        let scale = (roiNorm == nil && longEdge > maxLongEdge) ? CGFloat(maxLongEdge) / CGFloat(longEdge) : 1.0
        let encW = max(1, Int(round(CGFloat(srcW) * scale)))
        let encH = max(1, Int(round(CGFloat(srcH) * scale)))

        var finalImage = targetImage
        if scale < 0.999 {
            let cs = CGColorSpaceCreateDeviceRGB()
            if let ctx = CGContext(
                data: nil, width: encW, height: encH, bitsPerComponent: 8, bytesPerRow: 0,
                space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
            ) {
                ctx.interpolationQuality = .high
                ctx.draw(targetImage, in: CGRect(x: 0, y: 0, width: encW, height: encH))
                if let scaled = ctx.makeImage() { finalImage = scaled }
            }
        }

        let rep = NSBitmapImageRep(cgImage: finalImage)
        guard let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: quality]) else {
            return nil
        }

        return [
            "frameSeq": seq,
            "capturedAtMs": ts,
            "dirtyRatio": dirty,
            "excludedWindows": excluded,
            "jpegBase64": jpegData.base64EncodedString(),
            "transform": [
                "displayId": disp.displayId,
                "nativeW": nativeW,
                "nativeH": nativeH,
                "logicalX": disp.cgBounds.origin.x,
                "logicalY": disp.cgBounds.origin.y,
                "logicalW": disp.cgBounds.width,
                "logicalH": disp.cgBounds.height,
                "scaleFactor": disp.scaleFactor,
                "encodedW": encW,
                "encodedH": encH,
                "roi": [
                    "x": actualRoi.origin.x,
                    "y": actualRoi.origin.y,
                    "w": actualRoi.width,
                    "h": actualRoi.height,
                ],
            ],
        ]
    }
}
