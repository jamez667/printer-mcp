// Read-only smoke test over stdio against the live printer:
//   node test/smoke.mjs [outDir]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const outDir = process.argv[2];
const p = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'mcp.ts')], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiting = new Map();
p.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    waiting.get(m.id)?.(m);
  }
});
let nextId = 1;
const rpc = (method, params) =>
  new Promise((res) => {
    const id = nextId++;
    waiting.set(id, res);
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
const call = async (name, args = {}) => {
  const r = (await rpc('tools/call', { name, arguments: args })).result;
  for (const c of r.content) {
    if (c.type === 'image') {
      console.log(`[${name}] image ${c.mimeType} ${Math.round((c.data.length * 3) / 4 / 1024)} KB`);
      if (outDir) fs.writeFileSync(path.join(outDir, `${name}.jpg`), Buffer.from(c.data, 'base64'));
    } else console.log(`[${name}]${r.isError ? ' ERROR' : ''} ${c.text.slice(0, 1500)}`);
  }
  return r;
};

const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
console.log('server:', init.result.serverInfo.name, '| tools:', (await rpc('tools/list')).result.tools.map((t) => t.name).join(', '));
await call('printer_status');
await call('printer_camera_snapshot', { with_status: false });
await call('printer_logs', { count: 8, klippy_log_kb: 2, filter: 'error|warn|shutdown|Klipper state' });
await call('printer_history', { limit: 3 });
await call('printer_files_list', { limit: 3 });
await call('printer_config_read', { path: 'printer.cfg' }).then(() => {});
// guarded tools must only preview / refuse
await call('printer_gcode', { script: 'T1' });
await call('printer_gcode', { script: 'M104 T2 S200' });
await call('printer_gcode', { script: 'M105' });
await call('printer_set_temperature', { heater: 'extruder', target: 200 });
await call('printer_timelapse_list');
p.kill();
