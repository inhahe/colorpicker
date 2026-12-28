/**
 * Tests for js/gamut-line.js and the sRGB margin it draws.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorEngine, M_XYZ_TO_SRGB } from '../js/color-engine.js';
import { zeroLine, zeroPoints } from '../js/gamut-line.js';

const engine = new ColorEngine();

test('the line around a circle is the circle', () => {
  const pieces = zeroLine((x, y) => 0.3 - Math.hypot(x - 0.5, y - 0.4));
  let length = 0;
  for (const [x0, y0, x1, y1] of pieces) {
    for (const [x, y] of [[x0, y0], [x1, y1]]) {
      assert.ok(Math.abs(Math.hypot(x - 0.5, y - 0.4) - 0.3) < 1e-3, `${x}, ${y}`);
    }
    length += Math.hypot(x1 - x0, y1 - y0);
  }
  assert.ok(Math.abs(length - 2 * Math.PI * 0.3) < 0.01, `length ${length}`);
});

test('the pieces join up without gaps', () => {
  const ends = new Map();
  for (const [x0, y0, x1, y1] of zeroLine((x, y) => Math.sin(9 * x) * Math.cos(7 * y) - 0.2)) {
    for (const [x, y] of [[x0, y0], [x1, y1]]) {
      const key = `${x.toFixed(9)},${y.toFixed(9)}`;
      ends.set(key, (ends.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of ends) {
    const atBorder = key.split(',').some(v => v === '0.000000000' || v === '1.000000000');
    assert.equal(count, atBorder ? 1 : 2, key);
  }
});

test('zeroPoints finds every crossing', () => {
  const found = zeroPoints(x => (x - 0.2) * (x - 0.55) * (x - 0.9));
  assert.equal(found.length, 3);
  [0.2, 0.55, 0.9].forEach((x, i) => assert.ok(Math.abs(found[i] - x) < 1e-3));
});

test('a function that never changes sign has no line', () => {
  assert.deepEqual(zeroLine(() => 1), []);
  assert.deepEqual(zeroLine(() => -1), []);
  assert.deepEqual(zeroPoints(() => 0), []);
});

test('the margin is negative just where a channel of sRGB is out of bounds', () => {
  for (const id of ['oklab', 'oklch', 'lab', 'lch', 'xyz', 'lms', 'opponent', 'adobergb']) {
    const { components } = engine.spaces.get(id);
    const at = (i, t) => components[i].range[0] + t * (components[i].range[1] - components[i].range[0]);
    let inside = 0, outside = 0;
    for (let a = 0; a <= 1; a += 0.1) for (let b = 0; b <= 1; b += 0.1) for (let c = 0; c <= 1; c += 0.1) {
      const values = [at(0, a), at(1, b), at(2, c)];
      const margin = engine.srgbMargin(values, id);
      const rgb = ColorEngine.matMul3x3(M_XYZ_TO_SRGB, engine.convert(values, id, 'xyz'));
      const fits = rgb.every(v => v >= -1e-4 && v <= 1 + 1e-4);
      assert.equal(margin >= 0, fits, `${id} ${values}`);
      assert.equal(engine.classifyColor(values, id).displayable, fits, `${id} ${values}`);
      if (margin >= 0) inside++; else outside++;
      // Well outside, the color shown is another one
      if (margin < -0.01) {
        const shown = engine.convert(engine.toSRGB(values, id), 'srgb', 'xyz');
        const xyz = engine.convert(values, id, 'xyz');
        assert.ok(Math.max(...xyz.map((v, i) => Math.abs(v - shown[i]))) > 1e-3, `${id} ${values}`);
      }
    }
    assert.ok(inside && outside, `${id}: ${inside} inside, ${outside} outside`);
  }
});

test('the models made from sRGB have no line anywhere', () => {
  for (const id of ['srgb', 'hsb', 'hsl', 'cmy']) {
    const { components } = engine.spaces.get(id);
    const [x, y, z] = components.map(({ range: [lo, hi] }) => t => lo + t * (hi - lo));
    for (const t of [0, 0.3, 1]) {
      const pieces = zeroLine((u, v) => engine.srgbMargin([x(u), y(v), z(t)], id), 24);
      assert.deepEqual(pieces, [], id);
    }
  }
});
