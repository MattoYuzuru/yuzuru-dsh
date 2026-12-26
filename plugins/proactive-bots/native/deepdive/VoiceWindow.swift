import AppKit
import ScreenCaptureKit

// One immutable picker choice. The only capture filter is the picker's.
// Window Server is consulted for visibility/PID/z-order, never for pixels.
struct VoiceWindow {
    let id: CGWindowID
    let owner: pid_t
    let bundle: String
    let name: String
    let title: String?

    init?(_ filter: SCContentFilter) {
        guard filter.style == .window, filter.includedWindows.count == 1,
              let window = filter.includedWindows.first, let app = window.owningApplication else { return nil }
        id = window.windowID
        owner = app.processID
        bundle = app.bundleIdentifier
        name = app.applicationName
        title = window.title
    }

    static func matched(window: CGWindowID, pid: pid_t, selected: CGWindowID, owner: pid_t,
                        visible: Bool, covered: Bool, frontmost: pid_t?) -> Bool {
        visible && !covered && window == selected && owner == pid && owner == frontmost
    }

    @MainActor func current(_ filter: SCContentFilter, exclusions: [String]) -> Bool {
        guard let selected = VoiceWindow(filter), selected.id == id, selected.owner == owner,
              let own = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String:Any]], own.count == 1,
              let info = own.first, let currentID = info[kCGWindowNumber as String] as? CGWindowID,
              let pid = info[kCGWindowOwnerPID as String] as? pid_t,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], id) as? [[String:Any]]
        else { return false }
        // A second document in the same foreground app changes neither the
        // PID nor NSWorkspace.frontmostApplication. Read only PID and layer
        // of entries above the selected window; never read their titles.
        let covered = windows.contains { item in
            item[kCGWindowOwnerPID as String] as? pid_t == owner &&
                item[kCGWindowLayer as String] as? Int == 0
        }
        let currentTitle = info[kCGWindowName as String] as? String
        guard Self.matched(window: currentID, pid: pid, selected: id, owner: owner,
                      visible: info[kCGWindowIsOnscreen as String] as? Bool == true, covered: covered,
                      frontmost: NSWorkspace.shared.frontmostApplication?.processIdentifier),
              Guardrail.allowsApp(bundle: bundle, name: name, title: currentTitle ?? title, exclusions: exclusions)
        else { return false }
        // A changed visible document title may mean a different tab or file.
        if let currentTitle, let title, !title.isEmpty && title != currentTitle { return false }
        return Guardrail.allows(filter, exclusions: exclusions, multiple: false)
    }
}
