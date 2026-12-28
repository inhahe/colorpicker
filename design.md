# Design

How the color picker is built. What it does, feature by feature, is in
[FEATURES.md](FEATURES.md).

It is a static site: `index.html`, `style.css` and native ES modules in `js/`.
There is no build step and no dependency. GitHub Pages serves the repository as
it is, so every tracked file is published.

Browsers keep files for ten minutes without asking. `index.html` therefore gives
the style sheet and, through an import map, every module a version, which is a hash
of them all. **Run `node stamp.mjs` after changing one of them**, and add a new
module to the list there. The tests fail if either was forgotten.

## Modules

| File | Role |
|------|------|
| `js/app.js` | Entry point. Builds the panel layout (docking columns, or one stacked column under 820px), creates every component, wires toolbar, shortcuts and drag-and-drop. |
| `js/color-engine.js` | All color math: the registry of color spaces, conversion, gamut classification, CIEDE2000, accuracy. No DOM, so Node can import it. |
| `js/state.js` | `AppState`: the observable state tree, undo/redo, persistence to `localStorage`. |
| `js/gl-renderer.js` | The space conversions again in GLSL, and the WebGL renderers for the 2D picker and the sliders. |
| `js/plane.js` | Which color each point of the 2D picker's plane stands for, tilted or not. |
| `js/gamut-line.js` | Finds and draws the line where that plane leaves sRGB. |
| `js/ui-picker-v2.js` | 2D picker, the sliders along its edges, per-model sliders, picker controls, swatch, hex field, eyedropper, two- and three-color gradients, 6D opponent sliders. |
| `js/ui-3d-v2.js` | 3D view of a space: point cloud, wireframe, sRGB gamut outline, slice plane. |
| `js/ui-hex-picker.js` | Hexagonal grid over the same slice as the 2D picker. |
| `js/ui-rbf-gradient.js` | Gradient through arbitrary points placed on the 2D picker. |
| `js/ui-output.js` | CSS strings, contrast, nearest named color, color vision simulation, color temperature. |
| `js/ui-info.js` | Description of the selected space, chromaticity diagram, accuracy meters. |
| `js/ui-harmony.js`, `js/collections.js` | Harmony swatches; saved colors and standard collections. |
| `js/ui-palette.js` | 256-color palette editor. |
| `js/ui-icc.js` | Parses ICC profiles and registers each as a color space at run time. |

`js/ui-3d.js` is the predecessor of `ui-3d-v2.js`. Nothing imports it.

## Color spaces

`ColorEngine.spaces` maps an id to a definition: `name`, three `components`
(`id`, `name`, `range`, `step`, `defaultValue`), `toXYZ`, `fromXYZ`, and `meta`
for the info panel. **CIE XYZ, relative to D65, is the hub**: `convert()` always
goes through it. The order of registration is the order in every menu.

L\*a\*b\* and LCh are relative to D65 too. CSS defines `lab()` and `lch()` relative
to D50, so the CSS strings come from `toCssLab()`, not from the `lab` space.

The UI is generic over this registry. Sliders, menus, picker axes, number
formatting and the 3D mapping all come from `components`, so tolerances and
precisions have to follow `range` and `step`: ranges run from 0.4 wide (OKLCh
chroma) to 360 (hues).

### Adding a space

1. `color-engine.js`: a `_register…()` method, called from `_registerSpaces()`.
2. `gl-renderer.js`: its to-XYZ function, a line in `spaceToXYZ`, and an entry in
   `SPACE_ID_MAP`. Without them, as for an ICC profile, the sliders and the 2D
   picker compute the space on the CPU.
3. `ui-3d-v2.js`: `AXIS_LABELS`; also `CYLINDER_SPACES` if it has a hue, and
   `SRGB_GAMUT_SPACES` if it reaches beyond sRGB.
4. `ui-info.js`: `GAMUTS_BY_SPACE`, only if it has a gamut triangle to draw.
5. `ui-output.js`: a CSS string, if CSS has a function for it.
6. `tests/color-engine.test.mjs`, and the model table in `FEATURES.md`.

### ICC profiles

`ICCManager` adds a space to the registry for each profile. A profile's XYZ is
relative to D50; `ICCProfile` adapts it to the hub's D65.

- The state's `iccProfiles` holds the profiles themselves, as base64, so they are
  saved, exported and imported with everything else. They are trimmed to the tags
  `ICCProfile` reads first: a display profile can carry megabytes of tables, and
  browser storage holds about five. A new tag for `ICCProfile` to read has to go
  in `USED_TAGS` as well, and profiles stored before that will not have it.
- Two profiles are the same if their name, matrix and curves are (`essence()`),
  however they are stored.
- The space menus subscribe to `iccProfiles`.
- A space id ends in a fingerprint of the profile. It is the same in every
  session and whatever the order of loading, so stored colors, picker views and
  gradients can name it.
- `App._adoptLoadedState()` runs after every load and import.
  `ICCManager.restore()` registers the stored profiles, and then
  `AppState.reconcile()` falls back for colors whose profile is gone.
  Anything else that stores a space id has to check that it still exists before
  using it.
- A forgotten profile stays in the registry, marked `forgotten`, until the page
  closes, because undo, the history and the current color may name it. Menus list
  `engine.offeredSpaces()`, which leaves it out.

### OKLab and OKLCh

- They use the ranges CSS does: `L` 0 to 1, `a` and `b` ±0.4, `C` 0 to 0.4.
- XYZ reaches OKLab's cone response through this project's own sRGB matrix and
  Ottosson's sRGB-to-LMS one, not through the published XYZ-to-LMS matrix. That
  keeps sRGB grays exactly neutral. It agrees with the CSS Color 4 algorithm to
  about 1e-8.
- LCh and OKLCh share `labToPolar()`, which reports hue 0 for a gray.

## State

`AppState` holds one tree. `set(path, value)` and `batch({path: value})` clone,
record undo for colors and picker settings, save after 500 ms, and notify
subscribers once per microtask. A change to `a.b` notifies `a.b`, `a.*` and `a`;
a change to `a` does not notify `a.b`. Replacing the whole state, as an import
does, notifies everyone. So a component that keeps its own copy of something in
the state has to subscribe to it, or an import passes it by.

Stored and imported state is merged onto `DEFAULT_STATE`, and an object or a list
in there only accepts another of its kind. Code can rely on that shape, but not on
what the entries of an imported list are. A new key whose default is `null` is not
protected this way.

- `currentColor` is `{xyz, sourceSpace, sourceValues}`. `sourceValues` are the
  exact numbers the user set, which a round trip through XYZ would lose (the hue
  of a gray, for one). Use them when `sourceSpace` is the space you want. On load
  `xyz` is worked out from them again.
- `picker` is the slice every view shares: `spaceId`, which component is on
  `xAxis`, `yAxis` and `excluded` (the fixed one), `excludedValue`, `reversed`,
  and the two rotation angles. Moving a model's slider makes that model the
  picker's, with that component fixed. A color set from elsewhere moves
  `excludedValue` along with it.
- Every space is active at each start, whatever was saved, so a new space shows
  up for existing users.

## Rendering

The 2D picker is one full-screen WebGL draw per slice. What the shader cannot
draw is computed on the CPU and shown on an overlay canvas: a rotated slice, at
128×128, and a space the shader does not know, at full resolution. The gradients of the models' sliders come from one shared off-screen WebGL canvas.
Colors outside sRGB are clamped per channel after gamma, on both paths. The plane
and all the sliders show them the same way, without marking them: a slider beside
the plane is the row or column of it that runs through the crosshair, and the one of
the fixed axis runs through the plane there. Which color a
point of the plane stands for is `planeOf()` in `plane.js`: clicks, those sliders,
drawing on the CPU, the palette's drawing tools and the 3D view's slice plane all
go through it. The shader does the same for a slice that is not tilted. The
hexagonal picker has a grid of its own, which does not tilt or reverse.

Where the plane leaves sRGB is a line on a canvas of its own above it, if
`gamutLine` is on. It is where `engine.srgbMargin()` is zero, searched for on a
grid over `planeOf()`, so it holds for tilted slices and ICC spaces too.
The shader's matrices are written into its source from the ones `color-engine.js`
exports, so the two implementations use the same numbers.

## Tests

`node --test` runs `tests/`. They cover `color-engine.js` against published
values, ICC parsing, and the handling of stored state. The shader is not covered: to check a change to it, render a slice with
`PickerGLRenderer` in a browser and compare the pixels with `engine.toSRGB()`.
