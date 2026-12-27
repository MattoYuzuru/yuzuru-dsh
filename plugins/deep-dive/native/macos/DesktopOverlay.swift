import AppKit

final class DesktopOverlayView: NSView {
    var primitives: [OverlayPrimitive] = []
    var clickThrough: Bool = true
    var drawTool: String = "pen"
    var drawColor: String = "#38BDF8"
    var drawLayer: OverlayLayerDepth = .aboveContent
    var drawStrokeWidth: CGFloat = 3.5
    var onStrokeDrawn: ((OverlayPrimitive) -> Void)?

    private var activeStroke: OverlayPrimitive?
    private var dragStartNorm: CGPoint?
    private var pulsePhase: CGFloat = 0

    override var isFlipped: Bool { false }

    func tickAnimation() {
        pulsePhase += 0.14
        if pulsePhase > .pi * 2 { pulsePhase -= .pi * 2 }
        let now = Date()
        let before = primitives.count
        primitives.removeAll { p in
            if let exp = p.expiresAt { return exp <= now }
            return false
        }
        if before != primitives.count || primitives.contains(where: { $0.style.pulse || $0.type == "click_ripple" || $0.type == "cursor" || $0.type == "arrow" }) {
            needsDisplay = true
        }
    }

    private func toNorm(_ pt: NSPoint) -> CGPoint {
        guard bounds.width > 0, bounds.height > 0 else { return .zero }
        let nx = max(0, min(1, pt.x / bounds.width))
        let ny = max(0, min(1, 1.0 - (pt.y / bounds.height)))
        return CGPoint(x: nx, y: ny)
    }

    override func mouseDown(with event: NSEvent) {
        guard !clickThrough else { return }
        let pt = toNorm(convert(event.locationInWindow, from: nil))
        dragStartNorm = pt
        let id = "user_\(Int(Date().timeIntervalSince1970 * 1000))"
        var dict: [String: Any] = [
            "id": id,
            "type": drawTool,
            "layerDepth": drawLayer.rawValue,
            "style": [
                "color": drawColor,
                "strokeWidth": Double(drawStrokeWidth),
                "opacity": drawTool == "highlighter" ? 0.36 : 0.95,
                "variant": "solid",
            ],
        ]
        if drawTool == "pen" || drawTool == "highlighter" || drawTool == "arrow" {
            dict["points"] = [["x": Double(pt.x), "y": Double(pt.y)]]
        } else {
            dict["anchor"] = ["x": Double(pt.x), "y": Double(pt.y), "w": 0.0, "h": 0.0]
        }
        activeStroke = OverlayPrimitive(dict: dict)
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard !clickThrough, var stroke = activeStroke, let start = dragStartNorm else { return }
        let pt = toNorm(convert(event.locationInWindow, from: nil))
        if stroke.type == "pen" || stroke.type == "highlighter" {
            if stroke.points.count < 512 { stroke.points.append(pt) }
        } else if stroke.type == "arrow" {
            stroke.points = [start, pt]
        } else {
            let x = min(start.x, pt.x)
            let y = min(start.y, pt.y)
            stroke.anchor = CGRect(x: x, y: y, width: abs(pt.x - start.x), height: abs(pt.y - start.y))
        }
        activeStroke = stroke
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard !clickThrough, let finished = activeStroke else { return }
        activeStroke = nil
        dragStartNorm = nil
        primitives.append(finished)
        needsDisplay = true
        onStrokeDrawn?(finished)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        var all = primitives
        if let activeStroke { all.append(activeStroke) }
        let sorted = all.sorted { $0.layerDepth.sortOrder < $1.layerDepth.sortOrder }
        var usedCalloutRects: [CGRect] = []
        for prim in sorted {
            drawPrimitive(prim, in: ctx, usedCalloutRects: &usedCalloutRects)
        }
    }

    private func drawPrimitive(_ p: OverlayPrimitive, in ctx: CGContext, usedCalloutRects: inout [CGRect]) {
        ctx.saveGState()
        defer { ctx.restoreGState() }

        let pulseScale = p.style.pulse ? (1.0 + 0.05 * sin(pulsePhase)) : 1.0
        let strokeColor = parseHexColor(p.style.color, alpha: p.style.opacity)
        let lineWidth = p.style.strokeWidth * pulseScale

        if p.style.glow {
            ctx.setShadow(offset: .zero, blur: 10, color: parseHexColor(p.style.color, alpha: 0.75).cgColor)
        }
        if p.style.variant == "dashed" {
            ctx.setLineDash(phase: pulsePhase * 8, lengths: [8, 5])
        }

        switch p.type {
        case "spotlight":
            if let normRect = p.anchor {
                let cutout = CoordinateSpace.normRectToLocalAppKit(normRect, size: bounds.size)
                let path = CGMutablePath()
                path.addRect(bounds)
                path.addRoundedRect(in: cutout, cornerWidth: 12, cornerHeight: 12)
                ctx.setFillColor(NSColor.black.withAlphaComponent(0.46).cgColor)
                ctx.addPath(path)
                ctx.fillPath(using: .evenOdd)
                ctx.setStrokeColor(strokeColor.cgColor)
                ctx.setLineWidth(max(2, lineWidth))
                ctx.addPath(CGPath(roundedRect: cutout, cornerWidth: 12, cornerHeight: 12, transform: nil))
                ctx.strokePath()
            }

        case "pen", "highlighter":
            guard p.points.count >= 2 else { return }
            let path = CGMutablePath()
            for (idx, pt) in p.points.enumerated() {
                let local = CoordinateSpace.normToLocalAppKit(nx: Double(pt.x), ny: Double(pt.y), size: bounds.size)
                if idx == 0 { path.move(to: local) } else { path.addLine(to: local) }
            }
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(p.type == "highlighter" ? max(12, lineWidth * 3.2) : lineWidth)
            ctx.setLineCap(.round)
            ctx.setLineJoin(.round)
            ctx.addPath(path)
            ctx.strokePath()

        case "box", "highlight":
            guard let normRect = p.anchor else { return }
            let rect = CoordinateSpace.normRectToLocalAppKit(normRect, size: bounds.size)
            let path = CGPath(roundedRect: rect, cornerWidth: 8, cornerHeight: 8, transform: nil)
            ctx.setFillColor(parseHexColor(p.style.color, alpha: 0.12).cgColor)
            ctx.addPath(path)
            ctx.fillPath()
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(lineWidth)
            ctx.addPath(path)
            ctx.strokePath()

        case "circle", "ellipse":
            guard let normRect = p.anchor else { return }
            let rect = CoordinateSpace.normRectToLocalAppKit(normRect, size: bounds.size)
            let padded = rect.insetBy(dx: -4, dy: -4)
            ctx.setFillColor(parseHexColor(p.style.color, alpha: 0.08).cgColor)
            ctx.fillEllipse(in: padded)
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(lineWidth)
            ctx.strokeEllipse(in: padded)

        case "arrow":
            let pts: [CGPoint]
            if p.points.count >= 2 {
                pts = p.points.map { CoordinateSpace.normToLocalAppKit(nx: Double($0.x), ny: Double($0.y), size: bounds.size) }
            } else if let a = p.anchor {
                let start = CoordinateSpace.normToLocalAppKit(nx: Double(a.origin.x), ny: Double(a.origin.y), size: bounds.size)
                let end = CoordinateSpace.normToLocalAppKit(nx: Double(a.origin.x + a.width), ny: Double(a.origin.y + a.height), size: bounds.size)
                pts = [start, end]
            } else {
                return
            }
            let from = pts.first!, to = pts.last!
            // High-contrast dark halo behind arrow
            ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.45).cgColor)
            ctx.setLineWidth(lineWidth + 3)
            ctx.setLineCap(.round)
            ctx.move(to: from); ctx.addLine(to: to); ctx.strokePath()

            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(lineWidth)
            ctx.move(to: from); ctx.addLine(to: to); ctx.strokePath()

            let angle = atan2(to.y - from.y, to.x - from.x)
            let head: CGFloat = max(12, lineWidth * 3.8)
            let p1 = CGPoint(x: to.x - head * cos(angle - .pi / 6), y: to.y - head * sin(angle - .pi / 6))
            let p2 = CGPoint(x: to.x - head * cos(angle + .pi / 6), y: to.y - head * sin(angle + .pi / 6))
            ctx.setLineDash(phase: 0, lengths: [])
            ctx.move(to: p1); ctx.addLine(to: to); ctx.addLine(to: p2); ctx.strokePath()

        case "callout":
            guard let normRect = p.anchor, !p.text.isEmpty else { return }
            let target = CoordinateSpace.normRectToLocalAppKit(normRect, size: bounds.size)
            let font = NSFont.systemFont(ofSize: p.style.fontSize, weight: .semibold)
            let attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: parseHexColor(p.style.fg, alpha: 1.0),
            ]
            let attrStr = NSAttributedString(string: p.text, attributes: attrs)
            let textSize = attrStr.boundingRect(with: CGSize(width: 320, height: 140), options: [.usesLineFragmentOrigin, .usesFontLeading]).size
            let boxW = ceil(textSize.width) + 22
            let boxH = ceil(textSize.height) + 14
            var boxRect = CGRect(x: target.minX, y: target.maxY + 10, width: boxW, height: boxH)
            if boxRect.maxY > bounds.maxY - 12 {
                boxRect.origin.y = max(12, target.minY - boxH - 10)
            }
            if boxRect.maxX > bounds.maxX - 12 {
                boxRect.origin.x = max(12, bounds.maxX - boxW - 12)
            }
            // Collision avoidance against other callouts
            for existing in usedCalloutRects {
                if boxRect.intersects(existing) {
                    boxRect.origin.y = max(12, existing.minY - boxH - 8)
                }
            }
            usedCalloutRects.append(boxRect)

            let path = CGPath(roundedRect: boxRect, cornerWidth: 10, cornerHeight: 10, transform: nil)
            ctx.setFillColor(parseHexColor(p.style.bg, alpha: 0.92).cgColor)
            ctx.addPath(path); ctx.fillPath()
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(1.8)
            ctx.addPath(path); ctx.strokePath()
            attrStr.draw(in: boxRect.insetBy(dx: 11, dy: 7))

        case "click_ripple":
            guard let normRect = p.anchor else { return }
            let center = CoordinateSpace.normToLocalAppKit(nx: Double(normRect.origin.x), ny: Double(normRect.origin.y), size: bounds.size)
            let r1: CGFloat = 12 + 12 * abs(sin(pulsePhase))
            let r2: CGFloat = 22 + 16 * abs(cos(pulsePhase))
            ctx.setStrokeColor(strokeColor.cgColor)
            ctx.setLineWidth(2.6)
            ctx.strokeEllipse(in: CGRect(x: center.x - r1, y: center.y - r1, width: r1 * 2, height: r1 * 2))
            ctx.setStrokeColor(parseHexColor(p.style.color, alpha: 0.45).cgColor)
            ctx.setLineWidth(1.6)
            ctx.strokeEllipse(in: CGRect(x: center.x - r2, y: center.y - r2, width: r2 * 2, height: r2 * 2))

        case "cursor":
            guard let normRect = p.anchor else { return }
            let pt = CoordinateSpace.normToLocalAppKit(nx: Double(normRect.origin.x), ny: Double(normRect.origin.y), size: bounds.size)
            let cursorPath = CGMutablePath()
            cursorPath.move(to: pt)
            cursorPath.addLine(to: CGPoint(x: pt.x + 15, y: pt.y - 10))
            cursorPath.addLine(to: CGPoint(x: pt.x + 8, y: pt.y - 12))
            cursorPath.addLine(to: CGPoint(x: pt.x + 4, y: pt.y - 20))
            cursorPath.closeSubpath()
            ctx.setFillColor(strokeColor.cgColor)
            ctx.addPath(cursorPath); ctx.fillPath()
            ctx.setStrokeColor(NSColor.white.cgColor)
            ctx.setLineWidth(1.5)
            ctx.addPath(cursorPath); ctx.strokePath()
            if !p.badge.isEmpty {
                let font = NSFont.systemFont(ofSize: 11, weight: .bold)
                let attr = NSAttributedString(string: p.badge, attributes: [.font: font, .foregroundColor: NSColor.white])
                let sz = attr.size()
                let pill = CGRect(x: pt.x + 14, y: pt.y - 24, width: sz.width + 12, height: sz.height + 6)
                let pp = CGPath(roundedRect: pill, cornerWidth: 6, cornerHeight: 6, transform: nil)
                ctx.setFillColor(parseHexColor(p.style.color, alpha: 0.92).cgColor)
                ctx.addPath(pp); ctx.fillPath()
                attr.draw(at: CGPoint(x: pill.minX + 6, y: pill.minY + 3))
            }

        case "som_badges":
            let font = NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .bold)
            for item in p.badges {
                let rect = CoordinateSpace.normRectToLocalAppKit(item.rect, size: bounds.size)
                let label = NSAttributedString(string: "\(item.id)", attributes: [.font: font, .foregroundColor: NSColor.white])
                let sz = label.size()
                let tag = CGRect(x: max(4, rect.minX - 2), y: min(bounds.height - sz.height - 6, rect.maxY - sz.height - 2), width: max(18, sz.width + 8), height: sz.height + 4)
                let tp = CGPath(roundedRect: tag, cornerWidth: 5, cornerHeight: 5, transform: nil)
                ctx.setFillColor(parseHexColor(p.style.color, alpha: 0.90).cgColor)
                ctx.addPath(tp); ctx.fillPath()
                ctx.setStrokeColor(NSColor.black.withAlphaComponent(0.55).cgColor)
                ctx.setLineWidth(1)
                ctx.addPath(tp); ctx.strokePath()
                label.draw(at: CGPoint(x: tag.minX + (tag.width - sz.width) / 2, y: tag.minY + 2))
            }

        default:
            break
        }
    }
}

@MainActor
final class DesktopOverlayManager {
    private var panels: [UInt32: NSPanel] = [:]
    private var views: [UInt32: DesktopOverlayView] = [:]
    private var allPrimitives: [OverlayPrimitive] = []
    private var clickThrough: Bool = true
    private var animTimer: Timer?
    var onStrokeDrawn: ((OverlayPrimitive, UInt32) -> Void)?

    func start() {
        syncScreens()
        if animTimer == nil {
            let t = Timer(timeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.tick() }
            }
            RunLoop.main.add(t, forMode: .common)
            animTimer = t
        }
    }

    func stop() {
        animTimer?.invalidate()
        animTimer = nil
        for (_, p) in panels { p.orderOut(nil) }
        panels.removeAll()
        views.removeAll()
        allPrimitives.removeAll()
    }

    func syncScreens() {
        let displays = CoordinateSpace.currentDisplays()
        let activeIds = Set(displays.map(\.displayId))
        for (id, panel) in panels where !activeIds.contains(id) {
            panel.orderOut(nil)
            panels.removeValue(forKey: id)
            views.removeValue(forKey: id)
        }
        for disp in displays {
            if let existing = panels[disp.displayId] {
                existing.setFrame(disp.appKitFrame, display: true)
            } else {
                let panel = NSPanel(
                    contentRect: disp.appKitFrame,
                    styleMask: [.borderless, .nonactivatingPanel],
                    backing: .buffered,
                    defer: false
                )
                panel.isOpaque = false
                panel.backgroundColor = .clear
                panel.hasShadow = false
                panel.level = .screenSaver
                panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
                panel.ignoresMouseEvents = clickThrough
                panel.sharingType = .none
                let view = DesktopOverlayView(frame: NSRect(origin: .zero, size: disp.appKitFrame.size))
                view.autoresizingMask = [.width, .height]
                view.clickThrough = clickThrough
                let did = disp.displayId
                view.onStrokeDrawn = { [weak self] prim in
                    var copy = prim
                    copy.displayId = did
                    self?.allPrimitives.append(copy)
                    self?.onStrokeDrawn?(copy, did)
                }
                panel.contentView = view
                panel.orderFrontRegardless()
                panels[disp.displayId] = panel
                views[disp.displayId] = view
            }
        }
        distributePrimitives()
    }

    func setClickThrough(_ value: Bool) {
        clickThrough = value
        for (_, p) in panels { p.ignoresMouseEvents = value }
        for (_, v) in views { v.clickThrough = value }
    }

    func configureBrush(tool: String?, color: String?, layer: OverlayLayerDepth?, strokeWidth: CGFloat?) {
        for (_, v) in views {
            if let tool { v.drawTool = tool }
            if let color { v.drawColor = color }
            if let layer { v.drawLayer = layer }
            if let strokeWidth { v.drawStrokeWidth = strokeWidth }
        }
    }

    func applyOperations(_ ops: [[String: Any]], defaultDisplayId: UInt32?) {
        for op in ops {
            let action = (op["op"] as? String) ?? "upsert"
            if action == "clear" {
                allPrimitives.removeAll()
                continue
            }
            if action == "erase", let id = op["id"] as? String {
                allPrimitives.removeAll { $0.id == id }
                continue
            }
            let primDict = (op["primitive"] as? [String: Any]) ?? op
            if var prim = OverlayPrimitive(dict: primDict) {
                if prim.displayId == nil { prim.displayId = defaultDisplayId }
                allPrimitives.removeAll { $0.id == prim.id }
                allPrimitives.append(prim)
            }
        }
        distributePrimitives()
    }

    func clear() {
        allPrimitives.removeAll()
        distributePrimitives()
    }

    private func distributePrimitives() {
        let primaryId = CoordinateSpace.currentDisplays().first(where: { $0.isPrimary })?.displayId
        for (did, view) in views {
            view.primitives = allPrimitives.filter { ($0.displayId ?? primaryId) == did }
            view.needsDisplay = true
        }
    }

    private func tick() {
        for (_, v) in views { v.tickAnimation() }
    }
}
