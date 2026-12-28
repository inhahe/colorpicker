/**
 * Tests for js/plane.js.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorEngine } from '../js/color-engine.js';
import { DEFAULT_STATE } from '../js/state.js';
import { placeOnPlane, planeOf, valuesIn } from '../js/plane.js';

const engine = new ColorEngine();

const colorIn = (spaceId, values) =>
  ({ xyz: engine.convert(values, spaceId, 'xyz'), sourceSpace: spaceId, sourceValues: values });
const picker = changes => ({ ...DEFAULT_STATE.picker, ...changes });

function assertNear(actual, expected, what) {
  expected.forEach((v, i) => assert.ok(Math.abs(actual[i] - v) < 1e-9, `${what}: ${actual} is not ${expected}`));
}

test('the corners of a plane are the ends of its two axes', () => {
  const lch = picker({ spaceId: 'oklch', xAxis: 1, yAxis: 2, excluded: 0, excludedValue: 0.7 });
  const plane = planeOf(lch, engine, colorIn('srgb', [1, 2, 3]));
  assertNear(plane(0, 0), [0.7, 0, 360], 'top left');
  assertNear(plane(1, 1), [0.7, 0.4, 0], 'bottom right');
  const flipped = planeOf({ ...lch, reversed: { x: true, y: true } }, engine, colorIn('srgb', [1, 2, 3]));
  assertNear(flipped(0, 0), [0.7, 0.4, 0], 'flipped, top left');
});

test('a color is found where the plane has it', () => {
  for (const reversed of [{ x: false, y: false }, { x: true, y: false }, { x: false, y: true }]) {
    for (const [xAxis, yAxis, excluded] of [[1, 2, 0], [2, 0, 1], [0, 1, 2]]) {
      const p = picker({ spaceId: 'oklch', xAxis, yAxis, excluded, reversed, excludedValue: 0.2 });
      const values = planeOf(p, engine, null)(0.3, 0.8);
      assertNear(placeOnPlane(p, engine, colorIn('oklch', values)), [0.3, 0.8], 'place');
    }
  }
});

test('a gray keeps its place on a plane that has the hue as an axis', () => {
  const p = picker({ spaceId: 'oklch', xAxis: 1, yAxis: 2, excluded: 0, excludedValue: 0.6 });
  assertNear(placeOnPlane(p, engine, colorIn('oklch', [0.6, 0, 252])), [0, 0.3], 'gray');
});

test('a tilted plane is centered on exactly the color that was picked', () => {
  // Nearly gray: going through 8-bit RGB would turn its hue by several degrees
  const color = colorIn('hsb', [250.4, 1.3, 47.7]);
  assert.ok(Math.abs(engine.convert(color.xyz, 'xyz', 'hsb')[0] - 250.4) > 5);
  const p = picker({ spaceId: 'hsb', rotAngle1: 30, rotAngle2: -15 });
  assertNear(planeOf(p, engine, color)(0.5, 0.5), [250.4, 1.3, 47.7], 'center');
  assert.deepEqual(placeOnPlane(p, engine, color), [0.5, 0.5]);
});

test('tilting moves the edges of the plane along the fixed component', () => {
  const color = colorIn('oklab', [0.6, 0.05, -0.1]);
  const p = picker({ spaceId: 'oklab', xAxis: 1, yAxis: 2, excluded: 0, rotAngle1: 90, rotAngle2: 0 });
  const plane = planeOf(p, engine, color);
  assertNear(plane(1, 0.5), [1.1, 0.05, -0.1], 'right'); // half of the range of L above
  assertNear(plane(0.5, 0), [0.6, 0.05, 0.3], 'top');
});

test('values outside a space\'s ranges are not taken as they are', () => {
  const color = colorIn('oklch', [0.6, 0.1, 380]);
  assertNear(valuesIn(engine, color, 'oklch').slice(2), [20], 'hue');
});
