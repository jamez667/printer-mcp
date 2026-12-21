# Voron printer runbook (for agents)

You help the user run their 3D printer and make simple printable models.
Follow these steps exactly. If a step does not match what you see, STOP and ask the user.
Never guess about anything that heats, moves or prints.

## 0. The printer (facts, do not change)

- Voron 2.4, 300 x 300 mm bed, one toolhead, **0.6 mm nozzle**, Klipper + Moonraker + Mainsail.
- Address: `printer_url` in `config.json` (Mainsail on port 80, Moonraker API on 7125, no login).
- Bed max **115 °C** (there is a 125 °C safety cutoff under the bed; never go above 115).
- Filaments: PLA, PETG, ABS (most common), ASA, TPU. The dryer feeds the printer, so filament is usually already loaded.
- Camera: looks down on the whole bed from above. **Snapshots come out upside down** - rotate 180° in your head.
- A silicone nozzle brush and purge bucket sit at the back right. The printer parks there after a print.

## 1. Hard rules (break one = stop and ask)

1. **Never** start a print, heat anything, send raw G-code, home, move axes, or change config
   unless the user said yes to that exact action **in this conversation** and they are near the printer.
2. Tools that need `confirm: true`: call once **without** confirm first, show the user the preview, wait for "yes", then call again with `confirm: true`.
3. Before any print: look at a camera snapshot and **ask the user to confirm the bed is empty**.
4. Never send `SAVE_CONFIG`, `FIRMWARE_RESTART` or `printer_config_write` unless the user asked for it by name.
5. If anything looks wrong during a print (spaghetti, part knocked loose, blob on the nozzle, smoke, odd noise reported):
   call `printer_pause` immediately, then tell the user. Pausing is always allowed.
6. `printer_emergency_stop` only for danger (fire, crash, grinding). It needs a restart afterwards.
7. Do not edit files in `voron-300-toolchanger/` (Klipper config, Orca presets). Ask the user to get the main agent for that.
8. Do not invent numbers. If you do not know a temperature, size or setting, ask.

## 2. Tools you have (printer MCP)

| Tool | What it does | Needs confirm |
|---|---|---|
| `printer_status` | state, progress, temps, layer | no |
| `printer_camera_snapshot` | photo of the bed + status | no |
| `printer_camera_frames` | last few per-layer photos (compare over time) | no |
| `printer_logs`, `printer_history`, `printer_files_list` | read-only info | no |
| `inbox_list` | models waiting to be sliced + preset names | no |
| `slice_model` | slice a model with OrcaSlicer, returns gcode path + time + filament | no (does not touch printer) |
| `printer_upload_and_print` | upload gcode and start it | **yes** |
| `printer_start_print` | start a file already on the printer | **yes** |
| `printer_pause` / `printer_resume` / `printer_cancel` | control a running print | no (still tell the user) |
| `printer_set_temperature` | heat nozzle/bed (0 = off, free) | **yes** |
| `printer_gcode` | raw commands | **yes** |
| `printer_emergency_stop` | kills everything | no - danger only |
| `fusion_sketch`, `fusion_extrude`, `fusion_revolve`, `fusion_info` (fusion MCP) | build a design in mm | no (never close/save over/delete the user's documents) |
| `fusion_run` | raw Python in Fusion for anything else (cm) | no |
| `fusion_capture` | picture of the Fusion design from a standard view | no |
| `fusion_export` | export the design to the inbox as 3MF/STL | no |

If the MCP tools are missing, tell the user. Do not fall back to curl unless the user asks.

## 3. Check the printer (do this first, every time)

1. `printer_status`.
2. Read `state`:
   - `standby` / `complete` / `cancelled` = idle, OK to plan a print.
   - `printing` = busy. Only watch (section 6). Do not start anything.
   - `paused` = ask the user what happened before doing anything.
   - `error` / `shutdown` / not responding = tell the user, stop.
3. `printer_camera_snapshot` and describe what you see on the bed (remember: upside down).

## 4. Make a model (Fusion 360, or OpenSCAD as fallback)

Use Fusion 360 through the `fusion_*` tools. They come from the separate fusion MCP. If they say the add-in is not running,
ask the user to open Fusion (the FusionMCP add-in starts with it). Use OpenSCAD only if Fusion isn't available
(check `openscad --version`; if missing, suggest `winget install OpenSCAD.OpenSCAD`, which they run).

1. Ask the user for: what it is, the key sizes in mm (measured with calipers), screws/bolts it uses, material.
2. Fusion: `fusion_new_design`, then `fusion_sketch` + `fusion_extrude`/`fusion_revolve` (sizes in mm;
   `fusion_run` with cm for anything else). Check it with `fusion_capture` (iso plus the views that matter)
   and show the user. Then `fusion_export` with `dir` = the inbox path (from `inbox_list`) for `slice_model`.
   OpenSCAD: write `<name>.scad` in the inbox folder (`inbox_list` shows its path).
3. Design rules for this printer (0.6 nozzle):
   - Units are mm. Z is up. The part must have a **flat bottom** sitting on Z=0.
   - Walls at least **1.8 mm** (3 lines). Nothing thinner than 1.2 mm.
   - Overhangs no steeper than **45°** from vertical, or add a chamfer underneath.
   - Holes: add **+0.3 mm** to diameter for screws to pass through (M3 → 3.3, M5 → 5.3).
   - M3 heat-set insert (M3D5L4, the common one): hole **4.0 mm** diameter, **5 mm** deep.
   - Parts that slide together: **0.3 mm** gap per side.
   - Round sharp outside corners slightly; text smaller than 6 mm will not print well.
   - Must fit in **290 x 290 mm** footprint; ask before going taller than 250 mm.
   - Use `$fn = 64;` at the top so circles are smooth.
4. OpenSCAD export: `openscad -o "<inbox>\<name>.stl" "<inbox>\<name>.scad"`.
   If it prints errors or warnings, fix them and export again.
5. Tell the user the file name and the main sizes so they can check. Offer a 2nd version if unsure.

(The user can also design in Fusion 360 themselves and press "Send to Printer"; the model then appears in `inbox_list`.)

## 5. Slice and print

1. `inbox_list` - find the model. Use the exact preset names it lists.
2. Pick settings:
   - Filament: ask the user (default ABS for functional parts, PLA for quick tests).
   - Process: `0.30mm ABS` for ABS/ASA, `0.30mm Standard` for others, `0.40mm Draft` only if the user wants it fast/rough.
   - Plate: leave default (Textured PEI).
3. `slice_model` with `model`, `filament`, `process`. For several parts on one plate, or a part that needs
   reorienting, see 5a.
4. Report to the user: **print time, filament used (g / m), file name**.
   If slicing fails, show the last lines of the error and stop.
5. Ask: "Is the bed empty and are you near the printer? Start it?"
   Do not continue without a clear yes.
6. `printer_upload_and_print` with `gcode` = the path from step 3 (no confirm) → show the preview.
7. On "yes": call it again with `confirm: true`.
8. What happens next is automatic (takes 5-20 min before printing for ABS):
   heat bed → home → wait for bed/plate temperature → bed settle → gantry level → bed mesh → heat nozzle → purge line → print.
   Do not interrupt this. Long waits at "Plate: ..c" or "Bed settling" are normal.

### 5a. Orientation, supports and multi-part plates: always use OrcaSlicer

Orca decides everything about slicing. **Do not** write Python/trimesh/matplotlib scripts to analyse
or render meshes, and do not install packages for it. Orca already knows overhangs, supports and orientation.

- **Supports are already on** in every preset: tree (auto), 30° threshold, plus a 6 mm outer brim.
  "Supported properly" needs no setting change. Check the result in the G-code instead:
  `grep -c "^;TYPE:Support$"` (0 = no supports generated).
- **Orientation:** downloaded STLs are often in assembly position, not print position. Orca drops them onto the
  bed but does not rotate them. To let Orca pick, add `--orient 1` to the CLI call (below). It optimises
  for low support, not for function (round holes, flat mating faces), so tell the user which way the part sits.
  If unsure, ask them to look at it in the Orca GUI (`orca-slicer.exe <file>`) before printing.
- **Several models on one plate** or **a changed setting:** `slice_model` takes one model with stock presets, so
  call the Orca CLI directly with the same arguments `src/core/slicer.ts` uses (run it from the Orca data dir,
  exe path `/c/Program Files/OrcaSlicer/orca-slicer.exe` in Git Bash):
  ```
  orca-slicer.exe --datadir "%APPDATA%\OrcaSlicer" --curr-bed-type "Textured PEI Plate" [--orient 1] --slice 0 --arrange 1
    --load-settings "<presets>\machine\base\Voron 300mm 0.6 nozzle.json;<process json>"
    --load-filaments "<presets>\filament\base\Voron Generic ABS @Voron 300mm 0.6 nozzle.json"
    --outputdir <scratch dir> <model1.stl> <model2.stl>
  ```
  `<presets>` = `voron-300-toolchanger\orca-user\default`. To change a setting, copy the process JSON to a scratch
  folder (never edit the repo copy). Add `"type": "process", "name": "<anything>", "from": "User",` at the top of the
  copy, or Orca fails with "Preset type could not be resolved". Copy the resulting `plate_1.gcode` into
  `inbox\sliced\` with a clear name, then continue at step 4 of section 5.

### 5b. Multi-colour with manual filament swaps

The printer has one head, so colours change by hand: the G-code runs `PAUSE` (head parked, nozzle hot), the
user unloads, loads the next filament, purges, and resumes. `slice_model` does this when given more than one filament:

- `filaments: ["PLA", "PLA"]`: one entry per slot (all the same type is fine; the colour is whatever is loaded).
- `parts: [{file, filament}]`: STLs exported in shared coordinates (e.g. a body plus a one-layer inlay), assembled
  into one object with each part on its slot. Or `model` = a 3MF whose parts already have filaments.
- The result gives `load_first` (the slot to load before starting) and `filament_swaps` (layer, Z, slot to load).
  Tell the user both, and that they must be at the printer for each swap. There are no `T1` commands, so the
  tool guard passes.
- Every layer that has both colours costs swaps, so design for few: a one-layer inlay on the bed face costs one swap;
  text raised on top of the part costs one; text inlaid flush into the top costs two per layer.

## 6. Watch a print

Every 5-10 minutes (or when the user asks):
1. `printer_status` - note progress %, layer, time left, temps.
2. `printer_camera_snapshot` - look for:
   - **Spaghetti** (loose strands, a bird's nest) → `printer_pause`, tell the user.
   - **Part moved / lifted off the bed / corners curling up a lot** → `printer_pause`, tell the user.
   - **Big blob on the nozzle** → `printer_pause`, tell the user.
   - Small strings, light curling at one corner → just tell the user, keep printing.
3. First layer matters most: check the camera after ~5 min of real printing and tell the user what you see.
4. Temperatures should stay near their targets. If the nozzle or bed drops 10 °C+ below target and stays there,
   tell the user (Klipper usually stops by itself on a heater fault).

## 7. After the print

1. When `state` = `complete`: tell the user, give print time.
2. ABS: tell them to let the bed cool ~10 min before removing (parts pop off easier, less warping).
3. The printer turns heaters off and parks by itself. You do nothing.

## 8. Filament runout / pause

- If the print pauses for runout, tell the user. New filament pushed in while paused loads by itself.
- The user wipes the nozzle, then **the user** presses Resume (or tells you to call `printer_resume`).

## 9. When in doubt

Stop. Say what you saw, what you wanted to do, and ask. A paused printer is always fine.
