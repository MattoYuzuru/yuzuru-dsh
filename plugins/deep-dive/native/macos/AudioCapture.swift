import AVFoundation
import Foundation

final class AudioCaptureManager: NSObject, AVSpeechSynthesizerDelegate {
    private let engine = AVAudioEngine()
    private let synthesizer = AVSpeechSynthesizer()
    private var isListening: Bool = false
    private var isSpeaking: Bool = false
    private var speechBuffer = Data()
    private var inSpeech: Bool = false
    private var speechFrames: Int = 0
    private var silenceFrames: Int = 0
    private var lastLevelEmit: TimeInterval = 0
    private let lock = NSLock()

    var onLevel: ((Double) -> Void)?
    var onUtterance: ((Data, Int) -> Void)?
    var onBargeIn: (() -> Void)?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func startListening() -> Bool {
        lock.lock()
        if isListening { lock.unlock(); return true }
        lock.unlock()

        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            AVCaptureDevice.requestAccess(for: .audio) { _ in }
            return false
        }

        let input = engine.inputNode
        try? input.setVoiceProcessingEnabled(true)
        let hwFormat = input.outputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0,
              let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: hwFormat, to: targetFormat) else {
            return false
        }

        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
            self?.processInput(buffer: buffer, converter: converter, targetFormat: targetFormat)
        }
        do {
            try engine.start()
            lock.lock()
            isListening = true
            speechBuffer.removeAll(keepingCapacity: true)
            inSpeech = false
            speechFrames = 0
            silenceFrames = 0
            lock.unlock()
            return true
        } catch {
            input.removeTap(onBus: 0)
            return false
        }
    }

    func stopListening() {
        lock.lock()
        let was = isListening
        isListening = false
        speechBuffer.removeAll(keepingCapacity: false)
        inSpeech = false
        lock.unlock()
        if was {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
    }

    func speak(_ text: String, language: String = "ru") {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        stopSpeaking()
        let utt = AVSpeechUtterance(string: trimmed)
        utt.voice = AVSpeechSynthesisVoice(language: language == "en" ? "en-US" : "ru-RU")
        utt.rate = AVSpeechUtteranceDefaultSpeechRate * 1.05
        lock.lock()
        isSpeaking = true
        lock.unlock()
        synthesizer.speak(utt)
    }

    func stopSpeaking() {
        lock.lock()
        isSpeaking = false
        lock.unlock()
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
    }

    func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        lock.lock()
        isSpeaking = false
        lock.unlock()
    }

    private func processInput(buffer: AVAudioPCMBuffer, converter: AVAudioConverter, targetFormat: AVAudioFormat) {
        let ratio = 16000.0 / max(1.0, buffer.format.sampleRate)
        let outFrames = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 16
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outFrames) else { return }
        var error: NSError?
        var provided = false
        converter.convert(to: outBuf, error: &error) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard error == nil, let chData = outBuf.int16ChannelData?[0], outBuf.frameLength > 0 else { return }
        let count = Int(outBuf.frameLength)
        var sumSq: Double = 0
        for i in 0..<count {
            let v = Double(chData[i]) / 32768.0
            sumSq += v * v
        }
        let rms = sqrt(sumSq / Double(count))
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastLevelEmit >= 0.08 {
            lastLevelEmit = now
            onLevel?(min(1.0, rms * 6.0))
        }

        let speechThreshold = isSpeaking ? 0.045 : 0.018
        var emitBargeIn = false
        var finishedUtterance: Data?

        lock.lock()
        if rms >= speechThreshold {
            speechFrames += 1
            silenceFrames = 0
            if isSpeaking && speechFrames >= 2 {
                isSpeaking = false
                emitBargeIn = true
            }
            inSpeech = true
        } else if inSpeech {
            silenceFrames += 1
        }
        if inSpeech {
            let rawBytes = Data(bytes: chData, count: count * 2)
            if speechBuffer.count < 16000 * 2 * 20 { // cap 20s per utterance
                speechBuffer.append(rawBytes)
            }
            if silenceFrames >= 12 { // ~650ms silence -> end of utterance
                if speechBuffer.count >= 16000 * 2 / 4 { // at least 250ms
                    finishedUtterance = speechBuffer
                }
                speechBuffer = Data()
                inSpeech = false
                speechFrames = 0
                silenceFrames = 0
            }
        }
        lock.unlock()

        if emitBargeIn {
            DispatchQueue.main.async { [weak self] in
                self?.stopSpeaking()
                self?.onBargeIn?()
            }
        }
        if let audio = finishedUtterance {
            onUtterance?(audio, 16000)
        }
    }
}
