// Loads config.json from the repo root (copy config.example.json). PRINTER_MCP_CONFIG overrides the path.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface OrcaCfg {
  exe: string;
  data_dir: string;
  presets_dir: string;
  printer: string;
  default_process: string;
  bed_type: string;
  filaments: Record<string, string>;
}

export interface Config {
  printer_name: string; // shown to the agent, e.g. "Voron 2.4 300 (single head, 0.6 nozzle)"
  notes?: string; // extra facts for the agent, e.g. how tool changes work on this printer
  printer_url: string;
  allowed_tools: number[];
  http_port: number;
  inbox_dir: string;
  output_dir: string;
  frames_dir: string;
  klipper_mirror_dir?: string; // local copy of the Klipper config that printer_config_write keeps in sync
  timelapse: { enabled: boolean; min_interval_s: number; poll_s: number };
  orca: OrcaCfg;
}

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function loadConfig(): Config {
  const file = process.env.PRINTER_MCP_CONFIG ?? path.join(repoRoot, 'config.json');
  if (!fs.existsSync(file)) throw new Error(`No config at ${file}. Copy config.example.json to config.json and fill it in.`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    printer_name: 'Klipper printer',
    frames_dir: path.join(raw.inbox_dir ?? repoRoot, 'frames'),
    ...raw,
    timelapse: { enabled: true, min_interval_s: 5, poll_s: 3, ...raw.timelapse },
  };
}
