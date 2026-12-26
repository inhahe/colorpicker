/**
 * ui-icc.js -- ICC/ICM profile loading, parsing, and color-space registration
 *
 * Supports matrix-based RGB profiles (display 'mntr' and scanner 'scnr'
 * device classes with 'RGB ' color space).  Parses rXYZ/gXYZ/bXYZ matrix
 * columns and rTRC/gTRC/bTRC tone response curves (gamma, parametric, LUT).
 *
 * Exports: ICCManager, ICCProfile
 */

import { ColorEngine, M_D50_TO_D65, multiplyMatrices } from './color-engine.js';
import { DEFAULT_STATE } from './state.js';

// ---------------------------------------------------------------------------
//  Linear algebra (delegate to ColorEngine statics)
// ---------------------------------------------------------------------------

const matMul3x3      = ColorEngine.matMul3x3;
const invertMatrix3x3 = ColorEngine.invertMatrix3x3;

// ---------------------------------------------------------------------------
//  Tone response curves
// ---------------------------------------------------------------------------

/**
 * A parametric tone curve in the general form all five ICC function types
 * reduce to: y = (a*x + b)^g + e from x = d up, and y = c*x + f below it.
 * The defaults make it a plain gamma.
 */
function parametricCurve(g, { a = 1, b = 0, c = 0, d = 0, e = 0, f = 0 } = {}) {
  return { type: 'para', g, a, b, c, d, e, f };
}

/** Read an ICC parametricCurveType, which starts at byte `offset` of `view`. */
function readParametricCurve(view, offset) {
  const functionType = view.getUint16(offset + 8);
  const count = [1, 3, 4, 5, 7][functionType];
  if (!count) throw new Error(`Unknown parametric curve type ${functionType}`);
  const [g, a, b, p3, p4, p5, p6] = Array.from({ length: count },
    (_, i) => view.getInt32(offset + 12 + i * 4) / 65536);
  switch (functionType) {
    case 0: return parametricCurve(g);
    case 1: return parametricCurve(g, { a, b, d: -b / a });
    case 2: return parametricCurve(g, { a, b, d: -b / a, e: p3, f: p3 });
    case 3: return parametricCurve(g, { a, b, c: p3, d: p4 });
    case 4: return parametricCurve(g, { a, b, c: p3, d: p4, e: p5, f: p6 });
  }
}

// ---------------------------------------------------------------------------
//  ICCProfile -- binary parser for matrix-based ICC/ICM profiles
// ---------------------------------------------------------------------------

export class ICCProfile {
  /**
   * @param {ArrayBuffer} arrayBuffer  Raw .icc/.icm file contents
   */
  constructor(arrayBuffer) {
    if (arrayBuffer.byteLength < 132) {
      throw new Error('File too small to be a valid ICC profile');
    }

    const view = new DataView(arrayBuffer);

    // -- Header (128 bytes) --------------------------------------------------
    this.size        = view.getUint32(0);
    this.version     = view.getUint8(8) + '.' + view.getUint8(9);
    this.deviceClass = this._readSig(arrayBuffer, 12);
    this.colorSpace  = this._readSig(arrayBuffer, 16).trim();
    this.pcs         = this._readSig(arrayBuffer, 20).trim();

    // Profile description (will be overwritten if 'desc' tag exists)
    this.name = this.deviceClass + '-' + this.colorSpace;

    // -- Tag table -----------------------------------------------------------
    const tagCount = view.getUint32(128);
    this.tags = {};
    for (let i = 0; i < tagCount; i++) {
      const off = 132 + i * 12;
      if (off + 12 > arrayBuffer.byteLength) break;
      const sig       = this._readSig(arrayBuffer, off);
      const tagOffset = view.getUint32(off + 4);
      const tagSize   = view.getUint32(off + 8);
      this.tags[sig] = { offset: tagOffset, size: tagSize };
    }

    // -- Validate: must be RGB matrix profile --------------------------------
    if (this.colorSpace !== 'RGB') {
      throw new Error(
        `Unsupported color space "${this.colorSpace}". Only RGB profiles are supported.`
      );
    }
    const validClasses = ['mntr', 'scnr', 'spac', 'prtr'];
    if (!validClasses.includes(this.deviceClass)) {
      throw new Error(
        `Unsupported device class "${this.deviceClass}". ` +
        'Only monitor (mntr), scanner (scnr), color space (spac), and printer (prtr) profiles are supported.'
      );
    }
    if (!this.tags['rXYZ'] || !this.tags['gXYZ'] || !this.tags['bXYZ']) {
      throw new Error(
        'Profile does not contain rXYZ/gXYZ/bXYZ tags. LUT-based profiles are not supported.'
      );
    }

    // -- Extract transforms --------------------------------------------------
    // The profile's XYZ is relative to D50, the engine's to D65.
    this.matrix     = multiplyMatrices(M_D50_TO_D65, this._parseMatrix(arrayBuffer, view));
    this.trc        = this._parseTRCs(arrayBuffer, view);

    // Inverse matrix for fromXYZ conversion (compute once)
    this.inverseMatrix = invertMatrix3x3(this.matrix);

    // Try to read 'desc' tag for a human-readable name
    this._readDescription(arrayBuffer, view);
  }

  // -- Helpers ---------------------------------------------------------------

  _readSig(buf, offset) {
    return String.fromCharCode(
      ...new Uint8Array(buf, offset, 4)
    );
  }

  /** Parse an XYZType tag -> [X, Y, Z] as s15Fixed16Number values. */
  _parseXYZ(buf, view, tag) {
    const t = this.tags[tag];
    if (!t) return null;
    // XYZType layout: 'XYZ ' (4) + reserved (4) + X + Y + Z (each s15Fixed16 = 4 bytes)
    return [
      view.getInt32(t.offset + 8) / 65536,
      view.getInt32(t.offset + 12) / 65536,
      view.getInt32(t.offset + 16) / 65536,
    ];
  }

  /** Build the 3x3 RGB-to-XYZ matrix from rXYZ, gXYZ, bXYZ columns. */
  _parseMatrix(buf, view) {
    const rXYZ = this._parseXYZ(buf, view, 'rXYZ');
    const gXYZ = this._parseXYZ(buf, view, 'gXYZ');
    const bXYZ = this._parseXYZ(buf, view, 'bXYZ');
    // Each primary is a column of the matrix; rows are X, Y, Z
    return [
      [rXYZ[0], gXYZ[0], bXYZ[0]],
      [rXYZ[1], gXYZ[1], bXYZ[1]],
      [rXYZ[2], gXYZ[2], bXYZ[2]],
    ];
  }

  /** Parse rTRC, gTRC, bTRC tags into an array of 3 TRC descriptors. */
  _parseTRCs(buf, view) {
    return ['rTRC', 'gTRC', 'bTRC'].map(tag => {
      const t = this.tags[tag];
      if (!t) return parametricCurve(2.2); // fallback

      const typeSig = this._readSig(buf, t.offset);

      if (typeSig === 'curv') {
        const count = view.getUint32(t.offset + 8);
        if (count === 0) return parametricCurve(1); // identity
        if (count === 1) return parametricCurve(view.getUint16(t.offset + 12) / 256);
        // Multi-entry LUT
        const lut = new Float64Array(count);
        for (let i = 0; i < count; i++) {
          lut[i] = view.getUint16(t.offset + 12 + i * 2) / 65535;
        }
        return { type: 'lut', values: lut };
      }

      if (typeSig === 'para') return readParametricCurve(view, t.offset);

      return parametricCurve(2.2); // unknown type, safe fallback
    });
  }

  /** Try to extract a human name from the 'desc' tag. */
  _readDescription(buf, view) {
    const t = this.tags['desc'];
    if (!t) return;
    try {
      const typeSig = this._readSig(buf, t.offset);
      if (typeSig === 'desc') {
        // textDescriptionType: sig(4) + reserved(4) + ascii_count(4) + ascii_string
        const asciiLen = view.getUint32(t.offset + 8);
        if (asciiLen > 0 && asciiLen < 256) {
          const bytes = new Uint8Array(buf, t.offset + 12, asciiLen - 1); // exclude trailing null
          this.name = new TextDecoder('ascii').decode(bytes).trim();
        }
      } else if (typeSig === 'mluc') {
        // multiLocalizedUnicodeType (v4): sig(4)+reserved(4)+count(4)+recordSize(4)+records...
        const recCount = view.getUint32(t.offset + 8);
        if (recCount > 0) {
          const strLen   = view.getUint32(t.offset + 20);      // first record length (bytes)
          const strOff   = view.getUint32(t.offset + 24);      // first record offset from tag start
          const strBytes = new Uint8Array(buf, t.offset + strOff, strLen);
          // UTF-16BE
          const chars = [];
          for (let i = 0; i + 1 < strBytes.length; i += 2) {
            const code = (strBytes[i] << 8) | strBytes[i + 1];
            if (code === 0) break;
            chars.push(String.fromCharCode(code));
          }
          const decoded = chars.join('').trim();
          if (decoded.length > 0) this.name = decoded;
        }
      }
    } catch { /* description parsing is best-effort */ }
  }

  // -- TRC application -------------------------------------------------------

  /** Apply TRC (linearize): map non-linear [0,1] -> linear [0,1]. */
  linearize(channel, value) {
    const trc = this.trc[channel];
    if (trc.type === 'para') {
      return value >= trc.d
        ? Math.pow(Math.max(0, trc.a * value + trc.b), trc.g) + trc.e
        : trc.c * value + trc.f;
    }
    // LUT interpolation
    const lut = trc.values;
    const idx = Math.max(0, Math.min(1, value)) * (lut.length - 1);
    const lo  = Math.floor(idx);
    const hi  = Math.min(lo + 1, lut.length - 1);
    const t   = idx - lo;
    return lut[lo] * (1 - t) + lut[hi] * t;
  }

  /** Inverse TRC (delinearize): map linear [0,1] -> non-linear [0,1]. */
  delinearize(channel, value) {
    const trc = this.trc[channel];
    if (trc.type === 'para') {
      if (value >= this.linearize(channel, trc.d)) {
        return (Math.pow(Math.max(0, value - trc.e), 1 / trc.g) - trc.b) / trc.a;
      }
      // Below the join a flat segment has no inverse: take the join itself.
      return trc.c > 0 ? (value - trc.f) / trc.c : trc.d;
    }
    // Binary search in LUT
    const lut = trc.values;
    let lo = 0, hi = lut.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (lut[mid] < value) lo = mid; else hi = mid;
    }
    const denom = lut[hi] - lut[lo];
    const t = denom > 1e-12 ? (value - lut[lo]) / denom : 0;
    return (lo + t) / (lut.length - 1);
  }

  // -- Conversion ------------------------------------------------------------

  /** Convert profile RGB [0-1] to the engine's XYZ. */
  toXYZ(rgb) {
    const lin = [
      this.linearize(0, rgb[0]),
      this.linearize(1, rgb[1]),
      this.linearize(2, rgb[2]),
    ];
    return matMul3x3(this.matrix, lin);
  }

  /** Convert the engine's XYZ to profile RGB [0-1]. */
  fromXYZ(xyz) {
    const lin = matMul3x3(this.inverseMatrix, xyz);
    return [
      this.delinearize(0, Math.max(0, Math.min(1, lin[0]))),
      this.delinearize(1, Math.max(0, Math.min(1, lin[1]))),
      this.delinearize(2, Math.max(0, Math.min(1, lin[2]))),
    ];
  }
}

// ---------------------------------------------------------------------------
//  Storing profiles
// ---------------------------------------------------------------------------

/**
 * The tags ICCProfile reads. A space's id depends on what is stored, so after a
 * change here, loading a file again adds it a second time under a new id.
 */
const USED_TAGS = ['desc', 'rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC'];

/**
 * Copy a profile with only the tags ICCProfile reads. The others, lookup tables
 * above all, can run to megabytes, and browser storage holds about five.
 * @param {ArrayBuffer} buffer  The profile's file
 * @param {ICCProfile} profile  The same profile, parsed
 * @returns {Uint8Array}  A profile file that parses to the same profile
 */
function compactProfile(buffer, profile) {
  const used = USED_TAGS.filter(signature => profile.tags[signature]);

  // The three curves are often one piece of data that three tags point at
  let size = 132 + used.length * 12;
  const pieces = new Map(); // where it is in `buffer` -> { data, offset in the copy }
  for (const signature of used) {
    const tag = profile.tags[signature];
    const key = `${tag.offset}:${tag.size}`;
    if (pieces.has(key)) continue;
    pieces.set(key, {
      data: new Uint8Array(buffer.slice(tag.offset, tag.offset + tag.size)),
      offset: size,
    });
    size += Math.ceil(tag.size / 4) * 4; // tags are aligned to 4 bytes
  }
  if (size >= buffer.byteLength) return new Uint8Array(buffer);

  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes.set(new Uint8Array(buffer, 0, 128));
  view.setUint32(0, size);
  view.setUint32(128, used.length);
  used.forEach((signature, i) => {
    const tag = profile.tags[signature];
    const { data, offset } = pieces.get(`${tag.offset}:${tag.size}`);
    const entry = 132 + i * 12;
    bytes.set([...signature].map(ch => ch.charCodeAt(0)), entry);
    view.setUint32(entry + 4, offset);
    view.setUint32(entry + 8, data.length);
    bytes.set(data, offset);
  });

  // ICCProfile goes by a tag's content and not by the size the file gives for it,
  // so where that size is too small, the copy lacks something: keep the whole file.
  const essence = ({ name, matrix, trc }) => JSON.stringify([name, matrix, trc]);
  try {
    if (essence(new ICCProfile(bytes.buffer)) === essence(profile)) return bytes;
  } catch { /* not even a profile any more */ }
  return new Uint8Array(buffer);
}

function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text) {
  return Uint8Array.from(atob(text), ch => ch.charCodeAt(0));
}

/** A short fingerprint of a string: 32-bit FNV-1a, in hex. */
function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
//  ICCManager -- UI integration: file picker, space registration
// ---------------------------------------------------------------------------

export class ICCManager {
  /**
   * @param {import('./state.js').AppState} state
   * @param {ColorEngine} engine
   */
  constructor(state, engine) {
    this.state   = state;
    this.engine  = engine;
    /** @type {Map<string, string>} space id -> the profile, as state.iccProfiles holds it */
    this.profiles = new Map();

    this._initUI();
  }

  /**
   * Register the profiles that the state remembers and that are not there yet.
   * Call it once state has been loaded or imported, before anything looks up a
   * space the state names. One that cannot be read is skipped but stays in the
   * state: better a warning at each start than a parser bug deleting profiles.
   */
  restore() {
    const known = new Set(this.profiles.values());
    for (const encoded of this.state.get('iccProfiles')) {
      if (known.has(encoded)) continue;
      try {
        this._register(encoded);
      } catch (err) {
        console.warn('[ICC] Cannot read a remembered profile:', err);
      }
    }
    this._updateTooltip();
  }

  /**
   * Stop offering a profile and remembering it. Its space stays registered until
   * the page is closed, so the current color, undo and the history still work;
   * from the next session on, what names it falls back to XYZ.
   * @param {string} spaceId
   */
  forget(spaceId) {
    const encoded = this.profiles.get(spaceId);
    if (!encoded) throw new Error(`Not a loaded ICC profile: ${spaceId}`);
    this.profiles.delete(spaceId);
    this.engine.spaces.get(spaceId).forgotten = true;

    const changes = {
      iccProfiles:  this.state.get('iccProfiles').filter(p => p !== encoded),
      activeSpaces: this.state.get('activeSpaces').filter(id => id !== spaceId),
    };
    if (this.state.get('picker.spaceId') === spaceId) {
      const picker = DEFAULT_STATE.picker;
      const color = this.engine.convert(this.state.get('currentColor').xyz, 'xyz', picker.spaceId);
      changes.picker = { ...picker, excludedValue: color[picker.excluded] };
    }
    this.state.batch(changes);
    this._updateTooltip();
  }

  _updateTooltip() {
    const btn = document.getElementById('btn-load-icc');
    if (!btn) return;
    const names = [...this.profiles.keys()].map(id => this.engine.spaces.get(id).name);
    btn.title = 'Load ICC/ICM profile' + (names.length ? `. Loaded: ${names.join(', ')}` : '');
  }

  _initUI() {
    const btn = document.getElementById('btn-load-icc');
    if (!btn) return;

    // Hidden file input (reusable)
    this._fileInput = document.createElement('input');
    this._fileInput.type = 'file';
    this._fileInput.accept = '.icc,.icm';
    this._fileInput.style.display = 'none';
    document.body.appendChild(this._fileInput);

    btn.addEventListener('click', () => this._fileInput.click());

    this._fileInput.addEventListener('change', async () => {
      const file = this._fileInput.files[0];
      if (!file) return;
      this._fileInput.value = ''; // allow re-selecting the same file
      try {
        await this._loadProfile(file);
      } catch (err) {
        console.error('[ICC] Failed to load profile:', err);
        alert('ICC profile error: ' + err.message);
      }
    });
  }

  /**
   * Load an ICC profile from a File object, register it, and remember it.
   * Loading one that is already there changes nothing.
   * @param {File} file
   */
  async _loadProfile(file) {
    const buffer  = await file.arrayBuffer();
    const encoded = toBase64(compactProfile(buffer, new ICCProfile(buffer)));
    const spaceId = this._register(encoded);

    this.state.batch({
      iccProfiles:  [...new Set([...this.state.get('iccProfiles'), encoded])],
      activeSpaces: [...new Set([...this.state.get('activeSpaces'), spaceId])],
    });
    this._updateTooltip();
  }

  /**
   * Register a profile as a color space in the engine.
   * @param {string} encoded  The profile, as state.iccProfiles holds it
   * @returns {string} The space's id. It depends on the profile alone, so what is
   *   stored with it finds the same profile in any session, in any load order.
   */
  _register(encoded) {
    const profile = new ICCProfile(fromBase64(encoded).buffer);
    const slug    = profile.name.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase();
    const spaceId = `icc-${slug}-${fingerprint(encoded)}`;

    // Two calibrations of one monitor often carry the same name
    const taken = this.engine.offeredSpaces().filter(s => s.id !== spaceId).map(s => s.name);
    let name = profile.name;
    for (let n = 2; taken.includes(name); n++) name = `${profile.name} (${n})`;

    this.engine.spaces.set(spaceId, {
      id: spaceId,
      name,
      components: [
        { id: 'r', name: 'R', range: [0, 255], step: 1, defaultValue: 128 },
        { id: 'g', name: 'G', range: [0, 255], step: 1, defaultValue: 128 },
        { id: 'b', name: 'B', range: [0, 255], step: 1, defaultValue: 128 },
      ],
      toXYZ: (values) => profile.toXYZ([values[0] / 255, values[1] / 255, values[2] / 255]),
      fromXYZ: (xyz) => {
        const rgb = profile.fromXYZ(xyz);
        return [
          Math.round(Math.max(0, Math.min(255, rgb[0] * 255))),
          Math.round(Math.max(0, Math.min(255, rgb[1] * 255))),
          Math.round(Math.max(0, Math.min(255, rgb[2] * 255))),
        ];
      },
      meta: {
        description: `ICC profile: ${profile.name}. Device class: ${profile.deviceClass}, ` +
                     `version ${profile.version}. PCS: ${profile.pcs}.`,
        gamutCoverageDesc: 'Defined by profile',
        uniformity: 'device-dependent',
        absolute: true,
        equations: [
          'RGB_linear = TRC(RGB / 255)',
          'XYZ = M_profile * RGB_linear',
        ],
      },
    });

    this.profiles.set(spaceId, encoded);
    console.log(`[ICC] Registered profile "${name}" as space "${spaceId}"`);
    return spaceId;
  }
}
