import AppKit
import ApplicationServices
import CoreGraphics

final class InputEngine: @unchecked Sendable {
    private let source: CGEventSource?
    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var cachedAxElements: [Int: AXUIElement] = [:]
    private let axLock = NSLock()

    // Takeover & global hotkey state
    var agentActive: Bool = false
    var hotkeyMode: String = "ctrl+space" // ctrl+space | opt+space | cmd+shift+space
    private var lastPhysicalPoint: CGPoint?
    private var accumulatedPhysicalDist: CGFloat = 0
    private var lastEscapeTime: TimeInterval = 0

    var onGlobalHotkey: (() -> Void)?
    var onHumanTakeover: ((String) -> Void)?
    var onCursorMoved: ((Double, Double, String) -> Void)?

    init() {
        let src = CGEventSource(stateID: .hidSystemState)
        src?.userData = SYNTHETIC_MAGIC_TAG
        self.source = src
    }

    static func isSyntheticEvent(_ userData: Int64) -> Bool {
        return userData == SYNTHETIC_MAGIC_TAG
    }

    func startEventTap() -> Bool {
        guard eventTap == nil, AXIsProcessTrusted() else { return eventTap != nil }
        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.keyDown.rawValue)

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: { _, type, event, userInfo in
                guard let userInfo else { return Unmanaged.passUnretained(event) }
                let engine = Unmanaged<InputEngine>.fromOpaque(userInfo).takeUnretainedValue()
                return engine.handleTapEvent(type: type, event: event)
            },
            userInfo: refcon
        ) else { return false }

        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.eventTap = tap
        self.runLoopSource = src
        return true
    }

    func stopEventTap() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
            if let src = runLoopSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), src, .commonModes)
            }
        }
        eventTap = nil
        runLoopSource = nil
    }

    private func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }

        let tag = event.getIntegerValueField(.eventSourceUserData)
        if InputEngine.isSyntheticEvent(tag) {
            return Unmanaged.passUnretained(event)
        }

        if type == .keyDown {
            let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
            let flags = event.flags
            // Global hotkey (default Ctrl+Space: keyCode 49)
            if keyCode == 49 {
                let matchesCtrlSpace = hotkeyMode == "ctrl+space" && flags.contains(.maskControl) && !flags.contains(.maskCommand) && !flags.contains(.maskAlternate)
                let matchesOptSpace = hotkeyMode == "opt+space" && flags.contains(.maskAlternate) && !flags.contains(.maskCommand) && !flags.contains(.maskControl)
                let matchesCmdShiftSpace = hotkeyMode == "cmd+shift+space" && flags.contains(.maskCommand) && flags.contains(.maskShift)
                if matchesCtrlSpace || matchesOptSpace || matchesCmdShiftSpace {
                    DispatchQueue.main.async { [weak self] in self?.onGlobalHotkey?() }
                    return nil // consume hotkey
                }
            }
            // Double-Escape emergency stop (keyCode 53) — consumes Esc while agent is active so drafts aren't erased!
            if keyCode == 53 && agentActive {
                let now = ProcessInfo.processInfo.systemUptime
                if (now - lastEscapeTime) <= 0.50 {
                    lastEscapeTime = 0
                    agentActive = false
                    DispatchQueue.main.async { [weak self] in self?.onHumanTakeover?("double_escape") }
                    return nil
                }
                lastEscapeTime = now
            }
            return Unmanaged.passUnretained(event)
        }

        if agentActive {
            if type == .leftMouseDown || type == .rightMouseDown {
                agentActive = false
                accumulatedPhysicalDist = 0
                lastPhysicalPoint = nil
                DispatchQueue.main.async { [weak self] in self?.onHumanTakeover?("human_click") }
            } else if type == .mouseMoved {
                let loc = event.location
                if let prev = lastPhysicalPoint {
                    accumulatedPhysicalDist += hypot(loc.x - prev.x, loc.y - prev.y)
                    if accumulatedPhysicalDist > 22.0 {
                        agentActive = false
                        accumulatedPhysicalDist = 0
                        lastPhysicalPoint = nil
                        DispatchQueue.main.async { [weak self] in self?.onHumanTakeover?("human_mouse") }
                    }
                }
                lastPhysicalPoint = loc
            }
        } else {
            lastPhysicalPoint = nil
            accumulatedPhysicalDist = 0
        }

        return Unmanaged.passUnretained(event)
    }

    private func post(_ event: CGEvent?) {
        guard let event else { return }
        event.setIntegerValueField(.eventSourceUserData, value: SYNTHETIC_MAGIC_TAG)
        event.post(tap: .cghidEventTap)
    }

    private func modifierFlags(_ list: [String]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for m in list {
            switch m.lowercased() {
            case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "opt", "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: break
            }
        }
        return flags
    }

    func moveMouse(to pt: CGPoint, display: DisplayDescriptor, smooth: Bool = true, durationMs: Int = 120, badge: String = "") {
        let start = CGEvent(source: nil)?.location ?? pt
        let steps = smooth ? max(4, min(28, durationMs / 10)) : 1
        let ctrl1 = CGPoint(x: start.x + (pt.x - start.x) * 0.35, y: start.y + (pt.y - start.y) * 0.15)
        let ctrl2 = CGPoint(x: start.x + (pt.x - start.x) * 0.75, y: start.y + (pt.y - start.y) * 0.90)
        for i in 1...steps {
            let t = CGFloat(i) / CGFloat(steps)
            let u = 1.0 - t
            let cur: CGPoint
            if steps == 1 {
                cur = pt
            } else {
                let x = u*u*u*start.x + 3*u*u*t*ctrl1.x + 3*u*t*t*ctrl2.x + t*t*t*pt.x
                let y = u*u*u*start.y + 3*u*u*t*ctrl1.y + 3*u*t*t*ctrl2.y + t*t*t*pt.y
                cur = CGPoint(x: x, y: y)
            }
            post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: cur, mouseButton: .left))
            let norm = CoordinateSpace.globalCGPointToNorm(cur, display: display)
            onCursorMoved?(Double(norm.x), Double(norm.y), badge)
            if steps > 1 { usleep(useconds_t(max(4_000, (durationMs * 1000) / steps))) }
        }
    }

    func click(at pt: CGPoint, display: DisplayDescriptor, button: String = "left", count: Int = 1, modifiers: [String] = [], speedMs: Int = 120) {
        moveMouse(to: pt, display: display, smooth: speedMs > 30, durationMs: speedMs, badge: "Clicking")
        let (downType, upType, btn): (CGEventType, CGEventType, CGMouseButton) = {
            switch button.lowercased() {
            case "right": return (.rightMouseDown, .rightMouseUp, .right)
            case "middle": return (.otherMouseDown, .otherMouseUp, .center)
            default: return (.leftMouseDown, .leftMouseUp, .left)
            }
        }()
        let flags = modifierFlags(modifiers)
        for c in 1...max(1, min(3, count)) {
            let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn)
            down?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            down?.flags = flags
            post(down)
            usleep(25_000)
            let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn)
            up?.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            up?.flags = flags
            post(up)
            if c < count { usleep(55_000) }
        }
    }

    func pressAndHold(at pt: CGPoint, display: DisplayDescriptor, button: String = "left", holdMs: Int = 600, speedMs: Int = 120) {
        moveMouse(to: pt, display: display, smooth: speedMs > 30, durationMs: speedMs, badge: "Holding")
        let isRight = button.lowercased() == "right"
        let btn: CGMouseButton = isRight ? .right : .left
        post(CGEvent(mouseEventSource: source, mouseType: isRight ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: pt, mouseButton: btn))
        usleep(useconds_t(max(50, min(5000, holdMs)) * 1000))
        post(CGEvent(mouseEventSource: source, mouseType: isRight ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: pt, mouseButton: btn))
    }

    func drag(from: CGPoint, to: CGPoint, display: DisplayDescriptor, button: String = "left", durationMs: Int = 260, hoverSettleMs: Int = 180) {
        moveMouse(to: from, display: display, smooth: true, durationMs: 90, badge: "Dragging")
        let isRight = button.lowercased() == "right"
        let btn: CGMouseButton = isRight ? .right : .left
        post(CGEvent(mouseEventSource: source, mouseType: isRight ? .rightMouseDown : .leftMouseDown, mouseCursorPosition: from, mouseButton: btn))
        usleep(65_000)
        let steps = max(8, min(36, durationMs / 10))
        for i in 1...steps {
            let t = CGFloat(i) / CGFloat(steps)
            let cur = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            post(CGEvent(mouseEventSource: source, mouseType: isRight ? .rightMouseDragged : .leftMouseDragged, mouseCursorPosition: cur, mouseButton: btn))
            let norm = CoordinateSpace.globalCGPointToNorm(cur, display: display)
            onCursorMoved?(Double(norm.x), Double(norm.y), "Dragging")
            usleep(useconds_t(max(5_000, (durationMs * 1000) / steps)))
        }
        usleep(useconds_t(max(60, min(600, hoverSettleMs)) * 1000))
        post(CGEvent(mouseEventSource: source, mouseType: isRight ? .rightMouseUp : .leftMouseUp, mouseCursorPosition: to, mouseButton: btn))
    }

    func scroll(at pt: CGPoint?, display: DisplayDescriptor, dx: Int32, dy: Int32, unit: String = "pixel") {
        if let pt { moveMouse(to: pt, display: display, smooth: false, durationMs: 0, badge: "Scrolling") }
        let scrollUnit: CGScrollEventUnit = unit == "line" ? .line : .pixel
        let ev = CGEvent(scrollWheelEvent2Source: source, units: scrollUnit, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0)
        post(ev)
    }

    func pressKey(key: String, modifiers: [String] = [], holdMs: Int = 20) {
        guard let code = virtualKeyCode(for: key) else { return }
        let flags = modifierFlags(modifiers)
        let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
        down?.flags = flags
        post(down)
        usleep(useconds_t(max(15, min(3000, holdMs)) * 1000))
        let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
        up?.flags = flags
        post(up)
    }

    func typeText(_ text: String) {
        guard !text.isEmpty else { return }
        if text.count > 48 {
            // Atomic paste-restore for long strings (layout-independent & instant)
            let pb = NSPasteboard.general
            let saved = pb.string(forType: .string)
            pb.clearContents()
            pb.setString(text, forType: .string)
            pressKey(key: "v", modifiers: ["cmd"], holdMs: 25)
            usleep(90_000)
            pb.clearContents()
            if let saved { pb.setString(saved, forType: .string) }
            return
        }
        let utf16 = Array(text.utf16)
        for ch in utf16 {
            var codeUnit = ch
            let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
            down?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &codeUnit)
            post(down)
            let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
            up?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &codeUnit)
            post(up)
            usleep(12_000)
        }
    }

    func focusOrLaunchApp(_ query: String, launch: Bool) -> [String: Any] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return ["ok": false, "error": "empty_app"] }
        if PrivacyBlocklist.isBlocked(bundleId: q, appName: q) {
            return ["ok": false, "error": "privacy_blocked"]
        }
        let running = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && !$0.isTerminated }
        if let match = running.first(where: {
            ($0.bundleIdentifier?.caseInsensitiveCompare(q) == .orderedSame) ||
            ($0.localizedName?.localizedCaseInsensitiveContains(q) == true)
        }) {
            let ok = match.activate(options: [])
            return ["ok": ok, "bundleId": match.bundleIdentifier ?? "", "name": match.localizedName ?? ""]
        }
        if launch {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: q) {
                let cfg = NSWorkspace.OpenConfiguration()
                NSWorkspace.shared.openApplication(at: url, configuration: cfg, completionHandler: nil)
                return ["ok": true, "launched": q]
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-a", q]
            do {
                try proc.run()
                return ["ok": true, "launched": q]
            } catch {
                return ["ok": false, "error": "launch_failed"]
            }
        }
        return ["ok": false, "error": "app_not_running"]
    }

    private func axAttr(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
        var res: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, key as CFString, &res) == .success else { return nil }
        return res
    }

    func captureAxSnapshot(display: DisplayDescriptor, maxNodes: Int = 80, extraExclusions: [String] = []) -> [String: Any] {
        guard AXIsProcessTrusted() else {
            return ["ok": false, "accessibility": false, "nodes": []]
        }
        guard let front = NSWorkspace.shared.frontmostApplication else {
            return ["ok": true, "accessibility": true, "app": "", "bundleId": "", "nodes": []]
        }
        let bundleId = front.bundleIdentifier ?? ""
        let appName = front.localizedName ?? ""
        if PrivacyBlocklist.isBlocked(bundleId: bundleId, appName: appName, extraExclusions: extraExclusions) {
            return ["ok": true, "accessibility": true, "blocked": true, "app": appName, "bundleId": bundleId, "nodes": []]
        }

        let appEl = AXUIElementCreateApplication(front.processIdentifier)
        AXUIElementSetMessagingTimeout(appEl, 0.25)
        guard let winObj = axAttr(appEl, kAXFocusedWindowAttribute),
              CFGetTypeID(winObj) == AXUIElementGetTypeID() else {
            return ["ok": true, "accessibility": true, "app": appName, "bundleId": bundleId, "nodes": []]
        }
        let winEl = winObj as! AXUIElement
        let winTitle = (axAttr(winEl, kAXTitleAttribute) as? String) ?? ""

        let interactiveRoles: Set<String> = [
            kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole,
            kAXMenuButtonRole, kAXMenuItemRole, kAXTextFieldRole, kAXTextAreaRole,
            kAXComboBoxRole, kAXSliderRole, "AXLink", "AXTab", kAXDisclosureTriangleRole,
        ]
        var queue: [AXUIElement] = [winEl]
        var nodes: [[String: Any]] = []
        var newCache: [Int: AXUIElement] = [:]
        var visited = 0

        while !queue.isEmpty && nodes.count < maxNodes && visited < 450 {
            let el = queue.removeFirst()
            visited += 1
            guard let role = axAttr(el, kAXRoleAttribute) as? String else { continue }
            if role == "AXSecureTextField" { continue } // never inspect password fields
            if interactiveRoles.contains(role) {
                if let posVal = axAttr(el, kAXPositionAttribute), let szVal = axAttr(el, kAXSizeAttribute) {
                    var pt = CGPoint.zero
                    var sz = CGSize.zero
                    AXValueGetValue(posVal as! AXValue, .cgPoint, &pt)
                    AXValueGetValue(szVal as! AXValue, .cgSize, &sz)
                    if sz.width >= 6 && sz.height >= 6 && display.cgBounds.intersects(CGRect(origin: pt, size: sz)) {
                        let normPt = CoordinateSpace.globalCGPointToNorm(pt, display: display)
                        let nw = min(1.0, sz.width / max(1, display.cgBounds.width))
                        let nh = min(1.0, sz.height / max(1, display.cgBounds.height))
                        let title = ((axAttr(el, kAXTitleAttribute) as? String)
                            ?? (axAttr(el, kAXDescriptionAttribute) as? String)
                            ?? (axAttr(el, kAXHelpAttribute) as? String)
                            ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let somId = nodes.count + 1
                        newCache[somId] = el
                        nodes.append([
                            "id": somId,
                            "role": role,
                            "title": String(title.prefix(80)),
                            "x": Double(normPt.x),
                            "y": Double(normPt.y),
                            "w": Double(nw),
                            "h": Double(nh),
                            "cx": Double(min(1, normPt.x + nw / 2)),
                            "cy": Double(min(1, normPt.y + nh / 2)),
                        ])
                    }
                }
            }
            if let children = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                for ch in children.prefix(60) { queue.append(ch) }
            }
        }

        axLock.lock()
        cachedAxElements = newCache
        axLock.unlock()

        return [
            "ok": true,
            "accessibility": true,
            "app": appName,
            "bundleId": bundleId,
            "windowTitle": String(winTitle.prefix(120)),
            "nodes": nodes,
        ]
    }

    func pressAxNode(somId: Int) -> Bool {
        axLock.lock()
        let el = cachedAxElements[somId]
        axLock.unlock()
        guard let el else { return false }
        return AXUIElementPerformAction(el, kAXPressAction as CFString) == .success
    }

    private func virtualKeyCode(for name: String) -> CGKeyCode? {
        let map: [String: CGKeyCode] = [
            "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
            "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
            "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
            "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36,
            "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
            "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51,
            "escape": 53, "esc": 53, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96,
            "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
            "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119,
            "pageup": 116, "pagedown": 121, "forwarddelete": 117,
        ]
        return map[name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }
}
