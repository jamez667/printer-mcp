// Webcam snapshots, per-job frame capture (timelapse) and rendering.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Moonraker } from './moonraker.ts';

export interface Frame {
  data: Buffer;
  mimeType: string;
}

export async function snapshot(mr: Moonraker): Promise<Frame> {
  const cams = (await mr.get<{ webcams: any[] }>('/server/webcams/list')).webcams;
  const cam = cams.find((c) => c.enabled !== false) ?? cams[0];
  if (!cam) throw new Error('no webcam configured in Moonraker');
  const url: string = cam.snapshot_url;
  const { data, type } = url.startsWith('http')
    ? await fetch(url, { signal: AbortSignal.timeout(10_000) }).then(async (r) => ({
        data: Buffer.from(await r.arrayBuffer()),
        type: r.headers.get('content-type') ?? '',
      }))
    : await mr.bytes(url);
  return { data, mimeType: type.split(';')[0] || 'image/jpeg' };
}

// ---- frame store: <frames_dir>/<job>/00001.jpg ----

export function listJobs(framesDir: string) {
  if (!fs.existsSync(framesDir)) return [];
  return fs
    .readdirSync(framesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = path.join(framesDir, d.name);
      const frames = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort();
      const video = fs.readdirSync(dir).find((f) => f.endsWith('.mp4'));
      return { job: d.name, dir, frames: frames.length, video: video ? path.join(dir, video) : null };
    })
    .sort((a, b) => b.job.localeCompare(a.job));
}

export function latestFrames(framesDir: string, job: string | undefined, count: number): Frame[] {
  const j = job ? listJobs(framesDir).find((x) => x.job === job) : listJobs(framesDir)[0];
  if (!j) return [];
  const files = fs.readdirSync(j.dir).filter((f) => f.endsWith('.jpg')).sort().slice(-count);
  return files.map((f) => ({ data: fs.readFileSync(path.join(j.dir, f)), mimeType: 'image/jpeg' }));
}

export function renderTimelapse(framesDir: string, job: string | undefined, fps: number) {
  const j = job ? listJobs(framesDir).find((x) => x.job === job) : listJobs(framesDir)[0];
  if (!j) throw new Error('no captured jobs');
  if (j.frames < 2) throw new Error(`${j.job} has only ${j.frames} frame(s)`);
  const out = path.join(j.dir, `${j.job}.mp4`);
  const r = spawnSync(
    'ffmpeg',
    ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', path.join(j.dir, '%05d.jpg'),
     '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', out],
    { encoding: 'utf8' },
  );
  if (r.error) throw new Error(`ffmpeg not available: ${r.error.message} (winget install Gyan.FFmpeg)`);
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  return { job: j.job, frames: j.frames, video: out, seconds: +(j.frames / fps).toFixed(1) };
}

// ---- recorder: runs inside the long-lived HTTP server ----

/**
 * Captures one frame per layer while a print runs. Layer changes come from
 * print_stats.info.current_layer when the slicer sets it, otherwise from Z:
 * a new Z must be seen on two consecutive polls so Z-hops don't count.
 */
export class TimelapseRecorder {
  private job: string | null = null;
  private dir = '';
  private n = 0;
  private lastLayer = -1;
  private lastZ = -Infinity;
  private pendingZ: number | null = null;
  private lastShot = 0;
  private timer: NodeJS.Timeout | null = null;
  private mr: Moonraker;
  private framesDir: string;
  private opts: { min_interval_s: number; poll_s: number };

  constructor(mr: Moonraker, framesDir: string, opts: { min_interval_s: number; poll_s: number }) {
    this.mr = mr;
    this.framesDir = framesDir;
    this.opts = opts;
  }

  start() {
    this.timer ??= setInterval(() => this.tick().catch(() => {}), this.opts.poll_s * 1000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status() {
    return { running: this.timer !== null, job: this.job, frames: this.n };
  }

  private async tick() {
    const s = await this.mr.query(['print_stats', 'gcode_move']);
    const ps = s.print_stats;
    if (ps.state !== 'printing' && ps.state !== 'paused') {
      if (this.job) {
        await this.capture().catch(() => {}); // final frame
        this.job = null;
      }
      return;
    }
    if (!this.job || !this.dir.includes(slug(ps.filename))) this.begin(ps.filename);
    if (ps.state === 'paused') return;

    const layer: number | null = ps.info?.current_layer ?? null;
    const z: number = s.gcode_move.gcode_position[2];
    let changed = false;
    if (layer !== null) {
      changed = layer !== this.lastLayer;
      this.lastLayer = layer;
    } else if (z > this.lastZ + 0.05) {
      if (this.pendingZ !== null && Math.abs(z - this.pendingZ) < 0.001) {
        changed = true;
        this.lastZ = z;
        this.pendingZ = null;
      } else this.pendingZ = z;
    } else this.pendingZ = null;

    if (changed && Date.now() - this.lastShot >= this.opts.min_interval_s * 1000) await this.capture();
  }

  private begin(filename: string) {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    this.job = `${stamp}_${slug(filename)}`;
    this.dir = path.join(this.framesDir, this.job);
    fs.mkdirSync(this.dir, { recursive: true });
    this.n = 0;
    this.lastLayer = -1;
    this.lastZ = -Infinity;
    this.pendingZ = null;
  }

  private async capture() {
    const f = await snapshot(this.mr);
    this.n += 1;
    this.lastShot = Date.now();
    fs.writeFileSync(path.join(this.dir, `${String(this.n).padStart(5, '0')}.jpg`), f.data);
  }
}

function slug(name: string) {
  return path.basename(name || 'job').replace(/\.gcode$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 60);
}
