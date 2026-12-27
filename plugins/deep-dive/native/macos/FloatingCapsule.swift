import AppKit

final class KeyablePanel: NSPanel {
    var allowKeyFocus: Bool = false
    override var canBecomeKey: Bool { allowKeyFocus }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class FloatingCapsuleController: NSObject, NSTextFieldDelegate {
    private var panel: KeyablePanel?
    private var container: NSVisualEffectView?
    private var dragBar: NSView?
    private var statusDot: NSView?
    private var titleLabel: NSTextField?
    private var replyLabel: NSTextField?
    private var inputField: NSTextField?
    private var approvalBox: NSView?
    private var approvalLabel: NSTextField?
    private var toolbarStack: NSStackView?
    private var compactStack: NSStackView?

    private var modeBtn: NSButton?
    private var micBtn: NSButton?
    private var drawBtn: NSButton?
    private var clickThroughBtn: NSButton?
    private var colorBtn: NSButton?
    private var compactToggleBtn: NSButton?

    private var capsuleMode: String = "normal" // normal | compact
    private var execMode: String = "guide"     // guide | co_pilot | autonomous_drive
    private var micActive: Bool = false
    private var drawActive: Bool = false
    private var clickThrough: Bool = true
    private var accentColor: String = "#38BDF8"
    private var textColor: String = "#F8FAFC"
    private var bgTint: String = "#0F172A"
    private var statusText: String = "DeepDive · Ready"
    private var replyText: String = ""
    private var pendingApprovalId: String?
    private var pendingApprovalText: String = ""
    private var customOrigin: CGPoint?

    private let palette: [String] = ["#38BDF8", "#EF4444", "#10B981", "#F59E0B", "#A855F7", "#EC4899", "#06B6D4", "#F8FAFC"]
    private var colorIndex: Int = 0

    var onCommand: ((String) -> Void)?
    var onModeChanged: ((String) -> Void)?
    var onMicToggled: ((Bool) -> Void)?
    var onDrawToggled: ((Bool, String) -> Void)?
    var onClickThroughToggled: ((Bool) -> Void)?
    var onClearOverlay: (() -> Void)?
    var onStop: (() -> Void)?
    var onApprovalDecision: ((String, String) -> Void)?
    var onMoved: ((CGPoint, UInt32) -> Void)?

    func show(on display: DisplayDescriptor? = nil) {
        if panel == nil {
            buildPanel(display: display ?? CoordinateSpace.currentDisplays().first)
        }
        panel?.orderFrontRegardless()
        relayout(display: display)
    }

    func hide() {
        panel?.orderOut(nil)
    }

    func focusInput() {
        if capsuleMode == "compact" {
            capsuleMode = "normal"
            relayout(display: nil)
        }
        panel?.allowKeyFocus = true
        panel?.orderFrontRegardless()
        panel?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if let field = inputField {
            panel?.makeFirstResponder(field)
        }
    }

    func updateState(
        status: String? = nil,
        reply: String? = nil,
        execMode: String? = nil,
        capsuleMode: String? = nil,
        micActive: Bool? = nil,
        drawActive: Bool? = nil,
        clickThrough: Bool? = nil,
        accentColor: String? = nil,
        textColor: String? = nil,
        bgTint: String? = nil,
        approvalId: String? = nil,
        approvalText: String? = nil,
        clearApproval: Bool = false
    ) {
        if let status { self.statusText = status }
        if let reply { self.replyText = reply }
        if let execMode { self.execMode = execMode }
        if let capsuleMode { self.capsuleMode = capsuleMode == "compact" ? "compact" : "normal" }
        if let micActive { self.micActive = micActive }
        if let drawActive { self.drawActive = drawActive }
        if let clickThrough { self.clickThrough = clickThrough }
        if let accentColor { self.accentColor = accentColor }
        if let textColor { self.textColor = textColor }
        if let bgTint { self.bgTint = bgTint }
        if clearApproval {
            self.pendingApprovalId = nil
            self.pendingApprovalText = ""
        } else if let approvalId {
            self.pendingApprovalId = approvalId
            self.pendingApprovalText = approvalText ?? "Confirm action?"
        }
        applyVisualState()
        relayout(display: nil)
    }

    func updateAudioLevel(_ level: Double) {
        guard let dot = statusDot else { return }
        let clamped = max(0.0, min(1.0, level))
        dot.layer?.backgroundColor = micActive
            ? parseHexColor("#10B981", alpha: CGFloat(0.45 + 0.55 * clamped)).cgColor
            : parseHexColor(accentColor, alpha: 0.95).cgColor
    }

    private func buildPanel(display: DisplayDescriptor?) {
        let visible = display?.visibleFrame ?? NSScreen.main?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1280, height: 800)
        let size = targetSize()
        let initialOrigin = CGPoint(x: visible.midX - size.width / 2, y: visible.maxY - size.height - 16)
        let frame = CoordinateSpace.clampCapsuleFrame(initialOrigin, size: size, visibleFrame: visible)

        let p = KeyablePanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isMovableByWindowBackground = true
        p.level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 1)
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.sharingType = .none

        let vfx = NSVisualEffectView(frame: NSRect(origin: .zero, size: frame.size))
        vfx.material = .hudWindow
        vfx.blendingMode = .behindWindow
        vfx.state = .active
        vfx.wantsLayer = true
        vfx.layer?.cornerRadius = 16
        vfx.layer?.masksToBounds = true
        vfx.layer?.borderWidth = 1.2
        vfx.layer?.borderColor = parseHexColor(accentColor, alpha: 0.6).cgColor
        vfx.autoresizingMask = [.width, .height]

        let dot = NSView(frame: CGRect(x: 14, y: 0, width: 10, height: 10))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 5
        dot.layer?.backgroundColor = parseHexColor(accentColor).cgColor
        vfx.addSubview(dot)

        let title = NSTextField(labelWithString: statusText)
        title.font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
        title.textColor = parseHexColor(textColor)
        title.lineBreakMode = .byTruncatingTail
        vfx.addSubview(title)

        let field = NSTextField(frame: .zero)
        field.placeholderString = "Ask DeepDive to guide, draw, or act… (Enter)"
        field.font = NSFont.systemFont(ofSize: 13)
        field.isBezeled = true
        field.bezelStyle = .roundedBezel
        field.delegate = self
        vfx.addSubview(field)

        let reply = NSTextField(wrappingLabelWithString: "")
        reply.font = NSFont.systemFont(ofSize: 11.5)
        reply.textColor = parseHexColor(textColor, alpha: 0.9)
        reply.maximumNumberOfLines = 2
        vfx.addSubview(reply)

        let modeB = makeButton("Guide", action: #selector(handleCycleMode))
        let micB = makeButton("Mic", action: #selector(handleToggleMic))
        let drawB = makeButton("Draw", action: #selector(handleToggleDraw))
        let colorB = makeButton("Color", action: #selector(handleCycleColor))
        let ctB = makeButton("Click-Through", action: #selector(handleToggleClickThrough))
        let clearB = makeButton("Clear", action: #selector(handleClear))
        let compactB = makeButton("—", action: #selector(handleToggleCompact))
        let stopB = makeButton("Stop", action: #selector(handleStop))
        stopB.contentTintColor = .systemRed

        let bar = NSStackView(views: [modeB, micB, drawB, colorB, ctB, clearB, compactB, stopB])
        bar.orientation = .horizontal
        bar.spacing = 6
        bar.alignment = .centerY
        vfx.addSubview(bar)

        let cExpand = makeButton("+", action: #selector(handleToggleCompact))
        let cDraw = makeButton("Draw", action: #selector(handleToggleDraw))
        let cStop = makeButton("Stop", action: #selector(handleStop))
        cStop.contentTintColor = .systemRed
        let cBar = NSStackView(views: [cDraw, cExpand, cStop])
        cBar.orientation = .horizontal
        cBar.spacing = 4
        vfx.addSubview(cBar)

        let appBox = NSView(frame: .zero)
        appBox.wantsLayer = true
        appBox.layer?.cornerRadius = 8
        appBox.layer?.backgroundColor = NSColor.systemOrange.withAlphaComponent(0.18).cgColor
        let appLbl = NSTextField(labelWithString: "")
        appLbl.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        appLbl.textColor = .white
        appLbl.lineBreakMode = .byTruncatingTail
        let okB = makeButton("Approve", action: #selector(handleApprove))
        okB.contentTintColor = .systemGreen
        let rejB = makeButton("Reject", action: #selector(handleReject))
        rejB.contentTintColor = .systemRed
        appBox.addSubview(appLbl)
        appBox.addSubview(okB)
        appBox.addSubview(rejB)
        vfx.addSubview(appBox)

        p.contentView = vfx
        self.panel = p
        self.container = vfx
        self.statusDot = dot
        self.titleLabel = title
        self.inputField = field
        self.replyLabel = reply
        self.toolbarStack = bar
        self.compactStack = cBar
        self.modeBtn = modeB
        self.micBtn = micB
        self.drawBtn = drawB
        self.colorBtn = colorB
        self.clickThroughBtn = ctB
        self.compactToggleBtn = compactB
        self.approvalBox = appBox
        self.approvalLabel = appLbl

        NotificationCenter.default.addObserver(self, selector: #selector(windowDidMove), name: NSWindow.didMoveNotification, object: p)
        applyVisualState()
        relayout(display: display)
    }

    private func makeButton(_ title: String, action: Selector) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.bezelStyle = .recessed
        btn.controlSize = .small
        btn.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        return btn
    }

    private func targetSize() -> CGSize {
        if capsuleMode == "compact" {
            return CGSize(width: 280, height: 42)
        }
        var h: CGFloat = 104
        if !replyText.isEmpty { h += 32 }
        if pendingApprovalId != nil { h += 40 }
        return CGSize(width: 500, height: h)
    }

    private func applyVisualState() {
        titleLabel?.stringValue = statusText
        titleLabel?.textColor = parseHexColor(textColor)
        replyLabel?.stringValue = replyText
        replyLabel?.textColor = parseHexColor(textColor, alpha: 0.92)
        container?.layer?.borderColor = parseHexColor(accentColor, alpha: 0.72).cgColor
        container?.layer?.backgroundColor = parseHexColor(bgTint, alpha: 0.55).cgColor
        statusDot?.layer?.backgroundColor = parseHexColor(micActive ? "#10B981" : accentColor).cgColor

        let modeTitle: String
        switch execMode {
        case "co_pilot": modeTitle = "Co-Pilot"
        case "autonomous_drive": modeTitle = "Drive"
        default: modeTitle = "Guide"
        }
        modeBtn?.title = modeTitle
        micBtn?.title = micActive ? "Mic On" : "Mic"
        drawBtn?.title = drawActive ? "Draw On" : "Draw"
        clickThroughBtn?.title = clickThrough ? "Pass-Thru" : "Canvas"
        approvalLabel?.stringValue = pendingApprovalText
    }

    private func relayout(display: DisplayDescriptor?) {
        guard let p = panel else { return }
        let displays = CoordinateSpace.currentDisplays()
        let activeScreen = display ?? displays.first(where: { $0.appKitFrame.intersects(p.frame) }) ?? displays.first
        let visible = activeScreen?.visibleFrame ?? CGRect(x: 0, y: 0, width: 1280, height: 800)
        let sz = targetSize()
        let currentTop = p.frame.maxY
        let rawOrigin = customOrigin ?? CGPoint(x: p.frame.origin.x, y: currentTop - sz.height)
        let clamped = CoordinateSpace.clampCapsuleFrame(rawOrigin, size: sz, visibleFrame: visible)
        p.setFrame(clamped, display: true)

        let w = clamped.width
        let h = clamped.height
        let compact = capsuleMode == "compact"

        statusDot?.frame = CGRect(x: 12, y: h - 25, width: 10, height: 10)
        titleLabel?.frame = CGRect(x: 28, y: h - 30, width: compact ? w - 160 : w - 42, height: 20)

        compactStack?.isHidden = !compact
        toolbarStack?.isHidden = compact
        inputField?.isHidden = compact
        replyLabel?.isHidden = compact || replyText.isEmpty
        approvalBox?.isHidden = compact || pendingApprovalId == nil

        if compact {
            compactStack?.frame = CGRect(x: w - 132, y: 8, width: 122, height: 26)
        } else {
            var y = h - 32
            y -= 32
            inputField?.frame = CGRect(x: 12, y: y, width: w - 24, height: 26)
            y -= 30
            toolbarStack?.frame = CGRect(x: 12, y: y, width: w - 24, height: 24)
            if !replyText.isEmpty {
                y -= 32
                replyLabel?.frame = CGRect(x: 14, y: y, width: w - 28, height: 28)
            }
            if pendingApprovalId != nil, let appBox = approvalBox {
                y -= 38
                appBox.frame = CGRect(x: 12, y: y, width: w - 24, height: 34)
                approvalLabel?.frame = CGRect(x: 8, y: 8, width: w - 180, height: 18)
                let subviews = appBox.subviews
                if subviews.count >= 3 {
                    subviews[1].frame = CGRect(x: w - 166, y: 5, width: 72, height: 24)
                    subviews[2].frame = CGRect(x: w - 90, y: 5, width: 60, height: 24)
                }
            }
        }
    }

    @objc private func windowDidMove() {
        guard let p = panel else { return }
        customOrigin = p.frame.origin
        let displays = CoordinateSpace.currentDisplays()
        let disp = displays.first(where: { $0.appKitFrame.contains(CGPoint(x: p.frame.midX, y: p.frame.midY)) }) ?? displays.first
        onMoved?(p.frame.origin, disp?.displayId ?? 0)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let text = (inputField?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                inputField?.stringValue = ""
                panel?.allowKeyFocus = false
                panel?.resignKey()
                onCommand?(text)
            }
            return true
        }
        return false
    }

    @objc private func handleCycleMode() {
        let next: String
        switch execMode {
        case "guide": next = "co_pilot"
        case "co_pilot": next = "autonomous_drive"
        default: next = "guide"
        }
        execMode = next
        applyVisualState()
        onModeChanged?(next)
    }

    @objc private func handleToggleMic() {
        micActive.toggle()
        applyVisualState()
        onMicToggled?(micActive)
    }

    @objc private func handleToggleDraw() {
        drawActive.toggle()
        if drawActive { clickThrough = false }
        applyVisualState()
        onDrawToggled?(drawActive, accentColor)
    }

    @objc private func handleCycleColor() {
        colorIndex = (colorIndex + 1) % palette.count
        accentColor = palette[colorIndex]
        applyVisualState()
        onDrawToggled?(drawActive, accentColor)
    }

    @objc private func handleToggleClickThrough() {
        clickThrough.toggle()
        if clickThrough { drawActive = false }
        applyVisualState()
        onClickThroughToggled?(clickThrough)
    }

    @objc private func handleClear() { onClearOverlay?() }
    @objc private func handleStop() { onStop?() }

    @objc private func handleToggleCompact() {
        capsuleMode = capsuleMode == "compact" ? "normal" : "compact"
        relayout(display: nil)
    }

    @objc private func handleApprove() {
        if let id = pendingApprovalId { onApprovalDecision?(id, "approve") }
    }

    @objc private func handleReject() {
        if let id = pendingApprovalId { onApprovalDecision?(id, "reject") }
    }
}
