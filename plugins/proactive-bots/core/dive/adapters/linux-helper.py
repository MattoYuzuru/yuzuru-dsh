#!/usr/bin/env python3
"""DeepDive Linux Bridge Helper (Static Script, Wayland + X11)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile

MAX_LINE_BYTES = 262144


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def detect_session():
    st = (os.environ.get("XDG_SESSION_TYPE") or "").strip().lower()
    if st == "wayland" or os.environ.get("WAYLAND_DISPLAY"):
        return "wayland"
    if st == "x11" or os.environ.get("DISPLAY"):
        return "x11"
    return "headless"


def check_gtk(session):
    has_gtk = False
    has_layer_shell = False
    has_xshape = False
    try:
        import gi
        gi.require_version("Gtk", "3.0")
        from gi.repository import Gtk  # noqa: F401
        has_gtk = True
        if session == "wayland":
            try:
                gi.require_version("GtkLayerShell", "0.1")
                from gi.repository import GtkLayerShell  # noqa: F401
                has_layer_shell = True
            except Exception:
                pass
        else:
            has_xshape = True
    except Exception:
        pass
    return has_gtk, has_layer_shell, has_xshape


def active_window_x11():
    if not shutil.which("xdotool"):
        return "Desktop"
    try:
        wid = subprocess.check_output(["xdotool", "getactivewindow"], stderr=subprocess.DEVNULL, timeout=2).decode().strip()
        if not wid:
            return "Desktop"
        name = subprocess.check_output(["xdotool", "getwindowname", wid], stderr=subprocess.DEVNULL, timeout=2).decode().strip()
        return name[:64] or "Desktop"
    except Exception:
        return "Desktop"


def capture_and_ocr(session):
    if not shutil.which("tesseract"):
        return [], [], ""
    with tempfile.TemporaryDirectory() as tmp:
        img = os.path.join(tmp, "frame.png")
        ok = False
        try:
            if session == "wayland" and shutil.which("grim"):
                subprocess.check_call(["grim", img], stderr=subprocess.DEVNULL, timeout=4)
                ok = os.path.exists(img)
            elif session == "x11" and shutil.which("import"):
                subprocess.check_call(["import", "-window", "root", img], stderr=subprocess.DEVNULL, timeout=4)
                ok = os.path.exists(img)
        except Exception:
            ok = False
        if not ok:
            return [], [], ""
        try:
            tsv = subprocess.check_output(
                ["tesseract", img, "stdout", "-l", "rus+eng", "tsv"],
                stderr=subprocess.DEVNULL,
                timeout=6,
            ).decode("utf-8", errors="ignore")
        except Exception:
            try:
                tsv = subprocess.check_output(
                    ["tesseract", img, "stdout", "-l", "eng", "tsv"],
                    stderr=subprocess.DEVNULL,
                    timeout=6,
                ).decode("utf-8", errors="ignore")
            except Exception:
                return [], [], ""
        rows = []
        lines = []
        seen = set()
        for idx, raw_line in enumerate(tsv.splitlines()):
            if idx == 0:
                continue
            parts = raw_line.split("\t")
            if len(parts) < 12:
                continue
            text = parts[11].strip()
            if not text:
                continue
            try:
                conf = float(parts[10])
                left, top = float(parts[6]), float(parts[7])
            except ValueError:
                continue
            if conf < 40:
                continue
            if text.lower() not in seen and len(lines) < 48:
                seen.add(text.lower())
                lines.append(text[:88])
            if len(rows) < 96:
                rows.append({"x": max(0.0, min(1.0, left / 1920.0)), "y": max(0.0, min(1.0, top / 1080.0)), "text": text[:180]})
        return lines, rows, "\n".join(lines)[:16000]


def handle_computer(session, req):
    op = req.get("operation")
    if op == "inspect":
        apps = []
        if session == "x11" and shutil.which("xprop"):
            try:
                out = subprocess.check_output(["xprop", "-root", "_NET_CLIENT_LIST"], stderr=subprocess.DEVNULL, timeout=2).decode()
                if out:
                    apps = []
            except Exception:
                pass
        emit({"ok": True, "accessibility": True, "apps": apps})
        return 0
    bundle = str(req.get("bundleId") or "")
    if op == "focus" and session == "x11" and shutil.which("xdotool"):
        try:
            subprocess.check_call(["xdotool", "search", "--class", bundle, "windowactivate"], stderr=subprocess.DEVNULL, timeout=3)
            emit({"ok": True})
            return 0
        except Exception:
            emit({"ok": False, "code": "APP_NOT_UNIQUE_OR_CLOSED"})
            return 0
    if op in ("controls", "press"):
        try:
            import pyatspi  # type: ignore
            desktop = pyatspi.Registry.getDesktop(0)
            buttons = []
            for app in desktop:
                if bundle.lower() not in (app.name or "").lower():
                    continue
                for win in app:
                    stack = [win]
                    visited = 0
                    while stack and visited < 600:
                        node = stack.pop()
                        visited += 1
                        try:
                            if node.getRoleName() == "push button" and node.name:
                                buttons.append((node.name[:80], node))
                            for child in node:
                                stack.append(child)
                        except Exception:
                            continue
            if op == "controls":
                emit({"ok": True, "buttons": [b[0] for b in buttons[:60]]})
                return 0
            label = str(req.get("label") or "")
            matches = [b[1] for b in buttons if b[0] == label]
            if len(matches) != 1:
                emit({"ok": False, "code": "BUTTON_CHANGED"})
                return 0
            action = matches[0].queryAction()
            action.doAction(0)
            emit({"ok": True})
            return 0
        except Exception:
            emit({"ok": False, "code": "ACCESSIBILITY_REQUIRED"})
            return 0
    emit({"ok": False, "code": "UNSUPPORTED_OPERATION"})
    return 0


class LinuxOverlay:
    def __init__(self, session):
        self.session = session
        self.window = None
        self.primitives = []
        self.click_through = True
        self._init_gtk()

    def _init_gtk(self):
        try:
            import gi
            gi.require_version("Gtk", "3.0")
            from gi.repository import Gtk, Gdk  # noqa: F401
            self.Gtk = Gtk
            self.Gdk = Gdk
            win = Gtk.Window(type=Gtk.WindowType.TOPLEVEL)
            win.set_decorated(False)
            win.set_app_paintable(True)
            win.set_accept_focus(False)
            win.set_keep_above(True)
            if self.session == "wayland":
                try:
                    gi.require_version("GtkLayerShell", "0.1")
                    from gi.repository import GtkLayerShell
                    GtkLayerShell.init_for_window(win)
                    GtkLayerShell.set_layer(win, GtkLayerShell.Layer.OVERLAY)
                    GtkLayerShell.set_namespace(win, "ai-overlay")
                    GtkLayerShell.set_keyboard_interactivity(win, False)
                except Exception:
                    pass
            screen = win.get_screen()
            visual = screen.get_rgba_visual()
            if visual is not None:
                win.set_visual(visual)
            self.window = win
            self.apply_click_through(True)
        except Exception:
            self.window = None

    def apply_click_through(self, ct):
        self.click_through = ct
        if self.window is None:
            return
        try:
            import cairo
            if ct:
                self.window.input_shape_combine_region(cairo.Region())
            else:
                self.window.input_shape_combine_region(None)
        except Exception:
            pass

    def render(self, primitives):
        self.primitives = primitives or []
        if self.window is None:
            return
        try:
            if self.primitives:
                self.window.show_all()
                self.window.queue_draw()
            else:
                self.window.hide()
        except Exception:
            pass

    def close(self):
        if self.window is not None:
            try:
                self.window.destroy()
            except Exception:
                pass
            self.window = None


def main():
    args = sys.argv[1:]
    session = "wayland" if "wayland" in args else ("x11" if "x11" in args else detect_session())
    if "--probe" in args:
        has_gtk, has_layer_shell, has_xshape = check_gtk(session)
        emit({
            "ok": True,
            "sessionType": session,
            "tesseract": bool(shutil.which("tesseract")),
            "grim": bool(shutil.which("grim")),
            "import": bool(shutil.which("import")),
            "xwd": bool(shutil.which("xwd")),
            "xdotool": bool(shutil.which("xdotool")),
            "ydotool": bool(shutil.which("ydotool")),
            "gtk": has_gtk,
            "layerShell": has_layer_shell,
            "xshape": has_xshape,
        })
        return 0

    if "--computer" in args:
        try:
            req = json.loads(sys.stdin.read() or "{}")
        except Exception:
            emit({"ok": False, "code": "BAD_REQUEST"})
            return 0
        return handle_computer(session, req)

    overlay = LinuxOverlay(session)
    emit({"kind": "ready", "protocol": 1, "platform": "linux", "sessionType": session})
    for raw in sys.stdin:
        if not raw or len(raw.encode("utf-8", errors="ignore")) > MAX_LINE_BYTES:
            continue
        try:
            msg = json.loads(raw)
        except Exception:
            continue
        cmd = msg.get("cmd")
        if cmd in ("quit", "close"):
            break
        if cmd == "configure":
            emit({"kind": "state", "phase": "idle", "source": ""})
        elif cmd in ("window", "snapshot", "call"):
            app = active_window_x11() if session == "x11" else "Wayland"
            emit({"kind": "state", "phase": "picking", "source": cmd})
            emit({"kind": "state", "phase": "recording", "source": cmd, "app": app})
            if cmd == "snapshot":
                lines, _, _ = capture_and_ocr(session)
                emit({"kind": "frame", "marked": True, "atMs": 0, "app": app, "labels": lines[:36]})
                emit({"kind": "state", "phase": "review", "source": "snapshot"})
        elif cmd == "read":
            _, rows, audit = capture_and_ocr(session)
            emit({"kind": "reading", "request": msg.get("request", ""), "audit": audit, "rows": rows})
        elif cmd == "overlay.configure":
            if isinstance(msg.get("clickThrough"), bool):
                overlay.apply_click_through(msg["clickThrough"])
        elif cmd == "overlay.render":
            primitives = msg.get("primitives") or []
            if isinstance(msg.get("clickThrough"), bool):
                overlay.apply_click_through(msg["clickThrough"])
            overlay.render(primitives)
            emit({"kind": "overlay.ack", "count": len(primitives)})
        elif cmd in ("stop", "discard"):
            emit({"kind": "state", "phase": "idle", "source": "", "reason": "stopped"})
    overlay.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
