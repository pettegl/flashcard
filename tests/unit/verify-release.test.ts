/**
 * @jest-environment node
 */
import { cpSync, existsSync, readFileSync, renameSync, rmSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIXTURES,
  copyContent,
  makeEngine,
  pngHeader,
  runPackage,
  runVerify,
  tempDir,
  wav,
  write,
  zipDir,
} from './helpers/release';

// `npm run verify:release` (DEVSPEC FR-28, NFR-04): PKG-02, 05, 07, 08, 10…13. Each test packages the
// fixture content (or a mutated copy) with `package`, optionally swaps in a crafted ZIP, then verifies.
let work: string;
let engine: string;
let content: string;
let out: string;

beforeEach(() => {
  work = tempDir('verify');
  engine = makeEngine(join(work, 'engine'));
  content = copyContent(join(work, 'content'));
  out = join(work, 'release');
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function pack(): void {
  const r = runPackage(['--engine', engine, '--content', content, '--out', out]);
  if (r.status !== 0) throw new Error(r.output);
}

const verify = (extra: string[] = []) => runVerify(['--release', out, '--content', content, ...extra]);

function editJson(path: string, edit: (value: Record<string, unknown>) => void): void {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  edit(value);
  write(path, JSON.stringify(value));
}

/** Replaces `zip` in the release with one built from `files` (path → content). */
function craftZip(zip: string, files: Record<string, string | Buffer>): void {
  const src = join(work, 'craft', zip);
  for (const [name, data] of Object.entries(files)) write(join(src, name), data);
  rmSync(join(out, zip), { force: true });
  zipDir(src, join(out, zip));
}

function expectFailure(expected: string): void {
  const { status, output } = verify();
  expect(output).toContain(expected);
  expect(status).toBe(1);
}

const DECK = 'decks/animals/deck.json';
const WORDS_EN = 'lang/english/animals.json';
const ENGINE_FILES = {
  'index.html':
    '<!doctype html><html><head><script defer src="./js/main.1234.js"></script>' +
    '<link href="./css/main.1234.css" rel="stylesheet"></head><body></body></html>',
  'js/main.1234.js': '(()=>{var e={};e.p="./";})();',
  'css/main.1234.css': '.a{color:red}',
};

describe('verify:release', () => {
  it('passes the fixture release and warns only about the missing spanish icon (PKG-11, PKG-13 valid)', () => {
    pack();
    const { status, output } = verify();
    expect(output).toContain('OK: 4 ZIPs (1 deck(s), 2 language pack(s)), 22 files, no overwritten path');
    expect(output).toContain('icons/animals-spanish.png: no tile icon');
    expect(output).not.toMatch(/warning: (?!icons\/animals-spanish)/);
    expect(status).toBe(0);
  });

  it('fails when the release folder is missing', () => {
    const { status, output } = verify();
    expect(status).toBe(1);
    expect(output).toContain('Run `npm run package` first');
  });

  describe('names and tiers', () => {
    beforeEach(pack);

    it('fails on a ZIP name without the frozen tokens', () => {
      cpSync(join(out, 'flashcard-book-animals.zip'), join(out, 'flashcard-animals.zip'));
      expectFailure('flashcard-animals.zip: not a flashcard release ZIP name');
    });

    it('fails on a lang ZIP whose deck has no core ZIP', () => {
      renameSync(join(out, 'flashcard-book-animals-lang-english.zip'), join(out, 'flashcard-book-shapes-lang-english.zip'));
      expectFailure('flashcard-book-shapes-lang-english.zip: no flashcard-book-shapes.zip for its deck');
    });

    it('fails without exactly one engine ZIP', () => {
      rmSync(join(out, 'flashcard-core.zip'));
      expectFailure('expected exactly one flashcard-core.zip, found 0');
    });

    it('warns about a non-ZIP file and a deck with no language pack', () => {
      write(join(out, 'notes.txt'), 'x');
      rmSync(join(out, 'flashcard-book-animals-lang-english.zip'));
      rmSync(join(out, 'flashcard-book-animals-lang-spanish.zip'));
      const { status, output } = verify();
      expect(status).toBe(0);
      expect(output).toContain('notes.txt: unexpected non-ZIP file');
      expect(output).toContain('deck "animals" has no language pack');
    });
  });

  describe('ZIP structure (PKG-02…05)', () => {
    beforeEach(pack);

    it('fails on an engine ZIP with a wrapping folder (PKG-02)', () => {
      craftZip(
        'flashcard-core.zip',
        Object.fromEntries(Object.entries(ENGINE_FILES).map(([n, d]) => [`flashcard/${n}`, d])),
      );
      expectFailure('flashcard-core.zip: no index.html at the ZIP root');
    });

    it('fails on an engine ZIP containing decks/ (PKG-02)', () => {
      craftZip('flashcard-core.zip', { ...ENGINE_FILES, 'decks/other/deck.json': '{}' });
      expectFailure('flashcard-core.zip: must not contain decks/other/deck.json');
    });

    it('fails on a core ZIP with a file outside decks/<deck>/ (PKG-03)', () => {
      craftZip('flashcard-book-animals.zip', {
        [DECK]: readFileSync(join(content, DECK)),
        ...Object.fromEntries(
          ['alligator', 'bear', 'cat', 'dog', 'elephant'].map((id) => [
            `decks/animals/images/${id}.png`,
            readFileSync(join(content, `decks/animals/images/${id}.png`)),
          ]),
        ),
        'readme.txt': 'x',
      });
      expectFailure('flashcard-book-animals.zip: readme.txt is outside decks/animals/');
    });

    it('fails on a lang ZIP file that is not deck-prefixed (PKG-04)', () => {
      const files: Record<string, Buffer> = { [WORDS_EN]: readFileSync(join(content, WORDS_EN)) };
      for (const id of ['alligator', 'bear', 'cat', 'dog', 'elephant']) {
        const name = `lang/english/audios/animals_${id}.wav`;
        files[name] = readFileSync(join(content, name));
      }
      files['lang/english/audios/click.wav'] = wav(0.1);
      craftZip('flashcard-book-animals-lang-english.zip', files);
      expectFailure('lang/english/audios/click.wav is not lang/english/animals.json or lang/english/audios/animals_<card_id>.<ext>');
    });

    it('fails when a later ZIP would overwrite a file of an earlier one (PKG-05)', () => {
      craftZip('flashcard-book-animals-lang-spanish.zip', {
        'lang/spanish/animals.json': readFileSync(join(content, 'lang/spanish/animals.json')),
        [WORDS_EN]: '{}',
      });
      expectFailure(`flashcard-book-animals-lang-spanish.zip: ${WORDS_EN} would overwrite the file from flashcard-book-animals-lang-english.zip`);
    });
  });

  it('merges two decks in one language with no overwritten path and extracts them (PKG-05)', () => {
    // Second deck "shapes": the fixture deck under another slug, with deck-prefixed language files.
    cpSync(join(content, 'decks/animals'), join(content, 'decks/shapes'), { recursive: true });
    editJson(join(content, 'decks/shapes/deck.json'), (d) => {
      d.deck_id = 'shapes';
    });
    const words = JSON.parse(readFileSync(join(content, WORDS_EN), 'utf8'));
    words.deck_id = 'shapes';
    for (const card of words.cards) {
      const target = `lang/english/audios/shapes_${card.card_id}.wav`;
      cpSync(join(content, card.audio), join(content, target));
      card.audio = target;
    }
    write(join(content, 'lang/english/shapes.json'), JSON.stringify(words));
    pack();

    const extract = join(work, 'extracted');
    const { status, output } = verify(['--extract', extract]);
    expect(output).toContain('OK: 6 ZIPs (2 deck(s), 3 language pack(s)), 34 files, no overwritten path');
    expect(status).toBe(0);
    for (const path of ['index.html', 'decks/shapes/deck.json', 'lang/english/shapes.json', 'lang/english/audios/shapes_cat.wav', WORDS_EN]) {
      expect(existsSync(join(extract, path))).toBe(true);
    }
  });

  describe('true formats (PKG-07)', () => {
    it('fails on a .png that is really a JPEG', () => {
      write(join(content, 'decks/animals/images/alligator.png'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]));
      pack();
      expectFailure('decks/animals/images/alligator.png: bytes are JPEG, extension says .png');
    });

    it('fails on a .webp that is really a PNG, and accepts true JPEG and WebP files', () => {
      write(join(content, 'decks/animals/images/a.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]));
      const webp = Buffer.alloc(30);
      webp.write('RIFF', 0, 'ascii');
      webp.write('WEBPVP8L', 8, 'ascii');
      write(join(content, 'decks/animals/images/b.webp'), webp);
      write(join(content, 'decks/animals/images/c.webp'), pngHeader(10, 10));
      pack();
      const { status, output } = verify();
      expect(status).toBe(1);
      expect(output).toContain('c.webp: bytes are PNG, extension says .webp');
      expect(output).not.toContain('a.jpg:');
      expect(output).not.toContain('b.webp:');
    });

    it('fails on a tile icon that is not a true PNG', () => {
      write(join(content, 'icons/animals-english.png'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      pack();
      expectFailure('icons/animals-english.png: tile icon is not a true PNG');
    });
  });

  describe('paths and URLs (PKG-08, PKG-09)', () => {
    it('fails on an http(s):// URL in a words file', () => {
      editJson(join(content, WORDS_EN), (w) => {
        (w.cards as Array<Record<string, unknown>>)[0].target_word = 'see https://example.org';
      });
      pack();
      expectFailure(`${WORDS_EN} contains an http(s):// URL`);
    });

    it.each<[string, string, string]>([
      ['js/main.1234.js', 'var a=\'<img src="/x.png">\';', 'js/main.1234.js has an absolute src="/…"'],
      ['css/main.1234.css', '.a{background:url(/x.png)}', 'css/main.1234.css has an absolute url(/…)'],
      ['js/main.1234.js.map', '{}', 'source map js/main.1234.js.map'],
      ['js/main.1234.js', '(()=>{var t="gtag";})();', 'forbidden string "gtag"'],
    ])('fails when the engine has %s with %s', (file, data, expected) => {
      write(join(engine, file), data);
      pack();
      expectFailure(expected);
    });
  });

  describe('references (PKG-10)', () => {
    it('fails when an image referenced by the deck is missing', () => {
      rmSync(join(content, 'decks/animals/images/bear.png'));
      pack();
      expectFailure('deck "animals": image images/bear.png (card "bear") is not in flashcard-book-animals.zip');
    });

    it('fails when audio referenced by a words file is missing', () => {
      rmSync(join(content, 'lang/english/audios/animals_cat.wav'));
      pack();
      expectFailure('words "english/animals": audio lang/english/audios/animals_cat.wav (card "cat") is not in flashcard-book-animals-lang-english.zip');
    });

    it('fails on audio outside lang/<lang>/audios/ and warns about a card with no audio or no word', () => {
      editJson(join(content, WORDS_EN), (w) => {
        const cards = w.cards as Array<Record<string, unknown>>;
        cards[0].audio = 'lang/spanish/audios/animals_alligator.wav';
        cards[1].audio = null;
        cards.splice(4, 1);
      });
      pack();
      const { status, output } = verify();
      expect(status).toBe(1);
      expect(output).toContain('card "alligator" audio must start with lang/english/audios/');
      expect(output).toContain('card "bear" has no audio (silent reveal)');
      expect(output).toContain('no entry for card "elephant" (card skipped at runtime)');
    });

    it('fails on a words file for another deck or language, or a deck file with a wrong deck_id', () => {
      editJson(join(content, WORDS_EN), (w) => {
        w.lang = 'spanish';
      });
      editJson(join(content, DECK), (d) => {
        d.deck_id = 'zoo';
      });
      pack();
      const { output } = verify();
      expect(output).toContain('words "english/animals": lang is "spanish", must equal "english"');
      expect(output).toContain('deck "animals": deck_id is "zoo", must equal "animals"');
    });

    it('fails on invalid JSON', () => {
      write(join(content, WORDS_EN), '{ "cards": [');
      pack();
      expectFailure(`${WORDS_EN} is not valid JSON`);
    });
  });

  describe('tile icon (PKG-11)', () => {
    it.each<[string, Buffer, string]>([
      ['not square', pngHeader(600, 512), 'tile icon is 600×512, must be square'],
      ['smaller than 192 px', pngHeader(128, 128), 'tile icon is 128×128, must be ≥ 192×192'],
    ])('fails when the icon is %s', (_label, icon, expected) => {
      write(join(content, 'icons/animals-english.png'), icon);
      pack();
      expectFailure(expected);
    });

    it('warns when the icon is under the preferred 512 px', () => {
      write(join(content, 'icons/animals-english.png'), pngHeader(256, 256));
      pack();
      const { status, output } = verify();
      expect(status).toBe(0);
      expect(output).toContain('tile icon is 256×256 (≥ 512 preferred)');
    });
  });

  describe('budgets (PKG-12)', () => {
    it('warns (does not fail) over the NFR-04 image and audio guidance', () => {
      const big = Buffer.concat([pngHeader(1700, 100), Buffer.alloc(300_001)]);
      write(join(content, 'decks/animals/images/alligator.png'), big);
      write(join(content, 'lang/english/audios/animals_bear.wav'), wav(13)); // 208 KB, 13 s
      pack();
      const { status, output } = verify();
      expect(status).toBe(0);
      expect(output).toContain('decks/animals/images/alligator.png: 300034 bytes (> 300000, NFR-04)');
      expect(output).toContain('alligator.png: 1700×100 px (long side > 1600, NFR-04)');
      expect(output).toContain('animals_bear.wav: 208044 bytes (> 200000, NFR-04)');
      expect(output).toContain('animals_bear.wav: ≈ 13.0 s (> 5 s, NFR-04)');
    });

    it('fails on a ZIP over ZIP_MAX_BYTES', () => {
      pack();
      truncateSync(join(out, 'flashcard-book-animals.zip'), 209715201);
      expectFailure('flashcard-book-animals.zip: 209715201 bytes (> ZIP_MAX_BYTES 209715200)');
    });
  });

  describe('deck integrity (PKG-13)', () => {
    it('fails naming the deck and the id when card_order has an id missing from cards', () => {
      editJson(join(content, DECK), (d) => {
        (d.card_order as string[]).push('ghost');
      });
      pack();
      expectFailure('deck "animals": card_order id "ghost" is not in cards');
    });

    it('fails naming the count when card_order has MAX_CARDS + 1 distinct ids', () => {
      rmSync(content, { recursive: true });
      copyContent(content, join(FIXTURES, 'variants/bigdeck-120'));
      editJson(join(content, DECK), (d) => {
        d.card_order = (d.card_order as string[]).slice(0, 101);
      });
      pack();
      expectFailure('deck "animals": card_order has 101 distinct ids (> MAX_CARDS 100)');
    });

    it('passes MAX_CARDS distinct ids', () => {
      rmSync(content, { recursive: true });
      copyContent(content, join(FIXTURES, 'variants/bigdeck'));
      pack();
      expect(verify().status).toBe(0);
    });
  });
});
