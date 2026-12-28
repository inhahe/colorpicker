/**
 * Tests that index.html and the files it loads agree.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { currentVersion, loadedModules, PLACES, read } from '../stamp.mjs';

const page = read('index.html');

test('index.html has the version of the files as they are', () => {
  const version = currentVersion();
  assert.deepEqual(page.match(PLACES), [version, version], 'run: node stamp.mjs');
});

test('index.html gives that version to every module, and to nothing else', () => {
  const [, list] = page.match(/const modules = \[([^\]]+)\]/);
  const listed = [...list.matchAll(/'([^']+)'/g)].map(([, name]) => name);
  assert.deepEqual(listed.sort(), [...loadedModules()].sort());
});

test('the elements that app.js asks for by id exist', () => {
  const app = read('js/app.js');
  const ids = [...app.matchAll(/(?:\$|getElementById)\('([\w-]+)'\)/g)].map(([, id]) => id);
  assert.ok(ids.length > 50, `${ids.length} ids`);
  // In the page, or made by app.js itself
  const missing = ids.filter(id => !page.includes(`id="${id}"`) && !app.includes(`.id = '${id}'`));
  assert.deepEqual([...new Set(missing)], []);
});
