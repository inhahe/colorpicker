/**
 * stamp.mjs — write the version of the scripts and the style sheet into index.html
 *
 * Browsers keep files for ten minutes without asking, so index.html asks for these
 * with a version. It is a hash of them all, so it changes whenever one of them does.
 *
 * Run `node stamp.mjs` after changing one. A test fails if index.html is behind.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('./', import.meta.url);

/** A file's text, the same whichever line ends git gave it. */
export const read = name => readFileSync(new URL(name, root), 'utf8').replaceAll('\r\n', '\n');

/** Every module that js/app.js loads, itself included, by name. */
export function loadedModules(name = 'app', seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  for (const [, imported] of read(`js/${name}.js`).matchAll(/from '\.\/([\w-]+)\.js'/g)) {
    loadedModules(imported, seen);
  }
  return seen;
}

export function currentVersion() {
  const hash = createHash('sha256').update(read('style.css'));
  for (const name of [...loadedModules()].sort()) hash.update(name).update(read(`js/${name}.js`));
  return hash.digest('hex').slice(0, 10);
}

/** The two places in index.html that hold the version. */
export const PLACES = /(?<=style\.css\?v=|const version = ')\w+/g;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = new URL('index.html', root);
  const version = currentVersion();
  writeFileSync(file, readFileSync(file, 'utf8').replace(PLACES, version));
  console.log(`index.html has version ${version}`);
}
