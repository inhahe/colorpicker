/**
 * Tests for the conversions in js/color-engine.js.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorEngine } from '../js/color-engine.js';

const engine = new ColorEngine();

/** Assert that two component arrays agree within a tolerance per component. */
function assertClose(actual, expected, tolerances, what) {
  expected.forEach((e, i) => {
    assert.ok(Math.abs(actual[i] - e) <= tolerances[i],
      `${what}: component ${i} is ${actual[i]}, expected ${e}`);
  });
}

test('OKLab matches the XYZ table in Ottosson\'s article', () => {
  // https://bottosson.github.io/posts/oklab/ -- published to 3 decimals.
  const table = [
    [[0.950, 1.000, 1.089], [1.000,  0.000,  0.000]],
    [[1.000, 0.000, 0.000], [0.450,  1.236, -0.019]],
    [[0.000, 1.000, 0.000], [0.922, -0.671,  0.263]],
    [[0.000, 0.000, 1.000], [0.153, -1.415, -0.449]],
  ];
  for (const [xyz, oklab] of table) {
    assertClose(engine.convert(xyz, 'xyz', 'oklab'), oklab, [6e-4, 6e-4, 6e-4], `XYZ ${xyz}`);
  }
});

test('OKLCh matches the CSS Color 4 values of the sRGB primaries', () => {
  const primaries = [
    [[255, 0, 0], [0.62796, 0.25768,  29.234]],
    [[0, 255, 0], [0.86644, 0.29483, 142.495]],
    [[0, 0, 255], [0.45201, 0.31321, 264.052]],
  ];
  for (const [rgb, oklch] of primaries) {
    assertClose(engine.convert(rgb, 'srgb', 'oklch'), oklch, [2e-5, 2e-5, 2e-3], `rgb ${rgb}`);
  }
});

test('CSS lab() and lch() components are relative to D50', () => {
  // As browsers and the CSS Color 4 sample code give them for these colors.
  const colors = [
    [[255, 0, 0], [54.2905,  80.8049,   69.8910], [54.2905, 106.8372,  40.8577]],
    [[0, 0, 255], [29.5683,  68.2874, -112.0297], [29.5683, 131.2014, 301.3643]],
  ];
  for (const [rgb, lab, lch] of colors) {
    const css = engine.toCssLab(engine.convert(rgb, 'srgb', 'xyz'));
    assertClose(css.lab, lab, [0.01, 0.01, 0.01], `lab() of rgb ${rgb}`);
    assertClose(css.lch, lch, [0.01, 0.01, 0.01], `lch() of rgb ${rgb}`);
  }
});

test('sRGB grays are neutral, with hue 0, in the polar spaces', () => {
  for (let v = 0; v <= 255; v++) {
    for (const id of ['lch', 'oklch']) {
      const [, C, h] = engine.convert([v, v, v], 'srgb', id);
      assert.ok(C < 1e-3, `${id} chroma of gray ${v} is ${C}`);
      assert.equal(h, 0, `${id} hue of gray ${v}`);
    }
  }
  assertClose(engine.convert([255, 255, 255], 'srgb', 'oklab'), [1, 0, 0], [1e-8, 1e-8, 1e-8], 'white');
});

test('sRGB survives a round trip through the Lab-like spaces', () => {
  for (const id of ['lab', 'lch', 'oklab', 'oklch']) {
    for (let r = 0; r <= 255; r += 15) {
      for (let g = 0; g <= 255; g += 15) {
        for (let b = 0; b <= 255; b += 15) {
          const back = engine.toSRGB(engine.convert([r, g, b], 'srgb', id), id);
          assert.deepEqual(back, [r, g, b], id);
        }
      }
    }
  }
});

test('values outside a model\'s ranges, as on a tilted slice, give a color', () => {
  for (const { id, components } of engine.spaces.values()) {
    for (const far of [-1, 2]) {
      const values = components.map(({ range: [lo, hi] }) => lo + far * (hi - lo));
      assert.ok(engine.convert(values, id, 'xyz').every(Number.isFinite), `${id} ${values}`);
    }
  }
});

test('hue error is measured the short way round the circle', () => {
  // Each clips to a hue just past 0.
  const colors = { lch: [50, 60, 360], oklch: [0.7, 0.16, 360], hsb: [360, 40, 30], hsl: [360, 40, 30] };
  for (const [id, values] of Object.entries(colors)) {
    const hue = engine.spaces.get(id).components.findIndex(c => c.id === 'h');
    const { componentDeltas, hsbDeltas } = engine.getAccuracy(values, id);
    assert.ok(Math.abs(componentDeltas[hue]) < 1, `${id} hue is off by ${componentDeltas[hue]}`);
    assert.ok(Math.abs(hsbDeltas[0]) < 1, `HSB hue of the ${id} color is off by ${hsbDeltas[0]}`);
  }
});

test('colors outside sRGB survive a round trip through OKLab and OKLCh', () => {
  // Some of these have negative cone responses, where a plain x ** (1/3) is NaN.
  for (const oklch of [[0.7, 0.4, 145], [0.3, 0.4, 264], [0.9, 0.35, 330], [0.05, 0.3, 20]]) {
    const xyz = engine.convert(oklch, 'oklch', 'xyz');
    assertClose(engine.convert(xyz, 'xyz', 'oklch'), oklch, [1e-9, 1e-9, 1e-6], `oklch ${oklch}`);
    const oklab = engine.convert(xyz, 'xyz', 'oklab');
    assertClose(engine.convert(oklab, 'oklab', 'xyz'), xyz, [1e-9, 1e-9, 1e-9], `oklab ${oklab}`);
  }
});
