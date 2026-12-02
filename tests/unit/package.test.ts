/**
 * @jest-environment node
 */
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { copyContent, makeEngine, runPackage, tempDir, wav, write, zipEntries } from './helpers/release';

// `npm run package` (DEVSPEC FR-27): PKG-01…04 on the fixture content (TESTSPEC §3.1).
let work: string;
let engine: string;
let content: string;
let out: string;

beforeEach(() => {
  work = tempDir('package');
  engine = makeEngine(join(work, 'engine'));
  content = copyContent(join(work, 'content'));
  out = join(work, 'release');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const pack = (extra: string[] = []) => runPackage(['--engine', engine, '--content', content, '--out', out, ...extra]);
const CARD_IDS = ['alligator', 'bear', 'cat', 'dog', 'elephant'];

describe('package', () => {
  it('names the engine, core and one lang ZIP per language (PKG-01)', () => {
    const { status, output } = pack();
    expect(output).toContain('4 ZIPs');
    expect(status).toBe(0);
    expect(readdirSync(out).sort()).toEqual([
      'flashcard-book-animals-lang-english.zip',
      'flashcard-book-animals-lang-spanish.zip',
      'flashcard-book-animals.zip',
      'flashcard-core.zip',
    ]);
  });

  it('puts the engine at the ZIP root with no lang/ or decks/ (PKG-02)', async () => {
    expect(pack().status).toBe(0);
    const names = await zipEntries(join(out, 'flashcard-core.zip'));
    expect(names.sort()).toEqual(['css/main.1234.css', 'fonts/NotoSans-Regular.woff2', 'index.html', 'js/main.1234.js']);
  });

  it('puts only decks/animals/** in the core ZIP (PKG-03)', async () => {
    expect(pack().status).toBe(0);
    const names = await zipEntries(join(out, 'flashcard-book-animals.zip'));
    expect(names.sort()).toEqual(['decks/animals/deck.json', ...CARD_IDS.map((id) => `decks/animals/images/${id}.png`)].sort());
  });

  it('puts only the deck-prefixed words file and audio in each lang ZIP (PKG-04)', async () => {
    // Another deck's file in the same language folder must stay out of this deck's pack.
    write(join(content, 'lang/english/shapes.json'), '{}');
    write(join(content, 'lang/english/audios/shapes_circle.wav'), wav(0.1));
    expect(pack().status).toBe(0);
    for (const lang of ['english', 'spanish']) {
      const names = await zipEntries(join(out, `flashcard-book-animals-lang-${lang}.zip`));
      expect(names.sort()).toEqual(
        [`lang/${lang}/animals.json`, ...CARD_IDS.map((id) => `lang/${lang}/audios/animals_${id}.wav`)].sort(),
      );
    }
  });

  it('never packs the tile icon (CR§4)', async () => {
    expect(pack().status).toBe(0);
    for (const zip of readdirSync(out)) {
      expect((await zipEntries(join(out, zip))).some((n) => n.includes('icons/'))).toBe(false);
    }
  });

  it('produces byte-identical ZIPs from unchanged input', () => {
    expect(pack().status).toBe(0);
    const first = readdirSync(out).map((z) => readFileSync(join(out, z)));
    expect(pack().status).toBe(0);
    expect(readdirSync(out).map((z) => readFileSync(join(out, z)))).toEqual(first);
  });

  it('replaces a previous release folder', () => {
    write(join(out, 'flashcard-book-old.zip'), 'stale');
    expect(pack().status).toBe(0);
    expect(readdirSync(out)).not.toContain('flashcard-book-old.zip');
  });

  it('warns about a deck with no language pack', () => {
    rmSync(join(content, 'lang'), { recursive: true });
    const { status, output } = pack();
    expect(status).toBe(0);
    expect(output).toContain('deck "animals" has no language pack');
  });

  it.each<[string, () => void, string]>([
    ['the engine is not built', () => rmSync(join(engine, 'index.html')), 'index.html not found'],
    ['the engine contains lang/', () => write(join(engine, 'lang/english/x.json'), '{}'), 'must not contain decks/ or lang/'],
    ['there is no deck', () => rmSync(join(content, 'decks'), { recursive: true }), 'no deck found'],
    ['a deck slug is invalid', () => write(join(content, 'decks/Big_Cats/deck.json'), '{}'), 'deck folder "Big_Cats" is not a valid slug'],
    ['a deck slug holds the -lang- token', () => write(join(content, 'decks/a-lang-b/deck.json'), '{}'), '"a-lang-b" is not a valid slug'],
  ])('fails when %s', (_label, mutate, expected) => {
    mutate();
    const { status, output } = pack();
    expect(status).toBe(1);
    expect(output).toContain(expected);
  });

  it('rejects unknown arguments', () => {
    const { status, output } = pack(['--deck', 'animals']);
    expect(status).toBe(1);
    expect(output).toContain('unknown or incomplete argument --deck');
  });
});
