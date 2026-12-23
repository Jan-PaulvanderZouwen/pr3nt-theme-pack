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

function parse3mf(buffer) {
  const models = unzipEntries(buffer).filter((entry) => /\.model$/i.test(entry.name));
  const out = [];
  for (const entry of models) {
    const xml = entry.read().toString('utf8');
    // Per <mesh> eigen hoekpunten; samenstellingen (components) en transformaties laten we buiten beschouwing.
    for (const mesh of xml.match(/<(?:\w+:)?mesh[\s>][\s\S]*?<\/(?:\w+:)?mesh>/g) || []) {
      const vertices = [];
      for (const v of mesh.matchAll(/<(?:\w+:)?vertex\s+([^>]*?)\/?>/g)) {
        const attr = (key) => Number((v[1].match(new RegExp(`\\b${key}="([^"]+)"`)) || [])[1] || 0);
        vertices.push([attr('x'), attr('y'), attr('z')]);
      }
      for (const t of mesh.matchAll(/<(?:\w+:)?triangle\s+([^>]*?)\/?>/g)) {
        const attr = (key) => Number((t[1].match(new RegExp(`\\b${key}="([^"]+)"`)) || [])[1]);
        for (const id of [attr('v1'), attr('v2'), attr('v3')]) out.push(...(vertices[id] || [0, 0, 0]));
      }
    }
  }
  if (!out.length) throw new Error('In dit 3MF-bestand staat geen model.');
  return Float32Array.from(out);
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
