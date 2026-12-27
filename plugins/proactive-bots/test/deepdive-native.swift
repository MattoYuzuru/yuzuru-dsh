// Synthetic, local-only AVFoundation -> Vision fixture. No window, display,
// input device, permission request, network or owner-supplied media.
import AppKit
import AVFoundation

enum FixtureFailure: Error { case writer, buffer, privacy, missing }

@main struct DeepDiveNativeExercise {
    static let captions = ["Find report", "Filter records", "Review result", "Export PDF",
                           "Найти отчёт", "Фильтр по месяцу", "Проверить итог", "Экспорт в PDF"]
    static let width = 1260, height = 720

    @MainActor static func movie(at url: URL, words: [String]) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
        ])
        let source = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
            kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
        ])
        writer.add(input)
        guard writer.startWriting() else { throw FixtureFailure.writer }
        writer.startSession(atSourceTime: .zero)
        for (index, word) in words.enumerated() {
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing else { throw FixtureFailure.writer }
                try await Task.sleep(nanoseconds: 5_000_000)
            }
            var buffer: CVPixelBuffer?
            guard let pool = source.pixelBufferPool, CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) == kCVReturnSuccess, let buffer else { throw FixtureFailure.buffer }
            CVPixelBufferLockBaseAddress(buffer, [])
            guard let cg = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height,
                                     bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                     space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else {
                throw FixtureFailure.buffer
            }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: cg, flipped: false)
            NSColor.white.setFill()
            NSRect(x:0, y:0, width:width, height:height).fill()
            NSColor(srgbRed:0.91, green:0.94, blue:0.99, alpha:1).setFill()
            NSBezierPath(roundedRect:NSRect(x:68,y:286,width:1120,height:146),xRadius:18,yRadius:18).fill()
            ("Reports" as NSString).draw(at: NSPoint(x:80,y:585), withAttributes: [.font:NSFont.systemFont(ofSize:42), .foregroundColor:NSColor.black])
            (word as NSString).draw(at: NSPoint(x:118,y:327), withAttributes: [.font:NSFont.systemFont(ofSize:56,weight:.medium), .foregroundColor:NSColor.black])
            NSGraphicsContext.restoreGraphicsState()
            CVPixelBufferUnlockBaseAddress(buffer, [])
            guard source.append(buffer, withPresentationTime: CMTime(seconds: Double(index), preferredTimescale: 600)) else { throw FixtureFailure.writer }
        }
        writer.endSession(atSourceTime: CMTime(seconds: Double(words.count), preferredTimescale: 600))
        input.markAsFinished()
        await writer.finishWriting()
        guard writer.status == .completed else { throw FixtureFailure.writer }
    }

    @MainActor static func main() async throws {
        // One synthetic stall in this test executable only. No pixels or
        // recognised text go to files. The retry must not consume a new frame.
        let executable = Bundle.main.executableURL!
        let stall = executable.appendingPathExtension("stall")
        let busy = executable.appendingPathExtension("busy")
        let files = FileManager.default
        if CommandLine.arguments.dropFirst().first == "--recognize", files.fileExists(atPath: stall.path) {
            _ = try FileHandle.standardInput.readToEnd()
            try files.moveItem(at: stall, to: busy)
            sleep(9)
            _exit(70)
        }
        Recognition.enterWorker()
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        // Fixture metadata only. Never enumerate running applications.
        let allowed = Guardrail.allowsScope(singleWindow: true, count: 1, multiple: false) &&
            Guardrail.allowsScope(singleWindow: false, count: 6, multiple: true) &&
            Guardrail.allowsApp(bundle: "test.reports", name: "Reports", title: "Inventory", exclusions: [])
        guard VoiceWindow.matched(window: 17, pid: 3, selected: 17, owner: 3, visible: true, covered: false, frontmost: 3) else { throw FixtureFailure.privacy }
        let forbidden = [
            VoiceWindow.matched(window: 18, pid: 3, selected: 17, owner: 3, visible: true, covered: false, frontmost: 3),
            VoiceWindow.matched(window: 17, pid: 5, selected: 17, owner: 3, visible: true, covered: false, frontmost: 3),
            VoiceWindow.matched(window: 17, pid: 3, selected: 17, owner: 3, visible: false, covered: false, frontmost: 3),
            VoiceWindow.matched(window: 17, pid: 3, selected: 17, owner: 3, visible: true, covered: true, frontmost: 3),
            VoiceWindow.matched(window: 17, pid: 3, selected: 17, owner: 3, visible: true, covered: false, frontmost: 4),
            VoiceWindow.matched(window: 17, pid: 3, selected: 17, owner: 3, visible: true, covered: false, frontmost: nil),
            Guardrail.allowsScope(singleWindow: false, count: 1, multiple: false),
            Guardrail.allowsScope(singleWindow: true, count: 2, multiple: false),
            Guardrail.allowsScope(singleWindow: false, count: 0, multiple: true),
            Guardrail.allowsScope(singleWindow: false, count: 7, multiple: true),
            Guardrail.allowsApp(bundle: " ", name: "Reports", title: "Inventory", exclusions: []),
            Guardrail.allowsApp(bundle: "com.apple.MAIL", name: "Inbox", title: nil, exclusions: []),
            Guardrail.allowsApp(bundle: "com.apple.Safari", name: "Safari", title: nil, exclusions: []),
            Guardrail.allowsApp(bundle: "com.google.Chrome", name: "Browser", title: " ", exclusions: []),
            Guardrail.allowsApp(bundle: "com.apple.Safari", name: "Safari", title: "Private Window", exclusions: []),
            Guardrail.allowsApp(bundle: "test.reports", name: "Reports", title: "Inventory", exclusions: ["reports"]),
            Guardrail.allowsApp(bundle: "test.reports", name: "Reports", title: "Payroll", exclusions: ["payroll"]),
        ]
        guard allowed && !forbidden.contains(true) else { throw FixtureFailure.privacy }
        let dir = URL(fileURLWithPath:NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
        defer { try? FileManager.default.removeItem(at:dir) }
        let good = dir.appendingPathComponent("fixture.mov")
        let privateScreen = dir.appendingPathComponent("protected.mov")
        try await movie(at:good, words:captions)
        try await movie(at:privateScreen, words:["Password"])
        let asset = AVURLAsset(url: good)
        let frame = try await AVAssetImageGenerator(asset: asset).image(at: .zero).image
        let recovery = Date()
        try Data().write(to: stall, options: .withoutOverwriting)
        let retried = try await VisionAnalysis.inspect(frame, exclusions: [], picture: false)
        let recoveredMs = Int(Date().timeIntervalSince(recovery) * 1000)
        guard retried.labels.contains(where: { $0.contains("Find report") }), files.fileExists(atPath:busy.path),
              recoveredMs >= 1000 && recoveredMs < 4300 else { throw FixtureFailure.missing }
        try files.removeItem(at: busy)
        try Data().write(to: stall, options: .withoutOverwriting)
        let pending = Task { try await VisionAnalysis.inspect(frame, exclusions: [], picture: false, voice:true) }
        let starting = Date()
        while !files.fileExists(atPath: busy.path) {
            if Date().timeIntervalSince(starting) > 1 { throw FixtureFailure.missing }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        let cancel = Date()
        pending.cancel()
        do { _ = try await pending.value; throw FixtureFailure.privacy }
        catch is CancellationError {}
        let cancelledMs = Int(Date().timeIntervalSince(cancel) * 1000)
        guard cancelledMs < 800 else { throw FixtureFailure.privacy }
        try files.removeItem(at: busy)
        var samples = [[String:Any]]()
        let start = Date()
        var last = start
        try await VisionAnalysis.video(good, exclusions: [], picture: false) { sample, atMs in
            let now = Date()
            samples.append(["labels":sample.labels, "hasPhoto":sample.jpeg != nil, "atMs":atMs,
                            "durationMs":Int(now.timeIntervalSince(last) * 1000)])
            last = now
        }
        var leaked = false, blocked = false
        do {
            try await VisionAnalysis.video(privateScreen, exclusions: [], picture: true) { _,_ in leaked = true }
        } catch AnalysisError.sensitive { blocked = true }
        guard !leaked && blocked else { throw FixtureFailure.privacy }
        guard samples.count == captions.count else { throw FixtureFailure.missing }
        let output:[String:Any] = ["frames":samples, "recoveredMs":recoveredMs, "cancelledMs":cancelledMs, "privateScreenBlocked":blocked, "forbiddenCases":forbidden.count, "samplingMs":Int(last.timeIntervalSince(start) * 1000)]
        let result = try JSONSerialization.data(withJSONObject:output)
        FileHandle.standardOutput.write(result)
    }
}
