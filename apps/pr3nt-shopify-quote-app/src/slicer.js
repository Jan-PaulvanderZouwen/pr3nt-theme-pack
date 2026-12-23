// Een model echt slicen met PrusaSlicer (command line) voor de automatische offerte.
// Installeren op de VPS: apt install prusa-slicer. Een ander pad kan met SLICER_PATH in .env; SLICER_PATH=off zet het uit.
// Zonder slicer rekent autoquote.js met de schatting uit meshinfo.js.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { densityOf } from './meshinfo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const profile = path.resolve(__dirname, '..', 'slicer', 'pr3nt-standaard.ini');
export const slicerExtensions = ['.stl', '.obj', '.3mf', '.step', '.stp'];

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || stdout || '').trim().split('\n').filter(Boolean).pop() || error.message;
        return reject(new Error(detail));
      }
      resolve(String(stdout || ''));
    });
  });
}

let found;
export async function slicerPath() {
  if (found !== undefined) return found;
  const wanted = process.env.SLICER_PATH || '';
  if (wanted === 'off') return (found = '');
  const candidates = wanted ? [wanted] : ['/usr/bin/prusa-slicer', '/usr/local/bin/prusa-slicer', '/snap/bin/prusa-slicer'];
  for (const candidate of candidates) {
    try { await access(candidate); return (found = candidate); } catch { /* volgende */ }
  }
  return (found = '');
}

// Eén slicer tegelijk: de VPS doet ook nog andere dingen.
let queue = Promise.resolve();
function oneAtATime(task) {
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
}

function minutesFrom(text = '') {
  let minutes = 0;
  for (const [, value, unit] of String(text).matchAll(/(\d+)\s*([dhms])/g)) {
    minutes += Number(value) * ({ d: 1440, h: 60, m: 1, s: 1 / 60 })[unit];
  }
  return minutes;
}

// options: { layerHeight, infill, walls, supports: 'auto' | 'ja' | 'nee', material }
export async function sliceModel(filePath, options = {}) {
  const command = await slicerPath();
  if (!command) return null;
  return oneAtATime(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pr3nt-slice-'));
    const output = path.join(dir, 'model.gcode');
    try {
      const layer = Math.min(0.32, Math.max(0.08, Number(options.layerHeight) || 0.2));
      const args = [
        '--export-gcode', '--load', profile,
        '--layer-height', String(layer), '--first-layer-height', String(Math.max(0.2, layer)),
        '--fill-density', `${Math.min(100, Math.max(0, Number(options.infill ?? 15)))}%`,
        '--perimeters', String(Math.min(10, Math.max(1, Number(options.walls) || 2))),
        '--filament-density', String(densityOf(options.material)),
      ];
      // 'auto': alleen support waar het echt niet zonder kan (bijna vlakke overhang). 'ja': overal waar de slicer het nodig vindt.
      if (options.supports === 'ja') args.push('--support-material', '--support-material-auto');
      else if (options.supports !== 'nee') args.push('--support-material', '--support-material-auto', '--support-material-threshold', '15');
      args.push('--center', '128,128', '--dont-arrange', filePath, '--output', output);
      await run(command, args, 180_000);
      const gcode = await readFile(output, 'utf8');
      const tail = gcode.slice(-20000);
      const grams = Number((tail.match(/; total filament used \[g\] = ([\d.]+)/) || tail.match(/; filament used \[g\] = ([\d.]+)/) || [])[1]);
      const minutes = minutesFrom((tail.match(/; estimated printing time \(normal mode\) = ([^\n]+)/) || [])[1]);
      if (!grams || !minutes) throw new Error('De slicer gaf geen tijd of gewicht terug.');
      const support = gcode.includes(';TYPE:Support material');
      return { grams, minutes, support, source: 'slicer' };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
}

// Maten via de slicer (werkt ook voor STEP, dat meshinfo.js niet leest).
export async function modelInfo(filePath) {
  const command = await slicerPath();
  if (!command) return null;
  const text = await run(command, ['--info', filePath], 60_000);
  const value = (key) => Number((text.match(new RegExp(`${key} = ([-\\d.]+)`)) || [])[1] || 0);
  return { size: [value('size_x'), value('size_y'), value('size_z')], volume: value('volume') };
}
