import Foundation
import CoreGraphics
import Darwin

// Vision may block inside perform(), even on a dedicated queue or the CPU.
// Isolate scans in a subprocess (--recognize single-shot EOF mode or
// --recognize-worker persistent framed worker mode with watchdog + 256 MiB heap guard).
// Keep decoupled from Island.swift and Overlay.swift.
enum Recognition {
    private static let argument = "--recognize"
    private static let workerArgument = "--recognize-worker"
    private static let stride = 4
    private static let maxPixels = 2_500_000
    private static let maxHeader = 64 * 1024
    private static let maxResult = 1_000_000
    private static let maxWorkerFootprintBytes: UInt64 = 256 * 1024 * 1024
    private static let bitmap = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    private static let space = CGColorSpace(name: CGColorSpace.sRGB)!

    // Set to true by Coordinator in live/exercise app mode; defaults to false
    // so standalone single-shot test harnesses keep exercising --recognize.
    static var persistentWorker = false

    private struct Header: Codable {
        let width, height: Int
        let voice, picture: Bool
        let exclusions: [String]
        var valid: Bool {
            (1...2400).contains(width) && (1...2400).contains(height) &&
            width * height <= maxPixels && !(voice && picture)
        }
    }

    private struct WorkerResponse: Codable {
        let ok: Bool
        let sensitive: Bool?
        let sample: Sample?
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

    private static func readExact(_ fd: Int32, count: Int) throws -> Data? {
        var data = Data()
        data.reserveCapacity(count)
        var buffer = [UInt8](repeating: 0, count: min(65536, max(1, count)))
        while data.count < count {
            let need = min(buffer.count, count - data.count)
            let n = Darwin.read(fd, &buffer, need)
            if n == 0 {
                if data.isEmpty { return nil }
                throw AnalysisError.capture
            }
            if n < 0 {
                if errno == EINTR { continue }
                throw AnalysisError.capture
            }
            data.append(buffer, count: n)
        }
        return data
    }

    private static func readLine(_ fd: Int32, limit: Int) throws -> Data? {
        var line = Data()
        var byte: UInt8 = 0
        while line.count <= limit {
            let n = Darwin.read(fd, &byte, 1)
            if n == 0 {
                return line.isEmpty ? nil : line
            }
            if n < 0 {
                if errno == EINTR { continue }
                throw AnalysisError.capture
            }
            if byte == 10 { return line }
            line.append(byte)
        }
        throw AnalysisError.sensitive
    }

    private static func currentFootprintBytes() -> UInt64 {
        var info = task_vm_info_data_t()
        let capacity = MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size
        var count = mach_msg_type_number_t(capacity)
        let result = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        guard result == KERN_SUCCESS else { return 0 }
        return info.phys_footprint
    }

    private static func scanPixels(header: Header, pixels: Data) throws -> Sample {
        guard header.valid, pixels.count == header.width * header.height * stride,
              let source = CGDataProvider(data: pixels as CFData),
              let image = CGImage(width: header.width, height: header.height, bitsPerComponent: 8, bitsPerPixel: 32,
                                  bytesPerRow: header.width * stride, space: space, bitmapInfo: CGBitmapInfo(rawValue: bitmap),
                                  provider: source, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { throw AnalysisError.sensitive }
        return try VisionAnalysis.scan(image, exclusions: header.exclusions, picture: header.picture, voice: header.voice)
    }

    private static func scan(_ data: Data) throws -> Sample {
        guard let i = data.firstIndex(of: 10), i <= maxHeader else { throw AnalysisError.sensitive }
        let h = try JSONDecoder().decode(Header.self, from: data.prefix(i))
        return try scanPixels(header: h, pixels: data.suffix(from: i + 1))
    }

    // Before NSApplication.shared. The safety alarm also covers a stalled
    // system framework if the bridge itself is killed during a scan.
    static func enterWorker() {
        let arg = CommandLine.arguments.dropFirst().first
        guard arg == argument || arg == workerArgument else { return }
        let parentPID = getppid()
        guard CommandLine.arguments.count == 2, parentPID > 1 else { _exit(70) }
        let parent = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .global())
        parent.setEventHandler { _exit(70) }
        parent.resume()
        guard parentPID == getppid() else { _exit(70) }
        defer { withExtendedLifetime(parent) {} }

        if arg == argument {
            _ = alarm(5)
            do {
                let frame = try bounded(.standardInput, maxPixels * stride + maxHeader + 1)
                let result = try JSONEncoder().encode(scan(frame))
                guard result.count <= maxResult else { throw AnalysisError.sensitive }
                try FileHandle.standardOutput.write(contentsOf: result)
                _exit(0)
            } catch AnalysisError.sensitive { _exit(77) }
            catch { _exit(70) }
        }

        // Persistent framed worker mode (--recognize-worker)
        let inFD = FileHandle.standardInput.fileDescriptor
        let outFD = FileHandle.standardOutput.fileDescriptor
        let watchdogQueue = DispatchQueue(label: "io.yuzuru.dots.deepdive.worker.watchdog")
        while true {
            var headerLineOpt: Data?
            do {
                headerLineOpt = try readLine(inFD, limit: maxHeader)
            } catch {
                _exit(70)
            }
            guard let headerLine = headerLineOpt else { _exit(0) }
            if headerLine.isEmpty { continue }

            let header: Header
            let pixels: Data?
            do {
                header = try JSONDecoder().decode(Header.self, from: headerLine)
                guard header.valid else { throw AnalysisError.sensitive }
                pixels = try readExact(inFD, count: header.width * header.height * stride)
            } catch AnalysisError.sensitive {
                guard let errData = try? JSONEncoder().encode(WorkerResponse(ok: false, sensitive: true, sample: nil)) else { _exit(77) }
                var out = errData; out.append(10)
                _ = out.withUnsafeBytes { Darwin.write(outFD, $0.baseAddress, out.count) }
                continue
            } catch {
                _exit(70)
            }
            guard let pixelData = pixels else { _exit(0) }

            let frameWatchdog = DispatchWorkItem { _exit(71) }
            watchdogQueue.asyncAfter(deadline: .now() + .seconds(5), execute: frameWatchdog)
            let response: WorkerResponse = autoreleasepool {
                do {
                    let sample = try scanPixels(header: header, pixels: pixelData)
                    return WorkerResponse(ok: true, sensitive: nil, sample: sample)
                } catch AnalysisError.sensitive {
                    return WorkerResponse(ok: false, sensitive: true, sample: nil)
                } catch {
                    return WorkerResponse(ok: false, sensitive: false, sample: nil)
                }
            }
            frameWatchdog.cancel()

            guard var encoded = try? JSONEncoder().encode(response), encoded.count <= maxResult else {
                let fallback = Data("{\"ok\":false,\"sensitive\":true}\n".utf8)
                _ = fallback.withUnsafeBytes { Darwin.write(outFD, $0.baseAddress, fallback.count) }
                continue
            }
            encoded.append(10)
            let written = encoded.withUnsafeBytes { Darwin.write(outFD, $0.baseAddress, encoded.count) }
            if written != encoded.count { _exit(70) }

            if currentFootprintBytes() > maxWorkerFootprintBytes {
                _exit(0)
            }
        }
    }

    private final class PersistentPool: @unchecked Sendable {
        static let shared = PersistentPool()
        private let lock = NSLock()
        private let ioLock = NSLock()
        private var process: Process?
        private var writer: FileHandle?
        private var reader: FileHandle?

        private func teardownLocked() {
            let p = process
            let w = writer
            let r = reader
            process = nil
            writer = nil
            reader = nil
            try? w?.close()
            try? r?.close()
            if let p, p.isRunning { p.terminate() }
        }

        private func ensureStartedLocked() throws -> (Process, FileHandle, FileHandle) {
            if let p = process, let w = writer, let r = reader, p.isRunning {
                return (p, w, r)
            }
            teardownLocked()
            guard let executable = Bundle.main.executableURL else { throw AnalysisError.capture }
            let child = Process(), input = Pipe(), output = Pipe()
            let w = input.fileHandleForWriting
            let r = output.fileHandleForReading
            guard fcntl(w.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw AnalysisError.capture }
            child.executableURL = executable
            child.arguments = [workerArgument]
            child.environment = ["PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8"]
            child.standardInput = input
            child.standardOutput = output
            child.standardError = FileHandle.nullDevice
            child.qualityOfService = .userInitiated
            try child.run()
            process = child
            writer = w
            reader = r
            return (child, w, r)
        }

        func terminateActive() {
            lock.lock()
            teardownLocked()
            lock.unlock()
        }

        func run(frame: Data, limit: Int, isCancelled: () -> Bool) throws -> Sample {
            ioLock.lock()
            defer { ioLock.unlock() }
            if isCancelled() { throw CancellationError() }
            let (child, w, r) = try lock.withLock {
                if isCancelled() { throw CancellationError() }
                return try ensureStartedLocked()
            }
            let watchdog = DispatchWorkItem { [weak self, weak child] in
                child?.terminate()
                self?.lock.withLock {
                    if self?.process === child { self?.teardownLocked() }
                }
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(limit), execute: watchdog)
            defer { watchdog.cancel() }
            do {
                try w.write(contentsOf: frame)
                guard let line = try readLine(r.fileDescriptor, limit: maxResult) else {
                    lock.withLock { if process === child { teardownLocked() } }
                    if isCancelled() { throw CancellationError() }
                    throw AnalysisError.capture
                }
                if isCancelled() { throw CancellationError() }
                let decoded = try JSONDecoder().decode(WorkerResponse.self, from: line)
                if decoded.ok, let sample = decoded.sample { return sample }
                if decoded.sensitive == true { throw AnalysisError.sensitive }
                throw AnalysisError.capture
            } catch let err as AnalysisError {
                throw err
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                lock.withLock { if process === child { teardownLocked() } }
                if isCancelled() { throw CancellationError() }
                throw AnalysisError.capture
            }
        }
    }

    private final class Job: @unchecked Sendable {
        private let lock = NSLock()
        private var cancelled = false
        private var running: Process?
        private var usedPersistent = false

        func cancel() {
            lock.lock()
            cancelled = true
            let current = running
            let persistent = usedPersistent
            lock.unlock()
            current?.terminate()
            if persistent { PersistentPool.shared.terminateActive() }
        }

        private func attemptSingleShot(_ frame: Data, limit: Int) throws -> Sample {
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

        private func attemptPersistent(_ frame: Data, limit: Int) throws -> Sample {
            try lock.withLock {
                if cancelled { throw CancellationError() }
                usedPersistent = true
            }
            return try PersistentPool.shared.run(frame: frame, limit: limit, isCancelled: { lock.withLock { cancelled } })
        }

        func read(_ image: CGImage, exclusions: [String], picture: Bool, voice: Bool) throws -> Sample {
            if lock.withLock({ cancelled }) { throw CancellationError() }
            let frame = try packet(image, exclusions, picture, voice)
            if Recognition.persistentWorker {
                do { return try attemptPersistent(frame, limit: 1500) }
                catch AnalysisError.capture { return try attemptPersistent(frame, limit: 2800) }
            }
            do { return try attemptSingleShot(frame, limit: 1150) }
            catch AnalysisError.capture { return try attemptSingleShot(frame, limit: 2800) }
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
