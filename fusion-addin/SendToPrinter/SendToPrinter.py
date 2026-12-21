"""Fusion 360 add-in: exports the active design (or the selected
bodies/components) as 3MF into the printer-mcp inbox.

- "Send to Printer": export only. Slicing and printing then happen from
  Claude / Pi / Memosy via the slice_model tool.
- "Open in New Orca": export, then open the files in a new OrcaSlicer window.
- "Send to Open Orca": export, then add the files to the OrcaSlicer that is
  already running (or start one)."""

import ctypes
import json
import os
import re
import subprocess
import traceback
from ctypes import wintypes

import adsk.core
import adsk.fusion

PANELS = ("SolidMakePanel", "SolidScriptsAddinsPanel")
ORCA_EXE = r"C:\Program Files\OrcaSlicer\orca-slicer.exe"
_handlers = []


def _config():
    cfg = os.path.join(os.path.dirname(os.path.realpath(__file__)), "..", "..", "config.json")
    try:
        with open(cfg, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _inbox():
    return _config().get("inbox_dir") or os.path.join(os.path.expanduser("~"), "printer-mcp", "inbox")


def _orca_exe():
    return _config().get("orca", {}).get("exe") or ORCA_EXE


def _safe(name):
    return re.sub(r"[^\w.-]+", "_", name).strip("_") or "model"


def _export(app, ui):
    """Export the selection if there is one, else the whole design. Returns paths."""
    design = adsk.fusion.Design.cast(app.activeProduct)
    if not design:
        ui.messageBox("Open a design first.")
        return []
    inbox = _inbox()
    os.makedirs(inbox, exist_ok=True)

    targets = []
    for i in range(ui.activeSelections.count):
        e = ui.activeSelections.item(i).entity
        if isinstance(e, (adsk.fusion.BRepBody, adsk.fusion.Occurrence)):
            targets.append(e)
    if not targets:
        targets = [design.rootComponent]

    base = _safe(app.activeDocument.name.split(" v")[0])
    paths = []
    for t in targets:
        suffix = "" if len(targets) == 1 and t == design.rootComponent else "_" + _safe(t.name)
        path = os.path.join(inbox, f"{base}{suffix}.3mf")
        opts = design.exportManager.createC3MFExportOptions(t, path)
        opts.meshRefinement = adsk.fusion.MeshRefinementSettings.MeshRefinementHigh
        design.exportManager.execute(opts)
        paths.append(path)
    return paths


def _send(app, ui):
    paths = _export(app, ui)
    if paths:
        ui.messageBox("Sent to printer inbox:\n" + "\n".join(map(os.path.basename, paths)) +
                      "\n\nAsk Claude/Memosy to slice and print it.", "Send to Printer")


def _orca_window():
    """The main window of a running OrcaSlicer, or None. Orca tags it with an
    Instance_Hash_Minor window property for its own single-instance hand-off."""
    user32 = ctypes.windll.user32
    user32.GetPropW.restype = wintypes.HANDLE
    user32.GetPropW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
    found = []

    def check(hwnd, _):
        title = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(hwnd, title, 512)
        if "OrcaSlicer" in title.value and user32.GetPropW(hwnd, "Instance_Hash_Minor"):
            found.append(hwnd)
            return False
        return True

    user32.EnumWindows(ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)(check), 0)
    return found[0] if found else None


def _escape(arg):
    # Orca's escape_strings_cstyle: quote args with spaces or special characters.
    if any(c in arg for c in ' ;\t\\"\r\n'):
        return '"' + arg.replace("\\", "\\\\").replace('"', '\\"').replace("\r", "\\r").replace("\n", "\\n") + '"'
    return arg


class _CopyData(ctypes.Structure):
    _fields_ = [("dwData", ctypes.c_size_t), ("cbData", wintypes.DWORD), ("lpData", ctypes.c_void_p)]


def _send_to_window(hwnd, exe, paths):
    """Hand files to a running Orca the way a second Orca instance does:
    WM_COPYDATA with the escaped command line (exe first, then files)."""
    user32 = ctypes.windll.user32
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    buf = ctypes.create_unicode_buffer(";".join(_escape(a) for a in [exe, *paths]))
    data = _CopyData(1, ctypes.sizeof(buf), ctypes.cast(buf, ctypes.c_void_p))
    user32.SendMessageW(hwnd, 0x004A, 0, ctypes.addressof(data))  # WM_COPYDATA
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    user32.SetForegroundWindow(hwnd)


def _orca(app, ui, title, reuse):
    exe = _orca_exe()
    if not os.path.isfile(exe):
        ui.messageBox(f"OrcaSlicer not found at:\n{exe}", title)
        return
    paths = _export(app, ui)
    if not paths:
        return
    hwnd = _orca_window() if reuse else None
    if hwnd:
        _send_to_window(hwnd, os.path.normpath(exe), paths)
    else:
        # Detached, with no inherited stdio: Orca must not hold Fusion's handles.
        subprocess.Popen([exe, *paths], cwd=os.path.dirname(exe), close_fds=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP)


def _open_new_orca(app, ui):
    _orca(app, ui, "Open in New Orca", reuse=False)


def _send_to_open_orca(app, ui):
    _orca(app, ui, "Send to Open Orca", reuse=True)


COMMANDS = (
    ("printerMcpSendToPrinter", "Send to Printer",
     "Export as 3MF to the printer inbox (selection or whole design)", _send),
    ("printerMcpOpenInOrca", "Open in New Orca",
     "Export as 3MF to the printer inbox and open it in a new OrcaSlicer window", _open_new_orca),
    ("printerMcpSendToOpenOrca", "Send to Open Orca",
     "Export as 3MF to the printer inbox and add it to the OrcaSlicer that is already open "
     "(opens Orca if it isn't running)", _send_to_open_orca),
)


class _Execute(adsk.core.CommandEventHandler):
    def __init__(self, action, title):
        super().__init__()
        self.action, self.title = action, title

    def notify(self, args):
        app = adsk.core.Application.get()
        ui = app.userInterface
        try:
            self.action(app, ui)
        except Exception:
            ui.messageBox(f"{self.title} failed:\n" + traceback.format_exc())


class _Created(adsk.core.CommandCreatedEventHandler):
    def __init__(self, action, title):
        super().__init__()
        self.action, self.title = action, title

    def notify(self, args):
        h = _Execute(self.action, self.title)
        args.command.execute.add(h)
        _handlers.append(h)


def run(context):
    ui = adsk.core.Application.get().userInterface
    try:
        for cmd_id, title, tip, action in COMMANDS:
            cmd = ui.commandDefinitions.itemById(cmd_id) or ui.commandDefinitions.addButtonDefinition(
                cmd_id, title, tip)
            h = _Created(action, title)
            cmd.commandCreated.add(h)
            _handlers.append(h)
            for pid in PANELS:
                panel = ui.allToolbarPanels.itemById(pid)
                if panel:
                    if not panel.controls.itemById(cmd_id):
                        ctrl = panel.controls.addCommand(cmd)
                        ctrl.isPromoted = pid == "SolidMakePanel"
                    break
    except Exception:
        ui.messageBox("Send to Printer add-in failed to start:\n" + traceback.format_exc())


def stop(context):
    ui = adsk.core.Application.get().userInterface
    for cmd_id, *_ in COMMANDS:
        for pid in PANELS:
            panel = ui.allToolbarPanels.itemById(pid)
            ctrl = panel and panel.controls.itemById(cmd_id)
            if ctrl:
                ctrl.deleteMe()
        cmd = ui.commandDefinitions.itemById(cmd_id)
        if cmd:
            cmd.deleteMe()
