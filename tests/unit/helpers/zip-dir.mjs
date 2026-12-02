#!/usr/bin/env node
// Test helper: zips <srcDir> as-is (paths relative to it, no wrapping folder) into <out.zip>, so
// tests can craft release ZIPs that `npm run package` would never produce.
import { createWriteStream, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ZipArchive } from 'archiver';

const [srcDir, out] = process.argv.slice(2);

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
  );
}

const output = createWriteStream(out);
const archive = new ZipArchive({ zlib: { level: 1 } });
archive.on('error', (err) => {
  console.error(err);
  process.exit(1);
});
archive.pipe(output);
for (const file of listFiles(srcDir)) {
  archive.append(readFileSync(file), { name: relative(srcDir, file).split('\\').join('/') });
}
archive.finalize();
