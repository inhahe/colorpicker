/**
 * Tests that index.html and the modules agree.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

/** Every module that js/app.js loads, itself included, by name. */
function loadedModules(name = 'app', seen = new Set()) {
  if (seen.has(name)) return seen;
  seen.add(name);
  for (const [, imported] of read(`js/${name}.js`).matchAll(/from '\.\/([\w-]+)\.js'/g)) {
    loadedModules(imported, seen);
  }
  return seen;
}

test('index.html gives a version to every module, and to no other', () => {
  const [, list] = read('index.html').match(/const modules = \[([^\]]+)\]/);
  const listed = [...list.matchAll(/'([^']+)'/g)].map(([, name]) => name);
  assert.deepEqual(listed.sort(), [...loadedModules()].sort());
});

test('the elements that app.js asks for by id are in index.html', () => {
  const page = read('index.html');
  const ids = [...read('js/app.js').matchAll(/\$\('([\w-]+)'\)/g)].map(([, id]) => id);
  assert.ok(ids.length > 50, `${ids.length} ids`);
  const missing = ids.filter(id => !page.includes(`id="${id}"`));
  assert.deepEqual([...new Set(missing)], []);
});
