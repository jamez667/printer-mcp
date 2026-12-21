// Inbox listing and OrcaSlicer CLI slicing with the repo's presets.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { Config } from './config.ts';
import { toolViolations } from './guard.ts';
import { filamentSwaps, writeMultiPart3mf, type Part } from './mm3mf.ts';

const MODEL_EXT = /\.(3mf|stl|step|stp|obj)$/i;

export function listInbox(cfg: Config) {
  fs.mkdirSync(cfg.inbox_dir, { recursive: true });
  return fs
    .readdirSync(cfg.inbox_dir)
    .filter((f) => MODEL_EXT.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(cfg.inbox_dir, f));
      return { file: f, modified: st.mtime.toLocaleString(), kb: Math.round(st.size / 1024), t: st.mtimeMs };
    })
    .sort((a, b) => b.t - a.t)
    .map(({ t, ...rest }) => rest);
}

export function listPresets(cfg: Config) {
  const at = ` @${cfg.orca.printer}.json`;
  const names = (kind: string) =>
    fs.readdirSync(path.join(cfg.orca.presets_dir, kind, 'base')).filter((f) => f.endsWith(at)).map((f) => f.slice(0, -at.length));
  return { processes: names('process'), filaments: names('filament'), filament_aliases: cfg.orca.filaments };
}

function presetFile(cfg: Config, kind: 'machine' | 'process' | 'filament', name: string) {
  const file = kind === 'machine'
    ? path.join(cfg.orca.presets_dir, 'machine', 'base', `${name}.json`)
    : path.join(cfg.orca.presets_dir, kind, 'base', `${name} @${cfg.orca.printer}.json`);
  if (!fs.existsSync(file)) throw new Error(`No ${kind} preset "${name}". Available: ${JSON.stringify(listPresets(cfg))}`);
  return file;
}

function resolveModel(cfg: Config, model: string) {
  const p = path.isAbsolute(model) ? model : path.join(cfg.inbox_dir, model);
  if (!fs.existsSync(p)) throw new Error(`Model not found: ${p}`);
  return p;
}

export interface SliceOptions {
  model?: string;
  filament?: string; // alias (PLA/PETG/...) or full preset name
  filaments?: string[]; // one per filament slot; more than one = manual-swap multi-colour
  parts?: Part[]; // STLs sharing coordinates, assembled into one object
  name?: string; // output name when slicing parts
  process?: string; // e.g. "0.20mm Standard"
  plate?: string; // Orca bed type, picks the filament's bed temperature
}

// A preset copy for manual-swap multi-colour on this single-head printer: Orca writes the
// change-filament G-code (PAUSE) instead of T<n>, and no prime tower is needed.
function manualSwapPresets(work: string, machine: string, proc: string) {
  const m = JSON.parse(fs.readFileSync(machine, 'utf8'));
  Object.assign(m, {
    type: 'machine',
    single_extruder_multi_material: '1',
    manual_filament_change: '1',
    change_filament_gcode: 'M117 Load filament {next_extruder + 1}\nPAUSE',
  });
  const p = JSON.parse(fs.readFileSync(proc, 'utf8'));
  Object.assign(p, { type: 'process', enable_prime_tower: '0' });
  const out = [path.join(work, 'machine.json'), path.join(work, 'process.json')];
  fs.writeFileSync(out[0], JSON.stringify(m, null, 4));
  fs.writeFileSync(out[1], JSON.stringify(p, null, 4));
  return out;
}

export async function slice(cfg: Config, o: SliceOptions) {
  if (!o.model === !o.parts?.length) throw new Error('Give either model or parts.');
  const filamentNames = (o.filaments?.length ? o.filaments : [o.filament ?? 'PLA']).map((f) => cfg.orca.filaments[f.toUpperCase()] ?? f);
  const filamentName = filamentNames[0];
  const multi = filamentNames.length > 1;
  for (const p of o.parts ?? []) {
    if (!Number.isInteger(p.filament) || p.filament < 1 || p.filament > filamentNames.length)
      throw new Error(`Part ${p.file} uses filament ${p.filament}, but ${filamentNames.length} filament(s) are given.`);
  }
  const processName = o.process ?? cfg.orca.default_process;
  let machine = presetFile(cfg, 'machine', cfg.orca.printer);
  let proc = presetFile(cfg, 'process', processName);
  const fil = filamentNames.map((f) => presetFile(cfg, 'filament', f)).join(';');

  const work = path.join(cfg.output_dir, `.work-${Date.now()}`);
  fs.mkdirSync(work, { recursive: true });
  let model: string;
  if (o.parts?.length) {
    const parts = o.parts.map((p) => ({ ...p, file: resolveModel(cfg, p.file) }));
    const name = o.name ?? path.basename(parts[0].file).replace(MODEL_EXT, '');
    model = path.join(cfg.inbox_dir, `${name}.3mf`);
    writeMultiPart3mf(model, name, parts);
  } else model = resolveModel(cfg, o.model!);
  if (multi) [machine, proc] = manualSwapPresets(work, machine, proc);

  const base = path.basename(model).replace(MODEL_EXT, '');
  // Alias (PLA) when the preset has one, else the full preset name
  const short = (f: string) => (Object.keys(cfg.orca.filaments).find((k) => cfg.orca.filaments[k] === f) ?? f).replace(/\W+/g, '');
  const tag = `${base}_${[...new Set(filamentNames.map(short))].join('-')}${multi ? `_${filamentNames.length}color` : ''}_${processName.split('mm')[0]}mm`;

  const plate = o.plate ?? cfg.orca.bed_type;
  const args = ['--datadir', cfg.orca.data_dir, '--curr-bed-type', plate, '--slice', '0', '--arrange', '1',
    '--load-settings', `${machine};${proc}`, '--load-filaments', fil, '--outputdir', work, model];
  const log = await new Promise<{ code: number; out: string }>((resolve, reject) => {
    const p = spawn(cfg.orca.exe, args, { cwd: cfg.orca.data_dir, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', reject);
    const kill = setTimeout(() => p.kill(), 10 * 60_000);
    p.on('close', (code) => (clearTimeout(kill), resolve({ code: code ?? -1, out })));
  });
  const produced = fs.readdirSync(work).filter((f) => f.endsWith('.gcode'));
  if (log.code !== 0 || !produced.length) {
    fs.rmSync(work, { recursive: true, force: true });
    throw new Error(`Orca slice failed (exit ${log.code}): ${log.out.slice(-1500)}`);
  }
  if (produced.length > 1) throw new Error(`Model produced ${produced.length} plates; slice one plate at a time (left in ${work}).`);

  const gcodePath = path.join(cfg.output_dir, `${tag}.gcode`);
  fs.rmSync(gcodePath, { force: true });
  fs.renameSync(path.join(work, produced[0]), gcodePath);
  fs.rmSync(work, { recursive: true, force: true });

  const g = fs.readFileSync(gcodePath, 'utf8');
  const pick = (re: RegExp) => re.exec(g)?.[1]?.trim();
  const common = {
    gcode: gcodePath,
    process: processName,
    plate,
    estimated_time: pick(/; estimated printing time \(normal mode\) = (.+)/),
    print_start: pick(/^(PRINT_START .*)$/m),
    tool_violations: toolViolations(g, cfg.allowed_tools),
  };
  if (!multi) {
    return {
      ...common,
      filament: filamentName,
      filament_g: Number(pick(/; filament used \[g\] = ([\d.]+)/)),
      filament_m: +(Number(pick(/; filament used \[mm\] = ([\d.]+)/)) / 1000).toFixed(2),
    };
  }
  const perSlot = (re: RegExp) => (pick(re) ?? '').split(',').map(Number);
  const grams = perSlot(/; filament used \[g\] = (.+)/);
  const mm = perSlot(/; filament used \[mm\] = (.+)/);
  // The tool change Orca records before layer 1 is the filament to have loaded at the start.
  const first = /; MANUAL_TOOL_CHANGE T(\d+)/.exec(g.slice(0, g.indexOf(';LAYER_CHANGE')));
  const swaps = filamentSwaps(g);
  return {
    ...common,
    ...(o.parts?.length ? { model_3mf: model } : {}),
    filaments: filamentNames.map((f, i) => ({ slot: i + 1, preset: f, g: grams[i] || 0, m: +((mm[i] || 0) / 1000).toFixed(2) })),
    load_first: first ? +first[1] + 1 : 1,
    filament_swaps: swaps,
    swap_note: `${swaps.length} manual swap(s). At each one the printer runs PAUSE (head parked, nozzle hot): unload, load the filament named, purge until clean, then RESUME.`,
  };
}
