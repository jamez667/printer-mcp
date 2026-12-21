// The tool table. Every front end (MCP stdio/HTTP, Pi) registers these.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Config } from './config.ts';
import { listInbox, listPresets, slice } from './slicer.ts';
import { Moonraker } from './moonraker.ts';
import { snapshot, listJobs, latestFrames, renderTimelapse, TimelapseRecorder, type Frame } from './camera.ts';
import { assertTools, toolViolations, preview } from './guard.ts';

export interface ToolResult {
  data?: unknown;
  images?: Frame[];
}

export interface Tool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, any>; required?: string[] };
  /** Free tools never change printer state, or only make it safer (pause/cancel). */
  free: boolean;
  run(args: Record<string, any>): Promise<ToolResult>;
}

const confirmProp = { type: 'boolean', description: 'Must be true to act. Without it the tool returns a preview only. Ask the user first.' };
const obj = (properties: Record<string, any> = {}, required: string[] = []) => ({ type: 'object' as const, properties, required });

export interface Ctx {
  cfg: Config;
  mr: Moonraker;
  recorder?: TimelapseRecorder;
}

export function createContext(cfg: Config): Ctx {
  return { cfg, mr: new Moonraker(cfg.printer_url) };
}

const HEATER_MAX: Record<string, number> = { extruder: 300, heater_bed: 115 };

export function buildTools(ctx: Ctx): Tool[] {
  const { cfg, mr } = ctx;

  async function status() {
    const names = await mr.objects();
    const temps = names.filter((n) => /^(extruder\d*|heater_bed|temperature_sensor Chamber)$/.test(n));
    const s = await mr.query(['print_stats', 'virtual_sdcard', 'display_status', 'toolchanger', 'idle_timeout',
      'webhooks', 'gcode_move', 'fan_generic T0_partfan', 'fan_generic filter', 'fan_generic exhaust', ...temps]);
    const ps = s.print_stats;
    const heaters: Record<string, unknown> = {};
    for (const t of temps) {
      const h = s[t];
      if (h.target || /^(extruder|heater_bed|temperature_sensor Chamber)$/.test(t))
        heaters[t.replace('temperature_sensor ', '').toLowerCase()] = h.target === undefined
          ? +h.temperature.toFixed(1) : { temp: +h.temperature.toFixed(1), target: h.target };
    }
    let meta: any = null;
    if (ps.filename) meta = await mr.get(`/server/files/metadata?filename=${encodeURIComponent(ps.filename)}`).catch(() => null);
    const progress = s.virtual_sdcard.progress ?? 0;
    const z = s.gcode_move.gcode_position[2];
    const layer = ps.info?.current_layer ?? (meta?.layer_height ? Math.max(1, Math.round((z - (meta.first_layer_height ?? meta.layer_height)) / meta.layer_height) + 1) : null);
    const totalLayers = ps.info?.total_layer ?? (meta?.object_height && meta?.layer_height ? Math.round(meta.object_height / meta.layer_height) : null);
    const remaining = meta?.estimated_time && progress > 0 ? Math.max(0, meta.estimated_time * (1 - progress)) : null;
    return {
      klippy: s.webhooks.state,
      message: s.webhooks.state === 'ready' ? undefined : s.webhooks.state_message,
      state: ps.state,
      file: ps.filename || null,
      progress_pct: +(progress * 100).toFixed(1),
      layer: layer && totalLayers ? `${layer}/${totalLayers}` : layer,
      z: +z.toFixed(2),
      elapsed_min: +(ps.print_duration / 60).toFixed(1),
      remaining_min: remaining === null ? null : +(remaining / 60).toFixed(0),
      filament_used_m: +(ps.filament_used / 1000).toFixed(2),
      active_tool: s.toolchanger?.tool ?? null,
      toolchanger_status: s.toolchanger?.status,
      heaters,
      fans: {
        part: s['fan_generic T0_partfan']?.speed,
        filter: s['fan_generic filter']?.speed,
        exhaust: s['fan_generic exhaust']?.speed,
      },
      idle: s.idle_timeout.state,
      display: s.display_status.message || undefined,
      print_message: ps.message || undefined,
      timelapse: ctx.recorder?.status(),
    };
  }

  async function readGcodeFile(filename: string) {
    const { data } = await mr.bytes(`/server/files/gcodes/${encodeURIComponent(filename).replace(/%2F/g, '/')}`, {}, 120_000);
    return data.toString('utf8');
  }

  const tools: Tool[] = [
    // ---------- watch ----------
    {
      name: 'printer_status',
      description: `${cfg.printer_name} state: print state, file, progress, layer, time left, temperatures, active tool, fans.`,
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: await status() }),
    },
    {
      name: 'printer_camera_snapshot',
      description: 'Current webcam image of the printer (JPEG). Use it to look at the print: stringing, spaghetti, warping, blobs, layer shifts, first-layer adhesion.',
      inputSchema: obj({ with_status: { type: 'boolean', description: 'Also return printer_status (default true).' } }),
      free: true,
      run: async (a) => ({ images: [await snapshot(mr)], data: a.with_status === false ? undefined : await status() }),
    },
    {
      name: 'printer_camera_frames',
      description: 'Last N per-layer frames captured during a print (oldest first). Compare them to spot stringing growing, detached parts or spaghetti over time. Frames are only captured while the HTTP server runs.',
      inputSchema: obj({
        count: { type: 'number', description: 'Frames to return, 1-8 (default 4).' },
        job: { type: 'string', description: 'Job folder from printer_timelapse_list (default: newest).' },
      }),
      free: true,
      run: async (a) => {
        const images = latestFrames(cfg.frames_dir, a.job, Math.min(8, Math.max(1, a.count ?? 4)));
        return { images, data: images.length ? undefined : 'No frames captured yet.' };
      },
    },
    {
      name: 'printer_timelapse_list',
      description: 'Captured timelapse jobs with frame counts and rendered video paths.',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: { recorder: ctx.recorder?.status() ?? 'not running (stdio mode)', jobs: listJobs(cfg.frames_dir).slice(0, 20) } }),
    },
    {
      name: 'printer_timelapse_render',
      description: 'Render a captured job to MP4 with ffmpeg (local file only).',
      inputSchema: obj({
        job: { type: 'string', description: 'Job folder (default: newest).' },
        fps: { type: 'number', description: 'Frames per second (default 30).' },
      }),
      free: true,
      run: async (a) => ({ data: renderTimelapse(cfg.frames_dir, a.job, a.fps ?? 30) }),
    },
    {
      name: 'printer_logs',
      description: 'Recent G-code console (commands and responses, incl. errors). Optionally the tail of klippy.log.',
      inputSchema: obj({
        count: { type: 'number', description: 'Console lines (default 50).' },
        klippy_log_kb: { type: 'number', description: 'Also return this many KB from the end of klippy.log (max 200).' },
        filter: { type: 'string', description: 'Regex; only matching lines are returned.' },
      }),
      free: true,
      run: async (a) => {
        const re = a.filter ? new RegExp(a.filter, 'i') : null;
        const store = await mr.get<{ gcode_store: any[] }>(`/server/gcode_store?count=${Math.min(1000, a.count ?? 50)}`);
        const console_ = store.gcode_store
          .map((g) => `${new Date(g.time * 1000).toLocaleTimeString()} ${g.type === 'command' ? '>' : '<'} ${g.message}`)
          .filter((l) => !re || re.test(l));
        let klippy: string | undefined;
        if (a.klippy_log_kb) {
          const text = await mr.tail('logs/klippy.log', Math.min(200, a.klippy_log_kb) * 1024);
          klippy = re ? text.split('\n').filter((l) => re.test(l)).join('\n') : text;
        }
        return { data: { console: console_, klippy_log: klippy } };
      },
    },
    {
      name: 'printer_history',
      description: 'Recent print jobs: file, status (completed/cancelled/error), duration, filament.',
      inputSchema: obj({ limit: { type: 'number', description: 'Default 10.' } }),
      free: true,
      run: async (a) => {
        const h = await mr.get<{ jobs: any[] }>(`/server/history/list?limit=${a.limit ?? 10}&order=desc`);
        return {
          data: h.jobs.map((j) => ({
            file: j.filename,
            status: j.status,
            started: new Date(j.start_time * 1000).toLocaleString(),
            print_min: +(j.print_duration / 60).toFixed(1),
            filament_m: +(j.filament_used / 1000).toFixed(2),
            filament: j.metadata?.filament_type,
          })),
        };
      },
    },
    {
      name: 'printer_files_list',
      description: 'G-code files on the printer, newest first, with slicer estimates.',
      inputSchema: obj({ limit: { type: 'number', description: 'Default 20.' } }),
      free: true,
      run: async (a) => {
        const files = await mr.get<any[]>('/server/files/list?root=gcodes');
        files.sort((x, y) => y.modified - x.modified);
        return { data: files.slice(0, a.limit ?? 20).map((f) => ({ path: f.path, modified: new Date(f.modified * 1000).toLocaleString(), mb: +(f.size / 1e6).toFixed(1) })) };
      },
    },
    {
      name: 'printer_config_read',
      description: 'Read a Klipper config file from the printer (e.g. printer.cfg, macros/start_end.cfg). Without a path, lists the config files.',
      inputSchema: obj({ path: { type: 'string', description: 'Path under the config root.' } }),
      free: true,
      run: async (a) => {
        if (!a.path) {
          const files = await mr.get<any[]>('/server/files/list?root=config');
          return { data: files.map((f) => f.path).filter((p) => /\.(cfg|conf)$/.test(p)).sort() };
        }
        const { data } = await mr.bytes(`/server/files/config/${a.path.split('/').map(encodeURIComponent).join('/')}`);
        return { data: data.toString('utf8') };
      },
    },

    // ---------- control (free: they only stop things) ----------
    {
      name: 'printer_pause',
      description: 'Pause the current print.',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: await mr.post('/printer/print/pause') }),
    },
    {
      name: 'printer_resume',
      description: 'Resume a paused print. Check the camera first if it was paused for a problem.',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: await mr.post('/printer/print/resume') }),
    },
    {
      name: 'printer_cancel',
      description: 'Cancel the current print (runs CANCEL_PRINT: heaters off, park).',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: await mr.post('/printer/print/cancel') }),
    },
    {
      name: 'printer_emergency_stop',
      description: 'EMERGENCY STOP (M112). Kills motors and heaters immediately; needs FIRMWARE_RESTART after. Only for crashes, fire risk or collisions.',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: await mr.post('/printer/emergency_stop') }),
    },

    // ---------- control (guarded) ----------
    {
      name: 'printer_start_print',
      description: 'Start printing a G-code file already on the printer. Checked for disabled tools. Requires confirm: true.',
      inputSchema: obj({ filename: { type: 'string' }, confirm: confirmProp }, ['filename']),
      free: false,
      run: async (a) => {
        const st = (await mr.query(['print_stats'])).print_stats.state;
        const violations = toolViolations(await readGcodeFile(a.filename), cfg.allowed_tools);
        if (violations.length) throw new Error(`Refused: ${a.filename} uses disabled tools: ${JSON.stringify(violations.slice(0, 5))}`);
        if (st === 'printing' || st === 'paused') throw new Error(`Printer is ${st}; cancel or wait first.`);
        if (!a.confirm) return { data: preview('start_print', { filename: a.filename, printer_state: st }) };
        return { data: await mr.post(`/printer/print/start?filename=${encodeURIComponent(a.filename)}`) };
      },
    },
    {
      name: 'printer_set_temperature',
      description: 'Set a heater target (extruder = the nozzle, heater_bed). Target 0 turns it off and needs no confirm.',
      inputSchema: obj({
        heater: { type: 'string', enum: ['extruder', 'heater_bed'] },
        target: { type: 'number', description: '°C' },
        confirm: confirmProp,
      }, ['heater', 'target']),
      free: false,
      run: async (a) => {
        const max = HEATER_MAX[a.heater];
        if (max === undefined) throw new Error(`Unknown or disabled heater ${a.heater}`);
        if (!(a.target >= 0 && a.target <= max)) throw new Error(`${a.heater} target must be 0-${max}`);
        const cmd = `SET_HEATER_TEMPERATURE HEATER=${a.heater} TARGET=${a.target}`;
        if (a.target > 0 && !a.confirm) return { data: preview('set_temperature', { gcode: cmd }) };
        await mr.gcode(cmd);
        return { data: { ok: true, gcode: cmd } };
      },
    },
    {
      name: 'printer_gcode',
      description: 'Run raw G-code / Klipper commands. Disabled tools are refused. Requires confirm: true.',
      inputSchema: obj({ script: { type: 'string' }, confirm: confirmProp }, ['script']),
      free: false,
      run: async (a) => {
        assertTools(a.script, cfg.allowed_tools);
        if (!a.confirm) return { data: preview('gcode', { script: a.script }) };
        const before = Date.now() / 1000;
        await mr.gcode(a.script);
        const store = await mr.get<{ gcode_store: any[] }>('/server/gcode_store?count=50');
        return { data: { ok: true, responses: store.gcode_store.filter((g) => g.time >= before - 1 && g.type === 'response').map((g) => g.message) } };
      },
    },

    // ---------- pipeline: inbox -> Orca -> printer ----------
    {
      name: 'inbox_list',
      description: 'Models waiting in the inbox (CAD exports land here, e.g. the Fusion "Send to Printer" button), newest first, plus available Orca process/filament presets.',
      inputSchema: obj(),
      free: true,
      run: async () => ({ data: { inbox: cfg.inbox_dir, models: listInbox(cfg).slice(0, 30), presets: listPresets(cfg) } }),
    },
    {
      name: 'slice_model',
      description:
        `Slice a model with OrcaSlicer using the "${cfg.orca.printer}" presets. ` + 'Returns the local G-code path, time and filament estimates. Does not touch the printer. ' +
        'Multi-colour with manual swaps: give `filaments` (one per slot) and either `parts` (STLs in shared coordinates, each on a slot, e.g. a body plus a first-layer inlay) ' +
        'or a 3MF whose parts already have filaments. The G-code pauses (PAUSE) at each swap instead of changing tools; the result lists the filament to load first and every swap.',
      inputSchema: obj({
        model: { type: 'string', description: 'File name in the inbox, or an absolute path (.3mf/.stl/.step). Or use parts.' },
        parts: {
          type: 'array',
          description: 'Instead of model: STL files (inbox name or absolute path) in shared coordinates, assembled into one object. Each gets a 1-based filament slot.',
          items: obj({ file: { type: 'string' }, filament: { type: 'integer', minimum: 1 } }, ['file', 'filament']),
        },
        name: { type: 'string', description: 'Name for the assembled parts (default: first part file name).' },
        filament: { type: 'string', description: 'PLA (default), PETG, ABS, ASA, TPU, or a full filament preset name.' },
        filaments: { type: 'array', items: { type: 'string' }, description: 'One filament per slot (alias or preset name) for multi-colour manual-swap prints. Overrides filament.' },
        process: { type: 'string', description: 'Process preset: "0.30mm Standard" (default), "0.30mm ABS" (ABS/ASA), "0.40mm Draft" (fast, rough).' },
        plate: { type: 'string', enum: ['Textured PEI Plate', 'High Temp Plate', 'Engineering Plate', 'Cool Plate'], description: 'Build plate (sets bed temp). Default from config.' },
      }),
      free: true,
      run: async (a) => ({
        data: await slice(cfg, { model: a.model, parts: a.parts, name: a.name, filament: a.filament, filaments: a.filaments, process: a.process, plate: a.plate }),
      }),
    },
    {
      name: 'printer_upload_and_print',
      description: 'Upload a local G-code file (e.g. from slice_model) to the printer and optionally start it. Checked for disabled tools. Requires confirm: true.',
      inputSchema: obj({
        gcode: { type: 'string', description: 'Local .gcode path.' },
        start: { type: 'boolean', description: 'Start printing after upload (default true).' },
        confirm: confirmProp,
      }, ['gcode']),
      free: false,
      run: async (a) => {
        const text = fs.readFileSync(a.gcode, 'utf8');
        assertTools(text, cfg.allowed_tools);
        const start = a.start !== false;
        const st = (await mr.query(['print_stats'])).print_stats.state;
        if (start && (st === 'printing' || st === 'paused')) throw new Error(`Printer is ${st}; cancel or wait first.`);
        const name = path.basename(a.gcode);
        const est = /; estimated printing time \(normal mode\) = (.+)/.exec(text)?.[1];
        if (!a.confirm) return { data: preview(start ? 'upload_and_print' : 'upload', { file: name, printer_state: st, estimated_time: est, print_start: /^(PRINT_START .*)$/m.exec(text)?.[1] }) };
        const form = new FormData();
        form.append('root', 'gcodes');
        if (start) form.append('print', 'true');
        form.append('file', new Blob([text]), name);
        const res = await fetch(`${mr.base}/server/files/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(300_000) });
        if (!res.ok) throw new Error(`upload failed: ${res.status} ${await res.text()}`);
        return { data: { ok: true, file: name, started: start, result: await res.json() } };
      },
    },

    // ---------- Klipper config ----------
    {
      name: 'printer_config_write',
      description: 'Replace a Klipper config file on the printer. Printer must be idle. Without confirm returns a diff against the live file. On confirm it uploads, copies it into klipper_mirror_dir (if configured), and you then need printer_firmware_restart.',
      inputSchema: obj({
        path: { type: 'string', description: 'Path under the config root, e.g. macros/start_end.cfg' },
        content: { type: 'string', description: 'Full new file content.' },
        confirm: confirmProp,
      }, ['path', 'content']),
      free: false,
      run: async (a) => {
        if (!/^[\w./-]+\.cfg$/.test(a.path) || a.path.includes('..')) throw new Error('path must be a .cfg under the config root');
        await assertIdle();
        const live = await mr.bytes(`/server/files/config/${a.path}`).then((r) => r.data.toString('utf8'), () => '');
        const diff = textDiff(live, a.content, a.path);
        if (!diff) return { data: 'No change.' };
        if (!a.confirm) return { data: preview('config_write', { path: a.path, diff }) };
        const form = new FormData();
        form.append('root', 'config');
        if (a.path.includes('/')) form.append('path', path.posix.dirname(a.path));
        form.append('file', new Blob([a.content]), path.posix.basename(a.path));
        const res = await fetch(`${mr.base}/server/files/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`upload failed: ${res.status} ${await res.text()}`);
        let mirror: string | null = null;
        if (cfg.klipper_mirror_dir) {
          mirror = path.join(cfg.klipper_mirror_dir, ...a.path.split('/'));
          fs.mkdirSync(path.dirname(mirror), { recursive: true });
          fs.writeFileSync(mirror, a.content);
        }
        return { data: { ok: true, path: a.path, mirrored_to: mirror, next: 'printer_firmware_restart (confirm), then printer_logs to check for config errors' } };
      },
    },
    {
      name: 'printer_firmware_restart',
      description: 'FIRMWARE_RESTART Klipper (reloads config). Printer must be idle. Requires confirm: true.',
      inputSchema: obj({ confirm: confirmProp }),
      free: false,
      run: async (a) => {
        await assertIdle();
        if (!a.confirm) return { data: preview('firmware_restart', {}) };
        await mr.post('/printer/firmware_restart');
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 2000));
          const info = await mr.get<any>('/printer/info').catch(() => null);
          if (info && info.state !== 'startup') return { data: { state: info.state, message: info.state_message } };
        }
        return { data: 'Restart sent; Klipper still starting. Check printer_status.' };
      },
    },
  ];

  async function assertIdle() {
    const s = await mr.query(['print_stats', 'webhooks']);
    if (s.print_stats.state === 'printing' || s.print_stats.state === 'paused')
      throw new Error(`Refused: printer is ${s.print_stats.state}.`);
  }

  return tools;
}

/** Unified diff via git (works without a repo). */
function textDiff(oldText: string, newText: string, label: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'printer-mcp-'));
  const a = path.join(dir, 'live'), b = path.join(dir, 'new');
  fs.writeFileSync(a, oldText);
  fs.writeFileSync(b, newText);
  const r = spawnSync('git', ['diff', '--no-index', '--no-color', '-U2', a, b], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return r.stdout.replace(/^diff --git.*\n(index.*\n)?/, '').replace(/^--- .*$/m, `--- live/${label}`).replace(/^\+\+\+ .*$/m, `+++ new/${label}`);
}

/** Shared dispatcher with uniform error handling. */
export async function callTool(tools: Tool[], name: string, args: Record<string, any>) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`unknown tool ${name}`);
  return t.run(args ?? {});
}
