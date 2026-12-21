// Multi-part 3MF in OrcaSlicer's (BambuStudio) project layout: one object whose parts
// keep their own coordinates, each assigned to a filament slot. Used for manual-swap
// multi-colour prints such as an inlay on the first layer.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface Part {
  file: string; // STL path
  filament: number; // 1-based filament slot
}

/** Triangles as a flat [x,y,z]*3 array. Handles binary and ASCII STL. */
export function readStl(buf: Buffer): number[] {
  const count = buf.length >= 84 ? buf.readUInt32LE(80) : -1;
  if (count >= 0 && 84 + count * 50 === buf.length) {
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const o = 84 + i * 50 + 12;
      for (let k = 0; k < 9; k++) out.push(buf.readFloatLE(o + k * 4));
    }
    return out;
  }
  const out: number[] = [];
  for (const m of buf.toString('latin1').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) out.push(+m[1], +m[2], +m[3]);
  if (!out.length || out.length % 9) throw new Error('not a valid STL');
  return out;
}

function meshXml(tri: number[]): string {
  const index = new Map<string, number>();
  const verts: string[] = [];
  const faces: string[] = [];
  for (let t = 0; t < tri.length; t += 9) {
    const ids = [0, 1, 2].map((k) => {
      const v = [tri[t + 3 * k], tri[t + 3 * k + 1], tri[t + 3 * k + 2]].map((x) => +x.toFixed(5));
      const key = v.join(' ');
      let id = index.get(key);
      if (id === undefined) {
        id = verts.length;
        index.set(key, id);
        verts.push(`<vertex x="${v[0]}" y="${v[1]}" z="${v[2]}"/>`);
      }
      return id;
    });
    if (ids[0] !== ids[1] && ids[1] !== ids[2] && ids[0] !== ids[2]) faces.push(`<triangle v1="${ids[0]}" v2="${ids[1]}" v3="${ids[2]}"/>`);
  }
  return `<mesh><vertices>${verts.join('')}</vertices><triangles>${faces.join('')}</triangles></mesh>`;
}

const xmlAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Stored-and-deflated zip, enough for a 3MF package. */
function zip(files: [string, string][]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text);
    const data = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw);
    const n = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    locals.push(h, n, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, n);
    offset += h.length + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** Writes `out` with one object named `name` made of `parts`. */
export function writeMultiPart3mf(out: string, name: string, parts: Part[]) {
  const objId = parts.length + 1;
  const model =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n' +
    '<metadata name="Application">BambuStudio-01.10.00.00</metadata>\n<resources>\n' +
    parts.map((p, i) => `<object id="${i + 1}" type="model">${meshXml(readStl(fs.readFileSync(p.file)))}</object>\n`).join('') +
    `<object id="${objId}" type="model"><components>${parts.map((_, i) => `<component objectid="${i + 1}"/>`).join('')}</components></object>\n` +
    `</resources>\n<build><item objectid="${objId}" transform="1 0 0 0 1 0 0 0 1 150 150 0" printable="1"/></build>\n</model>\n`;
  const settings =
    '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n' +
    `<object id="${objId}">\n<metadata key="name" value="${xmlAttr(name)}"/>\n<metadata key="extruder" value="${parts[0].filament}"/>\n` +
    parts
      .map((p, i) => `<part id="${i + 1}" subtype="normal_part">\n<metadata key="name" value="${xmlAttr(path.basename(p.file).replace(/\.stl$/i, ''))}"/>\n<metadata key="extruder" value="${p.filament}"/>\n</part>\n`)
      .join('') +
    '</object>\n</config>\n';
  fs.writeFileSync(
    out,
    zip([
      ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>\n'],
      ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>\n'],
      ['3D/3dmodel.model', model],
      ['Metadata/model_settings.config', settings],
    ]),
  );
}

/** Where a manual-swap G-code pauses: layer number, Z and the slot to load. */
export function filamentSwaps(gcode: string): { layer: number; z: number; load_filament: number }[] {
  const out: { layer: number; z: number; load_filament: number }[] = [];
  let layer = 0;
  let z = 0;
  let pending = false;
  for (const line of gcode.split(/\r?\n/)) {
    if (line.startsWith(';LAYER_CHANGE')) layer++;
    else if (line.startsWith(';Z:')) z = +line.slice(3);
    else if (/^PAUSE\b/.test(line)) pending = true;
    else if (pending) {
      const m = /^; MANUAL_TOOL_CHANGE T(\d+)/.exec(line);
      if (m) {
        out.push({ layer, z, load_filament: +m[1] + 1 });
        pending = false;
      }
    }
  }
  return out;
}
