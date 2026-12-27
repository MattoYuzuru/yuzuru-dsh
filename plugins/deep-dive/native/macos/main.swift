import AppKit
import Foundation

func runSelfTest() -> Never {
    // 1. Multi-monitor + negative-origin + Retina coordinate mapping
    let leftMonitor = DisplayDescriptor(
        displayId: 2,
        index: 1,
        name: "External 4K Left",
        cgBounds: CGRect(x: -1920, y: 0, width: 1920, height: 1080),
        appKitFrame: CGRect(x: -1920, y: 0, width: 1920, height: 1080),
        visibleFrame: CGRect(x: -1920, y: 40, width: 1920, height: 1015),
        scaleFactor: 2.0,
        isPrimary: false
    )
    let pt = CoordinateSpace.normToGlobalCGPoint(nx: 0.5, ny: 0.25, display: leftMonitor)
    let back = CoordinateSpace.globalCGPointToNorm(pt, display: leftMonitor)
    let coordOk = abs(pt.x - (-960)) < 0.5 && abs(pt.y - 270) < 0.5 && abs(back.x - 0.5) < 0.001 && abs(back.y - 0.25) < 0.001

    // 2. Privacy blocklist checks (password managers blocked; normal browsers allowed!)
    let blockOk =
        PrivacyBlocklist.isBlocked(bundleId: "com.1password.1password") &&
        PrivacyBlocklist.isBlocked(bundleId: "com.apple.Passwords") &&
        PrivacyBlocklist.isBlocked(bundleId: "io.yuzuru.dsh.DeepDiveAgent") &&
        !PrivacyBlocklist.isBlocked(bundleId: "com.google.Chrome") &&
        !PrivacyBlocklist.isBlocked(bundleId: "com.apple.Safari")

    // 3. Synthetic MAGIC_TAG classification
    let tagOk = InputEngine.isSyntheticEvent(SYNTHETIC_MAGIC_TAG) && !InputEngine.isSyntheticEvent(0)

    // 4. Overlay primitive parsing
    let prim = OverlayPrimitive(dict: [
        "id": "p1",
        "type": "arrow",
        "layerDepth": "above_content",
        "style": ["color": "#10B981", "strokeWidth": 4.0, "glow": true],
        "points": [["x": 0.1, "y": 0.2], ["x": 0.5, "y": 0.6]],
    ])
    let primOk = prim != nil && prim?.points.count == 2 && prim?.layerDepth == .aboveContent

    // 5. Dynamic capsule clamping across small / 14" / ultrawide visibleFrames
    let smallClamp = CoordinateSpace.clampCapsuleFrame(CGPoint(x: 9999, y: -50), size: CGSize(width: 500, height: 110), visibleFrame: CGRect(x: 0, y: 0, width: 420, height: 700))
    let clampOk = smallClamp.width <= 400 && smallClamp.minX >= 10 && smallClamp.minY >= 10

    let ok = coordOk && blockOk && tagOk && primOk && clampOk
    sendMessage([
        "ok": ok,
        "protocol": 2,
        "platform": "darwin",
        "checks": [
            "coordMultiMonitor": coordOk,
            "privacyBlocklist": blockOk,
            "syntheticTag": tagOk,
            "overlayPrimitive": primOk,
            "capsuleClamp": clampOk,
        ],
    ])
    exit(ok ? 0 : 1)
}

@MainActor
final class AgentCoordinator: NSObject, NSApplicationDelegate {
    private let screenStream = ScreenStreamManager()
    private let overlay = DesktopOverlayManager()
    private let capsule = FloatingCapsuleController()
    private let input = InputEngine()
    private let audio = AudioCaptureManager()

    private var targetDisplayId: UInt32?
    private var displayMode: String = "primary"
    private var actionSpeed: String = "balanced"
    private var exclusions: [String] = []
    private var language: String = "ru"

    func applicationDidFinishLaunching(_ notification: Notification) {
        wireCallbacks()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
        sendMessage([
            "kind": "ready",
            "protocol": 2,
            "platform": "darwin",
            "permissions": screenStream.checkPermissions(),
            "displays": CoordinateSpace.currentDisplays().map { $0.toDict() },
        ])
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine() {
                autoreleasepool {
                    guard line.utf8.count <= 1_048_576,
                          let data = line.data(using: .utf8),
                          let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
                    DispatchQueue.main.async { [weak self] in
                        self?.handleCommand(json)
                    }
                }
            }
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    @objc private func screensChanged() {
        overlay.syncScreens()
        sendMessage(["kind": "displays", "displays": CoordinateSpace.currentDisplays().map { $0.toDict() }])
    }

    private func activeDisplay() -> DisplayDescriptor {
        screenStream.resolveTargetDisplay(preferredId: targetDisplayId, mode: displayMode)
            ?? CoordinateSpace.currentDisplays().first
            ?? DisplayDescriptor(displayId: 0, index: 0, name: "Main", cgBounds: CGRect(x: 0, y: 0, width: 1440, height: 900), appKitFrame: CGRect(x: 0, y: 0, width: 1440, height: 900), visibleFrame: CGRect(x: 0, y: 0, width: 1440, height: 875), scaleFactor: 2.0, isPrimary: true)
    }

    private func speedMs() -> Int {
        switch actionSpeed {
        case "deliberate": return 260
        case "fast": return 20
        default: return 110
        }
    }

    private func wireCallbacks() {
        screenStream.onFrameDelta = { seq, ratio, displayId in
            sendMessage(["kind": "frame_delta", "frameSeq": seq, "dirtyRatio": ratio, "displayId": displayId])
        }
        overlay.onStrokeDrawn = { prim, displayId in
            var dict: [String: Any] = [
                "id": prim.id,
                "type": prim.type,
                "displayId": displayId,
                "layerDepth": prim.layerDepth.rawValue,
                "style": ["color": prim.style.color, "strokeWidth": prim.style.strokeWidth],
                "points": prim.points.map { ["x": Double($0.x), "y": Double($0.y)] },
            ]
            if let a = prim.anchor {
                dict["anchor"] = ["x": Double(a.origin.x), "y": Double(a.origin.y), "w": Double(a.width), "h": Double(a.height)]
            }
            sendMessage(["kind": "overlay.stroke", "primitive": dict])
        }
        capsule.onCommand = { text in
            sendMessage(["kind": "capsule.command", "text": text])
        }
        capsule.onModeChanged = { mode in
            sendMessage(["kind": "capsule.mode", "mode": mode])
        }
        capsule.onMicToggled = { [weak self] on in
            guard let self else { return }
            let ok = on ? self.audio.startListening() : { self.audio.stopListening(); return false }()
            sendMessage(["kind": "audio.state", "active": ok])
        }
        capsule.onDrawToggled = { [weak self] active, color in
            guard let self else { return }
            self.overlay.configureBrush(tool: nil, color: color, layer: nil, strokeWidth: nil)
            self.overlay.setClickThrough(!active)
            sendMessage(["kind": "overlay.state", "drawActive": active, "clickThrough": !active, "color": color])
        }
        capsule.onClickThroughToggled = { [weak self] ct in
            self?.overlay.setClickThrough(ct)
            sendMessage(["kind": "overlay.state", "clickThrough": ct])
        }
        capsule.onClearOverlay = { [weak self] in
            self?.overlay.clear()
            sendMessage(["kind": "overlay.cleared"])
        }
        capsule.onStop = { [weak self] in
            self?.input.agentActive = false
            self?.audio.stopSpeaking()
            sendMessage(["kind": "takeover", "reason": "user_stop"])
        }
        capsule.onApprovalDecision = { id, decision in
            sendMessage(["kind": "approval.decision", "id": id, "decision": decision])
        }
        capsule.onMoved = { origin, displayId in
            sendMessage(["kind": "capsule.moved", "x": origin.x, "y": origin.y, "displayId": displayId])
        }
        input.onGlobalHotkey = { [weak self] in
            self?.capsule.show(on: self?.activeDisplay())
            self?.capsule.focusInput()
            sendMessage(["kind": "hotkey.triggered"])
        }
        input.onHumanTakeover = { [weak self] reason in
            self?.audio.stopSpeaking()
            self?.capsule.updateState(status: "DeepDive · Paused (Takeover)")
            sendMessage(["kind": "takeover", "reason": reason])
        }
        input.onCursorMoved = { [weak self] nx, ny, badge in
            guard let self else { return }
            let did = self.activeDisplay().displayId
            DispatchQueue.main.async {
                self.overlay.applyOperations([[
                    "op": "upsert",
                    "id": "__ai_cursor__",
                    "type": "cursor",
                    "displayId": did,
                    "layerDepth": "hud_top",
                    "badge": badge,
                    "style": ["color": "#38BDF8", "glow": true],
                    "anchor": ["x": nx, "y": ny, "w": 0, "h": 0],
                    "ttlMs": 1500.0,
                ]], defaultDisplayId: did)
            }
        }
        audio.onLevel = { [weak self] level in
            DispatchQueue.main.async { self?.capsule.updateAudioLevel(level) }
        }
        audio.onBargeIn = {
            sendMessage(["kind": "audio.barge_in"])
        }
        audio.onUtterance = { data, sampleRate in
            sendMessage([
                "kind": "audio.utterance",
                "pcm16Base64": data.base64EncodedString(),
                "sampleRate": sampleRate,
            ])
        }
    }

    private func reply(_ reqId: String?, _ payload: [String: Any]) {
        guard let reqId else { return }
        var out = payload
        out["kind"] = "rpc"
        out["reqId"] = reqId
        sendMessage(out)
    }

    private func handleCommand(_ msg: [String: Any]) {
        let cmd = (msg["cmd"] as? String) ?? ""
        let reqId = msg["reqId"] as? String

        switch cmd {
        case "permissions":
            reply(reqId, ["ok": true, "permissions": screenStream.checkPermissions()])

        case "open_permission":
            screenStream.openPermissionSettings(kind: (msg["target"] as? String) ?? "screen")
            reply(reqId, ["ok": true])

        case "list_displays":
            reply(reqId, ["ok": true, "displays": CoordinateSpace.currentDisplays().map { $0.toDict() }])

        case "session.start":
            if let did = msg["displayId"] as? NSNumber { targetDisplayId = did.uint32Value }
            if let dm = msg["displayMode"] as? String { displayMode = dm }
            if let spd = msg["actionSpeed"] as? String { actionSpeed = spd }
            if let hk = msg["hotkey"] as? String { input.hotkeyMode = hk }
            if let ex = msg["exclusions"] as? [String] { exclusions = ex; screenStream.setExclusions(ex) }
            if let lang = msg["language"] as? String { language = lang }
            let disp = activeDisplay()
            overlay.start()
            capsule.show(on: disp)
            let tapOk = input.startEventTap()
            Task {
                do {
                    try await screenStream.start(display: disp)
                    await MainActor.run {
                        self.capsule.updateState(status: "DeepDive · Live")
                        self.reply(reqId, ["ok": true, "display": disp.toDict(), "eventTap": tapOk])
                    }
                } catch {
                    await MainActor.run {
                        self.capsule.updateState(status: "DeepDive · Grant Screen Recording")
                        self.reply(reqId, ["ok": false, "error": error.localizedDescription, "display": disp.toDict(), "eventTap": tapOk])
                    }
                }
            }

        case "session.stop":
            input.agentActive = false
            input.stopEventTap()
            audio.stopListening()
            audio.stopSpeaking()
            overlay.stop()
            capsule.hide()
            Task {
                await screenStream.stop()
                await MainActor.run { self.reply(reqId, ["ok": true]) }
            }

        case "capture_frame":
            let maxEdge = (msg["maxLongEdge"] as? Int) ?? 1280
            let quality = CGFloat((msg["quality"] as? Double) ?? 0.78)
            var roi: CGRect?
            if let r = msg["roi"] as? [String: Any],
               let x = r["x"] as? Double, let y = r["y"] as? Double,
               let w = r["w"] as? Double, let h = r["h"] as? Double {
                roi = CGRect(x: x, y: y, width: w, height: h)
            }
            if let frame = screenStream.captureEncodedFrame(maxLongEdge: maxEdge, quality: quality, roiNorm: roi) {
                reply(reqId, ["ok": true, "frame": frame])
            } else {
                reply(reqId, ["ok": false, "error": "no_frame_yet"])
            }

        case "ax_snapshot":
            let disp = activeDisplay()
            let maxNodes = (msg["maxNodes"] as? Int) ?? 80
            let snap = input.captureAxSnapshot(display: disp, maxNodes: maxNodes, extraExclusions: exclusions)
            reply(reqId, snap)

        case "overlay.render":
            let ops = (msg["operations"] as? [[String: Any]]) ?? []
            if let ct = msg["clickThrough"] as? Bool { overlay.setClickThrough(ct) }
            if let tool = msg["drawTool"] as? String { overlay.configureBrush(tool: tool, color: nil, layer: nil, strokeWidth: nil) }
            if let color = msg["color"] as? String { overlay.configureBrush(tool: nil, color: color, layer: nil, strokeWidth: nil) }
            if let lRaw = msg["layer"] as? String, let l = OverlayLayerDepth(rawValue: lRaw) {
                overlay.configureBrush(tool: nil, color: nil, layer: l, strokeWidth: nil)
            }
            overlay.applyOperations(ops, defaultDisplayId: activeDisplay().displayId)
            reply(reqId, ["ok": true])

        case "overlay.clear":
            overlay.clear()
            reply(reqId, ["ok": true])

        case "capsule.update":
            capsule.updateState(
                status: msg["status"] as? String,
                reply: msg["reply"] as? String,
                execMode: msg["execMode"] as? String,
                capsuleMode: msg["capsuleMode"] as? String,
                micActive: msg["micActive"] as? Bool,
                drawActive: msg["drawActive"] as? Bool,
                clickThrough: msg["clickThrough"] as? Bool,
                accentColor: msg["accentColor"] as? String,
                textColor: msg["textColor"] as? String,
                bgTint: msg["bgTint"] as? String,
                approvalId: msg["approvalId"] as? String,
                approvalText: msg["approvalText"] as? String,
                clearApproval: (msg["clearApproval"] as? Bool) ?? false
            )
            if (msg["focus"] as? Bool) == true { capsule.focusInput() }
            reply(reqId, ["ok": true])

        case "agent.active":
            input.agentActive = (msg["active"] as? Bool) ?? false
            reply(reqId, ["ok": true])

        case "input.exec":
            let disp = activeDisplay()
            let op = (msg["op"] as? String) ?? ""
            let spd = speedMs()
            let inputEngine = self.input
            let overlayMgr = self.overlay
            let xVal = msg["x"] as? Double
            let yVal = msg["y"] as? Double
            let fromX = (msg["fromX"] as? Double) ?? 0.5
            let fromY = (msg["fromY"] as? Double) ?? 0.5
            let toX = (msg["toX"] as? Double) ?? 0.5
            let toY = (msg["toY"] as? Double) ?? 0.5
            let badgeVal = (msg["badge"] as? String) ?? ""
            let btnVal = (msg["button"] as? String) ?? "left"
            let countVal = (msg["count"] as? Int) ?? 1
            let modsVal = (msg["modifiers"] as? [String]) ?? []
            let holdMsVal = (msg["holdMs"] as? Int) ?? 600
            let keyHoldMsVal = (msg["holdMs"] as? Int) ?? 25
            let durMsVal = (msg["durationMs"] as? Int) ?? 260
            let settleMsVal = (msg["hoverSettleMs"] as? Int) ?? 180
            let dxVal = Int32((msg["dx"] as? Int) ?? 0)
            let dyVal = Int32((msg["dy"] as? Int) ?? -120)
            let unitVal = (msg["unit"] as? String) ?? "pixel"
            let keyVal = (msg["key"] as? String) ?? ""
            let textVal = (msg["text"] as? String) ?? ""
            let appVal = (msg["app"] as? String) ?? ""
            let somIdVal = (msg["somId"] as? Int) ?? -1
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                var res: [String: Any] = ["ok": true, "op": op]
                switch op {
                case "mouse_move":
                    let pt = CoordinateSpace.normToGlobalCGPoint(nx: xVal ?? 0.5, ny: yVal ?? 0.5, display: disp)
                    inputEngine.moveMouse(to: pt, display: disp, smooth: spd > 30, durationMs: spd, badge: badgeVal)
                case "click", "double_click", "right_click":
                    let nx = xVal ?? 0.5
                    let ny = yVal ?? 0.5
                    let pt = CoordinateSpace.normToGlobalCGPoint(nx: nx, ny: ny, display: disp)
                    let btn = op == "right_click" ? "right" : btnVal
                    let cnt = op == "double_click" ? 2 : countVal
                    DispatchQueue.main.async {
                        overlayMgr.applyOperations([[
                            "op": "upsert", "id": "__click_ripple__", "type": "click_ripple",
                            "displayId": disp.displayId, "layerDepth": "hud_top",
                            "style": ["color": "#38BDF8", "pulse": true],
                            "anchor": ["x": nx, "y": ny, "w": 0, "h": 0], "ttlMs": 700.0,
                        ]], defaultDisplayId: disp.displayId)
                    }
                    inputEngine.click(at: pt, display: disp, button: btn, count: cnt, modifiers: modsVal, speedMs: spd)
                case "press_and_hold":
                    let pt = CoordinateSpace.normToGlobalCGPoint(nx: xVal ?? 0.5, ny: yVal ?? 0.5, display: disp)
                    inputEngine.pressAndHold(at: pt, display: disp, button: btnVal, holdMs: holdMsVal, speedMs: spd)
                case "drag":
                    let from = CoordinateSpace.normToGlobalCGPoint(nx: fromX, ny: fromY, display: disp)
                    let to = CoordinateSpace.normToGlobalCGPoint(nx: toX, ny: toY, display: disp)
                    inputEngine.drag(from: from, to: to, display: disp, button: btnVal, durationMs: durMsVal, hoverSettleMs: settleMsVal)
                case "scroll":
                    var pt: CGPoint?
                    if let x = xVal, let y = yVal {
                        pt = CoordinateSpace.normToGlobalCGPoint(nx: x, ny: y, display: disp)
                    }
                    inputEngine.scroll(at: pt, display: disp, dx: dxVal, dy: dyVal, unit: unitVal)
                case "hotkey", "key_press", "key_hold":
                    inputEngine.pressKey(key: keyVal, modifiers: modsVal, holdMs: keyHoldMsVal)
                case "type":
                    inputEngine.typeText(textVal)
                case "focus_app", "launch_app":
                    res = inputEngine.focusOrLaunchApp(appVal, launch: op == "launch_app")
                case "ax_press":
                    let ok = inputEngine.pressAxNode(somId: somIdVal)
                    res = ["ok": ok, "op": op]
                default:
                    res = ["ok": false, "error": "unknown_op"]
                }
                DispatchQueue.main.async { self?.reply(reqId, res) }
            }

        case "audio.speak":
            audio.speak((msg["text"] as? String) ?? "", language: (msg["language"] as? String) ?? language)
            reply(reqId, ["ok": true])

        case "audio.stop_speaking":
            audio.stopSpeaking()
            reply(reqId, ["ok": true])

        case "audio.listen":
            let on = (msg["active"] as? Bool) ?? false
            let ok = on ? audio.startListening() : { audio.stopListening(); return false }()
            capsule.updateState(micActive: ok)
            reply(reqId, ["ok": true, "active": ok])

        default:
            reply(reqId, ["ok": false, "error": "unknown_cmd"])
        }
    }
}

if CommandLine.arguments.contains("--self-test") {
    runSelfTest()
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let coordinator = AgentCoordinator()
    app.delegate = coordinator
    app.run()
}
