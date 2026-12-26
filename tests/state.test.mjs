/**
 * Tests for js/state.js.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppState, DEFAULT_STATE } from '../js/state.js';

test('state naming a space that is gone falls back to XYZ and the default picker', () => {
  const xyz = [0.3, 0.2, 0.1];
  const fromProfile = { xyz, sourceSpace: 'icc-gone', sourceValues: [200, 28, 86] };
  const fromHsb = { xyz, sourceSpace: 'hsb', sourceValues: [10, 20, 30] };
  // Through JSON, as stored state is, so that no two entries are the same object.
  const state = new AppState(JSON.parse(JSON.stringify({
    ...DEFAULT_STATE,
    currentColor: fromProfile,
    savedColors: [fromHsb, fromProfile],
    gradient: { ...DEFAULT_STATE.gradient, color1: fromProfile },
    triangleGradient: { enabled: true, colors: [null, fromProfile, fromHsb] },
    picker: { ...DEFAULT_STATE.picker, spaceId: 'icc-gone', xAxis: 0, excluded: 1 },
  })));

  state.dropMissingSpaces(id => id === 'hsb' || id === 'xyz');

  const asXyz = { xyz, sourceSpace: 'xyz', sourceValues: xyz };
  assert.deepEqual(state.get('currentColor'), asXyz);
  assert.deepEqual(state.get('savedColors'), [fromHsb, asXyz]);
  assert.deepEqual(state.get('gradient.color1'), asXyz);
  assert.deepEqual(state.get('triangleGradient.colors'), [null, asXyz, fromHsb]);
  assert.deepEqual(state.get('picker'), DEFAULT_STATE.picker);
  assert.equal(state.canUndo(), false);
});

test('replacing the whole state tells every subscriber its new value', async () => {
  const state = new AppState();
  const seen = {};
  for (const path of ['savedColors', 'picker', 'picker.spaceId', 'gradient.*', '*']) {
    state.subscribe(path, value => { seen[path] = value; });
  }
  const savedColors = [{ xyz: [0.3, 0.2, 0.1], sourceSpace: 'hsb', sourceValues: [10, 20, 30] }];
  state.loadFromSnapshot({ savedColors, picker: { spaceId: 'lab' } });
  await new Promise(resolve => setTimeout(resolve));

  assert.deepEqual(seen.savedColors, savedColors);
  assert.equal(seen.picker.spaceId, 'lab');
  assert.equal(seen['picker.spaceId'], 'lab');
  assert.deepEqual(seen['gradient.*'], DEFAULT_STATE.gradient);
  assert.deepEqual(seen['*'], state.snapshot());
});

test('imported state with entries that are not colors does not throw', () => {
  const state = new AppState();
  for (const data of [
    { savedColors: [null, 7, { sourceSpace: 'icc-gone' }] },
    { savedColors: null, gradient: null, triangleGradient: null, picker: null },
  ]) {
    state.loadFromSnapshot(data);
    state.dropMissingSpaces(id => id === 'hsb');
    assert.deepEqual(state.get('savedColors'), data.savedColors);
  }
  assert.deepEqual(state.get('picker'), DEFAULT_STATE.picker);
});
