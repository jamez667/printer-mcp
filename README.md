# printer-mcp

[![Listed on HardwareMCP](https://hardwaremcp.khanex.ai/badge.svg)](https://hardwaremcp.khanex.ai/servers/jamez667-printer-mcp/)

An MCP server that lets an AI agent run a **Klipper/Moonraker** 3D printer. It can watch prints, look through the
camera, slice with **OrcaSlicer** (including multi-colour with manual filament swaps), upload and print.
Anything that heats, moves or prints is behind a confirm gate.

No dependencies; Node 24+ runs the TypeScript directly. Front ends:
- **MCP over stdio**, e.g. for Claude Code.
- **MCP over HTTP**, which also records a frame per layer.
- **A [Pi](https://github.com/badlogic/pi-mono) extension.**

For CAD, pair it with [fusion-mcp](https://github.com/jamez667/fusion-mcp) (Autodesk Fusion) or
[openscad-mcp](https://github.com/jamez667/openscad-mcp), export to the inbox, then `slice_model`.

## Tools

| Group | Tools | Gate |
|---|---|---|
| Watch | `printer_status`, `printer_camera_snapshot`, `printer_camera_frames`, `printer_logs`, `printer_history`, `printer_files_list`, `printer_config_read`, `printer_timelapse_list`, `printer_timelapse_render` | free |
| Control | `printer_pause`, `printer_resume`, `printer_cancel`, `printer_emergency_stop` | free (they only make things safer) |
| Act | `printer_start_print`, `printer_upload_and_print`, `printer_set_temperature` (off is free), `printer_gcode`, `printer_config_write`, `printer_firmware_restart` | `confirm: true`. Without it the tool returns a preview, so the agent has to ask first |
| Slice | `inbox_list`, `slice_model` | free (does not touch the printer) |

- **Tool guard:** G-code that selects a tool outside `allowed_tools` (for example `T1` on a single-head printer) is always refused.
- **Multi-colour on one head:** give `slice_model` the `filaments` (one per slot) and `parts` (STLs in shared coordinates, each on a slot).
  - It assembles one OrcaSlicer 3MF and slices with a `PAUSE` at every colour change.
  - The result lists the filament to load first and each swap (layer, Z, filament to load).

## Setup

1. `cp config.example.json config.json` and fill it in:

   | Key | Meaning |
   |---|---|
   | `printer_name`, `notes` | What the agent is told about the printer (size, nozzle, anything special) |
   | `printer_url` | Moonraker base URL (no login supported) |
   | `allowed_tools` | Tool numbers G-code may use, `[0]` for a single head |
   | `inbox_dir`, `output_dir` | Where models wait, and where sliced G-code goes |
   | `orca.*` | OrcaSlicer exe and data dir, your preset folder (`machine/`, `process/`, `filament/`, each with `base/`), the machine preset name, default process, bed type, and filament aliases (`PLA` → preset name) |
   | `klipper_mirror_dir` | Optional local copy of the Klipper config that `printer_config_write` keeps in sync |
   | `http_port`, `timelapse` | HTTP mode settings |

   `PRINTER_MCP_CONFIG` points at another config file.
2. Hook it up:
   - Claude Code: `claude mcp add --scope user printer -- node "<path-to>/printer-mcp/src/mcp.ts"`
   - HTTP (`http://127.0.0.1:8095/mcp`) plus the per-layer frame recorder: `node src/mcp.ts --http [port]`.
     On Windows, `deploy/install-windows.ps1` registers it as a hidden logon task that logs to `%LOCALAPPDATA%\printer-mcp.log`.
   - Pi: add this repo to `~/.pi/agent/settings.json` `packages`.
3. Optional Fusion buttons: junction `fusion-addin/SendToPrinter` into `%APPDATA%\Autodesk\Autodesk Fusion 360\API\AddIns`. Solid > Make then gets three buttons, each exporting the selection or the whole design as 3MF to the inbox:
   - **Send to Printer:** export only.
   - **Open in New Orca:** opens the export in a new OrcaSlicer window.
   - **Send to Open Orca:** adds it to the running OrcaSlicer through Orca's single-instance hand-off, starting Orca if none is open.

`AGENT_RUNBOOK.md` is the author's step-by-step guide for a less capable agent driving a Voron. It's an example to adapt to your printer.

### Linux

Tested on Ubuntu 24.04 with OrcaSlicer 2.5.4. Slicing works without a display.

1. Download the OrcaSlicer AppImage. Without FUSE 2, unpack it with `./OrcaSlicer*.AppImage --appimage-extract`, move `squashfs-root` somewhere permanent and use its `AppRun` as `orca.exe`.
2. Install the libraries it needs: `sudo apt install libwebkit2gtk-4.1-0 libgstreamer-plugins-base1.0-0 libsecret-1-0`
3. Set `orca.data_dir` to `/home/<you>/.config/OrcaSlicer`. Use absolute paths in `config.json`; `~` is not expanded.
4. If Orca's GUI has never run, the data dir is empty and slicing fails with "can not resolve preset". Link both folders:

   ```bash
   mkdir -p ~/.config/OrcaSlicer
   ln -s <unpacked AppImage>/resources/profiles ~/.config/OrcaSlicer/system
   ln -s <folder containing default/> ~/.config/OrcaSlicer/user
   ```

   `user` must lead to the same presets as `orca.presets_dir` (`presets_dir` is its `default/` folder). Presets saved in Orca are then written there.
5. In Pi, the server can also be added over MCP: `pi mcp add printer --exposure direct -- node <path-to>/printer-mcp/src/mcp.ts`. Use this or the extension, not both.

## Camera

`printer_camera_snapshot` returns the webcam image to vision-capable agents. In HTTP mode the server saves one frame per layer to `<inbox>/frames/<job>/`. `printer_camera_frames` returns the last few, for spotting stringing or spaghetti over time. `printer_timelapse_render` needs ffmpeg.

## Tests

- `npm test`: unit tests for the tool guard and the multi-part 3MF and swap parsing.
- `node test/smoke.mjs [dir]`: read-only check against a live printer.
