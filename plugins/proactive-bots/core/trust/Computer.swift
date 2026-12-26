// One short-lived operation. No screen pixels, event taps, pasteboard, input values or scripts.
import AppKit
import ApplicationServices

func finish(_ object: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: object) {
        FileHandle.standardOutput.write(data)
    }
    exit(0)
}

func deny(_ code: String) -> Never { finish(["ok": false, "code": code]) }

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
    return result
}

guard let input = try? JSONDecoder().decode([String:String].self, from: FileHandle.standardInput.readDataToEndOfFile()),
      let operation = input["operation"] else { deny("BAD_REQUEST") }

if operation == "inspect" {
    let ids = NSWorkspace.shared.runningApplications.compactMap {
        $0.activationPolicy == .regular ? $0.bundleIdentifier : nil
    }
    finish(["ok": true, "accessibility": AXIsProcessTrusted(), "apps": Array(Set(ids)).sorted()])
}

guard let bundle = input["bundleId"], ["focus","controls","press"].contains(operation) else { deny("BAD_REQUEST") }
let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundle)
    .filter { $0.activationPolicy == .regular && $0.bundleIdentifier == bundle && !$0.isTerminated }
guard running.count == 1, let app = running.first else { deny("APP_NOT_UNIQUE_OR_CLOSED") }
if operation == "focus" {
    guard app.activate(options: []) else { deny("FOCUS_FAILED") }
    finish(["ok": true])
}

guard AXIsProcessTrusted() else { deny("ACCESSIBILITY_REQUIRED") }
let pid = app.processIdentifier
let root = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(root, 0.3)
guard let window = attribute(root, kAXFocusedWindowAttribute),
      CFGetTypeID(window) == AXUIElementGetTypeID() else { deny("WINDOW_REQUIRED") }
let focused = window as! AXUIElement
if attribute(focused, kAXModalAttribute) as? Bool == true ||
    attribute(focused, kAXMinimizedAttribute) as? Bool == true { deny("WINDOW_REQUIRED") }

// Resolve only titled native buttons in the selected window, no editable fields, sheets or web views.
var work: [AXUIElement] = [focused]
var buttons: [(String, AXUIElement)] = []
var visited = 0
while let item = work.popLast() {
    visited += 1
    if visited > 600 { deny("WINDOW_TOO_COMPLEX") }
    var owner: pid_t = -1
    guard AXUIElementGetPid(item, &owner) == .success, owner == pid,
          let role = attribute(item, kAXRoleAttribute) as? String else { continue }
    if role == kAXButtonRole {
        if let title = attribute(item, kAXTitleAttribute) as? String, !title.isEmpty, title.count <= 80,
           attribute(item, kAXEnabledAttribute) as? Bool == true { buttons.append((title, item)) }
    } else if [kAXWindowRole, kAXGroupRole, kAXToolbarRole, kAXSplitGroupRole, kAXTabGroupRole, kAXScrollAreaRole].contains(role),
              let children = attribute(item, kAXChildrenAttribute) as? [AXUIElement] {
        if children.count > 600 { deny("WINDOW_TOO_COMPLEX") }
        work.append(contentsOf: children)
    }
}
if operation == "controls" { finish(["ok": true, "buttons": Array(buttons.map { $0.0 }.prefix(60))]) }
guard let label = input["label"] else { deny("BAD_REQUEST") }
let matches = buttons.filter { $0.0 == label }
guard matches.count == 1, let button = matches.first?.1,
      let current = attribute(root, kAXFocusedWindowAttribute), CFEqual(current, focused),
      attribute(button, kAXTitleAttribute) as? String == label,
      attribute(button, kAXEnabledAttribute) as? Bool == true else { deny("BUTTON_CHANGED") }
guard AXUIElementPerformAction(button, kAXPressAction as CFString) == .success else { deny("PRESS_UNCONFIRMED") }
finish(["ok": true])
