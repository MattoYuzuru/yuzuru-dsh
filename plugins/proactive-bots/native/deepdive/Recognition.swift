import Foundation
import CoreGraphics

// Vision may block inside perform(), even on a dedicated queue or the CPU.
// Isolate each scan. A retry reuses these pixels, never the picker or display.
// No frame files, UI event loop, sockets, paths or content in launch options.
enum Recognition {
    private static let argument = "--recognize"
    private static let stride = 4
    private static let maxPixels = 2_500_000
    private static let maxHeader = 64 * 1024
    private static let maxResult = 1_000_000
    private static let bitmap = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    private static let space = CGColorSpace(name: CGColorSpace.sRGB)!
    private struct Header: Codable {
        let width, height: Int
        let voice, picture: Bool
        let exclusions: [String]
        var valid: Bool {
            (1...2400).contains(width) && (1...2400).contains(height) &&
            width * height <= maxPixels && !(voice && picture)
        }
    }

    private static func packet(_ image: CGImage, _ exclusions: [String], _ picture: Bool, _ voice: Bool) throws -> Data {
        let w = image.width, h = image.height
        let header = Header(width: w, height: h, voice: voice, picture: picture, exclusions: exclusions)
        guard header.valid else { throw AnalysisError.sensitive }
        var packet = try JSONEncoder().encode(header)
        // Pad JSON with spaces so the first pixel is naturally aligned.
        while (packet.count + 1) % 16 != 0 { packet.append(32) }
        guard packet.count <= maxHeader else { throw AnalysisError.sensitive }
        packet.append(10)
        let offset = packet.count
        packet.count += w * h * stride
        try packet.withUnsafeMutableBytes { (bytes: UnsafeMutableRawBufferPointer) in
            guard let start = bytes.baseAddress,
                  let ctx = CGContext(data: start.advanced(by: offset), width: w, height: h,
                                      bitsPerComponent: 8, bytesPerRow: w * stride, space: space, bitmapInfo: bitmap)
            else { throw AnalysisError.sensitive }
            ctx.setBlendMode(.copy)
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        }
        return packet
    }

    private static func bounded(_ input: FileHandle, _ limit: Int) throws -> Data {
        var data = Data()
        while let chunk = try input.read(upToCount: min(131072, limit + 1 - data.count)), !chunk.isEmpty {
            data.append(chunk)
            guard data.count <= limit else { throw AnalysisError.sensitive }
        }
        return data
    }

    private static func scan(_ data: Data) throws -> Sample {
        guard let i = data.firstIndex(of: 10), i <= maxHeader else { throw AnalysisError.sensitive }
        let h = try JSONDecoder().decode(Header.self, from: data.prefix(i))
        guard h.valid, data.count == i + 1 + h.width * h.height * stride,
              let source = CGDataProvider(data: data.suffix(from: i + 1) as CFData),
              let image = CGImage(width: h.width, height: h.height, bitsPerComponent: 8, bitsPerPixel: 32,
                                  bytesPerRow: h.width * stride, space: space, bitmapInfo: CGBitmapInfo(rawValue: bitmap),
                                  provider: source, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { throw AnalysisError.sensitive }
        return try VisionAnalysis.scan(image, exclusions: h.exclusions, picture: h.picture, voice: h.voice)
    }

    // Before NSApplication.shared. The safety alarm also covers a stalled
    // system framework if the bridge itself is killed during a scan.
    static func enterWorker() {
        guard CommandLine.arguments.dropFirst().first == argument else { return }
        let parentPID = getppid()
        guard CommandLine.arguments.count == 2, parentPID > 1 else { _exit(70) }
        let parent = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .global())
        parent.setEventHandler { _exit(70) }
        parent.resume()
        guard parentPID == getppid() else { _exit(70) }
        _ = alarm(5)
        defer { withExtendedLifetime(parent) {} }
        do {
            let frame = try bounded(.standardInput, maxPixels * stride + maxHeader + 1)
            let result = try JSONEncoder().encode(scan(frame))
            guard result.count <= maxResult else { throw AnalysisError.sensitive }
            try FileHandle.standardOutput.write(contentsOf: result)
            _exit(0)
        } catch AnalysisError.sensitive { _exit(77) }
        catch { _exit(70) }
    }

    private final class Job: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        private var running: Process?

        func cancel() {
            lock.lock()
            cancelled = true
            let current = running
            lock.unlock()
            current?.terminate()
        }

        private func attempt(_ frame: Data, limit: Int) throws -> Sample {
            guard let executable = Bundle.main.executableURL else { throw AnalysisError.capture }
            let child = Process(), input = Pipe(), output = Pipe()
            let writer = input.fileHandleForWriting
            guard fcntl(writer.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw AnalysisError.capture }
            child.executableURL = executable
            child.arguments = [argument]
            child.environment = ["PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
            child.standardInput = input
            child.standardOutput = output
            child.standardError = FileHandle.nullDevice
            child.qualityOfService = .userInitiated
            try lock.withLock {
                if cancelled { throw CancellationError() }
                try child.run()
                running = child
            }
            let watchdog = DispatchWorkItem { [weak child] in child?.terminate() }
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(limit), execute: watchdog)
            defer {
                watchdog.cancel()
                lock.withLock { running = nil }
                try? writer.close()
                if child.isRunning { child.terminate() }
                child.waitUntilExit()
            }
            try writer.write(contentsOf: frame)
            try writer.close()
            let response = try bounded(output.fileHandleForReading, maxResult)
            child.waitUntilExit()
            if lock.withLock({ cancelled }) { throw CancellationError() }
            if child.terminationStatus == 77 { throw AnalysisError.sensitive }
            guard child.terminationReason == .exit, child.terminationStatus == 0 else { throw AnalysisError.capture }
            return try JSONDecoder().decode(Sample.self, from: response)
        }

        func read(_ image: CGImage, exclusions: [String], picture: Bool, voice: Bool) throws -> Sample {
            if lock.withLock({ cancelled }) { throw CancellationError() }
            let frame = try packet(image, exclusions, picture, voice)
            do { return try attempt(frame, limit: 1150) }
            catch AnalysisError.capture { return try attempt(frame, limit: 2800) }
        }
    }

    static func inspect(_ image: CGImage, exclusions: [String], picture: Bool, voice: Bool = false) async throws -> Sample {
        let job = Job()
        return try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            let result: Sample = try await withCheckedThrowingContinuation { continuation in
                DispatchQueue.global(qos: .userInitiated).async {
                    continuation.resume(with: Result {
                        try autoreleasepool { try job.read(image, exclusions: exclusions, picture: picture, voice: voice) }
                    })
                }
            }
            try Task.checkCancellation()
            return result
        }, onCancel: { job.cancel() })
    }

    static func check(_ image: CGImage) throws -> Sample {
        try Job().read(image, exclusions: [], picture: false, voice: false)
    }
}
