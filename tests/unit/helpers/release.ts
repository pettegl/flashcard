import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import yauzl from 'yauzl';

// Shared setup for the Module 12 tests (TESTSPEC PKG-01…13): scripts are run as child processes,
// as `npm run package` / `npm run verify:release` run them.
export const ROOT = resolve(__dirname, '../../..');
export const FIXTURES = join(ROOT, 'fixtures');
const PACKAGE = join(ROOT, 'scripts/package.mjs');
const VERIFY = join(ROOT, 'scripts/verify-release.mjs');
const ZIP_DIR = join(__dirname, 'zip-dir.mjs');

export interface Run {
  status: number | null;
  output: string;
}

function node(args: string[]): Run {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

export const runPackage = (args: string[]): Run => node([PACKAGE, ...args]);
export const runVerify = (args: string[]): Run => node([VERIFY, ...args]);

export function zipDir(src: string, out: string): void {
  const r = node([ZIP_DIR, src, out]);
  if (r.status !== 0) throw new Error(r.output);
}

export function tempDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `flashcard-${label}-`));
}

export function write(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

/** A minimal container-compliant engine (what `npm run build` emits, in miniature). */
export function makeEngine(dir: string): string {
  write(
    join(dir, 'index.html'),
    '<!doctype html><html><head><script defer src="./js/main.1234.js"></script>' +
      '<link href="./css/main.1234.css" rel="stylesheet"></head><body><div id="root"></div></body></html>',
  );
  write(join(dir, 'js/main.1234.js'), '(()=>{var e={};e.p="./";console.log("ok")})();');
  write(join(dir, 'css/main.1234.css'), '.a{background:url(./fonts/x.woff2)}');
  write(join(dir, 'fonts/NotoSans-Regular.woff2'), Buffer.from('wOF2fake'));
  return dir;
}

/** A copy of the generated fixture content (TESTSPEC §3.1) that a test may mutate. */
export function copyContent(dir: string, from = join(FIXTURES, 'content')): string {
  cpSync(from, dir, { recursive: true });
  return dir;
}

/** PNG signature + IHDR: enough for the magic-byte and size checks. */
export function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = 2;
  return b;
}

/** PCM 16-bit mono WAV of silence. */
export function wav(seconds: number, sampleRate = 8000): Buffer {
  const data = Buffer.alloc(Math.round(seconds * sampleRate) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Entry names of a ZIP, in archive order. */
export function zipEntries(path: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(path, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const names: string[] = [];
      zip.on('entry', (e: yauzl.Entry) => {
        names.push(e.fileName);
        zip.readEntry();
      });
      zip.on('end', () => resolvePromise(names));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}
