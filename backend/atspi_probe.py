#!/usr/bin/env python3
"""
Fast AT-SPI 2.0 accessibility element extractor for Jev-style structured GUI control.
Outputs interactive visible elements with screen coordinates on Wayland/Hyprland.
"""

from __future__ import annotations

import json
import sys

INTERACTIVE_ROLES = {
    "push button",
    "toggle button",
    "menu item",
    "check menu item",
    "radio menu item",
    "check box",
    "radio button",
    "entry",
    "text",
    "password text",
    "combo box",
    "page tab",
    "link",
    "list item",
    "spin button",
    "slider",
    "switch",
}


def _has_state(acc, state_enum) -> bool:
    try:
        st = acc.get_state_set()
        return bool(st and st.contains(state_enum))
    except Exception:
        return False


def _collect_window_elements(root, max_elements: int = 55, max_visit: int = 750) -> list[dict]:
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi

    out: list[dict] = []
    stack: list[tuple[object, int]] = [(root, 0)]
    visited = 0

    while stack and visited < max_visit and len(out) < max_elements:
        node, depth = stack.pop()
        if depth > 18 or node is None:
            continue
        visited += 1

        try:
            role = (node.get_role_name() or "").strip().lower()
        except Exception:
            role = ""

        if role in INTERACTIVE_ROLES:
            visible = _has_state(node, Atspi.StateType.VISIBLE)
            showing = _has_state(node, Atspi.StateType.SHOWING)
            enabled = _has_state(node, Atspi.StateType.ENABLED)
            if visible and showing and enabled:
                try:
                    comp = node.get_component_iface()
                    if comp is not None:
                        rect = comp.get_extents(Atspi.CoordType.SCREEN)
                        if rect.width >= 6 and rect.height >= 6 and rect.x >= -2000 and rect.y >= -2000:
                            name = (node.get_name() or "").strip()
                            if name:
                                act_iface = None
                                has_action = False
                                try:
                                    act_iface = node.get_action_iface()
                                    has_action = bool(act_iface is not None and act_iface.get_n_actions() > 0)
                                except Exception:
                                    has_action = False
                                out.append({
                                    "role": role,
                                    "name": name[:80],
                                    "gx": int(round(rect.x + rect.width / 2.0)),
                                    "gy": int(round(rect.y + rect.height / 2.0)),
                                    "x": int(rect.x),
                                    "y": int(rect.y),
                                    "w": int(rect.width),
                                    "h": int(rect.height),
                                    "focused": _has_state(node, Atspi.StateType.FOCUSED),
                                    "hasAction": has_action,
                                })
                except Exception:
                    pass

        try:
            count = min(node.get_child_count(), 120)
            for i in range(count - 1, -1, -1):
                stack.append((node.get_child_at_index(i), depth + 1))
        except Exception:
            pass

    return out


def extract_active_elements(target_pid: int | None = None, max_elements: int = 55) -> dict:
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
    except Exception as exc:
        return {"ok": False, "error": f"Atspi unavailable: {exc}", "elements": []}

    desktop = Atspi.get_desktop(0)
    if desktop is None:
        return {"ok": True, "app": "", "elements": []}

    candidates: list[tuple[int, str, object]] = []
    n_apps = min(desktop.get_child_count(), 40)
    for i in range(n_apps):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        app_name = ""
        try:
            app_name = app.get_name() or ""
        except Exception:
            pass
        pid_match = False
        if target_pid:
            try:
                pid_match = int(app.get_process_id()) == int(target_pid)
            except Exception:
                pid_match = False

        n_wins = min(app.get_child_count(), 20)
        for j in range(n_wins):
            win = app.get_child_at_index(j)
            if win is None:
                continue
            is_active = _has_state(win, Atspi.StateType.ACTIVE)
            score = (4 if pid_match else 0) + (2 if is_active else 0)
            if score > 0:
                candidates.append((score, app_name, win))

    candidates.sort(key=lambda item: item[0], reverse=True)
    if not candidates:
        return {"ok": True, "app": "", "elements": []}

    _, chosen_app, chosen_win = candidates[0]
    elements = _collect_window_elements(chosen_win, max_elements=max_elements)
    return {"ok": True, "app": chosen_app, "elements": elements}


def do_action_at(gx: int, gy: int, name: str = "", target_pid: int | None = None) -> dict:
    try:
        import gi

        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi
    except Exception as exc:
        return {"ok": False, "error": f"Atspi unavailable: {exc}"}

    desktop = Atspi.get_desktop(0)
    if desktop is None:
        return {"ok": False, "error": "no desktop"}

    n_apps = min(desktop.get_child_count(), 40)
    for i in range(n_apps):
        app = desktop.get_child_at_index(i)
        if app is None:
            continue
        if target_pid:
            try:
                if int(app.get_process_id()) != int(target_pid):
                    continue
            except Exception:
                continue
        n_wins = min(app.get_child_count(), 20)
        for j in range(n_wins):
            win = app.get_child_at_index(j)
            if win is None:
                continue
            stack: list[tuple[object, int]] = [(win, 0)]
            visited = 0
            while stack and visited < 750:
                node, depth = stack.pop()
                if depth > 18 or node is None:
                    continue
                visited += 1
                try:
                    role = (node.get_role_name() or "").strip().lower()
                except Exception:
                    role = ""
                if role in INTERACTIVE_ROLES:
                    try:
                        comp = node.get_component_iface()
                        if comp is not None:
                            rect = comp.get_extents(Atspi.CoordType.SCREEN)
                            cx = int(round(rect.x + rect.width / 2.0))
                            cy = int(round(rect.y + rect.height / 2.0))
                            node_name = (node.get_name() or "").strip()[:80]
                            if abs(cx - gx) <= 10 and abs(cy - gy) <= 10 and (not name or node_name == name):
                                act = node.get_action_iface()
                                if act is not None and act.get_n_actions() > 0:
                                    ok = bool(act.do_action(0))
                                    return {"ok": ok, "method": "atspi_action", "name": node_name}
                    except Exception:
                        pass
                try:
                    count = min(node.get_child_count(), 120)
                    for k in range(count - 1, -1, -1):
                        stack.append((node.get_child_at_index(k), depth + 1))
                except Exception:
                    pass
    return {"ok": False, "error": "element not found or no action interface"}


def main() -> int:
    if len(sys.argv) >= 5 and sys.argv[1] == "--do-action":
        gx = int(sys.argv[2])
        gy = int(sys.argv[3])
        name = sys.argv[4]
        pid = int(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5].isdigit() else None
        res = do_action_at(gx, gy, name, target_pid=pid)
        sys.stdout.write(json.dumps(res, ensure_ascii=False))
        sys.stdout.flush()
        return 0

    pid = None
    if len(sys.argv) > 1:
        try:
            pid = int(sys.argv[1])
        except ValueError:
            pid = None
    res = extract_active_elements(target_pid=pid)
    sys.stdout.write(json.dumps(res, ensure_ascii=False))
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
