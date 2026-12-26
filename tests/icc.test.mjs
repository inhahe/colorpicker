/**
 * Tests for ICC profile parsing, conversion and storage in js/ui-icc.js.
 * Run from the project directory with: node --test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorEngine } from '../js/color-engine.js';
import { AppState, DEFAULT_STATE } from '../js/state.js';
import { ICCManager, ICCProfile } from '../js/ui-icc.js';

const engine = new ColorEngine();

/** Colorants as they stand in real profiles: XYZ relative to D50, one per channel. */
const SRGB_COLORANTS = [[0.43607, 0.22249, 0.01392], [0.38515, 0.71687, 0.09708], [0.14307, 0.06061, 0.71410]];
const P3_COLORANTS   = [[0.51512, 0.24120, -0.00105], [0.29198, 0.69225, 0.04189], [0.15710, 0.06657, 0.78407]];

/** The sRGB curve as ICC parameters: function type 3, with g a b c d. */
const SRGB_CURVE = [3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045]];

/**
 * Build the file of a display profile.
 * @param {number[][]} colorants  XYZ of red, green and blue
 * @param {[number, number[]]} curve  Parametric function type and its parameters,
 *   used for all three channels
 * @param {string} [name]  The description, left out if not given
 * @param {number} [tableSize]  Bytes of lookup table to add, which the app ignores
 * @returns {ArrayBuffer}
 */
function makeFile(colorants, [functionType, params], name, tableSize) {
  const fixed = v => Math.round(v * 65536);
  const ascii = (view, offset, text) =>
    [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));

  const tags = colorants.map((xyz, i) => {
    const view = new DataView(new ArrayBuffer(20));
    ascii(view, 0, 'XYZ ');
    xyz.forEach((v, k) => view.setInt32(8 + k * 4, fixed(v)));
    return [`${'rgb'[i]}XYZ`, view.buffer];
  });
  for (const channel of 'rgb') {
    const view = new DataView(new ArrayBuffer(12 + params.length * 4));
    ascii(view, 0, 'para');
    view.setUint16(8, functionType);
    params.forEach((v, k) => view.setInt32(12 + k * 4, fixed(v)));
    tags.push([`${channel}TRC`, view.buffer]);
  }
  if (tableSize) tags.unshift(['A2B0', new ArrayBuffer(tableSize)]);
  if (name) {
    const view = new DataView(new ArrayBuffer(12 + name.length + 1));
    ascii(view, 0, 'desc');
    view.setUint32(8, name.length + 1);
    ascii(view, 12, name);
    tags.push(['desc', view.buffer]);
  }

  const dataStart = 132 + tags.length * 12;
  const size = tags.reduce((n, [, data]) => n + data.byteLength, dataStart);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, size);
  ascii(view, 12, 'mntr');
  ascii(view, 16, 'RGB ');
  ascii(view, 20, 'XYZ ');
  view.setUint32(128, tags.length);
  let offset = dataStart;
  tags.forEach(([signature, data], i) => {
    ascii(view, 132 + i * 12, signature);
    view.setUint32(136 + i * 12, offset);
    view.setUint32(140 + i * 12, data.byteLength);
    bytes.set(new Uint8Array(data), offset);
    offset += data.byteLength;
  });
  return bytes.buffer;
}

const makeProfile = (...args) => new ICCProfile(makeFile(...args));

/** Start a session on what an earlier one stored, or on nothing. */
function startSession(stored = DEFAULT_STATE) {
  globalThis.document = { getElementById: () => null };
  const state = new AppState(JSON.parse(JSON.stringify(stored)));
  const engine = new ColorEngine();
  const manager = new ICCManager(state, engine);
  state.dropMissingSpaces(id => engine.spaces.has(id));
  return {
    state, engine, manager,
    /** Load a profile file and return the id of its space. */
    async load(file) {
      const before = new Set(manager.profiles.keys());
      await manager._loadProfile(new Blob([file]));
      return [...manager.profiles.keys()].find(id => !before.has(id));
    },
    offered: () => engine.offeredSpaces().filter(s => s.id.startsWith('icc-')).map(s => s.name),
  };
}

const P3_FILE   = makeFile(P3_COLORANTS, SRGB_CURVE, 'Display', 3_000_000);
const SRGB_FILE = makeFile(SRGB_COLORANTS, SRGB_CURVE, 'Display');

const GRID = [0, 5, 10, 40, 90, 128, 200, 255];
const COLORS = GRID.flatMap(r => GRID.flatMap(g => GRID.map(b => [r, g, b])));

test('an sRGB profile gives back the sRGB color', () => {
  const profile = makeProfile(SRGB_COLORANTS, SRGB_CURVE);
  for (const rgb of COLORS) {
    const xyz = profile.toXYZ(rgb.map(v => v / 255));
    assert.deepEqual(engine.toSRGB(xyz, 'xyz'), rgb);
  }
});

test('Display P3 red matches CSS color(display-p3 1 0 0)', () => {
  const profile = makeProfile(P3_COLORANTS, SRGB_CURVE);
  const xyz = profile.toXYZ([1, 0, 0]);
  [0.48657, 0.22897, 0].forEach((expected, i) =>
    assert.ok(Math.abs(xyz[i] - expected) < 5e-4, `component ${i} is ${xyz[i]}`));
});

test('a table curve takes input outside 0 to 1, as a rotated slice gives it', () => {
  const profile = makeProfile(SRGB_COLORANTS, SRGB_CURVE);
  profile.trc = profile.trc.map(() => ({ type: 'lut', values: Float64Array.of(0, 0.2, 1) }));
  assert.deepEqual(profile.toXYZ([-0.5, 1.6, 3]), profile.toXYZ([0, 1, 1]));
});

test('every parametric curve type inverts', () => {
  const curves = [
    [0, [2.2]],
    [1, [2.2, 0.9, 0.1]],
    [2, [2.2, 0.9, 0.08, 0.02]],
    SRGB_CURVE,
    [4, [2.4, 0.94, 0.05, 0.08, 0.04, 0.01, 0.01]],
  ];
  for (const curve of curves) {
    const profile = makeProfile(SRGB_COLORANTS, curve);
    for (let v = 0; v <= 1; v += 1 / 64) {
      const back = profile.delinearize(0, profile.linearize(0, v));
      assert.ok(Math.abs(back - v) < 1e-9, `type ${curve[0]}: ${v} became ${back}`);
    }
  }
});

test('a loaded profile is there again in the next session', async () => {
  const first = startSession();
  const id = await first.load(P3_FILE);
  const values = [200, 28, 86];
  const xyz = first.engine.convert(values, id, 'xyz');
  first.state.addSavedColor({ xyz, sourceSpace: id, sourceValues: values });

  const next = startSession(first.state.snapshot());
  assert.deepEqual(next.offered(), ['Display']);
  assert.deepEqual(next.engine.convert(values, id, 'xyz'), xyz);
  assert.equal(next.state.get('savedColors')[0].sourceSpace, id);
});

test('a profile is stored without the tables the app does not read', async () => {
  const session = startSession();
  await session.load(P3_FILE);
  const [stored] = session.state.get('iccProfiles');
  assert.ok(stored.length < 1000, `${stored.length} characters`);
});

test('a space id follows the profile, not the order of loading', async () => {
  const one = startSession(), other = startSession();
  const p3 = await one.load(P3_FILE), srgb = await one.load(SRGB_FILE);
  assert.notEqual(p3, srgb);
  assert.deepEqual(one.offered(), ['Display', 'Display (2)']);
  assert.equal(await other.load(SRGB_FILE), srgb);
  assert.equal(await other.load(P3_FILE), p3);
  // The same file again adds nothing
  assert.equal(await other.load(P3_FILE), undefined);
  assert.equal(other.state.get('iccProfiles').length, 2);
});

test('a forgotten profile works until the session ends, then falls back to XYZ', async () => {
  const session = startSession();
  const id = await session.load(P3_FILE), kept = await session.load(SRGB_FILE);
  const xyz = session.engine.convert([200, 28, 86], id, 'xyz');
  session.state.set('currentColor', { xyz, sourceSpace: id, sourceValues: [200, 28, 86] });
  session.state.set('picker.spaceId', id);

  session.manager.forget(id);
  assert.deepEqual(session.offered(), ['Display (2)']);
  assert.ok(!session.state.get('activeSpaces').includes(id));
  assert.equal(session.state.get('picker.spaceId'), DEFAULT_STATE.picker.spaceId);
  assert.deepEqual(session.engine.convert([200, 28, 86], id, 'xyz'), xyz);

  const next = startSession(session.state.snapshot());
  assert.deepEqual([...next.manager.profiles.keys()], [kept]);
  assert.deepEqual(next.state.get('currentColor'), { xyz, sourceSpace: 'xyz', sourceValues: xyz });

  // Loading it again brings it back, in the same session too
  assert.equal(await session.load(P3_FILE), id);
  assert.equal(session.offered().length, 2);
});

test('an imported session adds its profiles to the ones here', async () => {
  const exported = startSession(), here = startSession();
  const p3 = await exported.load(P3_FILE), srgb = await here.load(SRGB_FILE);
  here.state.loadFromSnapshot(exported.state.snapshot());
  here.manager.restore();
  assert.deepEqual([...here.manager.profiles.keys()].sort(), [p3, srgb].sort());

  // One exported before profiles were stored leaves them alone
  here.state.loadFromSnapshot({ savedColors: [] });
  assert.equal(here.state.get('iccProfiles').length, 2);
  here.state.cleanSlate();
  assert.equal(here.state.get('iccProfiles').length, 2);
});

test('a stored profile that cannot be read does not stop the others', async () => {
  const session = startSession();
  await session.load(P3_FILE);
  const stored = session.state.snapshot();
  stored.iccProfiles.unshift('not base64!', 'AAAA', null);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(startSession(stored).offered(), ['Display']);
  } finally {
    console.warn = warn;
  }
});
