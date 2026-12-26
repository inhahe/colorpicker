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
  const state = new AppState({
    ...structuredClone(DEFAULT_STATE),
    currentColor: fromProfile,
    savedColors: [fromHsb, fromProfile],
    picker: { ...DEFAULT_STATE.picker, spaceId: 'icc-gone', xAxis: 0, excluded: 1 },
  });

  state.dropMissingSpaces(id => id === 'hsb' || id === 'xyz');

  const asXyz = { xyz, sourceSpace: 'xyz', sourceValues: xyz };
  assert.deepEqual(state.get('currentColor'), asXyz);
  assert.deepEqual(state.get('savedColors'), [fromHsb, asXyz]);
  assert.deepEqual(state.get('picker'), DEFAULT_STATE.picker);
  assert.equal(state.canUndo(), false);
});
