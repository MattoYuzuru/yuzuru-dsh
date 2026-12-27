import AppKit

// The top row is split around the physical camera. On an external display
// the same controls form a small floating capsule below the menu bar.
struct IslandGeometry: Equatable {
    var gap: CGFloat = 172
    var lip: CGFloat = 38
    var cutout = true
    var expanded = true

    var width: CGFloat { expanded ? max(390, gap + 228) : gap + 138 }
    var height: CGFloat { lip + (expanded ? 98 : 0) }
    var size: NSSize { NSSize(width: width, height: height) }

    init() {}
    init(_ screen: NSScreen, expanded: Bool) {
        self.expanded = expanded
        let left = screen.auxiliaryTopLeftArea, right = screen.auxiliaryTopRightArea
        cutout = screen.safeAreaInsets.top > 0 && left != nil && right != nil
        gap = cutout ? max(0, right!.minX - left!.maxX) : 0
        lip = max(37, ceil(screen.safeAreaInsets.top) + 4)
    }
    func frame(on screen: NSScreen) -> NSRect {
        let center = cutout ? (screen.auxiliaryTopLeftArea!.maxX + screen.auxiliaryTopRightArea!.minX) / 2 : screen.visibleFrame.midX
        let top = cutout ? screen.frame.maxY : screen.visibleFrame.maxY - 5
        return NSRect(x: round(center - width / 2), y: top - height, width: width, height: height)
    }
}

struct IslandState: Equatable {
    var language = "ru"
    var style = "whale"
    var palette = "sapphire"
    var phase = "idle"
    var source = ""
    var manual = true
    var count = 0
    var seconds = 0
    var message = ""
    var demo = false
    var mode = "local"
    var busy: Bool { ["recording", "paused", "picking"].contains(phase) }
    var live: Bool { phase == "recording" }
    func t(_ en: String, _ ru: String) -> String { language == "ru" ? ru : en }
    var accent: NSColor {
        switch phase {
        case "recording": return demo ? sky : pink
        case "paused", "blocked", "failed": return amber
        case "review": return mint
        default: return sky
        }
    }
    var title: String {
        if demo && live { return t("Demo", "Пример") }
        switch phase {
        case "picking": return t("Choose a source", "Выберите источник")
        case "recording": return source == "call" ? t("Call · one window", "Звонок · окно") :
            source == "video" ? t("Video analysis", "Разбор видео") :
            source == "snapshot" ? t("One frame", "Один кадр") :
            manual ? t("Step by step", "По шагам") : t("Recording", "Идёт запись")
        case "paused": return t("Paused", "На паузе")
        case "review": return t("Review in Dots", "Проверка в Dots")
        case "blocked": return t("Private window", "Закрытые данные")
        case "failed": return t("Capture stopped", "Запись остановлена")
        default: return "DeepDive"
        }
    }
    var detail: String {
        if !message.isEmpty { return message }
        switch phase {
        case "picking": return t("Only the selected source is used", "Только выбранные окна или видео")
        case "recording", "paused":
            if source == "call" {
                let scope = mode == "cloud" ? t("Cloud · controls", "Облако · кнопки") :
                    mode == "local" ? t("Mac · text", "Mac · текст") : t("Mac · controls", "Mac · кнопки")
                return scope + "  ·  " + String(count) + "/60"
            }
            let caption = source == "video" ? t("Video", "Видео") :
                source == "snapshot" ? t("Window", "Окно") : manual ? t("Mark each step", "Отмечайте шаги") : t("Window changes", "Изменения окна")
            let scope = mode == "cloud" ? t("Frames on Mac", "Кадры на Mac") :
                mode == "hybrid" ? t("Text only", "Только текст") : caption
            return scope + "  ·  " + t("Steps", "Шагов") + "  \(count)"
        case "review": return t("Open DeepDive in Dots settings", "Настройки → DeepDive")
        case "blocked": return t("Excluded by privacy rules", "Сработал фильтр приватности")
        case "failed": return t("Check sharing access and try again", "Проверьте доступ и повторите")
        default: return t("Show me a task, one step at a time", "Покажите задачу по шагам")
        }
    }
}

private let sky = NSColor(srgbRed: 0.48, green: 0.77, blue: 1, alpha: 1)
private let mint = NSColor(srgbRed: 0.30, green: 0.92, blue: 0.76, alpha: 1)
private let amber = NSColor(srgbRed: 1, green: 0.76, blue: 0.36, alpha: 1)
private let pink = NSColor(srgbRed: 1, green: 0.36, blue: 0.42, alpha: 1)
private let muted = NSColor(srgbRed: 0.69, green: 0.73, blue: 0.79, alpha: 1)

func avatarImage(style: String, palette: String) -> NSImage? {
    guard let shape = species[style] ?? species["whale"], let colors = swatches[palette] ?? swatches["sapphire"],
          let x = Int(shape[2]) else { return nil }
    // Values come exclusively from compiled Dots constants. No SVG, URLs or
    // external resources from the webview or captured window are evaluated.
    let svg = """
    <svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 64 64">
    <defs><linearGradient id="tail" x1="0%" y1="0%" x2="70%" y2="100%"><stop stop-color="\(colors[1])"/><stop offset="1" stop-color="\(colors[2])"/></linearGradient>
    <linearGradient id="body" x1="20%" y1="0%" x2="65%" y2="100%"><stop stop-color="\(colors[0])"/><stop offset="1" stop-color="\(colors[1])"/></linearGradient></defs>
    <path d="\(shape[0])" fill="url(#tail)"/><path d="\(shape[1])" fill="url(#body)"/>
    <circle cx="\(x-6)" cy="\(shape[3])" r="3.2" fill="\(colors[3])"/><circle cx="\(x+6)" cy="\(shape[3])" r="3.2" fill="\(colors[3])"/>
    </svg>
    """
    return NSImage(data: Data(svg.utf8))
}

private func label(_ text: String, rect: NSRect, size: CGFloat, weight: NSFont.Weight = .medium,
                   color: NSColor = .white, align: NSTextAlignment = .left, timer: Bool = false) {
    let font = timer ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight) : NSFont.systemFont(ofSize: size, weight: weight)
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = align
    paragraph.lineBreakMode = .byTruncatingTail
    let y = floor((rect.height - (font.ascender - font.descender)) / 2)
    (text as NSString).draw(in: rect.insetBy(dx: 0, dy: y), withAttributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph])
}
private func rounded(_ rect: NSRect, _ color: NSColor, radius: CGFloat) {
    color.setFill()
    NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
}
private func symbol(_ name: String, _ rect: NSRect, _ color: NSColor, size: CGFloat = 13) {
    let config = NSImage.SymbolConfiguration(pointSize: size, weight: .semibold)
        .applying(.init(paletteColors: [color]))
    guard let icon = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(config) else { return }
    icon.draw(in: NSRect(x: round(rect.midX - icon.size.width/2), y: round(rect.midY - icon.size.height/2),
                         width: icon.size.width, height: icon.size.height), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
}

final class Pill: NSButton {
    var event = ""
    var glyph = ""
    var tint = NSColor.white
    var filled = false
    var backgroundless = false
    var hovered = false
    private var tracking: NSTrackingArea?
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { false }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let tracking { removeTrackingArea(tracking) }
        let area = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(area)
        tracking = area
    }
    override func mouseEntered(with event: NSEvent) { hovered = true; needsDisplay = true }
    override func mouseExited(with event: NSEvent) { hovered = false; needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        let pressed = isHighlighted || hovered
        if !backgroundless || pressed {
            let color = filled ? tint.withAlphaComponent(pressed ? 0.8 : 1) : NSColor.white.withAlphaComponent(pressed ? 0.21 : 0.105)
            rounded(bounds, color, radius: bounds.height / 2)
        }
        let color = filled ? NSColor.black : tint
        if title.isEmpty {
            if !glyph.isEmpty { symbol(glyph, bounds, color, size: 12) }
            return
        }
        let width = (title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 13, weight: .semibold)]).width
        let left = round((bounds.width - width - 22) / 2)
        symbol(glyph, NSRect(x: left, y: 0, width: 18, height: bounds.height), color, size: 12)
        label(title, rect: NSRect(x: left + 22, y: 0, width: width + 3, height: bounds.height), size: 13, weight: .semibold, color: color)
    }
}

final class IslandView: NSView {
    var state = IslandState()
    var geometry = IslandGeometry()
    var action: ((String) -> Void)?
    private var avatar: NSImage?
    private let gradient = NSGradient(starting: NSColor.black, ending: NSColor(srgbRed: 0.075, green: 0.08, blue: 0.10, alpha: 1))
    var tick = 0
    override var isFlipped: Bool { true }

    @objc func pressed(_ sender: Pill) { action?(sender.event) }
    func animate() {
        tick = (tick + 1) % 64
        // In the compact strip the camera gap and Stop stay static.
        setNeedsDisplay(NSRect(x: 6, y: 0, width: 46, height: geometry.lip + 1))
        if !(geometry.expanded && state.live) && state.phase != "paused" {
            let x = bounds.width - (geometry.expanded ? 72 : 63)
            setNeedsDisplay(NSRect(x: x, y: (geometry.lip - 20)/2, width: 21, height: 20))
        }
    }

    func update(_ next: IslandState, _ place: IslandGeometry) {
        guard next != state || geometry != place || subviews.isEmpty else { return }

        let changed = avatar == nil || state.style != next.style || state.palette != next.palette
        if changed {
            avatar = avatarImage(style: next.style, palette: next.palette)
        }
        let refresh = changed || next.phase != state.phase || next.source != state.source || next.language != state.language ||
            geometry != place || subviews.isEmpty
        let previous = state
        geometry = place
        state = next
        guard refresh else {
            // The compact strip never shows elapsed time, the count or prose.
            // Keep the latest state for expansion without dirtying the strip.
            guard place.expanded else { return }
            if previous.seconds != next.seconds && next.live {
                setNeedsDisplay(NSRect(x: place.width - 100, y: 0, width: 58, height: place.lip))
            }
            if previous.count != next.count || previous.message != next.message ||
                previous.manual != next.manual || previous.mode != next.mode || previous.demo != next.demo {
                setNeedsDisplay(NSRect(x: 0, y: place.lip, width: place.width, height: 40))
            }
            return
        }
        if frame.size != place.size { frame.size = place.size }
        needsDisplay = true
        subviews.forEach { $0.removeFromSuperview() }
        func add(_ id: String, _ title: String, _ glyph: String, _ rect: NSRect, _ color: NSColor = .white, solid: Bool = false, hint: String? = nil, clear: Bool = false) {
            let button = Pill(frame: rect)
            button.isBordered = false
            button.title = title
            button.toolTip = hint ?? title
            button.setAccessibilityLabel(hint ?? title)
            button.setButtonType(.momentaryChange)
            button.event = id
            button.glyph = glyph
            button.tint = color
            button.filled = solid
            button.backgroundless = clear
            button.target = self
            button.action = #selector(pressed(_:))
            addSubview(button)
        }
        let width = place.width, top = place.lip
        let t = state.t
        let toggle = place.expanded ? t("Collapse", "Свернуть") : t("Expand", "Развернуть")
        add("toggle", "", "", NSRect(x: 0, y: 0, width: width - 44, height: top), hint: toggle, clear: true)
        let end = state.busy && !place.expanded
        add(end ? "stop" : "toggle", "", end ? "stop.fill" : place.expanded ? "chevron.up" : "chevron.down",
            NSRect(x: width - 38, y: (top-27)/2, width: 27, height: 27), end ? pink : muted,
            hint: end ? t("Stop", "Остановить") : toggle, clear: !end)
        guard place.expanded else { return }
        let y = top + 46
        func row(_ x: CGFloat, _ w: CGFloat) -> NSRect { NSRect(x: x, y: y, width: w, height: 36) }
        if state.busy {
            let canMark = state.live && state.source == "window"
            let canPause = state.source == "window" && state.phase != "picking"
            let inner = width - 36
            let stopWidth = canPause ? 105.0 : inner
            let rest = inner - stopWidth - 8
            if canMark {
                add("mark", t("Mark step", "Шаг"), "flag.fill", row(18, rest - 113), sky, solid: true)
            }
            if canPause {
                add(state.live ? "pause" : "resume", state.live ? t("Pause", "Пауза") : t("Resume", "Продолжить"),
                    state.live ? "pause.fill" : "play.fill", row(canMark ? 18 + rest - 105 : 18, canMark ? 105 : rest))
            }
            let stop = state.source == "call" ? t("Stop sharing", "Завершить показ") : t("Stop", "Стоп")
            add("stop", stop, "stop.fill", row(width - 18 - stopWidth, stopWidth), pink)
        } else {
            if state.phase == "review" {
                add("toggle", t("Collapse", "Свернуть"), "chevron.up", row(18, width - 218), mint, solid: true)
                add("discard", t("Discard", "Удалить"), "trash", row(width - 192, 130), pink,
                    hint: t("Discard this recording", "Удалить эту запись"))
            } else {
                add("window", t("Show steps", "Показать шаги"), "macwindow", row(18, width - 194), sky, solid: true)
                add("video", t("Video", "Видео"), "film", row(width - 168, 106))
            }
            add("close", "", "xmark", row(width - 54, 36), muted, hint: t("Hide DeepDive", "Скрыть DeepDive"))
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        let top = geometry.lip, width = bounds.width
        let radius: CGFloat = geometry.expanded ? 24 : 18
        let path = NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius)
        NSColor.black.setFill()
        path.fill()
        if geometry.cutout { NSRect(x: 0, y: 0, width: width, height: radius).fill() }
        if geometry.expanded {
            NSGraphicsContext.saveGraphicsState()
            path.addClip()
            gradient?.draw(in: bounds, angle: 90)
            NSGraphicsContext.restoreGraphicsState()
        }
        let wave = CGFloat(tick % 64) / 64 * .pi * 2
        let avatarX: CGFloat = geometry.expanded ? 14 : 9
        avatar?.draw(in: NSRect(x: avatarX, y: (top-36)/2 + sin(wave)*1.5, width: 36, height: 36),
                     from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        if geometry.expanded {
            label("Dots", rect: NSRect(x: 53, y: 0, width: 45, height: top), size: 15, weight: .bold)
        }
        let color = state.accent
        let x = geometry.expanded ? width - 96 : width - 62
        if state.live && geometry.expanded {
            label(String(format: "%02d:%02d", state.seconds / 60, state.seconds % 60), rect: NSRect(x: x - 1, y: 0, width: 50, height: top),
                  size: 13, weight: .semibold, color: color, align: .right, timer: true)
        } else {
            let anchor = geometry.expanded ? width - 71 : x
            for i in 0..<4 {
                let h = state.phase == "paused" ? 5 : 6 + 9 * abs(sin(wave*2 + CGFloat(i)*0.84))
                rounded(NSRect(x: anchor + CGFloat(i)*5, y: (top-h)/2, width: 3, height: h), color, radius: 1.5)
            }
        }
        rounded(NSRect(x: geometry.expanded ? x-11 : 49, y: (top-7)/2, width: 7, height: 7), color, radius: 3.5)
        guard geometry.expanded && dirtyRect.maxY > top + 1 else { return }
        let title = state.title
        let titleW = ceil((title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 14, weight: .semibold)]).width) + 3
        label(title, rect: NSRect(x: 19, y: top + 4, width: titleW, height: 30), size: 14, weight: .semibold, color: color)
        label(state.detail, rect: NSRect(x: 30+titleW, y: top+4, width: width-49-titleW, height: 30), size: 12, color: muted, align: .right)
    }
}

final class TopPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class Island {
    let panel = TopPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    let view = IslandView()
    var expanded = true
    init() {
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.contentView = view
        panel.title = "Dots DeepDive"
        panel.isExcludedFromWindowsMenu = true
        panel.sharingType = .none
    }
    func present(_ state: IslandState) {
        let screens = NSScreen.screens
        let primary = NSScreen.main.flatMap { screens.contains($0) ? $0 : nil }
        guard let screen = screens.first(where: { $0.safeAreaInsets.top > 0 }) ?? primary ?? screens.first else { return }
        let geometry = IslandGeometry(screen, expanded: expanded)
        let rect = geometry.frame(on: screen)
        if rect != panel.frame { panel.setFrame(rect, display: false) }
        view.update(state, geometry)
        if !panel.isVisible { panel.orderFrontRegardless() }
    }
}

// Render the exact views used by the panel onto a synthetic backdrop. This
// path neither orders a window on screen nor touches any capture API.
func preview(_ url: URL, compact: Bool, language: String, style: String, palette: String, phase: String, flat: Bool, voice: Bool = false) throws {
    let view = IslandView()
    var geometry = IslandGeometry()
    geometry.expanded = !compact
    if flat { geometry.gap = 0; geometry.cutout = false }
    view.update(IslandState(language: language, style: style, palette: palette, phase: phase,
                            source: voice ? "call" : "window", manual: false, count: 7, seconds: 42, mode: voice ? "cloud" : "local"), geometry)
    let scale = 3
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(geometry.width)*scale, pixelsHigh: Int(geometry.height)*scale,
                               bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                               bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = geometry.size
    view.cacheDisplay(in: view.bounds, to: rep)
    guard let png = rep.representation(using: .png, properties: [:]) else { throw CocoaError(.fileWriteUnknown) }
    try png.write(to: url, options: .atomic)
}
