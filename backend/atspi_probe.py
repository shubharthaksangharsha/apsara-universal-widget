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


def main() -> int:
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
