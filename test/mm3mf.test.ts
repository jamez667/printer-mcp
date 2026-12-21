import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { filamentSwaps, readStl, writeMultiPart3mf } from '../src/core/mm3mf.ts';

const ascii = 'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n';

function binary(tri: number[]): Buffer {
  const b = Buffer.alloc(84 + 50 * (tri.length / 9));
  b.writeUInt32LE(tri.length / 9, 80);
  for (let i = 0; i < tri.length; i++) b.writeFloatLE(tri[i], 84 + Math.floor(i / 9) * 50 + 12 + (i % 9) * 4);
  return b;
}

/** Text of one entry in a zip written by writeMultiPart3mf (deflate, no data descriptors). */
function entry(zip: Buffer, name: string): string {
  let o = 0;
  while (zip.readUInt32LE(o) === 0x04034b50) {
    const size = zip.readUInt32LE(o + 18);
    const n = zip.readUInt16LE(o + 26);
    const start = o + 30 + n;
    if (zip.toString('utf8', o + 30, start) === name) return zlib.inflateRawSync(zip.subarray(start, start + size)).toString();
    o = start + size;
  }
  throw new Error(`no ${name}`);
}

test('readStl: ascii and binary', () => {
  assert.deepEqual(readStl(Buffer.from(ascii)), [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual(readStl(binary([0, 0, 0, 2, 0, 0, 0, 2, 0])), [0, 0, 0, 2, 0, 0, 0, 2, 0]);
});

test('writeMultiPart3mf: one object, a part per file with its filament slot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm3mf-'));
  fs.writeFileSync(path.join(dir, 'body.stl'), binary([0, 0, 0, 2, 0, 0, 0, 2, 0]));
  fs.writeFileSync(path.join(dir, 'inlay.stl'), ascii);
  const out = path.join(dir, 'x.3mf');
  writeMultiPart3mf(out, 'Teddy & co', [{ file: path.join(dir, 'body.stl'), filament: 1 }, { file: path.join(dir, 'inlay.stl'), filament: 2 }]);
  const zip = fs.readFileSync(out);
  const model = entry(zip, '3D/3dmodel.model');
  assert.equal((model.match(/<mesh>/g) ?? []).length, 2);
  assert.match(model, /<components><component objectid="1"\/><component objectid="2"\/><\/components>/);
  const cfg = entry(zip, 'Metadata/model_settings.config');
  assert.match(cfg, /value="Teddy &amp; co"/);
  assert.match(cfg, /<part id="2"[^]*?key="name" value="inlay"[^]*?key="extruder" value="2"/);
});

test('filamentSwaps: layer, z and slot after each PAUSE', () => {
  const g = '; MANUAL_TOOL_CHANGE T1\n;LAYER_CHANGE\n;Z:0.3\nG1 X1\nM117 Load filament 1\nPAUSE\n; MANUAL_TOOL_CHANGE T0\n;LAYER_CHANGE\n;Z:0.6\nPAUSE\n; MANUAL_TOOL_CHANGE T1\n';
  assert.deepEqual(filamentSwaps(g), [
    { layer: 1, z: 0.3, load_filament: 1 },
    { layer: 2, z: 0.6, load_filament: 2 },
  ]);
});
