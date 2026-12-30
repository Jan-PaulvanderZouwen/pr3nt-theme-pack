// 3D-bestanden lezen (STL, OBJ, 3MF) en er maten, volume en een grove print-schatting uit halen.
// Dit is het vangnet voor als er geen slicer op de server staat; met PrusaSlicer (zie slicer.js) is het preciezer.
import { inflateRawSync } from 'node:zlib';

export const meshExtensions = ['.stl', '.obj', '.3mf'];

// ---------- STL ----------

function parseStl(buffer) {
  if (buffer.length >= 84) {
    const count = buffer.readUInt32LE(80);
    if (84 + count * 50 === buffer.length) {
      const tris = new Float32Array(count * 9);
      for (let i = 0; i < count; i += 1) {
        const base = 84 + i * 50 + 12;
        for (let j = 0; j < 9; j += 1) tris[i * 9 + j] = buffer.readFloatLE(base + j * 4);
      }
      return tris;
    }
  }
  const text = buffer.toString('latin1');
  const values = [];
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  let match;
  while ((match = re.exec(text))) values.push(Number(match[1]), Number(match[2]), Number(match[3]));
  if (!values.length) throw new Error('Dit STL-bestand bevat geen driehoeken.');
  return Float32Array.from(values.slice(0, values.length - (values.length % 9)));
}

// ---------- OBJ ----------

function parseObj(buffer) {
  const vertices = [];
  const out = [];
  for (const raw of buffer.toString('utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const [, x, y, z] = line.split(/\s+/);
      vertices.push([Number(x), Number(y), Number(z)]);
    } else if (line.startsWith('f ')) {
      const ids = line.split(/\s+/).slice(1).map((part) => {
        const n = parseInt(part.split('/')[0], 10);
        return n < 0 ? vertices.length + n : n - 1;
      });
      for (let i = 1; i < ids.length - 1; i += 1) {
        for (const id of [ids[0], ids[i], ids[i + 1]]) out.push(...(vertices[id] || [0, 0, 0]));
      }
    }
  }
  if (!out.length) throw new Error('Dit OBJ-bestand bevat geen vlakken.');
  return Float32Array.from(out);
}

// ---------- 3MF (zip met XML) ----------

function unzipEntries(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('Dit 3MF-bestand is geen geldig zip-bestand.');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    entries.push({ name, method, compressed, local });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries.map((entry) => ({
    name: entry.name,
    read() {
      const start = entry.local + 30 + buffer.readUInt16LE(entry.local + 26) + buffer.readUInt16LE(entry.local + 28);
      const data = buffer.subarray(start, start + entry.compressed);
      return entry.method === 8 ? inflateRawSync(data) : data;
    },
  }));
}

// 3MF-eenheden naar millimeter.
const units = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

// Transformatie uit 3MF: 12 getallen, rij-vector (x' = x·m00 + y·m10 + z·m20 + m30).
function matrix(text) {
  const m = String(text || '').trim().split(/\s+/).map(Number);
  return m.length === 12 && m.every(Number.isFinite) ? m : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
}

// Eerst a, dan b.
function combine(a, b) {
  const out = new Array(12);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c] + (r === 3 ? b[9 + c] : 0);
    }
  }
  return out;
}

function attrOf(text, key) {
  return (String(text).match(new RegExp(`(?:^|\\s)(?:\\w+:)?${key}="([^"]*)"`)) || [])[1];
}

// Leest elk .model-bestand: objecten met hun eigen mesh en/of verwijzingen naar andere objecten (components).
// Bambu Studio en OrcaSlicer zetten de meshes in 3D/Objects/*.model en verwijzen ernaar met p:path.
function read3mfModels(buffer) {
  const files = new Map();
  for (const entry of unzipEntries(buffer).filter((item) => /\.model$/i.test(item.name))) {
    const xml = entry.read().toString('utf8');
    const name = `/${entry.name.replace(/^\/+/, '')}`;
    const scale = units[attrOf((xml.match(/<(?:\w+:)?model\s([^>]*)>/) || [])[1] || '', 'unit')] || 1;
    const objects = new Map();
    for (const match of xml.matchAll(/<(?:\w+:)?object\s([^>]*?)>([\s\S]*?)<\/(?:\w+:)?object>/g)) {
      const body = match[2];
      const mesh = (body.match(/<(?:\w+:)?mesh[\s>][\s\S]*?<\/(?:\w+:)?mesh>/) || [])[0] || '';
      const components = [...body.matchAll(/<(?:\w+:)?component\s([^>]*?)\/?>/g)].map((c) => ({ path: attrOf(c[1], 'path'), id: attrOf(c[1], 'objectid'), transform: matrix(attrOf(c[1], 'transform')) }));
      objects.set(attrOf(match[1], 'id'), { mesh, components });
    }
    const build = [...((xml.match(/<(?:\w+:)?build[\s>][\s\S]*?<\/(?:\w+:)?build>/) || [])[0] || '').matchAll(/<(?:\w+:)?item\s([^>]*?)\/?>/g)]
      .map((item) => ({ id: attrOf(item[1], 'objectid'), transform: matrix(attrOf(item[1], 'transform')), printable: attrOf(item[1], 'printable') !== '0' }));
    files.set(name, { xml, scale, objects, build });
  }
  return files;
}

function meshTriangles(mesh, m, scale, out) {
  const vertices = [];
  for (const v of mesh.matchAll(/<(?:\w+:)?vertex\s+([^>]*?)\/?>/g)) {
    const x = Number(attrOf(v[1], 'x') || 0) * scale;
    const y = Number(attrOf(v[1], 'y') || 0) * scale;
    const z = Number(attrOf(v[1], 'z') || 0) * scale;
    vertices.push([x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]]);
  }
  for (const t of mesh.matchAll(/<(?:\w+:)?triangle\s+([^>]*?)\/?>/g)) {
    for (const key of ['v1', 'v2', 'v3']) out.push(...(vertices[Number(attrOf(t[1], key))] || [0, 0, 0]));
  }
}

// Eén geprint onderdeel per <item> in <build>, met schaal, draaiing en kopieën zoals de klant ze in de slicer zette.
// Zo telt een model dat in Bambu Studio is opgeschaald, gekopieerd of over meerdere platen verdeeld volledig mee.
export function read3mfParts(buffer) {
  const files = read3mfModels(buffer);
  const rootName = files.has('/3D/3dmodel.model') ? '/3D/3dmodel.model' : [...files.keys()].find((name) => files.get(name).build.length) || [...files.keys()][0];
  const root = files.get(rootName);
  const parts = [];
  const resolve = (fileName, id, m, out, depth) => {
    const file = files.get(fileName);
    const object = file?.objects.get(String(id));
    if (!object || depth > 8) return;
    if (object.mesh) meshTriangles(object.mesh, m, file.scale, out);
    for (const component of object.components) {
      const target = component.path ? `/${String(component.path).replace(/^\/+/, '')}` : fileName;
      resolve(target, component.id, combine(component.transform, m), out, depth + 1);
    }
  };
  for (const item of root?.build || []) {
    if (!item.printable) continue;
    const out = [];
    resolve(rootName, item.id, item.transform, out, 0);
    if (out.length) parts.push(Float32Array.from(out));
  }
  if (parts.length) return parts;
  // Geen bruikbare <build>: alle meshes los, zonder transformaties (oude manier).
  const out = [];
  for (const file of files.values()) for (const object of file.objects.values()) if (object.mesh) meshTriangles(object.mesh, matrix(''), file.scale, out);
  if (!out.length) throw new Error('In dit 3MF-bestand staat geen model.');
  return [Float32Array.from(out)];
}

function parse3mf(buffer) {
  const parts = read3mfParts(buffer);
  const all = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { all.set(part, offset); offset += part.length; }
  return all;
}

// Binaire STL, zodat de slicer een 3MF kan rekenen die hij zelf niet kan openen (zoals projecten uit Bambu Studio).
export function toBinaryStl(tris) {
  const count = tris.length / 9;
  const buffer = Buffer.alloc(84 + count * 50);
  buffer.writeUInt32LE(count, 80);
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < 9; j += 1) buffer.writeFloatLE(tris[i * 9 + j], 84 + i * 50 + 12 + j * 4);
  }
  return buffer;
}

export function parseMesh(buffer, extension = '') {
  const ext = String(extension).toLowerCase();
  if (ext === '.stl') return parseStl(buffer);
  if (ext === '.obj') return parseObj(buffer);
  if (ext === '.3mf') return parse3mf(buffer);
  throw new Error(`${ext || 'Dit bestandstype'} kan nog niet automatisch worden berekend.`);
}

// ---------- Maten en volume ----------

export function meshStats(tris) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      if (tris[i + k] < min[k]) min[k] = tris[i + k];
      if (tris[i + k] > max[k]) max[k] = tris[i + k];
    }
  }
  let volume = 0;
  let areaSide = 0;
  let areaUp = 0;
  let areaDown = 0;
  let footprint = 0; // oppervlak dat op het bed ligt (eerste laag gaat langzaam)
  let overhang = 0; // horizontaal oppervlak dat naar beneden wijst en niet op het bed ligt, maal de hoogte erboven
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i]; const ay = tris[i + 1]; const az = tris[i + 2];
    const bx = tris[i + 3] - ax; const by = tris[i + 4] - ay; const bz = tris[i + 5] - az;
    const cx = tris[i + 6] - ax; const cy = tris[i + 7] - ay; const cz = tris[i + 8] - az;
    const nx = by * cz - bz * cy; const ny = bz * cx - bx * cz; const nz = bx * cy - by * cx;
    const area = Math.hypot(nx, ny, nz) / 2;
    if (!area) continue;
    volume += (ax * (tris[i + 4] * tris[i + 8] - tris[i + 5] * tris[i + 7]) - ay * (tris[i + 3] * tris[i + 8] - tris[i + 5] * tris[i + 6]) + az * (tris[i + 3] * tris[i + 7] - tris[i + 4] * tris[i + 6])) / 6;
    const up = nz / (area * 2);
    if (up > 0.5) areaUp += area;
    else if (up < -0.5) {
      areaDown += area;
      const height = (az + tris[i + 5] + tris[i + 8]) / 3 - min[2];
      if (height <= 0.6) footprint += area * Math.abs(up);
      else if (up < -0.85) overhang += area * Math.abs(up) * height;
    } else areaSide += area;
  }
  const size = max.map((value, k) => Math.max(0, value - min[k]));
  return { size, volume: Math.abs(volume), areaSide, areaUp, areaDown, overhang, footprint, triangles: tris.length / 9 };
}

// ---------- Grove schatting zonder slicer ----------
// Geijkt op PrusaSlicer met het pr3nt-profiel (Bambu-snelheden, 0,2 mm, 15%, 2 wanden). Afwijking ongeveer 20%.

const densities = { PLA: 1.24, PETG: 1.27, TPU: 1.21, ABS: 1.05, ASA: 1.07 };
export function densityOf(material = '') {
  const key = Object.keys(densities).find((name) => String(material).toUpperCase().includes(name));
  return densities[key || 'PLA'];
}

export function estimateFromStats(stats, options = {}) {
  const layer = Number(options.layerHeight) || 0.2;
  const infill = Math.min(100, Math.max(0, Number(options.infill ?? 15))) / 100;
  const walls = Math.max(1, Number(options.walls) || 2);
  const supports = options.supports !== 'nee';
  const shell = stats.areaSide * walls * 0.45 + stats.areaUp * Math.max(0.8, 5 * layer) + stats.areaDown * Math.max(0.6, 3 * layer);
  const solid = Math.min(stats.volume, shell);
  const inner = Math.max(0, stats.volume - solid);
  const support = supports ? stats.overhang * 0.07 : 0;
  const material = solid + inner * infill + support; // mm³
  const grams = (material / 1000) * densityOf(options.material);
  const layers = Math.ceil((stats.size[2] || layer) / layer);
  // Wanden gaan langzamer dan vulling, de eerste laag gaat op 50 mm/s en elke laag kost reistijd en vertragen.
  const seconds = solid / 13 + (inner * infill) / 25 + support / 10 + (stats.footprint || 0) * 0.044 + layers * 3.8;
  return { grams, minutes: seconds / 60, support: support > 50, source: 'schatting' };
}
