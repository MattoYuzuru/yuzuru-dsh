import AppKit

enum OverlayLayerDepth: String, CaseIterable {
    case spotlightBackdrop = "spotlight_backdrop"
    case belowHud = "below_hud"
    case aboveContent = "above_content"
    case hudTop = "hud_top"

    var sortOrder: Int {
        switch self {
        case .spotlightBackdrop: return 0
        case .belowHud: return 1
        case .aboveContent: return 2
        case .hudTop: return 3
        }
    }
}

struct OverlayStyle: Equatable {
    var color: String = "#38BDF8"
    var strokeWidth: CGFloat = 3.0
    var opacity: CGFloat = 1.0
    var variant: String = "solid" // solid | dashed | hand_drawn
}

struct OverlayPrimitive: Equatable {
    var id: String
    var type: String // pen | highlighter | arrow | circle | box | callout | spotlight | cursor | click_ripple | som_badges | eraser
    var layerDepth: OverlayLayerDepth = .aboveContent
    var style: OverlayStyle = OverlayStyle()
    var points: [CGPoint] = []
    var anchor: CGRect?
    var text: String = ""
    var expiresAt: Date?

    init?(dict: [String: Any]) {
        guard let id = dict["id"] as? String, !id.isEmpty,
              let type = dict["type"] as? String, !type.isEmpty else { return nil }
        self.id = String(id.prefix(128))
        self.type = String(type.prefix(32))
        if let depthRaw = dict["layerDepth"] as? String, let depth = OverlayLayerDepth(rawValue: depthRaw) {
            self.layerDepth = depth
        }
        if let styleDict = dict["style"] as? [String: Any] {
            if let c = styleDict["color"] as? String, !c.isEmpty { style.color = String(c.prefix(32)) }
            if let w = styleDict["strokeWidth"] as? Double { style.strokeWidth = CGFloat(max(1, min(36, w))) }
            if let o = styleDict["opacity"] as? Double { style.opacity = CGFloat(max(0.05, min(1.0, o))) }
            if let v = styleDict["variant"] as? String { style.variant = v }
        }
        if let rawPoints = dict["points"] as? [[String: Any]] {
            self.points = rawPoints.prefix(512).compactMap { p in
                guard let x = p["x"] as? Double, let y = p["y"] as? Double,
                      x.isFinite, y.isFinite else { return nil }
                return CGPoint(x: x, y: y)
            }
        }
        if let a = dict["anchor"] as? [String: Any],
           let x = a["x"] as? Double, let y = a["y"] as? Double,
           x.isFinite, y.isFinite {
            let w = (a["w"] as? Double).flatMap { $0.isFinite ? max(0, $0) : nil } ?? 0
            let h = (a["h"] as? Double).flatMap { $0.isFinite ? max(0, $0) : nil } ?? 0
            self.anchor = CGRect(x: x, y: y, width: w, height: h)
        }
        if let text = dict["text"] as? String {
            self.text = String(text.prefix(240))
        }
        if let ttlMs = dict["ttlMs"] as? Double, ttlMs > 0 && ttlMs.isFinite {
            self.expiresAt = Date().addingTimeInterval(min(300, ttlMs / 1000.0))
        }
    }
}

private func parseOverlayColor(_ spec: String, alpha: CGFloat = 1.0) -> NSColor {
    let named: [String: (CGFloat, CGFloat, CGFloat)] = [
        "sapphire": (0.22, 0.74, 0.97),
        "sky": (0.48, 0.77, 1.0),
        "mint": (0.30, 0.92, 0.76),
        "amber": (1.0, 0.76, 0.36),
        "coral": (1.0, 0.36, 0.42),
        "pink": (1.0, 0.36, 0.42),
        "violet": (0.66, 0.55, 0.98),
        "white": (1.0, 1.0, 1.0),
        "black": (0.0, 0.0, 0.0),
    ]
    if let rgb = named[spec.lowercased()] {
        return NSColor(srgbRed: rgb.0, green: rgb.1, blue: rgb.2, alpha: alpha)
    }
    var hex = spec.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") { hex.removeFirst() }
    if hex.count == 6, let val = UInt64(hex, radix: 16) {
        let r = CGFloat((val >> 16) & 0xFF) / 255.0
        let g = CGFloat((val >> 8) & 0xFF) / 255.0
        let b = CGFloat(val & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
    }
    return NSColor(srgbRed: 0.22, green: 0.74, blue: 0.97, alpha: alpha)
}

final class OverlayCanvasView: NSView {
    var primitives: [OverlayPrimitive] = [] {
        didSet { needsDisplay = true }
    }
    var activeTool: String = "pen"
    var activeStyle = OverlayStyle()
    var activeDepth: OverlayLayerDepth = .aboveContent
    var onStrokeDrawn: ((OverlayPrimitive) -> Void)?
    private var draftPoints: [CGPoint] = []
    private var draftId: String = ""

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { false }

    private func normalizedPoint(_ event: NSEvent) -> CGPoint {
        let local = convert(event.locationInWindow, from: nil)
        let w = max(1, bounds.width)
        let h = max(1, bounds.height)
        return CGPoint(x: max(0, min(1, local.x / w)), y: max(0, min(1, local.y / h)))
    }

    override func mouseDown(with event: NSEvent) {
        draftId = UUID().uuidString
        draftPoints = [normalizedPoint(event)]
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard !draftId.isEmpty else { return }
        let pt = normalizedPoint(event)
        if let last = draftPoints.last, hypot(pt.x - last.x, pt.y - last.y) < 0.002 { return }
        if draftPoints.count < 512 { draftPoints.append(pt) }
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard !draftId.isEmpty else { return }
        let pt = normalizedPoint(event)
        if draftPoints.count < 512 { draftPoints.append(pt) }
        var prim = OverlayPrimitive(dict: ["id": draftId, "type": activeTool])!
        prim.layerDepth = activeDepth
        prim.style = activeStyle
        prim.points = draftPoints
        if ["box", "circle", "spotlight"].contains(activeTool), let first = draftPoints.first, let last = draftPoints.last {
            prim.anchor = CGRect(x: min(first.x, last.x), y: min(first.y, last.y),
                                 width: abs(last.x - first.x), height: abs(last.y - first.y))
        }
        draftPoints = []
        draftId = ""
        primitives.append(prim)
        onStrokeDrawn?(prim)
        needsDisplay = true
    }

    private func resolveRect(_ rect: CGRect) -> NSRect {
        // Coordinates may be normalized [0,1] or screen-space points (> 1).
        if rect.origin.x >= 0 && rect.origin.x <= 1 && rect.origin.y >= 0 && rect.origin.y <= 1 &&
           rect.width <= 1 && rect.height <= 1 {
            return NSRect(x: rect.origin.x * bounds.width, y: rect.origin.y * bounds.height,
                          width: max(8, rect.width * bounds.width), height: max(8, rect.height * bounds.height))
        }
        return rect
    }

    private func resolvePoint(_ pt: CGPoint) -> NSPoint {
        if pt.x >= 0 && pt.x <= 1 && pt.y >= 0 && pt.y <= 1 {
            return NSPoint(x: pt.x * bounds.width, y: pt.y * bounds.height)
        }
        return pt
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.clear.setFill()
        bounds.fill()

        var list = primitives.sorted { $0.layerDepth.sortOrder < $1.layerDepth.sortOrder }
        if !draftPoints.isEmpty {
            var draft = OverlayPrimitive(dict: ["id": draftId, "type": activeTool])!
            draft.layerDepth = activeDepth
            draft.style = activeStyle
            draft.points = draftPoints
            list.append(draft)
        }

        for prim in list {
            drawPrimitive(prim)
        }
    }

    private func drawPrimitive(_ prim: OverlayPrimitive) {
        if prim.type == "eraser" { return }
        let baseAlpha = prim.type == "highlighter" ? min(0.42, prim.style.opacity * 0.42) : prim.style.opacity
        let color = parseOverlayColor(prim.style.color, alpha: baseAlpha)
        let strokeW = prim.type == "highlighter" ? max(12, prim.style.strokeWidth * 3.5) : prim.style.strokeWidth

        if prim.type == "spotlight", let raw = prim.anchor {
            let cutout = resolveRect(raw)
            let path = NSBezierPath(rect: bounds)
            path.append(NSBezierPath(roundedRect: cutout.insetBy(dx: -6, dy: -6), xRadius: 12, yRadius: 12))
            path.windingRule = .evenOdd
            NSColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.45 * prim.style.opacity).setFill()
            path.fill()
            color.setStroke()
            let border = NSBezierPath(roundedRect: cutout.insetBy(dx: -6, dy: -6), xRadius: 12, yRadius: 12)
            border.lineWidth = max(2, strokeW)
            border.stroke()
            return
        }

        if prim.type == "box", let raw = prim.anchor {
            let rect = resolveRect(raw)
            let path = NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10)
            path.lineWidth = strokeW
            if prim.style.variant == "dashed" { path.setLineDash([8, 5], count: 2, phase: 0) }
            color.setStroke()
            path.stroke()
            color.withAlphaComponent(baseAlpha * 0.12).setFill()
            path.fill()
            return
        }

        if prim.type == "circle", let raw = prim.anchor {
            let rect = resolveRect(raw)
            let path = NSBezierPath(ovalIn: rect)
            path.lineWidth = strokeW
            if prim.style.variant == "dashed" { path.setLineDash([8, 5], count: 2, phase: 0) }
            color.setStroke()
            path.stroke()
            return
        }

        if prim.type == "click_ripple", let ptRaw = prim.points.first ?? prim.anchor?.origin {
            let pt = resolvePoint(ptRaw)
            for radius in [14.0, 26.0] as [CGFloat] {
                let ring = NSBezierPath(ovalIn: NSRect(x: pt.x - radius, y: pt.y - radius, width: radius * 2, height: radius * 2))
                ring.lineWidth = radius > 15 ? 1.5 : 2.5
                color.withAlphaComponent(radius > 15 ? baseAlpha * 0.45 : baseAlpha).setStroke()
                ring.stroke()
            }
            return
        }

        if prim.type == "callout", let raw = prim.anchor {
            let rect = resolveRect(raw)
            let bubbleWidth = min(320, max(120, CGFloat(prim.text.count) * 8.5 + 28))
            let bubbleRect = NSRect(
                x: max(12, min(bounds.width - bubbleWidth - 12, rect.minX)),
                y: max(12, rect.minY > 44 ? rect.minY - 38 : rect.maxY + 8),
                width: bubbleWidth,
                height: 30
            )
            NSColor(srgbRed: 0.08, green: 0.10, blue: 0.14, alpha: 0.92).setFill()
            let pill = NSBezierPath(roundedRect: bubbleRect, xRadius: 10, yRadius: 10)
            pill.fill()
            color.setStroke()
            pill.lineWidth = 1.5
            pill.stroke()
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: NSColor.white,
            ]
            (prim.text as NSString).draw(in: bubbleRect.insetBy(dx: 10, dy: 6), withAttributes: attrs)
            return
        }

        if prim.type == "arrow", prim.points.count >= 2 {
            let p0 = resolvePoint(prim.points[0])
            let p1 = resolvePoint(prim.points.last!)
            let line = NSBezierPath()
            line.move(to: p0)
            line.line(to: p1)
            line.lineWidth = strokeW
            line.lineCapStyle = .round
            color.setStroke()
            line.stroke()

            let angle = atan2(p1.y - p0.y, p1.x - p0.x)
            let headLen: CGFloat = max(10, strokeW * 3.5)
            let arrow = NSBezierPath()
            arrow.move(to: p1)
            arrow.line(to: NSPoint(x: p1.x - headLen * cos(angle - .pi / 6), y: p1.y - headLen * sin(angle - .pi / 6)))
            arrow.move(to: p1)
            arrow.line(to: NSPoint(x: p1.x - headLen * cos(angle + .pi / 6), y: p1.y - headLen * sin(angle + .pi / 6)))
            arrow.lineWidth = strokeW
            arrow.lineCapStyle = .round
            arrow.stroke()
            return
        }

        if prim.points.count >= 2 {
            let path = NSBezierPath()
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            path.lineWidth = strokeW
            if prim.style.variant == "dashed" { path.setLineDash([8, 5], count: 2, phase: 0) }
            let mapped = prim.points.map(resolvePoint)
            path.move(to: mapped[0])
            for pt in mapped.dropFirst() { path.line(to: pt) }
            color.setStroke()
            path.stroke()
        }
    }
}

final class OverlayPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor final class OverlayController {
    let panel = OverlayPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let view = OverlayCanvasView()
    private(set) var clickThrough = true
    private var undoStack: [[OverlayPrimitive]] = []
    private var pruneTimer: Timer?

    init() {
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 2)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.ignoresMouseEvents = true
        panel.sharingType = .none
        panel.title = "Dots DeepDive Overlay"
        panel.isExcludedFromWindowsMenu = true
        panel.contentView = view
    }

    var windowID: CGWindowID? {
        panel.windowNumber > 0 ? CGWindowID(panel.windowNumber) : nil
    }

    func configure(clickThrough: Bool? = nil, activeLayer: String? = nil, color: String? = nil, tool: String? = nil) {
        if let ct = clickThrough {
            self.clickThrough = ct
            panel.ignoresMouseEvents = ct
        }
        if let layer = activeLayer, let depth = OverlayLayerDepth(rawValue: layer) {
            view.activeDepth = depth
            panel.level = depth == .hudTop
                ? NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 4)
                : NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 2)
        }
        if let color, !color.isEmpty { view.activeStyle.color = color }
        if let tool, !tool.isEmpty { view.activeTool = tool }
    }

    func render(primitives: [OverlayPrimitive], on screen: NSScreen? = nil) {
        undoStack.append(view.primitives)
        if undoStack.count > 40 { undoStack.removeFirst() }
        view.primitives = primitives
        syncVisibility(on: screen)
    }

    func undo() {
        guard let prev = undoStack.popLast() else { return }
        view.primitives = prev
        syncVisibility()
    }

    func clear() {
        pruneTimer?.invalidate()
        pruneTimer = nil
        if !view.primitives.isEmpty {
            undoStack.append(view.primitives)
            if undoStack.count > 40 { undoStack.removeFirst() }
        }
        view.primitives = []
        panel.orderOut(nil)
    }

    func pruneExpired() {
        let now = Date()
        let before = view.primitives.count
        view.primitives.removeAll { $0.expiresAt != nil && $0.expiresAt! <= now }
        if view.primitives.count != before {
            syncVisibility()
        }
    }

    func syncVisibility(on screen: NSScreen? = nil) {
        let targetScreen = screen ?? NSScreen.main ?? NSScreen.screens.first
        guard let targetScreen else { return }
        if view.primitives.isEmpty && clickThrough {
            panel.orderOut(nil)
            return
        }
        if panel.frame != targetScreen.frame {
            panel.setFrame(targetScreen.frame, display: false)
        }
        if !panel.isVisible { panel.orderFrontRegardless() }
        if pruneTimer == nil && view.primitives.contains(where: { $0.expiresAt != nil }) {
            let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated { self?.pruneExpired() }
            }
            pruneTimer = timer
            RunLoop.main.add(timer, forMode: .common)
        } else if view.primitives.allSatisfy({ $0.expiresAt == nil }) {
            pruneTimer?.invalidate()
            pruneTimer = nil
        }
    }
}
