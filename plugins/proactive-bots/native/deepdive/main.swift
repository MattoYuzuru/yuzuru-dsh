import AppKit
import ScreenCaptureKit

func send(_ message: [String: Any]) {
    autoreleasepool {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0a)
        FileHandle.standardOutput.write(data)
    }
}

@MainActor final class Coordinator: NSObject, NSApplicationDelegate {
    private let island = Island()
    private let overlay = OverlayController()
    private var state = IslandState()
    private var selection: WindowPicker?
    private var openPanel: NSOpenPanel?
    private var filter: SCContentFilter?
    private var job: Task<Void, Never>?
    private var ticker: Timer?
    private var started = Date()
    private var nextSample = Date()
    private var generation = 0
    private var previous: [String] = []
    private var exclusions: [String] = []
    private var configured = false
    private var mode: String { state.mode }
    private var lastTimer = -1
    private var screenWasActive = false
    private var displays = [UInt32]()
    private var multiple = false
    private var graceUntil = Date()
    private var nextMotion: TimeInterval = 0
    private var workingSince: Date?
    private var pendingMark = false
    private let standalone: Bool
    private var voice = false
    private var practice = ""
    private var target: VoiceWindow?
    private var focusCheck = Date()
    private var activeRead: String?
    private var lastRead: TimeInterval = -100

    private let exercise: Exercise?

    init(standalone: Bool, exercise: Exercise.Document?) {
        self.standalone = standalone
        self.exercise = exercise.map { Exercise($0) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        island.view.action = { [weak self] cmd in self?.command(["cmd":cmd]) }
        overlay.view.onStrokeDrawn = { prim in
            send([
                "kind": "overlay.stroke",
                "primitive": [
                    "id": prim.id,
                    "type": prim.type,
                    "layerDepth": prim.layerDepth.rawValue,
                    "style": [
                        "color": prim.style.color,
                        "strokeWidth": prim.style.strokeWidth,
                        "opacity": prim.style.opacity,
                        "variant": prim.style.variant,
                    ],
                    "points": prim.points.map { ["x": $0.x, "y": $0.y] },
                ],
            ])
        }
        if exercise == nil {
            displays = connectedDisplays()
            NotificationCenter.default.addObserver(self, selector: #selector(displayConfigurationChanged), name: NSApplication.didChangeScreenParametersNotification, object: nil)
            for event in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
                NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(sleep), name: event, object: nil)
            }
        }
        let timer = Timer(timeInterval: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0.5 : 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        ticker = timer
        RunLoop.main.add(timer, forMode: .common)
        if standalone {
            configured = true
            state.language = Locale.preferredLanguages.first?.hasPrefix("ru") == true ? "ru" : "en"
            state.phase = "recording"
            state.source = "window"
            state.demo = true
            state.message = state.t("No capture · press Mark step", "Без захвата · нажмите «Шаг»")
            reflow()
            return
        }
        send(["kind":"ready", "protocol":1])
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine() {
                // This background block runs for the lifetime of the app.
                // Drain temporary Foundation objects after every message.
                autoreleasepool {
                    guard line.utf8.count <= 262_144, let value = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String:Any] else { return }
                    DispatchQueue.main.async { [weak self] in self?.command(value) }
                }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private func reflow() {
        guard configured && exercise == nil else { return }
        island.targetRect = filter?.contentRect
        if (voice || !practice.isEmpty) && !state.busy { island.panel.orderOut(nil) }
        else { island.present(state) }
        overlay.syncVisibility(on: Island.activeScreen(preferredRect: island.targetRect))
    }

    private func connectedDisplays() -> [UInt32] {
        let key = NSDeviceDescriptionKey("NSScreenNumber")
        return NSScreen.screens.map { ($0.deviceDescription[key] as? NSNumber)?.uint32Value ?? 0 }
    }
    @objc private func displayConfigurationChanged() { updateDisplays(connectedDisplays()) }

    // A window can migrate to another display without losing focus or changing
    // its window ID. Cancel the outstanding read even in that case. Resolution
    // changes, rearranging displays and plugging one in just move the island.
    private func updateDisplays(_ next: [UInt32]) {
        let detached = next.count < displays.count || !Set(displays).isSubset(of: Set(next))
        displays = next
        guard detached, !standalone, state.busy, state.source != "video" else { reflow(); return }
        if state.source == "window" && state.phase != "picking" {
            if state.live { pause("display") } else { reflow() }
        } else {
            finish("idle", "display")
        }
    }
    @objc func sleep() {
        if standalone { NSApp.terminate(nil) }
        else if state.busy { finish("idle", "sleep") }
    }
    func applicationWillTerminate(_ notification: Notification) { release(); overlay.clear() }

    private func push(_ reason: String = "") {
        if !standalone {
            let suggestions = exercise == nil && state.phase == "review" && mode == "local" && state.source != "snapshot" && LocalSuggestion.supported(state.language)
            var message: [String:Any] = ["kind":"state", "phase":state.phase, "source":state.source, "count":state.count,
                  "manual":state.manual, "reason":reason, "seconds":state.seconds, "onDevice":suggestions]
            if practice == "window" && state.live {
                message["app"] = exercise == nil ? String((target?.name ?? "").prefix(56)) : "Reports"
            }
            send(message)
        }
        reflow()
    }

    private func release() {
        state.practice = nil
        generation += 1
        pendingMark = false
        job?.cancel()
        job = nil
        activeRead = nil
        target = nil
        workingSince = nil
        selection?.close()
        selection = nil
        openPanel?.cancel(nil)
        openPanel = nil
        filter = nil
        previous = []
    }

    private func finish(_ phase: String, _ reason: String = "") {
        release()
        state.phase = phase
        state.message = ""
        if phase != "review" { state.count = 0 }
        if phase == "idle" { state.source = "" }
        island.expanded = true
        push(reason)
    }

    private func tick() {
        guard configured else { return }
        // Animation is optional. Timeouts, privacy guards, and the shared
        // window liveness checks below always run, even while occluded.
        let uptime = ProcessInfo.processInfo.systemUptime
        if exercise == nil && uptime >= nextMotion {
            nextMotion = uptime + (state.live ? (island.expanded ? 0.08 : 0.18) : 0.95)
            if island.panel.isVisible && island.panel.occlusionState.contains(.visible) &&
                !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                island.view.animate()
            }
        }
        guard state.busy else { return }
        let elapsed = max(0, Int(Date().timeIntervalSince(started)))
        if standalone && elapsed >= 300 { NSApp.terminate(nil); return }
        if elapsed >= (practice.isEmpty ? 900 : 600) || (state.phase == "picking" && elapsed >= 90) {
            finish(state.count > 0 && practice.isEmpty ? "review" : "idle", "timeout")
            return
        }
        if exercise == nil && state.phase != "picking" && !island.panel.isVisible { finish("idle", "hidden"); return }
        if elapsed != lastTimer {
            state.seconds = elapsed
            if let workingSince, Date().timeIntervalSince(workingSince) >= 1.5 {
                state.message = state.t("Recognizing text on this Mac…", "Распознаю текст на Mac…")
            }
            lastTimer = elapsed
            if island.expanded && state.live { reflow() }
        }
        if voice && state.live {
            if exercise == nil && Date() >= focusCheck {
                focusCheck = Date().addingTimeInterval(0.45)
                if visibleTarget() {
                    if !screenWasActive { state.message = ""; reflow() }
                    screenWasActive = true
                } else if screenWasActive || Date() >= graceUntil { finish("idle", "changed") }
                else { state.message = state.t("Focus the chosen window", "Перейдите в выбранное окно"); reflow() }
            }
            return
        }
        guard state.live, state.source == "window" else { return }
        if exercise != nil {
            if !state.manual && job == nil && Date() >= nextSample { sample(mark: false) }
            return
        }
        guard let filter else { return }
        // Suspend automatic observations as soon as the user switches applications.
        let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if !state.manual && !filter.includedWindows.contains(where: { $0.owningApplication?.processID == foreground }) {
            if screenWasActive || Date() >= graceUntil { pause() }
            return
        }
        screenWasActive = true
        if !state.manual && job == nil && Date() >= nextSample { sample(mark: false) }
    }

    private func command(_ data: [String:Any]) {
        guard let cmd = data["cmd"] as? String else { return }
        if cmd == "quit" || cmd == "close" { release(); overlay.clear(); NSApp.terminate(nil); return }
        if cmd == "actions" {
            state.expandedActions.toggle()
            reflow()
            return
        }
        if cmd == "capsule.compact" || cmd == "capsule.normal" {
            state.capsuleMode = cmd == "capsule.compact" ? "compact" : "normal"
            island.expanded = state.capsuleMode == "normal"
            reflow()
            return
        }
        if cmd == "overlay.toggleDraw" {
            state.clickThrough.toggle()
            overlay.configure(clickThrough: state.clickThrough)
            overlay.syncVisibility(on: Island.activeScreen(preferredRect: island.targetRect))
            send(["kind": "overlay.state", "clickThrough": state.clickThrough])
            reflow()
            return
        }
        if cmd == "overlay.clear" {
            overlay.clear()
            send(["kind": "overlay.state", "cleared": true])
            return
        }
        if cmd == "overlay.undo" {
            overlay.undo()
            return
        }
        if cmd == "overlay.configure" {
            let ct = data["clickThrough"] as? Bool
            let layer = data["activeLayer"] as? String
            let color = data["paletteColor"] as? String
            let tool = data["tool"] as? String
            if let ct { state.clickThrough = ct }
            if let layer { state.activeLayer = layer }
            if let color { state.paletteColor = color }
            overlay.configure(clickThrough: ct, activeLayer: layer, color: color, tool: tool)
            overlay.syncVisibility(on: Island.activeScreen(preferredRect: island.targetRect))
            reflow()
            return
        }
        if cmd == "overlay.render" {
            if let ct = data["clickThrough"] as? Bool {
                state.clickThrough = ct
                overlay.configure(clickThrough: ct)
            }
            if let layer = data["activeLayer"] as? String {
                state.activeLayer = layer
                overlay.configure(activeLayer: layer)
            }
            let rawList = (data["primitives"] as? [[String: Any]]) ?? []
            let parsed = rawList.compactMap { OverlayPrimitive(dict: $0) }
            overlay.render(primitives: parsed, on: Island.activeScreen(preferredRect: island.targetRect))
            reflow()
            return
        }
        if cmd == "island.configure" {
            if let mode = data["capsuleMode"] as? String {
                state.capsuleMode = mode == "compact" ? "compact" : "normal"
                island.expanded = state.capsuleMode == "normal"
            }
            if let ea = data["expandedActions"] as? Bool { state.expandedActions = ea }
            if let ct = data["clickThrough"] as? Bool {
                state.clickThrough = ct
                overlay.configure(clickThrough: ct)
            }
            if let pos = data["position"] as? [String: Any],
               let x = pos["x"] as? Double, let y = pos["y"] as? Double,
               x.isFinite, y.isFinite {
                island.customOrigin = NSPoint(x: x, y: y)
            }
            reflow()
            return
        }
        if standalone {
            // Double-clicking the app is an interactive tutorial with no host,
            // no IPC and no capture. Only Dots can request a system picker.
            let demo = [
                state.t("Find report", "Найти отчёт"), state.t("Apply filter", "Применить фильтр"),
                state.t("Review result", "Проверить итог"), state.t("Export PDF", "Экспортировать PDF"),
            ]
            if cmd == "toggle" {
                island.expanded.toggle()
                state.capsuleMode = island.expanded ? "normal" : "compact"
            }
            if cmd == "pause" { state.phase = "paused" }
            if cmd == "resume" { state.phase = "recording" }
            if cmd == "mark" && state.live {
                state.count += 1
                state.message = state.t("No capture", "Без захвата") + " · " + demo[(state.count-1) % demo.count]
            }
            if cmd == "stop" { NSApp.terminate(nil); return }
            reflow()
            return
        }
        if cmd == "configure", !state.busy, state.phase != "review" {
            state.language = data["language"] as? String == "en" ? "en" : "ru"
            state.palette = data["palette"] as? String ?? "sapphire"
            state.style = data["style"] as? String ?? "whale"
            state.mode = (data["mode"] as? String) ?? "local"
            exclusions = Array(((data["exclusions"] as? [String]) ?? []).prefix(16))
            practice = data["practice"] as? String ?? ""
            voice = practice == "window" || (practice.isEmpty && data["voice"] as? Bool == true)
            configured = true
            island.expanded = true
            finish("idle")
            return
        }
        guard configured else { return }
        if exercise != nil, cmd == "exerciseDisplays", let ids = data["ids"] as? [UInt32] {
            updateDisplays(ids)
            return
        }
        if !practice.isEmpty {
            // Practice can never enter recording, import, suggestion or share
            // flows. Only the single-window variant accepts a one-shot read.
            switch cmd {
            case "practice" where state.phase == "idle":
                if practice == "window" { start("call", manual: true) }
                else if practice == "island" {
                    started = Date()
                    state.source = "practice"
                    state.phase = "recording"
                    push()
                }
            case "card" where state.live:
                guard let card = PracticeCard(data), card.version >= (state.practice?.version ?? 0),
                      !Guardrail.sensitive(card.text, exclusions: exclusions),
                      !Guardrail.sensitive(card.app, exclusions: exclusions)
                else { finish("idle", "private"); return }
                if card.paused && state.practice?.paused != true { island.expanded = true }
                state.practice = card
                reflow()
            case "toggle":
                island.expanded.toggle()
                state.capsuleMode = island.expanded ? "normal" : "compact"
                reflow()
            case "stop": finish("idle", "stopped")
            case "next", "back", "hint", "pause", "resume", "finish":
                if state.live, let card = state.practice {
                    send(["kind":"practice", "version":card.version, "action":cmd])
                }
            case "read" where voice && state.practice?.reading == true && state.practice?.paused == false:
                if let request = data["request"] as? String, UUID(uuidString: request) != nil { readWindow(request) }
            case "cancel": cancelRead(data)
            default: break
            }
            return
        }
        if voice {
            switch cmd {
            case "toggle":
                island.expanded.toggle()
                state.capsuleMode = island.expanded ? "normal" : "compact"
                reflow()
            case "call": if state.phase == "idle" { start("call", manual: true) }
            case "read":
                if state.live, let request = data["request"] as? String, UUID(uuidString: request) != nil { readWindow(request) }
            case "cancel": cancelRead(data)
            case "stop", "discard": finish("idle", "stopped")
            default: break
            }
            return
        }
        switch cmd {
        case "toggle":
            island.expanded.toggle()
            state.capsuleMode = island.expanded ? "normal" : "compact"
            reflow()
        case "discard":
            guard state.phase == "review" else { return }
            send(["kind":"discard"])
            finish("idle")
        case "mark":
            guard state.live, state.source == "window" else { return }
            if job == nil { sample(mark: true) } else { pendingMark = true }
        case "note":
            guard state.source == "window" && (state.live || state.phase == "paused") else { return }
            state.count += 1
            if state.count >= 120 { finish("review", "limit") } else { reflow() }
        case "suggest":
            guard exercise == nil, state.phase == "review", mode == "local", state.source != "snapshot",
                  let request = data["request"] as? String, let text = data["evidence"] as? String,
                  text.utf8.count <= 5600 else { return }
            job?.cancel()
            job = Task {
                let notes = (try? await LocalSuggestion.generate(text, language: state.language)) ?? []
                guard !Task.isCancelled else { return }
                let safe = notes.filter { $0.count <= 240 && !Guardrail.sensitive($0, exclusions: exclusions) }
                send(["kind":"suggestions", "request":request, "notes":safe])
            }
        case "pause": pause()
        case "resume":
            guard state.phase == "paused", filter != nil || exercise != nil else { return }
            state.phase = "recording"
            state.message = ""
            screenWasActive = false
            graceUntil = Date().addingTimeInterval(6)
            nextSample = Date()
            push()
        case "stop":
            if state.busy { finish(state.count > 0 ? "review" : "idle", state.count == 0 ? "empty" : "") }
        case "window", "video", "snapshot":
            guard !state.busy, state.phase != "review" else { return }
            multiple = cmd == "window" && mode == "local" && data["multiple"] as? Bool == true
            start(cmd, manual: (data["manual"] as? Bool) != false)
        default: break
        }
    }

    private func pause(_ reason: String = "") {
        guard state.live && state.source == "window" else { return }
        generation += 1
        job?.cancel()
        job = nil
        pendingMark = false
        workingSince = nil
        state.message = reason == "display" ? state.t("Display disconnected · Check the window", "Монитор отключён · Проверьте окно") : ""
        state.phase = "paused"
        island.expanded = true
        push(reason)
    }

    private func start(_ source: String, manual: Bool) {
        release()
        started = Date()
        state.seconds = 0
        state.count = 0
        state.phase = "picking"
        state.source = source
        state.manual = source == "window" && manual
        screenWasActive = false
        island.expanded = true
        push()
        let token = generation
        if exercise != nil {
            guard source == "window" || source == "snapshot" || source == "call" else { finish("failed", "video"); return }
            state.phase = "recording"
            push()
            if source == "snapshot" { sample(mark: true) }
            return
        }
        if source == "video" {
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.quickTimeMovie, .mpeg4Movie, .movie]
            panel.allowsMultipleSelection = false
            panel.canChooseDirectories = false
            panel.message = state.t("Local video, up to 15 minutes. Only stills are analyzed.", "Локальное видео до 15 минут. Анализируем только кадры.")
            openPanel = panel
            panel.begin { [weak self] response in
                guard let self, self.generation == token else { return }
                self.openPanel = nil
                guard response == .OK, let url = panel.url else { self.finish("idle", "cancelled"); return }
                self.readVideo(url)
            }
            return
        }
        let picker = WindowPicker()
        selection = picker
        picker.present(multiple: multiple) { [weak self, weak picker] result, failed in
            guard let self, let picker, self.selection === picker else { return }
            guard self.state.phase == "picking" else { self.finish("idle", "cancelled"); return }
            guard let result else { self.finish(failed ? "failed" : "idle", failed ? "picker" : "cancelled"); return }
            guard Guardrail.allows(result, exclusions: self.exclusions, multiple: self.multiple) else { self.finish("blocked", "private"); return }
            result.includeMenuBar = false
            self.graceUntil = Date().addingTimeInterval(6)
            self.filter = result
            if self.voice {
                guard let target = VoiceWindow(result) else { self.finish("blocked", "changed"); return }
                self.target = target
                self.focusCheck = Date()
                self.screenWasActive = self.visibleTarget()
                if !self.screenWasActive {
                    self.state.message = self.state.t("Focus the chosen window", "Перейдите в выбранное окно")
                }
            }
            self.started = Date()
            self.state.phase = "recording"
            self.push()
            if source == "snapshot" { self.sample(mark: true) }
        }
    }

    private func visibleTarget() -> Bool {
        if exercise != nil { return true }
        guard island.panel.isVisible, let filter else { return false }
        return target?.current(filter, exclusions: exclusions) == true
    }

    private func cancelRead(_ data: [String:Any]) {
        if let request = data["request"] as? String, request == activeRead {
            generation += 1
            job?.cancel()
            job = nil
            activeRead = nil
            workingSince = nil
            state.message = ""
            reflow()
        }
    }

    private func readWindow(_ request: String) {
        guard voice && state.live && state.source == "call" && job == nil else { return }
        guard state.count < 60 else { finish("idle", "limit"); return }
        let current = ProcessInfo.processInfo.systemUptime
        guard current - lastRead >= 0.95 else { send(["kind":"slow","request":request]); return }
        guard visibleTarget() else { finish("idle", "changed"); return }
        lastRead = current
        screenWasActive = true
        state.count += 1
        state.message = state.t("Reading this window…", "Читаю это окно…")
        activeRead = request
        workingSince = Date()
        reflow()
        let token = generation
        job = Task {
            do {
                let frame: Sample
                if let exercise {
                    frame = try await VisionAnalysis.inspect(exercise.image(), exclusions: exclusions, picture: false, voice: true)
                } else if let filter {
                    frame = try await VisionAnalysis.capture(filter, exclusions: exclusions, picture: false, multiple: false, voice: true)
                } else { throw AnalysisError.sensitive }
                guard token == generation, activeRead == request else { return }
                guard visibleTarget() else { finish("idle", "changed"); return }
                guard frame.jpeg == nil, let audit = frame.audit else { throw AnalysisError.sensitive }
                let rows = frame.rows.map { ["text": $0.text, "x": $0.x, "y": $0.y] as [String:Any] }
                send(["kind":"reading", "request":request, "audit":audit, "rows":rows])
                activeRead = nil
                state.message = ""
                job = nil
                workingSince = nil
                reflow()
            } catch {
                if token == generation { failure(error) }
            }
        }
    }

    private func sample(mark: Bool) {
        guard job == nil, state.live else { return }
        let token = generation
        let filter = self.filter
        let app: String
        if let filter, exercise == nil {
            let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier
            let owner = filter.includedWindows.first { $0.owningApplication?.processID == foreground }
            app = (owner ?? filter.includedWindows.first)?.owningApplication?.applicationName ?? "App"
        } else if exercise != nil { app = "Reports" }
        else { return }
        let time = Int(Date().timeIntervalSince(started) * 1000)
        nextSample = Date().addingTimeInterval(2)
        workingSince = Date()
        job = Task {
            do {
                let picture = mode == "cloud" && state.source != "snapshot"
                let frame: Sample
                if let exercise {
                    frame = try await VisionAnalysis.inspect(exercise.image(), exclusions: exclusions, picture: picture)
                } else if let filter {
                    frame = try await VisionAnalysis.capture(filter, exclusions: exclusions, picture: picture, multiple: multiple)
                } else { return }
                guard token == generation else { return }
                job = nil
                if let filter, !Guardrail.allows(filter, exclusions: exclusions, multiple: multiple) { finish("blocked", "private"); return }
                accept(frame, app: app, atMs: time, mark: mark)
                if state.source == "snapshot" { finish(state.count > 0 ? "review" : "idle", state.count > 0 ? "" : "empty") }
                else if pendingMark { pendingMark = false; sample(mark: true) }
            } catch {
                if token == generation { failure(error) }
            }
        }
    }

    private func readVideo(_ url: URL) {
        let token = generation
        started = Date()
        state.phase = "recording"
        push()
        workingSince = Date()
        job = Task { [self] in
            do {
                try await VisionAnalysis.video(url, exclusions: exclusions, picture: mode == "cloud") { [weak self] frame, atMs in
                    guard let self, token == self.generation else { return }
                    self.accept(frame, app: "Video", atMs: atMs, mark: false)
                }
                if token == generation { finish(state.count > 0 ? "review" : "idle", state.count > 0 ? "" : "empty") }
            } catch {
                if token == generation { failure(error) }
            }
        }
    }

    private func failure(_ error: Error) {
        if case AnalysisError.sensitive = error { finish("blocked", "private") }
        else { finish("failed", state.source == "video" ? "video" : "capture") }
    }

    private func accept(_ frame: Sample, app: String, atMs: Int, mark: Bool) {
        guard state.live else { return }
        state.message = ""
        workingSince = nil
        let fresh = frame.labels.filter { !previous.contains($0) }
        previous = frame.labels
        if !mark && fresh.isEmpty { return }
        let labels = Array((mark ? frame.labels : fresh).prefix(state.source == "snapshot" ? 36 : 14))
        if labels.isEmpty && state.source == "snapshot" { return }
        var event: [String:Any] = ["kind":"frame", "marked":mark, "atMs":atMs, "app":String(app.prefix(56)), "labels":labels]
        if let jpeg = frame.jpeg, let audit = frame.audit {
            event["jpeg"] = jpeg
            event["audit"] = audit
        }
        if let exercise, let memory = exercise.memoryKiB {
            event["memoryKiB"] = memory
            event["retainedPriorImages"] = exercise.priorImages
        }
        send(event)
        state.count += 1
        if state.count >= 120 { finish("review", "limit") } else { reflow() }
    }
}

Recognition.enterWorker()
Recognition.persistentWorker = true
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let arguments = CommandLine.arguments
if arguments.count >= 3 && arguments[1] == "--preview" {
    let phase = ["idle", "paused", "picking", "review", "blocked", "failed"].first { arguments.contains("--" + $0) } ?? "recording"
    try preview(URL(fileURLWithPath: arguments[2]), compact: arguments.contains("--compact"),
                language: arguments.contains("--en") ? "en" : "ru", style: "whale", palette: "sapphire",
                phase: phase, flat: arguments.contains("--flat"), voice: arguments.contains("--call"),
                practice: arguments.contains("--practice"))
    exit(0)
}
if arguments.contains("--self-test") {
    let image = NSImage(size: NSSize(width: 940, height: 260))
    image.lockFocus()
    NSColor.white.setFill()
    NSRect(origin: .zero, size: image.size).fill()
    ("Export Report" as NSString).draw(at: NSPoint(x: 80, y: 120), withAttributes: [.font: NSFont.systemFont(ofSize: 64), .foregroundColor: NSColor.black])
    image.unlockFocus()
    let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil)!
    guard let sample = try? Recognition.check(cg) else { exit(1) }
    let privateTerms = ["Private Window", "Incognito", "Ввести пароль", "Confidential", "1Password", "Two-factor"]
    let privacy = privateTerms.allSatisfy { Guardrail.sensitive($0, exclusions: ["Confidential"]) }
    let artwork = species.count == 11 && swatches.count == 8 && species.keys.allSatisfy { avatarImage(style: $0, palette: "sapphire") != nil }
    let ocr = sample.labels.joined(separator: " ").lowercased().contains("export") && sample.jpeg == nil
    let island = MainActor.assumeIsolated { Exercise.checkIsland() }
    send(["kind":"test","artwork":artwork,"ocr":ocr,"privacy":privacy,"island":island])
    exit(artwork && ocr && privacy && island ? 0 : 1)
}
let exercise: Exercise.Document?
if arguments.contains("--exercise") {
    guard arguments.count == 3, arguments[1] == "--exercise", let choice = Exercise.Document(rawValue: arguments[2]) else { exit(64) }
    exercise = choice
} else { exercise = nil }
let coordinator = MainActor.assumeIsolated {
    Coordinator(standalone: exercise == nil && !arguments.contains("--bridge"), exercise: exercise)
}
app.delegate = coordinator
app.run()
