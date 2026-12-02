#!/usr/bin/env node
// Release packaging (DEVSPEC FR-27; TESTSPEC PKG-01…04, PKG-12). Builds the Layout B upload ZIPs:
//   flashcard-core.zip                         engine = dist/standalone, at the ZIP root
//   flashcard-book-<deck>.zip                  decks/<deck>/**
//   flashcard-book-<deck>-lang-<lang>.zip      lang/<lang>/<deck>.json + lang/<lang>/audios/<deck>_*
// Usage: node scripts/package.mjs [--engine <dir>] [--content <dir>] [--out <dir>]
// Never uploads anything (FR-29 is a manual, human step). Tile icons are not packed (CR§4).
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE_SLUG = 'flashcard';
const ZIP_MAX_BYTES = 209715200; // DEVSPEC §I.2.5
// Launch-param rule (FR-03). `-lang-` is excluded from deck slugs because it is a ZIP name token.
const SLUG = /^[a-z0-9-]{1,64}$/;
// Already-compressed media are stored (CR§5.3: store-only extracts fastest); text is deflated.
const STORED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.mp3', '.woff2']);
// Fixed timestamp so re-packaging unchanged input gives byte-identical ZIPs.
const ENTRY_DATE = new Date(2020, 0, 1, 0, 0, 0);

const posix = (p) => p.split('\\').join('/');

function parseArgs(argv) {
  const args = {
    engine: join(ROOT, 'dist', 'standalone'),
    content: join(ROOT, 'content'),
    out: join(ROOT, 'release'),
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    if (!(key in args) || argv[i + 1] === undefined) fail(`unknown or incomplete argument ${argv[i]}`);
    args[key] = resolve(argv[++i]);
  }
  return args;
}

function fail(message) {
  console.error(`[package] ${message}`);
  process.exit(1);
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

function subdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** Writes `entries` ([{ name, file }]) to a ZIP with no wrapping folder; resolves to its size. */
function writeZip(path, entries) {
  return new Promise((resolvePromise, reject) => {
    const output = createWriteStream(path);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    output.on('close', () => resolvePromise(statSync(path).size));
    archive.on('warning', reject);
    archive.on('error', reject);
    archive.pipe(output);
    for (const { name, file } of entries) {
      archive.append(readFileSync(file), {
        name,
        date: ENTRY_DATE,
        store: STORED_EXTENSIONS.has(extname(name).toLowerCase()),
      });
    }
    archive.finalize();
  });
}

function planEngine(engineDir) {
  if (!existsSync(join(engineDir, 'index.html'))) {
    fail(`${posix(relative(ROOT, engineDir)) || engineDir}/index.html not found. Run \`npm run build\` first.`);
  }
  const entries = listFiles(engineDir).map((file) => ({ name: posix(relative(engineDir, file)), file }));
  const tierPath = entries.find((e) => /^(decks|lang)\//.test(e.name));
  if (tierPath) fail(`engine output must not contain decks/ or lang/ (found ${tierPath.name})`);
  return { zip: `${ENGINE_SLUG}-core.zip`, entries };
}

function planContent(contentDir, warnings) {
  const decksDir = join(contentDir, 'decks');
  const langDir = join(contentDir, 'lang');
  const decks = subdirs(decksDir).filter((deck) => existsSync(join(decksDir, deck, 'deck.json')));
  if (decks.length === 0) fail(`no deck found: expected ${posix(decksDir)}/<deck>/deck.json`);
  const langs = subdirs(langDir);

  const plans = [];
  for (const deck of decks) {
    if (!SLUG.test(deck) || deck.includes('-lang-')) {
      fail(`deck folder "${deck}" is not a valid slug (${SLUG}, no "-lang-")`);
    }
    const deckRoot = join(decksDir, deck);
    plans.push({
      zip: `${ENGINE_SLUG}-book-${deck}.zip`,
      entries: listFiles(deckRoot).map((file) => ({ name: `decks/${deck}/${posix(relative(deckRoot, file))}`, file })),
    });

    let packs = 0;
    for (const lang of langs) {
      const wordsFile = join(langDir, lang, `${deck}.json`);
      if (!existsSync(wordsFile)) continue;
      if (!SLUG.test(lang)) fail(`language folder "${lang}" is not a valid slug (${SLUG})`);
      const audios = listFiles(join(langDir, lang, 'audios')).filter((f) =>
        posix(relative(join(langDir, lang, 'audios'), f)).startsWith(`${deck}_`),
      );
      plans.push({
        zip: `${ENGINE_SLUG}-book-${deck}-lang-${lang}.zip`,
        entries: [
          { name: `lang/${lang}/${deck}.json`, file: wordsFile },
          ...audios.map((file) => ({ name: `lang/${lang}/audios/${posix(relative(join(langDir, lang, 'audios'), file))}`, file })),
        ],
      });
      packs++;
    }
    if (packs === 0) warnings.push(`deck "${deck}" has no language pack (no lang/<lang>/${deck}.json)`);
  }
  return plans;
}

async function main() {
  const { engine, content, out } = parseArgs(process.argv.slice(2));
  const warnings = [];
  const plans = [planEngine(engine), ...planContent(content, warnings)];

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  const oversize = [];
  for (const plan of plans) {
    const size = await writeZip(join(out, plan.zip), plan.entries);
    console.log(`[package] ${plan.zip}: ${plan.entries.length} files, ${size} bytes`);
    if (size > ZIP_MAX_BYTES) oversize.push(`${plan.zip} is ${size} bytes (> ZIP_MAX_BYTES ${ZIP_MAX_BYTES})`);
  }
  for (const w of warnings) console.warn(`[package] warning: ${w}`);
  if (oversize.length > 0) fail(`ZIP over the size limit:\n  - ${oversize.join('\n  - ')}`);
  const shown = posix(relative(ROOT, out));
  console.log(`[package] ${plans.length} ZIPs in ${shown.startsWith('..') ? out : shown}. Run \`npm run verify:release\` next.`);
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
