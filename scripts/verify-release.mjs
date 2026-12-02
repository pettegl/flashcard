#!/usr/bin/env node
// Release verification (DEVSPEC FR-28, NFR-04; TESTSPEC PKG-02, PKG-05, PKG-07, PKG-08, PKG-10…13).
// Usage: node scripts/verify-release.mjs [--release <dir>] [--content <dir>] [--extract <dir>]
//   --release  folder with the ZIPs from `npm run package` (default release/)
//   --content  content folder whose icons/<deck>-<lang>.png are the tile icons (default content/)
//   --extract  also write the merged extraction there (engine → core → lang), e.g. for PKG-06
// Exits 1 and lists every failure; budget guidance (NFR-04) is reported as warnings only.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT = join(ROOT, 'scripts', 'audit-standalone.mjs');
const ENGINE_SLUG = 'flashcard';
const ZIP_MAX_BYTES = 209715200; // DEVSPEC §I.2.5
const MAX_CARDS = 100; // DEVSPEC §I.2.5
// NFR-04 guidance (warnings): KB = 1000 bytes.
const IMAGE_MAX_BYTES = 300_000;
const IMAGE_MAX_PX = 1600;
const AUDIO_MAX_BYTES = 200_000;
const AUDIO_MAX_SECONDS = 5;
const ICON_MIN_PX = 192;
const ICON_PREFERRED_PX = 512;

const SLUG = '[a-z0-9-]{1,64}';
const ENGINE_ZIP = `${ENGINE_SLUG}-core.zip`;
const LANG_ZIP = new RegExp(`^${ENGINE_SLUG}-book-(${SLUG}?)-lang-(${SLUG})\\.zip$`);
const BOOK_ZIP = new RegExp(`^${ENGINE_SLUG}-book-(${SLUG})\\.zip$`);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg']);
const AUDIO_EXT = new Set(['.mp3', '.wav']);
const ENGINE_TEXT_EXT = new Set(['.html', '.css', '.js']);

function parseArgs(argv) {
  const args = { release: join(ROOT, 'release'), content: join(ROOT, 'content'), extract: undefined };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in args) || argv[i + 1] === undefined) {
      console.error(`[verify:release] unknown or incomplete argument ${argv[i]}`);
      process.exit(1);
    }
    args[key] = resolve(argv[++i]);
  }
  return args;
}

// ---------- ZIP reading ----------

/** Reads every entry of a ZIP into memory. yauzl rejects absolute and `..` entry names (zip-slip). */
function readZip(path) {
  return new Promise((resolvePromise, reject) => {
    yauzl.open(path, { lazyEntries: true, strictFileNames: true }, (openErr, zip) => {
      if (openErr) return reject(openErr);
      const entries = [];
      zip.on('error', reject);
      zip.on('end', () => resolvePromise(entries));
      zip.on('entry', (entry) => {
        if (entry.fileName.endsWith('/')) {
          entries.push({ name: entry.fileName, dir: true, data: Buffer.alloc(0) });
          return zip.readEntry();
        }
        zip.openReadStream(entry, (streamErr, stream) => {
          if (streamErr) return reject(streamErr);
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => {
            entries.push({ name: entry.fileName, dir: false, data: Buffer.concat(chunks) });
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

// ---------- Media inspection ----------

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The format the bytes really are: 'png' | 'jpeg' | 'webp' | 'svg' | null. */
function imageFormat(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (/<svg[\s>]/i.test(buf.subarray(0, 4096).toString('utf8'))) return 'svg';
  return null;
}

const FORMAT_OF_EXT = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.svg': 'svg' };

/** Pixel size of a PNG/JPEG/WebP, or null when it cannot be read. */
function imageSize(buf, format) {
  try {
    if (format === 'png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (format === 'webp') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21);
        return { w: (b & 0x3fff) + 1, h: ((b >>> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X') return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (format === 'jpeg') {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1];
        const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
        if (isSof) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch {
    // Truncated header: size unknown.
  }
  return null;
}

/** Audio format by magic bytes and its duration in seconds (MP3: from the Xing/Info frame count or the first frame's bitrate). */
function audioInfo(buf) {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    let byteRate = 0;
    for (let i = 12; i + 8 <= buf.length; ) {
      const id = buf.toString('ascii', i, i + 4);
      const size = buf.readUInt32LE(i + 4);
      if (id === 'fmt ' && i + 16 <= buf.length) byteRate = buf.readUInt32LE(i + 16);
      if (id === 'data') return { format: 'wav', seconds: byteRate > 0 ? size / byteRate : null };
      i += 8 + size + (size % 2);
    }
    return { format: 'wav', seconds: null };
  }
  let start = 0;
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
    start = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }
  for (let i = start; i + 4 <= Math.min(buf.length, start + 4096); i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
    const version = (buf[i + 1] >> 3) & 0x3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
    const layer = (buf[i + 1] >> 1) & 0x3; // 1 = Layer III
    const bitrateIdx = buf[i + 2] >> 4;
    const rateIdx = (buf[i + 2] >> 2) & 0x3;
    if (version === 1 || layer !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) continue;
    const mpeg1 = version === 3;
    const kbps = (mpeg1
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bitrateIdx];
    const sampleRate = [44100, 48000, 32000][rateIdx] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
    const mono = (buf[i + 3] >> 6) === 3;
    const xing = i + 4 + (mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17);
    const tag = buf.toString('ascii', xing, xing + 4);
    if ((tag === 'Xing' || tag === 'Info') && buf[xing + 7] & 1) {
      const frames = buf.readUInt32BE(xing + 8);
      return { format: 'mp3', seconds: (frames * (mpeg1 ? 1152 : 576)) / sampleRate };
    }
    return { format: 'mp3', seconds: ((buf.length - i) * 8) / (kbps * 1000) };
  }
  return { format: null, seconds: null };
}

// ---------- Checks ----------

function classify(names, failures, warnings) {
  const engine = [];
  const books = [];
  const langs = [];
  for (const name of names) {
    let m;
    if (name === ENGINE_ZIP) engine.push({ zip: name });
    else if ((m = LANG_ZIP.exec(name)) && !m[1].includes('-lang-') && !m[2].includes('-lang-')) {
      langs.push({ zip: name, deck: m[1], lang: m[2] });
    } else if ((m = BOOK_ZIP.exec(name)) && !m[1].includes('-lang-')) books.push({ zip: name, deck: m[1] });
    else if (name.toLowerCase().endsWith('.zip')) failures.push(`${name}: not a ${ENGINE_SLUG} release ZIP name (CR§5.1 tokens)`);
    else warnings.push(`${name}: unexpected non-ZIP file in the release folder`);
  }
  if (engine.length !== 1) failures.push(`expected exactly one ${ENGINE_ZIP}, found ${engine.length}`);
  for (const l of langs) {
    if (!books.some((b) => b.deck === l.deck)) failures.push(`${l.zip}: no ${ENGINE_SLUG}-book-${l.deck}.zip for its deck`);
  }
  for (const b of books) {
    if (!langs.some((l) => l.deck === b.deck)) warnings.push(`${b.zip}: deck "${b.deck}" has no language pack`);
  }
  return { engine: engine[0], books, langs };
}

function checkEngineZip(entries, failures) {
  const z = ENGINE_ZIP;
  if (!entries.some((e) => e.name === 'index.html')) failures.push(`${z}: no index.html at the ZIP root`);
  for (const e of entries) {
    if (/^(lang|decks)(\/|$)/.test(e.name)) failures.push(`${z}: must not contain ${e.name}`);
    if (e.dir) continue;
    if (!ENGINE_TEXT_EXT.has(extname(e.name))) continue;
    const text = e.data.toString('utf8');
    if (/src=["']\//.test(text)) failures.push(`${z}: ${e.name} has an absolute src="/…"`);
    if (/url\(\s*["']?\//.test(text)) failures.push(`${z}: ${e.name} has an absolute url(/…)`);
  }
}

function checkBookZip({ zip, deck }, entries, failures) {
  for (const e of entries) {
    if (!e.name.startsWith(`decks/${deck}/`)) failures.push(`${zip}: ${e.name} is outside decks/${deck}/`);
  }
  if (!entries.some((e) => e.name === `decks/${deck}/deck.json`)) failures.push(`${zip}: decks/${deck}/deck.json missing`);
}

function checkLangZip({ zip, deck, lang }, entries, failures) {
  const json = `lang/${lang}/${deck}.json`;
  const audioPrefix = `lang/${lang}/audios/${deck}_`;
  for (const e of entries) {
    if (e.dir && `${json}/`.startsWith(e.name)) continue;
    if (e.dir && audioPrefix.startsWith(e.name)) continue;
    if (e.name === json || (e.name.startsWith(audioPrefix) && !e.name.slice(audioPrefix.length).includes('/'))) continue;
    failures.push(`${zip}: ${e.name} is not ${json} or ${audioPrefix}<card_id>.<ext> (deck-prefixed names, DEVSPEC §I.1)`);
  }
  if (!entries.some((e) => e.name === json)) failures.push(`${zip}: ${json} missing`);
}

/** Every JSON file: valid JSON with no http(s):// URL (CR§2.1, PKG-08). */
function checkJson(zip, entry, failures) {
  const text = entry.data.toString('utf8');
  if (/https?:\/\//i.test(text)) failures.push(`${zip}: ${entry.name} contains an http(s):// URL`);
  try {
    JSON.parse(text);
  } catch (err) {
    failures.push(`${zip}: ${entry.name} is not valid JSON (${err.message})`);
  }
}

/** Parsed JSON of a merged file, or undefined when absent or invalid (reported by checkJson). */
function readJson(merged, name) {
  const entry = merged.get(name);
  if (!entry) return undefined;
  try {
    return JSON.parse(entry.file.data.toString('utf8'));
  } catch {
    return undefined;
  }
}

function checkDeck({ zip, deck }, merged, failures, warnings) {
  const data = readJson(merged, `decks/${deck}/deck.json`);
  if (!data || typeof data !== 'object') return undefined;
  if (data.schema_version !== 1) failures.push(`deck "${deck}": schema_version must be 1`);
  if (data.deck_id !== deck) failures.push(`deck "${deck}": deck_id is "${data.deck_id}", must equal "${deck}"`);
  if (!Array.isArray(data.cards) || !Array.isArray(data.card_order)) {
    failures.push(`deck "${deck}": cards and card_order must be arrays`);
    return undefined;
  }
  const cardIds = new Set();
  for (const card of data.cards) {
    if (!card || typeof card.card_id !== 'string') continue;
    cardIds.add(card.card_id);
    if (typeof card.image !== 'string') continue;
    if (!merged.has(`decks/${deck}/${card.image}`)) {
      failures.push(`deck "${deck}": image ${card.image} (card "${card.card_id}") is not in ${zip}`);
    }
  }
  const order = [...new Set(data.card_order)];
  for (const id of order) {
    if (!cardIds.has(id)) failures.push(`deck "${deck}": card_order id "${id}" is not in cards`);
  }
  if (order.length > MAX_CARDS) {
    failures.push(`deck "${deck}": card_order has ${order.length} distinct ids (> MAX_CARDS ${MAX_CARDS})`);
  }
  if (order.length < data.card_order.length) warnings.push(`deck "${deck}": card_order has duplicate ids (skipped at runtime)`);
  return order.filter((id) => cardIds.has(id));
}

function checkWords({ zip, deck, lang }, merged, order, failures, warnings) {
  const data = readJson(merged, `lang/${lang}/${deck}.json`);
  if (!data || typeof data !== 'object') return;
  const where = `${lang}/${deck}`;
  if (data.schema_version !== 1) failures.push(`words "${where}": schema_version must be 1`);
  if (data.deck_id !== deck) failures.push(`words "${where}": deck_id is "${data.deck_id}", must equal "${deck}"`);
  if (data.lang !== lang) failures.push(`words "${where}": lang is "${data.lang}", must equal "${lang}"`);
  if (!Array.isArray(data.cards)) {
    failures.push(`words "${where}": cards must be an array`);
    return;
  }
  const words = new Set();
  for (const card of data.cards) {
    if (!card || typeof card.card_id !== 'string') continue;
    words.add(card.card_id);
    if (card.audio === undefined || card.audio === null) {
      warnings.push(`words "${where}": card "${card.card_id}" has no audio (silent reveal)`);
      continue;
    }
    if (typeof card.audio !== 'string' || !card.audio.startsWith(`lang/${lang}/audios/`)) {
      failures.push(`words "${where}": card "${card.card_id}" audio must start with lang/${lang}/audios/`);
    } else if (!merged.has(card.audio)) {
      failures.push(`words "${where}": audio ${card.audio} (card "${card.card_id}") is not in ${zip}`);
    }
  }
  for (const id of order ?? []) {
    if (!words.has(id)) warnings.push(`words "${where}": no entry for card "${id}" (card skipped at runtime)`);
  }
}

function checkMedia(path, buf, failures, warnings) {
  const ext = extname(path).toLowerCase();
  if (IMAGE_EXT.has(ext)) {
    const format = imageFormat(buf);
    if (format !== FORMAT_OF_EXT[ext]) {
      failures.push(`${path}: bytes are ${format ? format.toUpperCase() : 'not a known image format'}, extension says ${ext}`);
      return;
    }
    if (buf.length > IMAGE_MAX_BYTES) warnings.push(`${path}: ${buf.length} bytes (> ${IMAGE_MAX_BYTES}, NFR-04)`);
    const size = imageSize(buf, format);
    if (size && Math.max(size.w, size.h) > IMAGE_MAX_PX) {
      warnings.push(`${path}: ${size.w}×${size.h} px (long side > ${IMAGE_MAX_PX}, NFR-04)`);
    }
  } else if (AUDIO_EXT.has(ext)) {
    const { format, seconds } = audioInfo(buf);
    if (format !== ext.slice(1)) warnings.push(`${path}: bytes are not ${ext.slice(1).toUpperCase()} (likely silent reveal)`);
    if (buf.length > AUDIO_MAX_BYTES) warnings.push(`${path}: ${buf.length} bytes (> ${AUDIO_MAX_BYTES}, NFR-04)`);
    if (seconds !== null && seconds > AUDIO_MAX_SECONDS) {
      warnings.push(`${path}: ≈ ${seconds.toFixed(1)} s (> ${AUDIO_MAX_SECONDS} s, NFR-04)`);
    }
  }
}

function checkIcon({ deck, lang }, contentDir, failures, warnings) {
  const rel = `icons/${deck}-${lang}.png`;
  const path = join(contentDir, rel);
  if (!existsSync(path)) {
    warnings.push(`${rel}: no tile icon for ${deck}/${lang} (true PNG ≥ ${ICON_PREFERRED_PX}×${ICON_PREFERRED_PX} preferred, FR-29)`);
    return;
  }
  const buf = readFileSync(path);
  if (imageFormat(buf) !== 'png') {
    failures.push(`${rel}: tile icon is not a true PNG`);
    return;
  }
  const { w, h } = imageSize(buf, 'png');
  if (w !== h) failures.push(`${rel}: tile icon is ${w}×${h}, must be square`);
  else if (w < ICON_MIN_PX) failures.push(`${rel}: tile icon is ${w}×${h}, must be ≥ ${ICON_MIN_PX}×${ICON_MIN_PX}`);
  else if (w < ICON_PREFERRED_PX) warnings.push(`${rel}: tile icon is ${w}×${h} (≥ ${ICON_PREFERRED_PX} preferred)`);
}

function writeTree(dir, files) {
  for (const [name, { file }] of files) {
    const dest = join(dir, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, file.data);
  }
}

function auditEngine(entries, failures) {
  const dir = mkdtempSync(join(tmpdir(), 'flashcard-verify-engine-'));
  try {
    writeTree(dir, new Map(entries.filter((e) => !e.dir).map((e) => [e.name, { file: e }])));
    const result = spawnSync(process.execPath, [AUDIT, dir, '--root', ROOT], { encoding: 'utf8' });
    if (result.status !== 0) {
      const lines = `${result.stdout}${result.stderr}`.split('\n').filter((l) => /^\s+- /.test(l));
      for (const l of lines.length > 0 ? lines : ['audit:standalone failed']) {
        failures.push(`${ENGINE_ZIP}: ${l.replace(/^\s+- /, '')}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const { release, content, extract } = parseArgs(process.argv.slice(2));
  const failures = [];
  const warnings = [];

  if (!existsSync(release)) {
    console.error(`[verify:release] ${release} not found. Run \`npm run package\` first.`);
    process.exit(1);
  }
  const names = readdirSync(release).filter((n) => statSync(join(release, n)).isFile()).sort();
  const { engine, books, langs } = classify(names, failures, warnings);
  // Container extraction order (CR§5.2): engine → core → lang.
  const ordered = [...(engine ? [{ ...engine, tier: 'engine' }] : []), ...books.map((b) => ({ ...b, tier: 'book' })), ...langs.map((l) => ({ ...l, tier: 'lang' }))];

  const merged = new Map();
  const lowerSeen = new Map();
  const zipEntries = new Map();
  for (const z of ordered) {
    const size = statSync(join(release, z.zip)).size;
    if (size > ZIP_MAX_BYTES) failures.push(`${z.zip}: ${size} bytes (> ZIP_MAX_BYTES ${ZIP_MAX_BYTES})`);
    let entries;
    try {
      entries = await readZip(join(release, z.zip));
    } catch (err) {
      failures.push(`${z.zip}: unreadable or unsafe ZIP (${err.message})`);
      continue;
    }
    zipEntries.set(z.zip, entries);
    if (z.tier === 'engine') checkEngineZip(entries, failures);
    else if (z.tier === 'book') checkBookZip(z, entries, failures);
    else checkLangZip(z, entries, failures);

    for (const e of entries) {
      if (e.name.endsWith('.map')) failures.push(`${z.zip}: source map ${e.name}`);
      if (e.dir) continue;
      const prior = merged.get(e.name);
      if (prior) {
        failures.push(`${z.zip}: ${e.name} would overwrite the file from ${prior.zip}`);
        continue;
      }
      const lower = e.name.toLowerCase();
      if (lowerSeen.has(lower)) warnings.push(`${z.zip}: ${e.name} differs only in case from ${lowerSeen.get(lower)}`);
      lowerSeen.set(lower, e.name);
      merged.set(e.name, { zip: z.zip, file: e });
    }
  }

  if (engine && zipEntries.has(engine.zip)) auditEngine(zipEntries.get(engine.zip), failures);

  const orders = new Map();
  for (const b of books) if (zipEntries.has(b.zip)) orders.set(b.deck, checkDeck(b, merged, failures, warnings));
  for (const l of langs) {
    if (zipEntries.has(l.zip)) checkWords(l, merged, orders.get(l.deck), failures, warnings);
    checkIcon(l, content, failures, warnings);
  }
  for (const [name, { zip, file }] of merged) {
    if (extname(name).toLowerCase() === '.json') checkJson(zip, file, failures);
    if (zip !== ENGINE_ZIP) checkMedia(name, file.data, failures, warnings);
  }

  if (extract) {
    rmSync(extract, { recursive: true, force: true });
    mkdirSync(extract, { recursive: true });
    writeTree(extract, merged);
    console.log(`[verify:release] merged extraction written to ${extract}`);
  }

  for (const w of warnings) console.warn(`[verify:release] warning: ${w}`);
  if (failures.length > 0) {
    console.error(`[verify:release] FAILED with ${failures.length} failure(s):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`[verify:release] OK: ${ordered.length} ZIPs (${books.length} deck(s), ${langs.length} language pack(s)), ${merged.size} files, no overwritten path`);
}

main().catch((err) => {
  console.error(`[verify:release] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
