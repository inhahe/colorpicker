/**
 * Tests for js/state.js.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorEngine } from '../js/color-engine.js';
import { AppState, DEFAULT_STATE } from '../js/state.js';

/** Give Node a localStorage. Returns what is stored in it, by key. */
function fakeStorage(stored = {}) {
  globalThis.localStorage = {
    getItem: key => stored[key] ?? null,
    setItem: (key, value) => { stored[key] = value; },
  };
  return stored;
}

const KEY = 'colorPickerState';
const COLOR = { xyz: [0.3, 0.2, 0.1], sourceSpace: 'hsb', sourceValues: [10, 20, 30] };

test('the default color, its XYZ and the slice shown agree', () => {
  const engine = new ColorEngine();
  const { currentColor, picker } = DEFAULT_STATE;
  assert.equal(engine.toHex(currentColor.xyz, 'xyz'), '#4a90d9');
  assert.equal(engine.toHex(currentColor.sourceValues, currentColor.sourceSpace), '#4a90d9');
  const slice = engine.convert(currentColor.xyz, 'xyz', picker.spaceId)[picker.excluded];
  assert.ok(Math.abs(slice - picker.excludedValue) < 0.01);
});

test('state naming a space that is gone falls back to XYZ and the default picker', () => {
  const engine = new ColorEngine();
  const fromHsb = {
    xyz: engine.convert([10, 20, 30], 'hsb', 'xyz'), sourceSpace: 'hsb', sourceValues: [10, 20, 30],
  };
  const xyz = engine.convert([255, 0, 0], 'srgb', 'xyz');
  const fromProfile = { xyz, sourceSpace: 'icc-gone', sourceValues: [200, 28, 86] };
  // Through JSON, as stored state is, so that no two entries are the same object.
  const state = new AppState(JSON.parse(JSON.stringify({
    ...DEFAULT_STATE,
    currentColor: fromProfile,
    savedColors: [fromHsb, fromProfile],
    gradient: { ...DEFAULT_STATE.gradient, color1: fromProfile },
    triangleGradient: { enabled: true, colors: [null, fromProfile, fromHsb] },
    picker: { ...DEFAULT_STATE.picker, spaceId: 'icc-gone', xAxis: 0, excluded: 1 },
  })));

  state.reconcile(engine);

  const asXyz = { xyz, sourceSpace: 'xyz', sourceValues: xyz };
  assert.deepEqual(state.get('currentColor'), asXyz);
  assert.deepEqual(state.get('savedColors'), [fromHsb, asXyz]);
  assert.deepEqual(state.get('gradient.color1'), asXyz);
  assert.deepEqual(state.get('triangleGradient.colors'), [null, asXyz, fromHsb]);
  // On the slice of the color, red, or start-up would have to move it there
  assert.deepEqual(state.get('picker'), { ...DEFAULT_STATE.picker, excludedValue: 0 });
  assert.equal(state.canUndo(), false);
});

test('a picker that no axis or slice can be made of is replaced', () => {
  for (const bad of [{ excluded: 5 }, { xAxis: 1, yAxis: 1 }, { excludedValue: null }]) {
    const state = new AppState();
    state.loadFromSnapshot({ ...DEFAULT_STATE, picker: { ...DEFAULT_STATE.picker, ...bad } });
    state.reconcile(new ColorEngine());
    const { xAxis, yAxis, excluded, excludedValue } = state.get('picker');
    assert.deepEqual([xAxis, yAxis, excluded], [1, 2, 0]);
    assert.ok(Math.abs(excludedValue - DEFAULT_STATE.picker.excludedValue) < 0.01);
  }
});

test('replacing the whole state tells every subscriber its new value', async () => {
  const state = new AppState();
  const seen = {};
  for (const path of ['savedColors', 'picker', 'picker.spaceId', 'gradient.*', '*']) {
    state.subscribe(path, value => { seen[path] = value; });
  }
  const savedColors = [COLOR];
  state.loadFromSnapshot({ currentColor: COLOR, savedColors, picker: { spaceId: 'lab' } });
  await new Promise(resolve => setTimeout(resolve));

  assert.deepEqual(seen.savedColors, savedColors);
  assert.equal(seen.picker.spaceId, 'lab');
  assert.equal(seen['picker.spaceId'], 'lab');
  assert.deepEqual(seen['gradient.*'], DEFAULT_STATE.gradient);
  assert.deepEqual(seen['*'], state.snapshot());
});

test('undo and redo go back and forth through every change', () => {
  const state = new AppState();
  const seen = () => [state.get('picker.spaceId'), state.get('picker.rotAngle1'), state.get('savedColors').length];
  const steps = [seen()];
  state.set('picker.spaceId', 'lab'); steps.push(seen());
  state.batch({ 'picker.rotAngle1': 30, 'picker.spaceId': 'oklch' }); steps.push(seen());
  state.addSavedColor(COLOR); steps.push(seen());
  for (let round = 0; round < 2; round++) {
    for (const step of steps.slice(0, -1).reverse()) { state.undo(); assert.deepEqual(seen(), step); }
    assert.equal(state.canUndo(), false);
    for (const step of steps.slice(1)) { state.redo(); assert.deepEqual(seen(), step); }
    assert.equal(state.canRedo(), false);
  }
});

test('importing a file that is not a session changes nothing', () => {
  const stored = fakeStorage();
  const state = new AppState();
  state.addSavedColor(COLOR);
  state.save();
  const before = state.snapshot(), storedBefore = stored[KEY];
  const files = {
    'an exported layout': [[{ id: 'panel-picker', height: 0 }]],
    'an exported palette': { name: 'Rainbow', colors: [[255, 0, 0]] },
    'null': null,
    'a number': 5,
  };
  for (const [what, data] of Object.entries(files)) {
    assert.throws(() => state.loadFromSnapshot(data), /not made by Export State/, what);
    assert.deepEqual(state.snapshot(), before, what);
    assert.equal(stored[KEY], storedBefore, what);
  }
});

test('imported and stored state always has the shape of the defaults', () => {
  const broken = {
    ...DEFAULT_STATE,
    savedColors: {}, rbfGradients: null, iccProfiles: 'x', gradient: null,
    triangleGradient: { colors: 5 }, paletteEditor: { savedPalettes: 7 }, picker: { reversed: 1 },
  };
  const imported = new AppState();
  imported.loadFromSnapshot(broken);
  fakeStorage({ [KEY]: JSON.stringify(broken) });
  const loaded = new AppState();
  loaded.load();
  for (const state of [imported, loaded]) assert.deepEqual(state.snapshot(), DEFAULT_STATE);

  // Entries of a list can still be anything
  const savedColors = [null, 7, { sourceSpace: 'icc-gone' }, COLOR];
  imported.loadFromSnapshot({ ...DEFAULT_STATE, savedColors });
  imported.reconcile(new ColorEngine());
  assert.deepEqual(imported.get('savedColors').slice(0, 3), savedColors.slice(0, 3));
});

test('storage that is not a session counts as no session', () => {
  fakeStorage({ [KEY]: '[[{"id":"panel-picker"}]]' });
  const state = new AppState();
  assert.equal(state.load(), false);
  assert.deepEqual(state.snapshot(), DEFAULT_STATE);
});

test('the values a color was set with decide what it is', () => {
  const engine = new ColorEngine();
  const load = currentColor => {
    const state = new AppState();
    state.loadFromSnapshot({ ...DEFAULT_STATE, currentColor });
    state.reconcile(engine);
    return state.get('currentColor');
  };
  // Whatever its XYZ is: damaged, or that of another color
  for (const xyz of [[0, 0, 0], [0.1, null, 0.3], [], 'red', [0.2188, 0.2224, 0.6851]]) {
    const color = load({ xyz, sourceSpace: 'srgb', sourceValues: [10, 20, 30] });
    assert.equal(engine.toHex(color.xyz, 'xyz'), '#0a141e', JSON.stringify(xyz));
  }
  const black = { xyz: [0, 0, 0], sourceSpace: 'srgb', sourceValues: [0, 0, 0] };
  assert.deepEqual(load(black), black);
  // Nothing to go by
  assert.deepEqual(load({ xyz: [null], sourceSpace: 'icc-gone', sourceValues: [1, 2, 3] }),
    DEFAULT_STATE.currentColor);
});

test('Clean Slate keeps what the user has built up', () => {
  fakeStorage();
  const mine = {
    savedColors: [COLOR],
    rbfGradients: [{ name: 'Sunset', points: [] }],
    iccProfiles: ['AAAA'],
    paletteEditor: { savedPalettes: [{ name: 'Mine', palette: [1, 2, 3], controlPoints: [] }] },
  };
  const state = new AppState();
  state.loadFromSnapshot({ ...DEFAULT_STATE, ...mine, picker: { spaceId: 'lab' } });
  state.cleanSlate();
  for (const key of ['savedColors', 'rbfGradients', 'iccProfiles']) {
    assert.deepEqual(state.get(key), mine[key], key);
  }
  assert.deepEqual(state.get('paletteEditor.savedPalettes'), mine.paletteEditor.savedPalettes);
  assert.deepEqual(state.get('picker'), DEFAULT_STATE.picker);
  assert.deepEqual(DEFAULT_STATE.savedColors, [], 'the defaults themselves');
});

test('full storage is reported once, until saving works again', () => {
  let full = 'QuotaExceededError', reports = 0;
  globalThis.localStorage = {
    setItem() { if (full) throw Object.assign(new Error(), { name: full }); },
  };
  const state = new AppState();
  state.onStorageFull = () => reports++;
  state.save(); state.save();
  assert.equal(reports, 1);
  full = null; state.save();
  full = 'NS_ERROR_DOM_QUOTA_REACHED'; state.save();
  assert.equal(reports, 2);
});
