import AppKit
import CoreGraphics
import Foundation

let SYNTHETIC_MAGIC_TAG: Int64 = 0x4444_4956_455F_4149 // "DDIVE_AI"

private let stdoutLock = NSLock()

func sendMessage(_ message: [String: Any]) {
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    autoreleasepool {
        guard var data = try? JSONSerialization.data(withJSONObject: message) else { return }
        data.append(0x0A)
        FileHandle.standardOutput.write(data)
    }
}

enum PrivacyBlocklist {
    static let defaultBundles: Set<String> = [
        "io.yuzuru.dsh.DeepDiveAgent",
        "com.apple.Passwords",
        "com.apple.keychainaccess",
        "com.apple.SecurityAgent",
        "com.apple.loginwindow",
        "com.agilebits.onepassword7",
        "com.1password.1password",
        "com.bitwarden.desktop",
        "com.keepassium.KeePassium",
        "org.keepassxc.keepassxc",
    ]

    static func isBlocked(bundleId: String, appName: String = "", title: String = "", extraExclusions: [String] = []) -> Bool {
        let b = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !b.isEmpty && defaultBundles.contains(where: { $0.lowercased() == b }) {
            return true
        }
        let combined = "\(bundleId)\n\(appName)\n\(title)".lowercased()
        for ex in extraExclusions {
            let needle = ex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !needle.isEmpty && combined.contains(needle) {
                return true
            }
        }
        return false
    }
}

struct DisplayDescriptor: Equatable {
    let displayId: UInt32
    let index: Int
    let name: String
    // Quartz global top-left coordinates (used by CGEvent and SCDisplay)
    let cgBounds: CGRect
    // AppKit bottom-left coordinates (used by NSPanel)
    let appKitFrame: CGRect
    let visibleFrame: CGRect
    let scaleFactor: CGFloat
    let isPrimary: Bool

    func toDict() -> [String: Any] {
        return [
            "displayId": displayId,
            "index": index,
            "name": name,
            "x": cgBounds.origin.x,
            "y": cgBounds.origin.y,
            "width": cgBounds.size.width,
            "height": cgBounds.size.height,
            "visibleX": visibleFrame.origin.x,
            "visibleY": visibleFrame.origin.y,
            "visibleWidth": visibleFrame.size.width,
            "visibleHeight": visibleFrame.size.height,
            "scaleFactor": scaleFactor,
            "isPrimary": isPrimary,
        ]
    }
}

enum CoordinateSpace {
    /// Convert normalized display coordinates `[0..1]` (top-left origin, Y down)
    /// into Quartz global coordinates (used by CGEvent) for any monitor,
    /// including monitors at negative X/Y coordinates or mixed Retina DPI.
    static func normToGlobalCGPoint(nx: Double, ny: Double, display: DisplayDescriptor) -> CGPoint {
        let cx = max(0.0, min(1.0, nx))
        let cy = max(0.0, min(1.0, ny))
        return CGPoint(
            x: display.cgBounds.origin.x + CGFloat(cx) * display.cgBounds.size.width,
            y: display.cgBounds.origin.y + CGFloat(cy) * display.cgBounds.size.height
        )
    }

    /// Convert Quartz global coordinates (top-left origin) into normalized `[0..1]`
    /// coordinates on a specific display.
    static func globalCGPointToNorm(_ point: CGPoint, display: DisplayDescriptor) -> CGPoint {
        guard display.cgBounds.width > 0, display.cgBounds.height > 0 else { return .zero }
        let nx = (point.x - display.cgBounds.origin.x) / display.cgBounds.size.width
        let ny = (point.y - display.cgBounds.origin.y) / display.cgBounds.size.height
        return CGPoint(x: max(0, min(1, nx)), y: max(0, min(1, ny)))
    }

    /// Convert normalized `[0..1]` (top-left origin, Y down) to local AppKit view
    /// coordinates (bottom-left origin, Y up) for a full-screen overlay panel.
    static func normToLocalAppKit(nx: Double, ny: Double, size: CGSize) -> CGPoint {
        let cx = max(0.0, min(1.0, nx))
        let cy = max(0.0, min(1.0, ny))
        return CGPoint(
            x: CGFloat(cx) * size.width,
            y: size.height - CGFloat(cy) * size.height
        )
    }

    static func normRectToLocalAppKit(_ rect: CGRect, size: CGSize) -> CGRect {
        let x = rect.origin.x * size.width
        let w = rect.size.width * size.width
        let h = rect.size.height * size.height
        let y = size.height - (rect.origin.y * size.height) - h
        return CGRect(x: x, y: y, width: w, height: h)
    }

    static func clampCapsuleFrame(_ origin: CGPoint, size: CGSize, visibleFrame: CGRect, margin: CGFloat = 10) -> CGRect {
        let minX = visibleFrame.minX + margin
        let maxX = max(minX, visibleFrame.maxX - size.width - margin)
        let minY = visibleFrame.minY + margin
        let maxY = max(minY, visibleFrame.maxY - size.height - margin)
        return CGRect(
            x: max(minX, min(maxX, origin.x)),
            y: max(minY, min(maxY, origin.y)),
            width: min(size.width, max(200, visibleFrame.width - margin * 2)),
            height: min(size.height, max(38, visibleFrame.height - margin * 2))
        )
    }

    @MainActor
    static func currentDisplays() -> [DisplayDescriptor] {
        let screens = NSScreen.screens
        let key = NSDeviceDescriptionKey("NSScreenNumber")
        var out: [DisplayDescriptor] = []
        for (idx, screen) in screens.enumerated() {
            let num = (screen.deviceDescription[key] as? NSNumber)?.uint32Value ?? UInt32(idx)
            let cgBounds = CGDisplayBounds(num)
            let primary = idx == 0 || (cgBounds.origin.x == 0 && cgBounds.origin.y == 0)
            out.append(DisplayDescriptor(
                displayId: num,
                index: idx,
                name: screen.localizedName,
                cgBounds: cgBounds,
                appKitFrame: screen.frame,
                visibleFrame: screen.visibleFrame,
                scaleFactor: screen.backingScaleFactor,
                isPrimary: primary
            ))
        }
        return out
    }
}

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
    var bg: String = "#0F172A"
    var fg: String = "#F8FAFC"
    var strokeWidth: CGFloat = 3.0
    var opacity: CGFloat = 0.95
    var variant: String = "solid" // solid | dashed | hand_drawn
    var fontSize: CGFloat = 13.0
    var glow: Bool = false
    var pulse: Bool = false
}

struct SomBadge: Equatable {
    let id: Int
    let rect: CGRect
}

struct OverlayPrimitive: Equatable {
    var id: String
    var type: String
    var displayId: UInt32?
    var layerDepth: OverlayLayerDepth = .aboveContent
    var style: OverlayStyle = OverlayStyle()
    var points: [CGPoint] = [] // normalized [0..1]
    var anchor: CGRect?        // normalized [0..1]
    var text: String = ""
    var badge: String = ""
    var badges: [SomBadge] = []
    var expiresAt: Date?

    init?(dict: [String: Any]) {
        guard let id = dict["id"] as? String, !id.isEmpty,
              let type = dict["type"] as? String, !type.isEmpty else { return nil }
        self.id = String(id.prefix(128))
        self.type = String(type.prefix(32))
        if let did = dict["displayId"] as? NSNumber {
            self.displayId = did.uint32Value
        }
        if let depthRaw = dict["layerDepth"] as? String, let depth = OverlayLayerDepth(rawValue: depthRaw) {
            self.layerDepth = depth
        } else if let depthRaw = dict["layer"] as? String, let depth = OverlayLayerDepth(rawValue: depthRaw) {
            self.layerDepth = depth
        }
        if let s = dict["style"] as? [String: Any] {
            if let c = s["color"] as? String, !c.isEmpty { style.color = String(c.prefix(32)) }
            if let c = s["stroke"] as? String, !c.isEmpty { style.color = String(c.prefix(32)) }
            if let bg = s["bg"] as? String, !bg.isEmpty { style.bg = String(bg.prefix(32)) }
            if let fg = s["fg"] as? String, !fg.isEmpty { style.fg = String(fg.prefix(32)) }
            if let w = s["strokeWidth"] as? Double { style.strokeWidth = CGFloat(max(1, min(32, w))) }
            if let w = s["stroke_width"] as? Double { style.strokeWidth = CGFloat(max(1, min(32, w))) }
            if let o = s["opacity"] as? Double { style.opacity = CGFloat(max(0.05, min(1.0, o))) }
            if let v = s["variant"] as? String { style.variant = v }
            if let fs = s["fontSize"] as? Double { style.fontSize = CGFloat(max(10, min(28, fs))) }
            if let g = s["glow"] as? Bool { style.glow = g }
            if let p = s["pulse"] as? Bool { style.pulse = p }
        }
        if let rawPoints = dict["points"] as? [[String: Any]] {
            self.points = rawPoints.prefix(512).compactMap { p in
                guard let x = p["x"] as? Double, let y = p["y"] as? Double, x.isFinite, y.isFinite else { return nil }
                return CGPoint(x: max(0, min(1, x)), y: max(0, min(1, y)))
            }
        }
        if let a = dict["anchor"] as? [String: Any],
           let x = a["x"] as? Double, let y = a["y"] as? Double, x.isFinite, y.isFinite {
            let w = (a["w"] as? Double).flatMap { $0.isFinite ? max(0, $0) : nil } ?? 0
            let h = (a["h"] as? Double).flatMap { $0.isFinite ? max(0, $0) : nil } ?? 0
            self.anchor = CGRect(x: max(0, min(1, x)), y: max(0, min(1, y)), width: min(1, w), height: min(1, h))
        }
        if let t = dict["text"] as? String {
            self.text = String(t.prefix(280))
        }
        if let b = dict["badge"] as? String {
            self.badge = String(b.prefix(48))
        }
        if let rawBadges = dict["badges"] as? [[String: Any]] {
            self.badges = rawBadges.prefix(120).compactMap { item in
                guard let num = (item["id"] as? NSNumber)?.intValue,
                      let x = item["x"] as? Double, let y = item["y"] as? Double,
                      x.isFinite, y.isFinite else { return nil }
                let w = (item["w"] as? Double) ?? 0.02
                let h = (item["h"] as? Double) ?? 0.02
                return SomBadge(id: num, rect: CGRect(x: x, y: y, width: w, height: h))
            }
        }
        if let ttlMs = dict["ttlMs"] as? Double, ttlMs > 0 {
            self.expiresAt = Date().addingTimeInterval(min(3600, ttlMs / 1000.0))
        }
    }
}

func parseHexColor(_ hex: String, alpha: CGFloat = 1.0) -> NSColor {
    let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
    guard cleaned.count == 6 || cleaned.count == 8, let value = UInt64(cleaned, radix: 16) else {
        return NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: alpha)
    }
    if cleaned.count == 6 {
        let r = CGFloat((value >> 16) & 0xFF) / 255.0
        let g = CGFloat((value >> 8) & 0xFF) / 255.0
        let b = CGFloat(value & 0xFF) / 255.0
        return NSColor(calibratedRed: r, green: g, blue: b, alpha: alpha)
    }
    let r = CGFloat((value >> 24) & 0xFF) / 255.0
    let g = CGFloat((value >> 16) & 0xFF) / 255.0
    let b = CGFloat((value >> 8) & 0xFF) / 255.0
    let a = CGFloat(value & 0xFF) / 255.0 * alpha
    return NSColor(calibratedRed: r, green: g, blue: b, alpha: a)
}
