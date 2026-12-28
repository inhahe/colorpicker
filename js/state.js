// ---------------------------------------------------------------------------
//  state.js  --  Central observable state store for the color picker
//
//  Provides:
//    - Path-based get/set with deep cloning
//    - Pub/sub with wildcard support and microtask batching
//    - Undo/redo (max 100 entries, color/picker changes only)
//    - localStorage persistence with debounced auto-save
//    - Saved-color management helpers
// ---------------------------------------------------------------------------

// ---- Default state --------------------------------------------------------

export const DEFAULT_STATE = Object.freeze({
  // #4A90D9, with its CIE XYZ (D65)
  currentColor: {
    xyz: [0.2531706683871436, 0.2640954914315711, 0.6939550947702819],
    sourceSpace: 'srgb',
    sourceValues: [74, 144, 217],
  },

  activeSpaces: ['srgb', 'hsb', 'hsl', 'lab', 'lch', 'oklab', 'oklch', 'adobergb', 'cmy', 'lms'],

  // ICC profiles to register as color spaces, each a base64 string (ui-icc.js)
  iccProfiles: [],

  picker: {
    spaceId: 'hsb',
    xAxis: 1,
    yAxis: 2,
    excluded: 0,
    excludedValue: 210.63, // the hue of currentColor
    reversed: { x: false, y: false },
    rotAngle1: 0,
    rotAngle2: 0,
  },

  // Whether the picker shows where its colors leave sRGB
  gamutLine: false,

  savedColors: [],

  activeCollection: null,

  gradient: {
    enabled: false,
    color1: null,
    color2: null,
    position: 0.5,
  },

  triangleGradient: {
    enabled: false,
    colors: [null, null, null],
  },

  accuracyMeters: {
    show: false,
    group: 'hsb',
  },

  infoPanel: {
    show: true,
    selectedSpace: 'srgb',
  },

  ui: {
    theme: 'dark',
  },

  paletteEditor: {
    open: false,
    currentPalette: null,
    savedPalettes: [],
  },

  rbfGradients: [],
});

/**
 * The default picker, moved to the slice that contains a color.
 * @param {ColorEngine} engine
 * @param {number[]} xyz
 */
export function defaultPicker(engine, xyz) {
  const picker = clone(DEFAULT_STATE.picker);
  picker.excludedValue = engine.convert(xyz, 'xyz', picker.spaceId)[picker.excluded];
  return picker;
}

// ---- Path helpers ---------------------------------------------------------

function getByPath(obj, path) {
  const keys = path.split('.');
  let cur = obj;
  for (const k of keys) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

function setByPath(obj, path, value) {
  const keys = path.split('.');
  const last = keys.pop();
  let cur = obj;
  for (const k of keys) {
    if (cur[k] == null || typeof cur[k] !== 'object') {
      cur[k] = {};
    }
    cur = cur[k];
  }
  cur[last] = value;
}

function clone(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  return structuredClone(v);
}

// ---- Paths that record undo (color & picker changes, saved colors) --------

const UNDO_PREFIXES = [
  'currentColor',
  'picker',
  'savedColors',
  'gradient',
  'triangleGradient',
];

function isUndoable(path) {
  return UNDO_PREFIXES.some(p => path === p || path.startsWith(p + '.'));
}

// ---- Persistence key & debounce ------------------------------------------

const STORAGE_KEY = 'colorPickerState';
const SAVE_DEBOUNCE_MS = 500;

// ---- AppState class -------------------------------------------------------

export class AppState {
  /** @type {object} internal mutable state tree */
  #state;

  /** @type {Array<{paths: string[], old: object, next: object, ts: number}>} */
  #undoStack = [];
  /** @type {Array<{paths: string[], old: object, next: object, ts: number}>} */
  #redoStack = [];
  #maxUndo = 100;

  /** @type {Map<string, Set<Function>>} path -> callbacks */
  #subs = new Map();
  /** @type {Set<Function>} global listeners */
  #globalSubs = new Set();

  /** Pending notifications (coalesced via microtask) */
  #pendingNotifications = new Map();  // path -> {newVal, oldVal}
  #microtaskScheduled = false;

  /** Debounced save timer id */
  #saveTimer = null;

  /** Whether the last save did not fit in the browser's storage */
  #storageFull = false;

  /** Called when saving starts to fail for lack of room. @type {(() => void)|null} */
  onStorageFull = null;

  // -------------------------------------------------------------------

  constructor(initialState) {
    this.#state = initialState
      ? clone(initialState)
      : clone(DEFAULT_STATE);
  }

  // ---- get / set --------------------------------------------------------

  /** Return a deep-cloned value at `path`. */
  get(path) {
    return clone(getByPath(this.#state, path));
  }

  /**
   * Set a value at `path`. Records undo for undoable paths, notifies
   * subscribers, and schedules a debounced save.
   */
  set(path, value) {
    const oldVal = clone(getByPath(this.#state, path));
    const newVal = clone(value);

    setByPath(this.#state, path, newVal);

    // Undo
    if (isUndoable(path)) {
      this.#pushUndo([{ path, oldVal, newVal }]);
    }

    this.#enqueueNotification(path, newVal, oldVal);
    this.#scheduleSave();
  }

  /**
   * Apply multiple path/value pairs atomically. A single compound undo
   * entry is recorded and subscribers are notified once per affected path.
   */
  batch(updates) {
    const entries = [];

    for (const [path, value] of Object.entries(updates)) {
      const oldVal = clone(getByPath(this.#state, path));
      const newVal = clone(value);
      setByPath(this.#state, path, newVal);
      entries.push({ path, oldVal, newVal });
      this.#enqueueNotification(path, newVal, oldVal);
    }

    // One compound undo entry for all undoable paths in the batch
    const undoable = entries.filter(e => isUndoable(e.path));
    if (undoable.length > 0) {
      this.#pushUndo(undoable);
    }

    this.#scheduleSave();
  }

  // ---- Subscriptions ----------------------------------------------------

  /**
   * Subscribe to changes at `path`. Supports wildcards:
   *   'picker.*'  matches any change whose path starts with 'picker.'
   *   'picker'    matches 'picker' exactly AND any deeper path
   *
   * Returns an unsubscribe function.
   * Callback signature: (newValue, oldValue, changedPath)
   */
  subscribe(path, callback) {
    if (!this.#subs.has(path)) {
      this.#subs.set(path, new Set());
    }
    this.#subs.get(path).add(callback);

    return () => {
      const set = this.#subs.get(path);
      if (set) {
        set.delete(callback);
        if (set.size === 0) this.#subs.delete(path);
      }
    };
  }

  /** Subscribe to every change. Returns an unsubscribe function. */
  onChange(callback) {
    this.#globalSubs.add(callback);
    return () => this.#globalSubs.delete(callback);
  }

  // ---- Undo / Redo ------------------------------------------------------

  undo() {
    if (this.#undoStack.length === 0) return false;

    const entry = this.#undoStack.pop();
    const redoEntries = [];

    for (const { path, oldVal } of entry.changes) {
      const currentVal = clone(getByPath(this.#state, path));
      redoEntries.push({ path, oldVal: currentVal, newVal: oldVal });
      setByPath(this.#state, path, clone(oldVal));
      this.#enqueueNotification(path, oldVal, currentVal);
    }

    this.#redoStack.push({ changes: redoEntries, ts: Date.now() });
    this.#scheduleSave();
    return true;
  }

  redo() {
    if (this.#redoStack.length === 0) return false;

    const entry = this.#redoStack.pop();
    const undoEntries = [];

    for (const { path, newVal } of entry.changes) {
      const currentVal = clone(getByPath(this.#state, path));
      undoEntries.push({ path, oldVal: currentVal, newVal });
      setByPath(this.#state, path, clone(newVal));
      this.#enqueueNotification(path, newVal, currentVal);
    }

    this.#undoStack.push({ changes: undoEntries, ts: Date.now() });
    this.#scheduleSave();
    return true;
  }

  canUndo() { return this.#undoStack.length > 0; }
  canRedo() { return this.#redoStack.length > 0; }

  // ---- Persistence ------------------------------------------------------

  /** Serialize current state to localStorage. */
  save() {
    let full = false;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.#state));
    } catch (err) {
      // Anything else means there is no storage at all, as with cookies blocked
      full = /quota/i.test(err.name); // Firefox: NS_ERROR_DOM_QUOTA_REACHED
    }
    const justFilled = full && !this.#storageFull;
    this.#storageFull = full;
    if (justFilled) this.onStorageFull?.();
  }

  /**
   * Load state from localStorage, merging with defaults so new fields
   * added in future versions are picked up. Returns true if data was found.
   */
  load() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch { return false; }

    if (!raw) return false;

    let saved;
    try {
      saved = JSON.parse(raw);
    } catch { return false; }
    if (!isPlainObject(saved)) return false;

    // Deep merge: defaults as base, saved values overlay
    this.#state = deepMerge(clone(DEFAULT_STATE), saved);

    // Slice-plane rotation is a transient exploratory mode, not a preference.
    // While rotated, the 2D picker re-centers its plane on the current color on
    // every pick — so the whole gradient changes and the crosshair stays pinned
    // to the centre. Restoring a stale non-zero rotation from a previous session
    // silently leaves the picker in that confusing mode with no obvious cause
    // (the Rot1/Rot2 sliders are easy to nudge by accident, especially on
    // touch). Always start un-rotated; the user can re-rotate deliberately.
    this.#state.picker.rotAngle1 = 0;
    this.#state.picker.rotAngle2 = 0;
    return true;
  }

  /**
   * Reset to defaults but preserve what the user has built up: savedColors,
   * savedPalettes, rbfGradients and iccProfiles.
   */
  cleanSlate() {
    const { savedColors, rbfGradients, iccProfiles, paletteEditor } = this.#state;
    this.#state = { ...clone(DEFAULT_STATE), savedColors, rbfGradients, iccProfiles };
    this.#state.paletteEditor.savedPalettes = paletteEditor.savedPalettes;

    this.#undoStack.length = 0;
    this.#redoStack.length = 0;
    this.refresh();
    this.save();
  }

  /**
   * Notify as if the value at `path` had just been set, or, without a path, as if
   * everything had. Nothing changes, so there is no undo entry.
   */
  refresh(path = '') {
    const value = path ? this.get(path) : undefined;
    this.#enqueueNotification(path, value, value);
  }

  /**
   * Make the colors and the picker of stored state usable with the spaces that
   * exist. What a color says was set in its own space is exact, so its XYZ is
   * worked out from that again. If the space is gone, as that of a forgotten ICC
   * profile is, the color falls back to its XYZ, and the picker to its default.
   * A current color with neither becomes the default one. Entries of an imported
   * list that are not colors are left alone.
   *
   * Call it right after load() or loadFromSnapshot(), once the ICC profiles in
   * the state are registered: it neither notifies nor records undo.
   * @param {ColorEngine} engine
   */
  reconcile(engine) {
    const usable = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
    const { currentColor, savedColors, gradient, triangleGradient, picker } = this.#state;
    const colors = [
      currentColor, ...savedColors,
      gradient.color1, gradient.color2, ...triangleGradient.colors,
    ];
    for (const color of colors) {
      if (usable(color?.sourceValues) && engine.spaces.has(color.sourceSpace)) {
        color.xyz = engine.convert(color.sourceValues, color.sourceSpace, 'xyz');
      } else if (usable(color?.xyz)) {
        color.sourceSpace = 'xyz';
        color.sourceValues = [...color.xyz];
      }
    }
    if (!usable(currentColor.xyz)) {
      this.#state.currentColor = clone(DEFAULT_STATE.currentColor);
    }

    const { spaceId, xAxis, yAxis, excluded, excludedValue } = picker;
    const axes = [xAxis, yAxis, excluded].sort().join();
    if (!engine.spaces.has(spaceId) || axes !== '0,1,2' || !Number.isFinite(excludedValue)) {
      this.#state.picker = defaultPicker(engine, this.#state.currentColor.xyz);
    }
  }

  // ---- Saved colors helpers ---------------------------------------------

  addSavedColor(color) {
    const list = clone(this.#state.savedColors);
    list.push({
      sourceSpace: color.sourceSpace,
      sourceValues: clone(color.sourceValues),
      xyz: clone(color.xyz),
      name: color.name || null,
      timestamp: Date.now(),
    });
    this.set('savedColors', list);
  }

  removeSavedColor(index) {
    const list = clone(this.#state.savedColors);
    if (index < 0 || index >= list.length) return;
    list.splice(index, 1);
    this.set('savedColors', list);
  }

  reorderSavedColor(fromIndex, toIndex) {
    const list = clone(this.#state.savedColors);
    if (
      fromIndex < 0 || fromIndex >= list.length ||
      toIndex < 0 || toIndex >= list.length
    ) return;
    const [item] = list.splice(fromIndex, 1);
    list.splice(toIndex, 0, item);
    this.set('savedColors', list);
  }

  // ---- Snapshot ---------------------------------------------------------

  /** Return a deep-cloned read-only copy of the entire state tree. */
  snapshot() {
    return clone(this.#state);
  }

  /**
   * Replace the entire state tree from a snapshot object (e.g. from a
   * previously exported session JSON). Merges with defaults so any keys
   * missing from the snapshot get safe fallback values, then notifies all
   * subscribers and persists. ICC profiles are the exception: the snapshot's
   * are added to the ones here, not put in their place.
   * @throws {Error} if `data` is not a snapshot; the state is then unchanged
   */
  loadFromSnapshot(data) {
    // Every snapshot has these two. The app also exports layouts and palettes as
    // JSON, and one of those must not replace everything the user has.
    if (!isPlainObject(data?.currentColor) || !isPlainObject(data?.picker)) {
      throw new Error('this file was not made by Export State');
    }
    const profiles = this.#state.iccProfiles;
    this.#state = deepMerge(clone(DEFAULT_STATE), data);
    this.#state.iccProfiles = [...new Set([...profiles, ...this.#state.iccProfiles])];
    this.#undoStack.length = 0;
    this.#redoStack.length = 0;
    this.refresh();
    this.save();
  }

  // ---- Internal: undo stack management ----------------------------------

  #pushUndo(changeArray) {
    this.#undoStack.push({
      changes: changeArray.map(e => ({
        path: e.path,
        oldVal: e.oldVal,
        newVal: e.newVal,
      })),
      ts: Date.now(),
    });

    if (this.#undoStack.length > this.#maxUndo) {
      this.#undoStack.splice(0, this.#undoStack.length - this.#maxUndo);
    }

    // Any new mutation clears the redo stack
    this.#redoStack.length = 0;
  }

  // ---- Internal: notification batching ----------------------------------

  #enqueueNotification(path, newVal, oldVal) {
    this.#pendingNotifications.set(path, { newVal, oldVal });

    if (!this.#microtaskScheduled) {
      this.#microtaskScheduled = true;
      queueMicrotask(() => this.#flushNotifications());
    }
  }

  #flushNotifications() {
    this.#microtaskScheduled = false;

    const pending = new Map(this.#pendingNotifications);
    this.#pendingNotifications.clear();

    for (const [changedPath, { newVal, oldVal }] of pending) {
      // refresh() of everything: each subscriber gets its own value
      if (changedPath === '') {
        for (const path of [...this.#subs.keys()]) {
          const target = path.replace(/\.?\*$/, '');
          this.#notifySet(path, target ? getByPath(this.#state, target) : this.#state, null, '');
        }
        continue;
      }

      // 1) Exact-match subscribers
      this.#notifySet(changedPath, newVal, oldVal, changedPath);

      // 2) Wildcard / parent subscribers
      //    'a.b.c' should notify 'a.b.*', 'a.b', 'a.*', 'a', '*'
      const parts = changedPath.split('.');
      for (let i = parts.length - 1; i >= 1; i--) {
        const parent = parts.slice(0, i).join('.');
        this.#notifySet(parent + '.*', newVal, oldVal, changedPath);
        this.#notifySet(parent, newVal, oldVal, changedPath);
      }
      // Top-level wildcard
      this.#notifySet('*', newVal, oldVal, changedPath);
    }

    // 3) Global onChange listeners
    for (const cb of this.#globalSubs) {
      try { cb(pending); } catch (err) { console.error('[state] onChange error:', err); }
    }
  }

  #notifySet(subPath, newVal, oldVal, changedPath) {
    const set = this.#subs.get(subPath);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(clone(newVal), clone(oldVal), changedPath);
      } catch (err) {
        console.error(`[state] subscriber error at "${subPath}":`, err);
      }
    }
  }

  // ---- Internal: debounced auto-save ------------------------------------

  #scheduleSave() {
    if (this.#saveTimer !== null) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.save();
    }, SAVE_DEBOUNCE_MS);
  }
}

// ---- Deep-merge utility ---------------------------------------------------

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Overlay `src` on `base`, both plain objects, and return the changed `base`.
 * Arrays replace each other, they are not joined. Where `base` holds an object or
 * an array, anything of another kind in `src` is passed over. So whatever a file
 * or the browser's storage holds, merged onto the defaults it has their shape.
 */
function deepMerge(base, src) {
  for (const key of Object.keys(src)) {
    if (key === '__proto__') continue; // JSON can hold it; it would reach every object
    if (isPlainObject(base[key])) {
      if (isPlainObject(src[key])) deepMerge(base[key], src[key]);
    } else if (!Array.isArray(base[key]) || Array.isArray(src[key])) {
      base[key] = clone(src[key]);
    }
  }
  return base;
}
