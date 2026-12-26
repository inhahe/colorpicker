/**
 * ui-3d.js -- 3D color space visualization module
 *
 * ES module. Imports from ./color-engine.js and ./state.js.
 *
 * Renders a WebGL 3D view of any color space as a cube/volume with:
 *   - Wireframe cube outline
 *   - Colored point cloud (~4096 samples)
 *   - Current color marker
 *   - Palette trace (optional)
 *   - Axis labels (canvas 2D overlay)
 *   - Trackball rotation + scroll zoom
 *
 * Exports:
 *   ColorSpace3D  -- main class
 */

import { ColorEngine } from './color-engine.js';
import { AppState } from './state.js';

// ============================================================================
//  Inline 4x4 matrix math (no gl-matrix dependency)
// ============================================================================

function mat4Identity() {
  return new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
}

/** Multiply two column-major 4x4 matrices: out = a * b. */
function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

/** Perspective projection (column-major). */
function mat4Perspective(fovYRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovYRad / 2);
  const nf = 1.0 / (near - far);
  const out = new Float32Array(16);
  out[0]  = f / aspect;
  out[5]  = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

/** Orthographic projection (column-major). */
function mat4Ortho(left, right, bottom, top, near, far) {
  const out = new Float32Array(16);
  const lr = 1 / (left - right);
  const bt = 1 / (bottom - top);
  const nf = 1 / (near - far);
  out[0]  = -2 * lr;
  out[5]  = -2 * bt;
  out[10] = 2 * nf;
  out[12] = (left + right) * lr;
  out[13] = (top + bottom) * bt;
  out[14] = (far + near) * nf;
  out[15] = 1;
  return out;
}

/** LookAt view matrix (column-major). */
function mat4LookAt(eye, center, up) {
  let zx = eye[0] - center[0];
  let zy = eye[1] - center[1];
  let zz = eye[2] - center[2];
  let len = Math.sqrt(zx * zx + zy * zy + zz * zz);
  if (len > 1e-8) { zx /= len; zy /= len; zz /= len; }

  // x = normalize(cross(up, z))
  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.sqrt(xx * xx + xy * xy + xz * xz);
  if (len > 1e-8) { xx /= len; xy /= len; xz /= len; }

  // y = cross(z, x)
  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0]  = xx; out[1]  = yx; out[2]  = zx; out[3]  = 0;
  out[4]  = xy; out[5]  = yy; out[6]  = zy; out[7]  = 0;
  out[8]  = xz; out[9]  = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

/** Rotation about X axis (column-major). */
function mat4RotateX(angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const out = mat4Identity();
  out[5] = c;  out[6] = s;
  out[9] = -s; out[10] = c;
  return out;
}

/** Rotation about Y axis (column-major). */
function mat4RotateY(angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  const out = mat4Identity();
  out[0] = c;  out[2] = -s;
  out[8] = s;  out[10] = c;
  return out;
}

/** Transform a 3D point by a 4x4 column-major matrix (perspective divide). */
function mat4TransformPoint(m, p) {
  const x = m[0] * p[0] + m[4] * p[1] + m[8]  * p[2] + m[12];
  const y = m[1] * p[0] + m[5] * p[1] + m[9]  * p[2] + m[13];
  const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
  return [x / w, y / w];
}

// ============================================================================
//  Shaders
// ============================================================================

const VERT_SRC = `
attribute vec3 a_position;
attribute vec4 a_color;
uniform mat4 u_mvp;
uniform float u_pointSize;
varying vec4 v_color;
void main() {
  v_color = a_color;
  gl_Position = u_mvp * vec4(a_position, 1.0);
  gl_PointSize = u_pointSize;
}
`;

const FRAG_SRC = `
precision mediump float;
varying vec4 v_color;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  if (dot(c, c) > 0.25) discard;
  gl_FragColor = v_color;
}
`;

const LINE_FRAG_SRC = `
precision mediump float;
varying vec4 v_color;
void main() {
  gl_FragColor = v_color;
}
`;

// ============================================================================
//  Wireframe cube geometry (12 edges, 24 vertices)
// ============================================================================

function buildCubeLines() {
  // 8 corners of a [-1,1]^3 cube
  const corners = [
    [-1, -1, -1], [ 1, -1, -1], [ 1,  1, -1], [-1,  1, -1],
    [-1, -1,  1], [ 1, -1,  1], [ 1,  1,  1], [-1,  1,  1],
  ];
  // 12 edges as index pairs
  const edges = [
    [0, 1], [1, 2], [2, 3], [3, 0], // back face
    [4, 5], [5, 6], [6, 7], [7, 4], // front face
    [0, 4], [1, 5], [2, 6], [3, 7], // connecting
  ];
  const positions = [];
  const colors = [];
  for (const [a, b] of edges) {
    positions.push(...corners[a], ...corners[b]);
    // White/gray edges
    colors.push(0.6, 0.6, 0.6, 0.7,  0.6, 0.6, 0.6, 0.7);
  }
  return {
    positions: new Float32Array(positions),
    colors: new Float32Array(colors),
    count: edges.length * 2,
  };
}

// ============================================================================
//  Space ID to short axis labels
// ============================================================================

const AXIS_LABELS = {
  srgb:     ['R', 'G', 'B'],
  adobergb: ['R', 'G', 'B'],
  xyz:      ['X', 'Y', 'Z'],
  lab:      ['L*', 'a*', 'b*'],
  lch:      ['L*', 'C*', 'h'],
  oklab:    ['L', 'a', 'b'],
  oklch:    ['L', 'C', 'h'],
  hsb:      ['H', 'S', 'B'],
  hsl:      ['H', 'S', 'L'],
  cmy:      ['C', 'M', 'Y'],
  lms:      ['L', 'M', 'S'],
  opponent: ['Y-B', 'R-G', 'Br'],
};

// Spaces that should be displayed as cylinders.
// Maps spaceId -> { hue: component index, radius: index, height: index }
const CYLINDER_SPACES = {
  hsb: { hue: 0, radius: 1, height: 2 },  // H=angle, S=radius, B=height
  hsl: { hue: 0, radius: 1, height: 2 },  // H=angle, S=radius, L=height
  lch: { hue: 2, radius: 1, height: 0 },  // h=angle, C=radius, L=height
  oklch: { hue: 2, radius: 1, height: 0 },
};


// Spaces where the sRGB gamut boundary should be shown as a secondary wireframe.
// These spaces encompass colors outside sRGB, so showing the sRGB boundary helps
// the user see which colors are displayable.
const SRGB_GAMUT_SPACES = new Set(['lab', 'lch', 'oklab', 'oklch', 'xyz', 'lms', 'opponent']);

/**
 * Convert a color space value to 3D position.
 * For cylindrical spaces: hue → angle, radius → distance from Y axis, height → Y.
 * For others: linear mapping to [-1,1] cube.
 */
function valueTo3D(values, comps, spaceId) {
  // Cylinder mapping
  const cyl = CYLINDER_SPACES[spaceId];
  if (cyl) {
    const hueNorm = (values[cyl.hue] - comps[cyl.hue].range[0]) /
      (comps[cyl.hue].range[1] - comps[cyl.hue].range[0]);
    const radNorm = (values[cyl.radius] - comps[cyl.radius].range[0]) /
      (comps[cyl.radius].range[1] - comps[cyl.radius].range[0]);
    const hgtNorm = (values[cyl.height] - comps[cyl.height].range[0]) /
      (comps[cyl.height].range[1] - comps[cyl.height].range[0]);

    const angle = hueNorm * Math.PI * 2;
    const r = radNorm;  // 0-1
    const y = hgtNorm * 2 - 1; // -1 to 1
    return [r * Math.cos(angle), y, r * Math.sin(angle)];
  }
  // Cube mapping
  return [
    ((values[0] - comps[0].range[0]) / (comps[0].range[1] - comps[0].range[0])) * 2 - 1,
    ((values[1] - comps[1].range[0]) / (comps[1].range[1] - comps[1].range[0])) * 2 - 1,
    ((values[2] - comps[2].range[0]) / (comps[2].range[1] - comps[2].range[0])) * 2 - 1,
  ];
}

/**
 * Generate wireframe geometry for a cylinder: circles at top/bottom + vertical struts.
 */
function buildCylinderWireframe() {
  const positions = [];
  const colors = [];
  const segs = 32;
  const gray = [0.5, 0.5, 0.5, 0.6];

  // Top and bottom circles
  for (const y of [-1, 1]) {
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      positions.push(Math.cos(a0), y, Math.sin(a0));
      positions.push(Math.cos(a1), y, Math.sin(a1));
      colors.push(...gray, ...gray);
    }
  }
  // Vertical struts at regular angles
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const x = Math.cos(a), z = Math.sin(a);
    positions.push(x, -1, z, x, 1, z);
    colors.push(...gray, ...gray);
  }
  // Center vertical axis (thin)
  positions.push(0, -1, 0, 0, 1, 0);
  colors.push(0.3, 0.3, 0.3, 0.4, 0.3, 0.3, 0.3, 0.4);

  return {
    positions: new Float32Array(positions),
    colors: new Float32Array(colors),
    count: positions.length / 3,
  };
}

// ============================================================================
//  ColorSpace3D
// ============================================================================

export class ColorSpace3D {
  /** @type {HTMLElement} */
  #container;
  /** @type {AppState} */
  #state;
  /** @type {ColorEngine} */
  #engine;

  // DOM elements
  #root = null;
  #canvas = null;
  #labelCanvas = null;
  #spaceLabel = null;

  // WebGL
  #gl = null;
  #program = null;
  #lineProgram = null;
  #uMVP = null;
  #uPointSize = null;
  #lineMVP = null;
  #linePointSize = null;
  #contextLost = false;

  // Buffers
  #cubeVAO = null;      // {posBuf, colBuf, count}
  #cloudVAO = null;     // {posBuf, colBuf, count}
  #markerVAO = null;    // {posBuf, colBuf, count}
  #traceVAO = null;     // {posBuf, colBuf, count}
  #gamutWireVAO = null; // {posBuf, colBuf, count} — sRGB gamut boundary in wide-gamut spaces

  // Camera state
  #rotX = -0.5;   // initial tilt
  #rotY = 0.6;    // initial rotation
  #zoom = 4.5;    // distance from origin

  // Interaction
  #dragging = false;
  #lastMouse = [0, 0];

  // Current visualization space
  #spaceId = 'srgb';
  #density = 15;
  #pointSize = 3.0;
  #perspective = 0;  // 0 = orthographic, 1 = full perspective
  #stereoMode = 'off';  // 'off' | 'anaglyph' | 'crosseyed'
  #dirty = true;
  #rafId = 0;

  // Palette trace data
  #tracePoints = null;
  #showPalette = false;    // whether the palette trace is currently shown
  #paletteBtn = null;      // the "Palette" toggle button (for highlight sync)

  // History trace data (recently picked colors)
  #historyTrace = [];      // array of {xyz: number[]} — XYZ values of last 200 picks
  #historyVAO = null;      // {posBuf, colBuf, count}
  #showHistoryTrace = false;

  // Dual-space mode
  #dualMode = false;
  #secondarySpaceId = null;
  #secondaryCloudVAO = null;  // {posBuf, colBuf, count}
  #secondaryWireVAO = null;   // {posBuf, colBuf, count}
  #secondaryTraceVAO = null;  // {posBuf, colBuf, count}
  #secondaryMarkerVAO = null; // {posBuf, colBuf, count}
  #dualSelect = null;

  // Stored image pixel data (persists across space changes)
  #imageRGBs = null;  // Float32Array of [r/255, g/255, b/255, ...] or null
  #imageSRGBs = null; // Uint8Array of [r, g, b, ...] for conversion
  #imageLabel = null;  // HTMLElement showing image name + × button
  #imageMode = false;  // whether the cloud shows the loaded image (vs full model)
  #imageBtn = null;    // the "Image" toggle button (enabled only once loaded)

  // Subscriptions
  #unsubs = [];

  /**
   * @param {HTMLElement} containerEl
   * @param {AppState} state
   * @param {ColorEngine} engine
   */
  constructor(containerEl, state, engine) {
    this.#container = containerEl;
    this.#state = state;
    this.#engine = engine;

    this.#buildDOM();
    if (!this.#initWebGL()) return;
    this.#initBuffers();
    this.#initInteraction();
    this.#initSubscriptions();

    // Populate the dual-space dropdown
    this.#populateDualSelect();

    // Default to picker space
    const pickerSpace = state.get('picker.spaceId');
    if (pickerSpace && engine.spaces.has(pickerSpace)) {
      this.#spaceId = pickerSpace;
    }
    this.#updateSpaceLabel();

    // Initial point cloud generation + render (defer to let layout settle)
    this.#rebuildCloud();
    this.#updateMarker();

    // ResizeObserver — re-render when the container/panel resizes
    const canvasWrap = this.#canvas.parentElement;
    if (canvasWrap) {
      new ResizeObserver(() => {
        this.#syncCanvasSize();
        this.#markDirty();
      }).observe(canvasWrap);
    }

    // Double-RAF ensures the DOM is laid out before first render
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.#syncCanvasSize();
        this.#dirty = false;
        this.#markDirty();
      });
    });
  }

  #syncCanvasSize() {
    // Fill the full container — no forced square
    const wrap = this.#canvas.parentElement;
    const w = Math.max(50, wrap ? wrap.clientWidth : 250);
    const h = Math.max(50, wrap ? wrap.clientHeight : 250);
    if (this.#canvas.width !== w || this.#canvas.height !== h) {
      this.#canvas.width = w;
      this.#canvas.height = h;
      if (this.#labelCanvas) {
        this.#labelCanvas.width = w;
        this.#labelCanvas.height = h;
      }
    }
  }

  // -----------------------------------------------------------------------
  //  DOM construction
  // -----------------------------------------------------------------------

  #buildDOM() {
    const root = document.createElement('div');
    root.className = 'view3d-section';

    // Header
    const header = document.createElement('div');
    header.className = 'view3d-header';

    const label = document.createElement('span');
    label.textContent = '3D View';

    // Space label — shows current space name, driven by picker state
    const spaceLabel = document.createElement('span');
    spaceLabel.className = 'view3d-space-label';
    spaceLabel.style.cssText = 'font-size:11px;color:var(--text-dim,#888);margin-left:6px;';
    this.#spaceLabel = spaceLabel;

    // Density slider
    const densityWrap = document.createElement('label');
    densityWrap.style.cssText = 'display:flex;align-items:center;gap:3px;font-size:10px;color:#888;';
    densityWrap.textContent = 'Pts:';
    const densitySlider = document.createElement('input');
    densitySlider.type = 'range';
    densitySlider.min = '8';
    densitySlider.max = '28';
    densitySlider.value = '15';
    densitySlider.title = 'Point density';
    densitySlider.style.cssText = 'width:40px;accent-color:#4a90d9;';
    densitySlider.addEventListener('input', () => {
      this.#density = parseInt(densitySlider.value, 10);
      this.#rebuildCloud();
      this.#markDirty();
    });
    densityWrap.appendChild(densitySlider);

    // Point size slider
    const sizeWrap = document.createElement('label');
    sizeWrap.style.cssText = 'display:flex;align-items:center;gap:3px;font-size:10px;color:#888;';
    sizeWrap.textContent = 'Size:';
    const sizeSlider = document.createElement('input');
    sizeSlider.type = 'range';
    sizeSlider.min = '1';
    sizeSlider.max = '8';
    sizeSlider.value = '3';
    sizeSlider.title = 'Point size';
    sizeSlider.style.cssText = 'width:40px;accent-color:#4a90d9;';
    sizeSlider.addEventListener('input', () => {
      this.#pointSize = parseFloat(sizeSlider.value);
      this.#markDirty();
    });
    sizeWrap.appendChild(sizeSlider);

    // Stereo mode selector
    const stereoSelect = document.createElement('select');
    stereoSelect.style.cssText = 'font-size:10px;background:#252545;color:#e0e0f0;border:1px solid #3a3a5a;border-radius:2px;padding:0 2px;height:18px;';
    stereoSelect.title = 'Stereoscopic 3D mode';
    stereoSelect.innerHTML = `
      <option value="off">Mono</option>
      <option value="anaglyph">Red/Cyan</option>
      <option value="anaglyph-by">Blue/Yellow</option>
      <option value="anaglyph-mg">Magenta/Green</option>
      <option value="anaglyph-ba">Blue/Amber</option>
      <option value="crosseyed">Cross-eyed</option>
      <option value="parallel">Parallel (wall-eyed)</option>
    `;
    stereoSelect.addEventListener('change', () => {
      this.#stereoMode = stereoSelect.value;
      this.#markDirty();
    });

    // Image indicator (hidden until an image is loaded)
    const imageIndicator = document.createElement('span');
    imageIndicator.style.cssText = 'display:none;font-size:10px;color:#4a90d9;align-items:center;gap:2px;';
    const imageNameSpan = document.createElement('span');
    imageNameSpan.style.cssText = 'max-width:60px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    const imageClearBtn = document.createElement('button');
    imageClearBtn.textContent = '×';
    imageClearBtn.title = 'Unload image, show full color space';
    imageClearBtn.style.cssText = 'background:none;border:none;color:#d94a4a;cursor:pointer;font-size:12px;padding:0 2px;';
    imageClearBtn.addEventListener('click', () => {
      this.#imageRGBs = null;
      this.#imageSRGBs = null;
      this.#imageMode = false;
      imageIndicator.style.display = 'none';
      this.#updateImageBtn();
      this.#rebuildCloud();
      if (this.#dualMode) this.#rebuildSecondary();
      this.#markDirty();
    });
    imageIndicator.appendChild(imageNameSpan);
    imageIndicator.appendChild(imageClearBtn);
    this.#imageLabel = { container: imageIndicator, name: imageNameSpan };

    header.appendChild(label);
    header.appendChild(spaceLabel);
    header.appendChild(imageIndicator);

    // Controls row
    const controls = document.createElement('div');
    controls.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:4px;flex-wrap:wrap;';

    const BTN_STYLE = 'font-size:10px;padding:1px 5px;background:#252545;color:#e0e0f0;border:1px solid #3a3a5a;border-radius:2px;cursor:pointer;height:18px;';

    // "Load Image" — always available; loads/replaces the image and turns the
    // Image toggle on. "Image" — toggles the loaded image's colors on/off in the
    // model; disabled (greyed) until an image has been loaded.
    const loadImgBtn = document.createElement('button');
    loadImgBtn.textContent = 'Load Image';
    loadImgBtn.title = 'Load an image to visualize its colors in this color model';
    loadImgBtn.style.cssText = BTN_STYLE;
    loadImgBtn.addEventListener('click', () => this.#loadImageDistribution());

    const imgBtn = document.createElement('button');
    imgBtn.textContent = 'Image';
    imgBtn.title = 'Show/hide the loaded image\u2019s colors in the model';
    imgBtn.style.cssText = BTN_STYLE;
    imgBtn.addEventListener('click', () => {
      if (!this.#imageSRGBs || this.#imageSRGBs.length === 0) return;
      this.#imageMode = !this.#imageMode;
      this.#updateImageBtn();
      this.#rebuildCloud();
      if (this.#dualMode) this.#rebuildSecondary();
      this.#markDirty();
    });
    this.#imageBtn = imgBtn;

    // Palette trace button — toggle: click to show, click again to hide.
    const palBtn = document.createElement('button');
    palBtn.textContent = 'Palette';
    palBtn.title = 'Toggle current palette as a 3D trace';
    palBtn.style.cssText = BTN_STYLE;
    palBtn.addEventListener('click', () => {
      if (this.#showPalette) {
        this.#showPalette = false;
        this.setTrace(null);
      } else {
        this.#showPaletteTrace();
        // Only latch "on" if there was actually a palette to show.
        this.#showPalette = !!this.#tracePoints;
      }
      this.#updatePaletteBtn();
    });
    this.#paletteBtn = palBtn;

    // History trace button
    const histBtn = document.createElement('button');
    histBtn.textContent = 'History';
    histBtn.title = 'Toggle color pick history trace in 3D';
    histBtn.style.cssText = BTN_STYLE;
    histBtn.addEventListener('click', () => {
      this.#showHistoryTrace = !this.#showHistoryTrace;
      histBtn.style.background = this.#showHistoryTrace ? '#3a5a3a' : '#252545';
      histBtn.style.borderColor = this.#showHistoryTrace ? '#5a8a5a' : '#3a3a5a';
      if (this.#showHistoryTrace) this.#updateHistoryTrace();
      this.#markDirty();
    });

    // Dual-space checkbox + secondary space dropdown
    const dualLabel = document.createElement('label');
    dualLabel.style.cssText = 'display:flex;align-items:center;gap:2px;font-size:10px;color:#888;cursor:pointer;';
    const dualCheck = document.createElement('input');
    dualCheck.type = 'checkbox';
    dualCheck.title = 'Show two color spaces side by side';
    dualCheck.style.cssText = 'margin:0;cursor:pointer;';
    const dualText = document.createElement('span');
    dualText.textContent = 'Dual';
    dualLabel.appendChild(dualCheck);
    dualLabel.appendChild(dualText);

    const dualSelect = document.createElement('select');
    dualSelect.style.cssText = 'font-size:10px;background:#252545;color:#e0e0f0;border:1px solid #3a3a5a;border-radius:2px;padding:0 2px;height:18px;display:none;';
    dualSelect.title = 'Secondary color space';
    this.#dualSelect = dualSelect;

    dualCheck.addEventListener('change', () => {
      this.#dualMode = dualCheck.checked;
      dualSelect.style.display = dualCheck.checked ? '' : 'none';
      if (this.#dualMode) {
        if (!this.#secondarySpaceId) this.#secondarySpaceId = dualSelect.value;
        this.#rebuildSecondary();
      }
      this.#markDirty();
    });
    dualSelect.addEventListener('change', () => {
      this.#secondarySpaceId = dualSelect.value;
      this.#rebuildSecondary();
      this.#markDirty();
    });

    // Perspective slider
    const perspWrap = document.createElement('label');
    perspWrap.style.cssText = 'display:flex;align-items:center;gap:3px;font-size:10px;color:#888;';
    perspWrap.textContent = 'Persp:';
    const perspSlider = document.createElement('input');
    perspSlider.type = 'range';
    perspSlider.min = '0';
    perspSlider.max = '100';
    perspSlider.value = '0';
    perspSlider.title = 'Perspective amount (0 = orthographic, 100 = full perspective)';
    perspSlider.style.cssText = 'width:40px;accent-color:#4a90d9;';
    perspSlider.addEventListener('input', () => {
      this.#perspective = parseInt(perspSlider.value, 10) / 100;
      this.#markDirty();
    });
    perspWrap.appendChild(perspSlider);

    controls.appendChild(densityWrap);
    controls.appendChild(sizeWrap);
    controls.appendChild(perspWrap);
    controls.appendChild(stereoSelect);
    controls.appendChild(loadImgBtn);
    controls.appendChild(imgBtn);
    controls.appendChild(palBtn);
    controls.appendChild(histBtn);
    controls.appendChild(dualLabel);
    controls.appendChild(dualSelect);

    // Canvas wrapper
    const wrap = document.createElement('div');
    wrap.className = 'view3d-canvas-wrap';
    wrap.style.position = 'relative';

    wrap.style.width = '100%';
    wrap.style.flex = '1';
    wrap.style.minHeight = '0';

    const canvas = document.createElement('canvas');
    canvas.className = 'view3d-canvas';
    canvas.width = 250;
    canvas.height = 250;
    this.#canvas = canvas;

    const labelCanvas = document.createElement('canvas');
    labelCanvas.className = 'view3d-labels';
    labelCanvas.width = 250;
    labelCanvas.height = 250;
    labelCanvas.style.position = 'absolute';
    labelCanvas.style.top = '0';
    labelCanvas.style.left = '0';
    labelCanvas.style.width = '100%';
    labelCanvas.style.height = '100%';
    labelCanvas.style.pointerEvents = 'none';
    this.#labelCanvas = labelCanvas;

    wrap.appendChild(canvas);
    wrap.appendChild(labelCanvas);
    // Hint line
    const hint = document.createElement('div');
    hint.style.cssText =
      'font-size:10px;color:var(--text-dim,#666);padding:0 4px 2px;';
    hint.textContent = 'Shift+drag to rotate coordinate slice';

    root.appendChild(header);
    root.appendChild(controls);
    root.appendChild(hint);
    root.appendChild(wrap);

    this.#container.appendChild(root);
    this.#root = root;

    // Initial button states: Image starts disabled/greyed (nothing loaded),
    // Palette starts un-highlighted (not shown).
    this.#updateImageBtn();
    this.#updatePaletteBtn();
  }

  // -----------------------------------------------------------------------
  //  WebGL initialization
  // -----------------------------------------------------------------------

  #initWebGL() {
    const gl = this.#canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      depth: true,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      this.#showFallback();
      return false;
    }
    this.#gl = gl;

    // Context loss handling
    this.#canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.#contextLost = true;
      if (this.#rafId) { cancelAnimationFrame(this.#rafId); this.#rafId = 0; }
    });
    this.#canvas.addEventListener('webglcontextrestored', () => {
      this.#contextLost = false;
      this.#initWebGL();
      this.#initBuffers();
      this.#rebuildCloud();
      this.#updateMarker();
      this.#updateTrace();
      if (this.#showHistoryTrace) this.#updateHistoryTrace();
      this.#markDirty();
    });

    // Compile programs
    this.#program = this.#buildProgram(VERT_SRC, FRAG_SRC);
    this.#lineProgram = this.#buildProgram(VERT_SRC, LINE_FRAG_SRC);
    if (!this.#program || !this.#lineProgram) {
      this.#showFallback();
      return false;
    }

    // Uniform locations
    this.#uMVP = gl.getUniformLocation(this.#program, 'u_mvp');
    this.#uPointSize = gl.getUniformLocation(this.#program, 'u_pointSize');
    this.#lineMVP = gl.getUniformLocation(this.#lineProgram, 'u_mvp');
    this.#linePointSize = gl.getUniformLocation(this.#lineProgram, 'u_pointSize');

    // Global GL state
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0.08, 0.08, 0.10, 1.0);

    return true;
  }

  #buildProgram(vSrc, fSrc) {
    const gl = this.#gl;
    const vs = this.#compileShader(gl.VERTEX_SHADER, vSrc);
    const fs = this.#compileShader(gl.FRAGMENT_SHADER, fSrc);
    if (!vs || !fs) return null;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('[3D] Link error:', gl.getProgramInfoLog(prog));
      return null;
    }
    return prog;
  }

  #compileShader(type, source) {
    const gl = this.#gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error('[3D] Shader error:', gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  #showFallback() {
    const msg = document.createElement('div');
    msg.style.cssText =
      'padding:24px;text-align:center;color:#888;font-size:13px;';
    msg.textContent = 'WebGL required for 3D view';
    if (this.#root) {
      // Replace canvas wrap with message
      const wrap = this.#root.querySelector('.view3d-canvas-wrap');
      if (wrap) wrap.replaceWith(msg);
    }
  }

  // -----------------------------------------------------------------------
  //  Buffer helpers
  // -----------------------------------------------------------------------

  #initBuffers() {
    // Wireframe cube (static)
    const cube = buildCubeLines();
    this.#cubeVAO = this.#createVAO(cube.positions, cube.colors, cube.count);
  }

  /**
   * Upload position + color arrays into a pair of GL buffers.
   * @returns {{posBuf, colBuf, count}}
   */
  #createVAO(positions, colors, count) {
    const gl = this.#gl;
    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);

    const colBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);

    return { posBuf, colBuf, count };
  }

  /** Replace data in an existing VAO (reuse buffers). */
  #updateVAO(vao, positions, colors, count) {
    const gl = this.#gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, vao.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, vao.colBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
    vao.count = count;
  }

  // -----------------------------------------------------------------------
  //  Geometry generation
  // -----------------------------------------------------------------------

  #rebuildCloud() {
    // In image mode, re-project the loaded image instead of the regular cloud.
    if (this.#imageMode && this.#imageSRGBs && this.#imageSRGBs.length > 0) {
      this.#projectImageToCloud();
      this.#rebuildWireframe();
      return;
    }

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;

    const comps = space.components;
    const positions = [];
    const colors = [];
    const cyl = CYLINDER_SPACES[this.#spaceId];

    const addPoint = (values) => {
      const pos = valueTo3D(values, comps, this.#spaceId);
      positions.push(pos[0], pos[1], pos[2]);
      try {
        const rgb = this.#engine.toSRGB(values, this.#spaceId);
        const gamut = this.#engine.classifyColor(values, this.#spaceId);
        colors.push(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, gamut.displayable ? 1.0 : 0.25);
      } catch {
        colors.push(0.3, 0.3, 0.3, 0.1);
      }
    };

    if (cyl) {
      // Fibonacci spiral distribution — mathematically optimal even spacing.
      // For each height slice, distribute N points on a disk using the
      // sunflower pattern: angle = i * golden_angle, radius = sqrt(i/N).
      // This eliminates all visible radial spokes and ring patterns.
      const d = this.#density;
      const hSteps = Math.max(4, Math.round(d * 0.7));
      const pointsPerSlice = Math.max(8, Math.round(d * d * 0.5));
      const goldenAngle = Math.PI * (3 - Math.sqrt(5)); // ~2.39996 radians

      for (let hi = 0; hi <= hSteps; hi++) {
        const hgtNorm = hi / hSteps;

        for (let i = 0; i < pointsPerSlice; i++) {
          const rNorm = Math.sqrt((i + 0.5) / pointsPerSlice); // sqrt for area-uniform
          const angle = i * goldenAngle; // golden angle spiral
          const hueNorm = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / (Math.PI * 2);

          const values = [0, 0, 0];
          values[cyl.hue] = comps[cyl.hue].range[0] + hueNorm * (comps[cyl.hue].range[1] - comps[cyl.hue].range[0]);
          values[cyl.radius] = comps[cyl.radius].range[0] + rNorm * (comps[cyl.radius].range[1] - comps[cyl.radius].range[0]);
          values[cyl.height] = comps[cyl.height].range[0] + hgtNorm * (comps[cyl.height].range[1] - comps[cyl.height].range[0]);

          addPoint(values);
        }
      }
    } else {
      // Cube: uniform grid sampling
      const steps = this.#density;
      for (let xi = 0; xi <= steps; xi++) {
        for (let yi = 0; yi <= steps; yi++) {
          for (let zi = 0; zi <= steps; zi++) {
            const values = [
              comps[0].range[0] + (xi / steps) * (comps[0].range[1] - comps[0].range[0]),
              comps[1].range[0] + (yi / steps) * (comps[1].range[1] - comps[1].range[0]),
              comps[2].range[0] + (zi / steps) * (comps[2].range[1] - comps[2].range[0]),
            ];
            addPoint(values);
          }
        }
      }
    }

    const posArr = new Float32Array(positions);
    const colArr = new Float32Array(colors);
    const count = positions.length / 3;

    if (this.#cloudVAO) {
      this.#updateVAO(this.#cloudVAO, posArr, colArr, count);
    } else {
      this.#cloudVAO = this.#createVAO(posArr, colArr, count);
    }

    // Rebuild wireframe: cylinder for CYLINDER_SPACES, cube for others
    this.#rebuildWireframe();
    if (this.#dualMode) this.#rebuildSecondary();
  }

  #rebuildWireframe() {
    const wf = CYLINDER_SPACES[this.#spaceId]
      ? buildCylinderWireframe()
      : buildCubeLines();
    if (this.#cubeVAO) {
      this.#updateVAO(this.#cubeVAO, wf.positions, wf.colors, wf.count);
    } else {
      this.#cubeVAO = this.#createVAO(wf.positions, wf.colors, wf.count);
    }

    // Build sRGB gamut boundary overlay for wide-gamut spaces
    this.#buildGamutBoundary();
  }

  /**
   * Build sRGB gamut boundary wireframe for wide-gamut spaces.
   * Samples the 12 edges of the sRGB cube (0-255), converts each sample
   * to the current space, and creates a LINES VAO showing the boundary
   * as a dim orange wireframe.
   */
  #buildGamutBoundary() {
    this.#gamutWireVAO = null;
    if (!SRGB_GAMUT_SPACES.has(this.#spaceId)) return;

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;
    const comps = space.components;

    const positions = [];
    const colors = [];
    const N = 20; // samples per edge

    // 8 corners of the sRGB cube (0-255)
    const corners = [
      [0, 0, 0], [255, 0, 0], [0, 255, 0], [0, 0, 255],
      [255, 255, 0], [255, 0, 255], [0, 255, 255], [255, 255, 255],
    ];
    // 12 edges connecting the corners
    const edges = [
      [0, 1], [0, 2], [0, 3], [1, 4], [1, 5], [2, 4],
      [2, 6], [3, 5], [3, 6], [4, 7], [5, 7], [6, 7],
    ];

    for (const [a, b] of edges) {
      for (let i = 0; i < N; i++) {
        const t0 = i / N;
        const t1 = (i + 1) / N;
        for (const t of [t0, t1]) {
          const rgb = [
            corners[a][0] + (corners[b][0] - corners[a][0]) * t,
            corners[a][1] + (corners[b][1] - corners[a][1]) * t,
            corners[a][2] + (corners[b][2] - corners[a][2]) * t,
          ];
          try {
            const vals = this.#engine.convert(rgb, 'srgb', this.#spaceId);
            const pos = valueTo3D(vals, comps, this.#spaceId);
            // Clamp to avoid degenerate geometry
            for (let j = 0; j < 3; j++) {
              if (!isFinite(pos[j])) pos[j] = 0;
              pos[j] = Math.max(-2, Math.min(2, pos[j]));
            }
            positions.push(pos[0], pos[1], pos[2]);
            colors.push(1.0, 0.5, 0.2, 0.4); // dim orange
          } catch {
            positions.push(0, 0, 0);
            colors.push(0, 0, 0, 0); // invisible on failure
          }
        }
      }
    }

    const posArr = new Float32Array(positions);
    const colArr = new Float32Array(colors);
    const count = positions.length / 3;

    if (count > 0) {
      this.#gamutWireVAO = this.#createVAO(posArr, colArr, count);
    }
  }

  /**
   * Rebuild all secondary-space geometry (cloud, wireframe, marker, trace)
   * for dual-space mode. Mirrors the primary-space build pipeline but
   * targets #secondarySpaceId and stores into #secondary*VAO fields.
   */
  #rebuildSecondary() {
    const sid = this.#secondarySpaceId;
    if (!sid) return;
    const space = this.#engine.spaces.get(sid);
    if (!space) return;
    const comps = space.components;

    // -- Cloud --
    const buildCloud = () => {
      if (this.#imageMode && this.#imageSRGBs && this.#imageSRGBs.length > 0) {
        // Reproject loaded image into secondary space
        const count = this.#imageSRGBs.length / 3;
        const positions = [];
        for (let i = 0; i < count; i++) {
          const r = this.#imageSRGBs[i * 3], g = this.#imageSRGBs[i * 3 + 1], b = this.#imageSRGBs[i * 3 + 2];
          try {
            const vals = this.#engine.convert([r, g, b], 'srgb', sid);
            const pos = valueTo3D(vals, comps, sid);
            for (let j = 0; j < 3; j++) { if (!isFinite(pos[j])) pos[j] = 0; pos[j] = Math.max(-1.5, Math.min(1.5, pos[j])); }
            positions.push(pos[0], pos[1], pos[2]);
          } catch { positions.push(0, 0, 0); }
        }
        return { positions: new Float32Array(positions), colors: this.#imageRGBs, count };
      }

      const positions = [], colors = [];
      const cyl = CYLINDER_SPACES[sid];
      const addPt = (values) => {
        const pos = valueTo3D(values, comps, sid);
        positions.push(pos[0], pos[1], pos[2]);
        try {
          const rgb = this.#engine.toSRGB(values, sid);
          const gamut = this.#engine.classifyColor(values, sid);
          colors.push(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, gamut.displayable ? 1.0 : 0.25);
        } catch { colors.push(0.3, 0.3, 0.3, 0.1); }
      };

      if (cyl) {
        const d = this.#density, hSteps = Math.max(4, Math.round(d * 0.7));
        const pps = Math.max(8, Math.round(d * d * 0.5));
        const ga = Math.PI * (3 - Math.sqrt(5));
        for (let hi = 0; hi <= hSteps; hi++) {
          const hgtNorm = hi / hSteps;
          for (let i = 0; i < pps; i++) {
            const rNorm = Math.sqrt((i + 0.5) / pps);
            const angle = i * ga;
            const hueNorm = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / (Math.PI * 2);
            const values = [0, 0, 0];
            values[cyl.hue] = comps[cyl.hue].range[0] + hueNorm * (comps[cyl.hue].range[1] - comps[cyl.hue].range[0]);
            values[cyl.radius] = comps[cyl.radius].range[0] + rNorm * (comps[cyl.radius].range[1] - comps[cyl.radius].range[0]);
            values[cyl.height] = comps[cyl.height].range[0] + hgtNorm * (comps[cyl.height].range[1] - comps[cyl.height].range[0]);
            addPt(values);
          }
        }
      } else {
        const steps = this.#density;
        for (let xi = 0; xi <= steps; xi++)
          for (let yi = 0; yi <= steps; yi++)
            for (let zi = 0; zi <= steps; zi++) {
              addPt([
                comps[0].range[0] + (xi / steps) * (comps[0].range[1] - comps[0].range[0]),
                comps[1].range[0] + (yi / steps) * (comps[1].range[1] - comps[1].range[0]),
                comps[2].range[0] + (zi / steps) * (comps[2].range[1] - comps[2].range[0]),
              ]);
            }
      }
      return { positions: new Float32Array(positions), colors: new Float32Array(colors), count: positions.length / 3 };
    };

    const cloud = buildCloud();
    if (this.#secondaryCloudVAO) this.#updateVAO(this.#secondaryCloudVAO, cloud.positions, cloud.colors, cloud.count);
    else this.#secondaryCloudVAO = this.#createVAO(cloud.positions, cloud.colors, cloud.count);

    // -- Wireframe --
    const wf = CYLINDER_SPACES[sid] ? buildCylinderWireframe() : buildCubeLines();
    if (this.#secondaryWireVAO) this.#updateVAO(this.#secondaryWireVAO, wf.positions, wf.colors, wf.count);
    else this.#secondaryWireVAO = this.#createVAO(wf.positions, wf.colors, wf.count);

    // -- Marker --
    const color = this.#state.get('currentColor');
    if (color) {
      try {
        const vals = this.#engine.convert(color.sourceValues, color.sourceSpace, sid);
        const pos = valueTo3D(vals, comps, sid);
        for (let i = 0; i < 3; i++) { if (!isFinite(pos[i])) pos[i] = 0; pos[i] = Math.max(-1.5, Math.min(1.5, pos[i])); }
        const mPos = new Float32Array([...pos, ...pos]);
        const mCol = new Float32Array([1, 1, 1, 0.35, 1, 1, 1, 1]);
        if (this.#secondaryMarkerVAO) this.#updateVAO(this.#secondaryMarkerVAO, mPos, mCol, 2);
        else this.#secondaryMarkerVAO = this.#createVAO(mPos, mCol, 2);
      } catch { /* skip marker */ }
    }

    // -- Trace --
    if (this.#tracePoints && this.#tracePoints.length >= 2) {
      const tPos = [], tCol = [];
      for (const entry of this.#tracePoints) {
        try {
          const vals = this.#engine.convert(entry.sourceValues, entry.sourceSpace, sid);
          const pos = valueTo3D(vals, comps, sid);
          for (let i = 0; i < 3; i++) { if (!isFinite(pos[i])) pos[i] = 0; pos[i] = Math.max(-1.5, Math.min(1.5, pos[i])); }
          tPos.push(...pos);
        } catch { tPos.push(0, 0, 0); }
        const rgb = this.#engine.toSRGB(entry.sourceValues, entry.sourceSpace);
        tCol.push(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1.0);
      }
      const tpArr = new Float32Array(tPos), tcArr = new Float32Array(tCol);
      if (this.#secondaryTraceVAO) this.#updateVAO(this.#secondaryTraceVAO, tpArr, tcArr, this.#tracePoints.length);
      else this.#secondaryTraceVAO = this.#createVAO(tpArr, tcArr, this.#tracePoints.length);
    } else if (this.#secondaryTraceVAO) {
      this.#secondaryTraceVAO.count = 0;
    }
  }

  #updateMarker() {
    const color = this.#state.get('currentColor');
    if (!color) return;

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;

    // Convert current color to this space
    let vals;
    try {
      vals = this.#engine.convert(color.sourceValues, color.sourceSpace, this.#spaceId);
    } catch { return; }
    const comps = space.components;

    // Map to 3D position (cylindrical or cube)
    const pos = valueTo3D(vals, comps, this.#spaceId);

    // Clamp tightly to the unit cube/cylinder
    for (let i = 0; i < 3; i++) {
      if (!isFinite(pos[i])) pos[i] = 0;
      pos[i] = Math.max(-1.0, Math.min(1.0, pos[i]));
    }

    // Marker: a single point drawn large with white + glow halo
    // We draw two points: a larger dim white halo, and a smaller bright white core
    const positions = new Float32Array([
      ...pos,   // halo
      ...pos,   // core
    ]);
    const colors = new Float32Array([
      1.0, 1.0, 1.0, 0.35,  // halo
      1.0, 1.0, 1.0, 1.0,   // core
    ]);

    if (this.#markerVAO) {
      this.#updateVAO(this.#markerVAO, positions, colors, 2);
    } else {
      this.#markerVAO = this.#createVAO(positions, colors, 2);
    }
    if (this.#dualMode) this.#rebuildSecondary();
  }

  #updateTrace() {
    if (!this.#tracePoints || this.#tracePoints.length < 2) {
      if (this.#traceVAO) this.#traceVAO.count = 0;
      return;
    }

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;
    const comps = space.components;

    const positions = [];
    const colors = [];

    for (const entry of this.#tracePoints) {
      // Each entry: { sourceSpace, sourceValues, xyz } (same shape as savedColor)
      try {
        const vals = this.#engine.convert(
          entry.sourceValues, entry.sourceSpace, this.#spaceId
        );
        const pos = valueTo3D(vals, comps, this.#spaceId);
        for (let i = 0; i < 3; i++) {
          if (!isFinite(pos[i])) pos[i] = 0;
          pos[i] = Math.max(-1.5, Math.min(1.5, pos[i]));
        }
        positions.push(...pos);
      } catch {
        positions.push(0, 0, 0);
      }

      // Color: actual sRGB color of this palette entry
      const rgb = this.#engine.toSRGB(entry.sourceValues, entry.sourceSpace);
      colors.push(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 1.0);
    }

    const posArr = new Float32Array(positions);
    const colArr = new Float32Array(colors);
    const count = this.#tracePoints.length;

    if (this.#traceVAO) {
      this.#updateVAO(this.#traceVAO, posArr, colArr, count);
    } else {
      this.#traceVAO = this.#createVAO(posArr, colArr, count);
    }
    if (this.#dualMode) this.#rebuildSecondary();
  }

  // -----------------------------------------------------------------------
  //  Public API: set palette trace
  // -----------------------------------------------------------------------

  /**
   * Set the palette trace points. Each entry should have
   * { sourceSpace, sourceValues } at minimum.
   * @param {Array<{sourceSpace:string, sourceValues:number[]}>|null} points
   */
  setTrace(points) {
    this.#tracePoints = points && points.length >= 2 ? points : null;
    this.#updateTrace();
    this.#markDirty();
  }

  /**
   * Read the current palette from the palette editor and display it as a 3D trace.
   */
  #showPaletteTrace() {
    const paletteEditor = window.colorPicker?.paletteEditor;
    if (!paletteEditor) return;
    const palette = paletteEditor.getRotatedPalette(); // [[r,g,b], ...]
    if (!palette || palette.length < 2) return;
    const tracePoints = palette.map(([r, g, b]) => ({
      sourceSpace: 'srgb',
      sourceValues: [r, g, b],
    }));
    this.setTrace(tracePoints);
  }

  /** Sync the "Palette" toggle button's highlight to #showPalette. */
  #updatePaletteBtn() {
    const b = this.#paletteBtn;
    if (!b) return;
    b.style.background = this.#showPalette ? '#3a5a3a' : '#252545';
    b.style.borderColor = this.#showPalette ? '#5a8a5a' : '#3a3a5a';
  }

  /** Sync the "Image" toggle button: disabled/greyed until an image is loaded,
   *  highlighted while the image distribution is being shown. */
  #updateImageBtn() {
    const b = this.#imageBtn;
    if (!b) return;
    const hasImage = !!(this.#imageSRGBs && this.#imageSRGBs.length > 0);
    b.disabled = !hasImage;
    if (!hasImage) {
      b.style.background = '#1c1c30';
      b.style.borderColor = '#2a2a40';
      b.style.color = '#666680';
      b.style.cursor = 'default';
      return;
    }
    b.style.color = '#e0e0f0';
    b.style.cursor = 'pointer';
    b.style.background = this.#imageMode ? '#3a5a3a' : '#252545';
    b.style.borderColor = this.#imageMode ? '#5a8a5a' : '#3a3a5a';
  }

  // -----------------------------------------------------------------------
  //  History trace (recently picked colors)
  // -----------------------------------------------------------------------

  /**
   * Push the current color's XYZ into the history trace and rebuild the VAO.
   * Called from the currentColor subscription.
   */
  #pushHistoryColor() {
    const color = this.#state.get('currentColor');
    if (!color) return;
    try {
      const xyz = this.#engine.convert(color.sourceValues, color.sourceSpace, 'xyz');
      this.#historyTrace.push({ xyz });
      // Keep last 200 entries
      if (this.#historyTrace.length > 200) {
        this.#historyTrace = this.#historyTrace.slice(-200);
      }
      if (this.#showHistoryTrace) {
        this.#updateHistoryTrace();
        this.#markDirty();
      }
    } catch {
      // Conversion failed — skip this entry
    }
  }

  /**
   * Rebuild the history trace VAO by converting stored XYZ values
   * to the current 3D space and computing sRGB vertex colors.
   */
  #updateHistoryTrace() {
    if (this.#historyTrace.length < 2) {
      if (this.#historyVAO) this.#historyVAO.count = 0;
      return;
    }

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;
    const comps = space.components;

    const positions = [];
    const colors = [];

    for (const entry of this.#historyTrace) {
      try {
        const vals = this.#engine.convert(entry.xyz, 'xyz', this.#spaceId);
        const pos = valueTo3D(vals, comps, this.#spaceId);
        for (let i = 0; i < 3; i++) {
          if (!isFinite(pos[i])) pos[i] = 0;
          pos[i] = Math.max(-1.5, Math.min(1.5, pos[i]));
        }
        positions.push(...pos);
      } catch {
        positions.push(0, 0, 0);
      }

      // Color each vertex by converting its XYZ to sRGB
      try {
        const rgb = this.#engine.toSRGB(entry.xyz, 'xyz');
        colors.push(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, 0.7);
      } catch {
        colors.push(0.5, 0.5, 0.5, 0.7);
      }
    }

    const posArr = new Float32Array(positions);
    const colArr = new Float32Array(colors);
    const count = this.#historyTrace.length;

    if (this.#historyVAO) {
      this.#updateVAO(this.#historyVAO, posArr, colArr, count);
    } else {
      this.#historyVAO = this.#createVAO(posArr, colArr, count);
    }
  }

  // -----------------------------------------------------------------------
  //  Image color distribution
  // -----------------------------------------------------------------------

  #loadImageDistribution() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.style.display = 'none';
    document.body.appendChild(input);

    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file) { document.body.removeChild(input); return; }
      const reader = new FileReader();
      reader.onload = (evt) => {
        const img = new Image();
        img.onload = () => {
          this.#buildImageCloud(img);
          document.body.removeChild(input);
        };
        img.onerror = () => document.body.removeChild(input);
        img.src = evt.target.result;
      };
      reader.readAsDataURL(file);
    });
    input.click();
  }

  #buildImageCloud(img) {
    // Downsample and read pixels
    const maxDim = 128;
    let w = img.width, h = img.height;
    if (w > maxDim || h > maxDim) {
      const scale = maxDim / Math.max(w, h);
      w = Math.round(w * scale); h = Math.round(h * scale);
    }
    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = w; tmpCanvas.height = h;
    const ctx = tmpCanvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const allPixels = ctx.getImageData(0, 0, w, h).data;

    // Sample pixels (max ~4000)
    const totalPixels = w * h;
    const step = Math.max(1, Math.floor(totalPixels / 4000));

    // Store the sampled sRGB values so we can re-project when the space changes
    const rgbs = [];    // [r/255, g/255, b/255, ...] for GL colors
    const srgbs = [];   // [r, g, b, ...] for conversion
    for (let i = 0; i < totalPixels; i += step) {
      const r = allPixels[i * 4], g = allPixels[i * 4 + 1], b = allPixels[i * 4 + 2];
      if (allPixels[i * 4 + 3] < 128) continue;
      rgbs.push(r / 255, g / 255, b / 255, 1.0);
      srgbs.push(r, g, b);
    }

    this.#imageRGBs = new Float32Array(rgbs);
    this.#imageSRGBs = new Uint8Array(srgbs);

    // Show the image indicator
    if (this.#imageLabel) {
      this.#imageLabel.name.textContent = img.src.length > 30 ? 'image' : (img.src.split('/').pop() || 'image');
      this.#imageLabel.container.style.display = 'flex';
    }

    // Loading (or replacing) an image turns image mode on and enables the toggle.
    this.#imageMode = true;
    this.#updateImageBtn();
    this.#rebuildCloud();
    if (this.#dualMode) this.#rebuildSecondary();
    this.#markDirty();
  }

  /** Re-project stored image pixels into the current 3D space. */
  #projectImageToCloud() {
    if (!this.#imageSRGBs || this.#imageSRGBs.length === 0) return;

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;
    const comps = space.components;
    const count = this.#imageSRGBs.length / 3;

    const positions = [];
    for (let i = 0; i < count; i++) {
      const r = this.#imageSRGBs[i * 3];
      const g = this.#imageSRGBs[i * 3 + 1];
      const b = this.#imageSRGBs[i * 3 + 2];
      try {
        const vals = this.#engine.convert([r, g, b], 'srgb', this.#spaceId);
        const pos = valueTo3D(vals, comps, this.#spaceId);
        for (let j = 0; j < 3; j++) {
          if (!isFinite(pos[j])) pos[j] = 0;
          pos[j] = Math.max(-1.5, Math.min(1.5, pos[j]));
        }
        positions.push(pos[0], pos[1], pos[2]);
      } catch {
        positions.push(0, 0, 0);
      }
    }

    const posArr = new Float32Array(positions);
    if (this.#cloudVAO) {
      this.#updateVAO(this.#cloudVAO, posArr, this.#imageRGBs, count);
    } else {
      this.#cloudVAO = this.#createVAO(posArr, this.#imageRGBs, count);
    }
    this.#markDirty();
  }

  // -----------------------------------------------------------------------
  //  Rendering
  // -----------------------------------------------------------------------

  #markDirty() {
    this.#dirty = true;
    if (!this.#rafId) {
      this.#rafId = requestAnimationFrame(() => {
        this.#rafId = 0;
        if (this.#dirty) {
          this.#dirty = false;
          this.#render();
          // If still dragging, keep the loop going
          if (this.#dragging) this.#markDirty();
        }
      });
    }
  }

  #render() {
    if (!this.#gl) return;
    if (this.#gl.isContextLost()) { this.#contextLost = true; return; }

    const gl = this.#gl;
    this.#syncCanvasSize();
    const w = this.#canvas.width;
    const h = this.#canvas.height;
    gl.viewport(0, 0, w, h);

    const eyeSep = 0.15;

    if (this.#stereoMode.startsWith('anaglyph')) {
      // Anaglyph stereo with configurable channel masks
      const masks = {
        'anaglyph':    { left: [true,false,false,true], right: [false,true,true,true] },   // Red/Cyan
        'anaglyph-by': { left: [false,false,true,true], right: [true,true,false,true] },   // Blue/Yellow
        'anaglyph-mg': { left: [true,false,true,true],  right: [false,true,false,true] },  // Magenta/Green
        'anaglyph-ba': { left: [false,false,true,true], right: [true,true,false,true] },  // Blue/Amber (≈blue/yellow)
      };
      const m = masks[this.#stereoMode] || masks['anaglyph'];
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.colorMask(...m.left);
      this.#drawScene(gl, this.#buildMVP(w, h, -eyeSep / 2));
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.colorMask(...m.right);
      this.#drawScene(gl, this.#buildMVP(w, h, eyeSep / 2));
      gl.colorMask(true, true, true, true);
      this.#drawLabels(this.#buildMVP(this.#canvas.clientWidth || w, this.#canvas.clientHeight || h, 0), w, h);

    } else if (this.#stereoMode === 'crosseyed' || this.#stereoMode === 'parallel') {
      // Side-by-side stereo pair with a thin gap
      const swapped = this.#stereoMode === 'crosseyed';
      const leftEye = swapped ? eyeSep / 2 : -eyeSep / 2;
      const rightEye = swapped ? -eyeSep / 2 : eyeSep / 2;

      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const gap = Math.round(w * 0.015); // 1.5% gap — thin separator
      const viewW = Math.floor((w - gap) / 2);

      gl.viewport(0, 0, viewW, h);
      gl.scissor(0, 0, viewW, h);
      gl.enable(gl.SCISSOR_TEST);
      this.#drawScene(gl, this.#buildMVP(viewW, h, leftEye));

      gl.viewport(viewW + gap, 0, viewW, h);
      gl.scissor(viewW + gap, 0, viewW, h);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      this.#drawScene(gl, this.#buildMVP(viewW, h, rightEye));

      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, w, h);
      this.#drawLabels(this.#buildMVP(this.#canvas.clientWidth || w, this.#canvas.clientHeight || h, 0), w, h);

    } else if (this.#dualMode && this.#secondaryCloudVAO) {
      // Dual-space: left half = primary space, right half = secondary space
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const halfW = Math.floor(w / 2);

      gl.viewport(0, 0, halfW, h);
      gl.scissor(0, 0, halfW, h);
      gl.enable(gl.SCISSOR_TEST);
      this.#drawScene(gl, this.#buildMVP(halfW, h, 0));

      gl.viewport(halfW, 0, w - halfW, h);
      gl.scissor(halfW, 0, w - halfW, h);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      this.#drawSecondaryScene(gl, this.#buildMVP(w - halfW, h, 0));

      gl.disable(gl.SCISSOR_TEST);
      gl.viewport(0, 0, w, h);
      this.#drawDualLabels(w, h);

    } else {
      // Normal mono rendering
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      this.#drawScene(gl, this.#buildMVP(w, h, 0));
      this.#drawLabels(this.#buildMVP(this.#canvas.clientWidth || w, this.#canvas.clientHeight || h, 0), w, h);
    }
  }

  /** Draw all scene geometry (shared by normal and anaglyph paths). */
  #drawScene(gl, mvp) {
    this.#drawLines(this.#cubeVAO, mvp);

    // sRGB gamut boundary wireframe (wide-gamut spaces only)
    if (this.#gamutWireVAO && this.#gamutWireVAO.count > 0) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      this.#drawLines(this.#gamutWireVAO, mvp);
      gl.disable(gl.BLEND);
    }

    this.#drawPoints(this.#cloudVAO, mvp, this.#pointSize);

    // Draw the 2D picker's slice plane as a semi-transparent quad
    this.#drawSlicePlane(gl, mvp);

    if (this.#traceVAO && this.#traceVAO.count >= 2) {
      this.#drawLineStrip(this.#traceVAO, mvp);
      this.#drawPoints(this.#traceVAO, mvp, 6.0);
    }

    // History trace (recently picked colors) — thinner line, smaller dots
    if (this.#showHistoryTrace && this.#historyVAO && this.#historyVAO.count >= 2) {
      this.#drawLineStrip(this.#historyVAO, mvp);
      this.#drawPoints(this.#historyVAO, mvp, 3.0);
    }

    if (this.#markerVAO && this.#markerVAO.count > 0) {
      gl.useProgram(this.#program);
      gl.uniformMatrix4fv(this.#uMVP, false, mvp);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniform1f(this.#uPointSize, 10.0);
      this.#bindVAO(this.#program, this.#markerVAO);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.uniform1f(this.#uPointSize, 5.0);
      gl.drawArrays(gl.POINTS, 1, 1);
      gl.disable(gl.BLEND);
    }
  }

  /** Draw secondary-space geometry for dual mode. */
  #drawSecondaryScene(gl, mvp) {
    this.#drawLines(this.#secondaryWireVAO, mvp);
    this.#drawPoints(this.#secondaryCloudVAO, mvp, this.#pointSize);

    if (this.#secondaryTraceVAO && this.#secondaryTraceVAO.count >= 2) {
      this.#drawLineStrip(this.#secondaryTraceVAO, mvp);
      this.#drawPoints(this.#secondaryTraceVAO, mvp, 6.0);
    }

    if (this.#secondaryMarkerVAO && this.#secondaryMarkerVAO.count > 0) {
      gl.useProgram(this.#program);
      gl.uniformMatrix4fv(this.#uMVP, false, mvp);
      gl.uniform1f(this.#uPointSize, 16.0);
      this.#bindVAO(this.#program, this.#secondaryMarkerVAO);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.uniform1f(this.#uPointSize, 8.0);
      gl.drawArrays(gl.POINTS, 1, 1);
    }
  }

  /** Draw axis labels for both halves in dual mode. */
  #drawDualLabels(w, h) {
    const ctx = this.#labelCanvas.getContext('2d');
    if (!ctx) return;
    const cw = this.#canvas.clientWidth || w;
    const ch = this.#canvas.clientHeight || h;

    this.#labelCanvas.style.width = cw + 'px';
    this.#labelCanvas.style.height = ch + 'px';
    if (this.#labelCanvas.width !== cw || this.#labelCanvas.height !== ch) {
      this.#labelCanvas.width = cw;
      this.#labelCanvas.height = ch;
    }
    ctx.clearRect(0, 0, cw, ch);

    // Space name labels at top of each half
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const primaryName = this.#engine.spaces.get(this.#spaceId)?.name || this.#spaceId;
    const secondaryName = this.#engine.spaces.get(this.#secondarySpaceId)?.name || this.#secondarySpaceId;
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillText(primaryName, cw / 4 + 1, 5);
    ctx.fillText(secondaryName, cw * 3 / 4 + 1, 5);
    ctx.fillStyle = '#bbc';
    ctx.fillText(primaryName, cw / 4, 4);
    ctx.fillText(secondaryName, cw * 3 / 4, 4);
  }

  /** Draw the 2D picker's current slice plane — only when rotation is active.
   *  Tessellated into a grid so the surface follows the curvature of cylindrical
   *  colour spaces (CYLINDER_SPACES) where hue maps to an angle.  For cube spaces
   *  the extra triangles are harmless (they still lie on a flat plane).
   *
   *  The plane is centered on the current color — matching what the 2D picker
   *  actually renders — and extends beyond the volume wireframe so you can see
   *  the full cross-section without vertex clamping artifacts. */
  /**
   * Clip a convex polygon against a half-space: keep vertices where
   *   vertex[axis] * sign <= bound
   * (Sutherland-Hodgman, one clip plane at a time.)
   */
  static #clipPoly(verts, axis, sign, bound) {
    const out = [];
    const n = verts.length;
    if (n === 0) return out;
    for (let i = 0; i < n; i++) {
      const a = verts[i], b = verts[(i + 1) % n];
      const da = a[axis] * sign - bound;
      const db = b[axis] * sign - bound;
      if (da <= 0) {
        out.push(a);
        if (db > 0) {
          const t = da / (da - db);
          out.push([a[0] + t * (b[0] - a[0]),
                    a[1] + t * (b[1] - a[1]),
                    a[2] + t * (b[2] - a[2])]);
        }
      } else if (db <= 0) {
        const t = da / (da - db);
        out.push([a[0] + t * (b[0] - a[0]),
                  a[1] + t * (b[1] - a[1]),
                  a[2] + t * (b[2] - a[2])]);
      }
    }
    return out;
  }

  /** Clip a convex polygon to the [-1,1]³ cube (6 half-space clips). */
  static #clipPolyToCube(verts) {
    let p = verts;
    for (let axis = 0; axis < 3; axis++) {
      p = ColorSpace3D.#clipPoly(p, axis,  1, 1); // axis ≤ 1
      p = ColorSpace3D.#clipPoly(p, axis, -1, 1); // -axis ≤ 1  →  axis ≥ -1
    }
    return p;
  }

  #drawSlicePlane(gl, mvp) {
    const picker = this.#state.get('picker');
    if (picker.spaceId !== this.#spaceId) return;
    const r1 = picker.rotAngle1 || 0;
    const r2 = picker.rotAngle2 || 0;
    if (Math.abs(r1) < 0.5 && Math.abs(r2) < 0.5) return;

    const space = this.#engine.spaces.get(this.#spaceId);
    if (!space) return;

    const rot1 = r1 * Math.PI / 180;
    const rot2 = r2 * Math.PI / 180;
    const comps = space.components;

    const xRange = comps[picker.xAxis].range;
    const yRange = comps[picker.yAxis].range;
    const eRange = comps[picker.excluded].range;

    const center = [0, 0, 0];
    center[picker.xAxis]   = (xRange[0] + xRange[1]) / 2;
    center[picker.yAxis]   = (yRange[0] + yRange[1]) / 2;
    center[picker.excluded] = picker.excludedValue != null
      ? picker.excludedValue
      : (eRange[0] + eRange[1]) / 2;

    const c1 = Math.cos(rot1), s1 = Math.sin(rot1);
    const c2 = Math.cos(rot2), s2 = Math.sin(rot2);

    const xHalf = (xRange[1] - xRange[0]) / 2;
    const yHalf = (yRange[1] - yRange[0]) / 2;
    const eHalf = (eRange[1] - eRange[0]) / 2;

    // Scale the plane large enough to always extend past the cube at any
    // rotation angle.  cos(angle) shrinks the projection — at 45° it's only
    // 0.707× the half-range, so the corners fall short of the cube edges.
    // Multiplying by sqrt(3) ≈ 1.73 guarantees the quad fully encloses the
    // cube's cross-section at any tilt; Sutherland-Hodgman then clips exactly.
    const S = 1.7321; // sqrt(3)
    const axX = [c1 * xHalf * S, 0, s1 * eHalf * S];
    const axY = [0, c2 * yHalf * S, s2 * eHalf * S];

    let triPositions;

    if (CYLINDER_SPACES[this.#spaceId]) {
      // --- Cylindrical: tessellate + radius clamp ---
      const N = 16;
      const grid = [];
      for (let iy = 0; iy <= N; iy++) {
        const sy = (iy / N) * 2 - 1;
        for (let ix = 0; ix <= N; ix++) {
          const sx = (ix / N) * 2 - 1;
          const vals = [...center];
          vals[picker.xAxis]    += sx * axX[0] + sy * axY[0];
          vals[picker.yAxis]    += sx * axX[1] + sy * axY[1];
          vals[picker.excluded] += sx * axX[2] + sy * axY[2];
          const pos = valueTo3D(vals, comps, this.#spaceId);
          const r = Math.sqrt(pos[0] * pos[0] + pos[2] * pos[2]);
          if (r > 1) { pos[0] /= r; pos[2] /= r; }
          pos[1] = Math.max(-1, Math.min(1, pos[1]));
          grid.push(pos[0], pos[1], pos[2]);
        }
      }
      const stride = N + 1;
      triPositions = [];
      for (let iy = 0; iy < N; iy++) {
        for (let ix = 0; ix < N; ix++) {
          const i00 = (iy * stride + ix) * 3;
          const i10 = (iy * stride + ix + 1) * 3;
          const i01 = ((iy + 1) * stride + ix) * 3;
          const i11 = ((iy + 1) * stride + ix + 1) * 3;
          triPositions.push(
            grid[i00], grid[i00+1], grid[i00+2],
            grid[i10], grid[i10+1], grid[i10+2],
            grid[i11], grid[i11+1], grid[i11+2],
            grid[i00], grid[i00+1], grid[i00+2],
            grid[i11], grid[i11+1], grid[i11+2],
            grid[i01], grid[i01+1], grid[i01+2],
          );
        }
      }
    } else {
      // --- Cube: compute 4 corners, then Sutherland-Hodgman clip to [-1,1]³ ---
      const corners = [];
      for (const [sx, sy] of [[-1,-1], [1,-1], [1,1], [-1,1]]) {
        const vals = [...center];
        vals[picker.xAxis]    += sx * axX[0] + sy * axY[0];
        vals[picker.yAxis]    += sx * axX[1] + sy * axY[1];
        vals[picker.excluded] += sx * axX[2] + sy * axY[2];
        const pos = valueTo3D(vals, comps, this.#spaceId);
        corners.push([pos[0], pos[1], pos[2]]);
      }

      const clipped = ColorSpace3D.#clipPolyToCube(corners);
      if (clipped.length < 3) return; // fully outside

      // Fan-triangulate the clipped convex polygon from vertex 0
      triPositions = [];
      for (let i = 1; i < clipped.length - 1; i++) {
        triPositions.push(
          clipped[0][0], clipped[0][1], clipped[0][2],
          clipped[i][0], clipped[i][1], clipped[i][2],
          clipped[i+1][0], clipped[i+1][1], clipped[i+1][2],
        );
      }
    }

    const vertexCount = triPositions.length / 3;
    if (vertexCount < 3) return;
    const positions = new Float32Array(triPositions);
    const colors = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexCount; i++) {
      colors[i * 4]     = 0.3;
      colors[i * 4 + 1] = 0.5;
      colors[i * 4 + 2] = 0.9;
      colors[i * 4 + 3] = 0.35;
    }

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STREAM_DRAW);
    const posLoc = gl.getAttribLocation(this.#program, 'a_position');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 0, 0);

    const colBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, colBuf);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STREAM_DRAW);
    const colLoc = gl.getAttribLocation(this.#program, 'a_color');
    gl.enableVertexAttribArray(colLoc);
    gl.vertexAttribPointer(colLoc, 4, gl.FLOAT, false, 0, 0);

    gl.useProgram(this.#program);
    gl.uniformMatrix4fv(this.#uMVP, false, mvp);
    gl.uniform1f(this.#uPointSize, 1.0);
    gl.drawArrays(gl.TRIANGLES, 0, vertexCount);

    gl.deleteBuffer(posBuf);
    gl.deleteBuffer(colBuf);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  #buildMVP(w, h, eyeOffset = 0) {
    const aspect = w / h;
    // Perspective slider: 0 = orthographic, 1 = full perspective (45° FOV)
    // Key: maintain consistent apparent size across all perspective values
    // by computing the ortho bounds to match what perspective would show at this zoom
    const p = this.#perspective;
    const baseFov = 45 * Math.PI / 180;
    // At full perspective, the visible half-height at the origin is: zoom * tan(fov/2)
    const visH = this.#zoom * Math.tan(baseFov / 2);
    let proj;
    if (p < 0.01) {
      // Pure orthographic — match the size of the full-perspective view
      proj = mat4Ortho(-visH * aspect, visH * aspect, -visH, visH, 0.1, 100.0);
    } else {
      // Perspective with FOV scaled by p — smaller p = less distortion
      const fov = baseFov * p;
      const adjFov = aspect < 0.8 ? fov * Math.sqrt(0.8 / aspect) : fov;
      // Adjust zoom so apparent size stays constant: newZoom = visH / tan(fov/2)
      const adjZoom = visH / Math.tan(Math.max(adjFov, 0.001) / 2);
      proj = mat4Perspective(Math.max(adjFov, 0.001), aspect, 0.1, adjZoom * 3);
      // Override the eye position for this frame to maintain size
      const eye2 = [eyeOffset, 0, adjZoom];
      const view = mat4LookAt(eye2, [0, 0, 0], [0, 1, 0]);
      const rotX = mat4RotateX(this.#rotX);
      const rotY = mat4RotateY(this.#rotY);
      const model = mat4Multiply(rotX, rotY);
      const mv = mat4Multiply(view, model);
      return mat4Multiply(proj, mv);
    }
    const eye = [eyeOffset, 0, this.#zoom];
    const view = mat4LookAt(eye, [0, 0, 0], [0, 1, 0]);
    const rotX = mat4RotateX(this.#rotX);
    const rotY = mat4RotateY(this.#rotY);
    const model = mat4Multiply(rotX, rotY);
    const mv = mat4Multiply(view, model);
    return mat4Multiply(proj, mv);
  }

  #bindVAO(program, vao) {
    const gl = this.#gl;
    const aPos = gl.getAttribLocation(program, 'a_position');
    const aCol = gl.getAttribLocation(program, 'a_color');

    gl.bindBuffer(gl.ARRAY_BUFFER, vao.posBuf);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, vao.colBuf);
    gl.enableVertexAttribArray(aCol);
    gl.vertexAttribPointer(aCol, 4, gl.FLOAT, false, 0, 0);
  }

  #drawPoints(vao, mvp, size) {
    if (!vao || vao.count === 0) return;
    const gl = this.#gl;
    gl.useProgram(this.#program);
    gl.uniformMatrix4fv(this.#uMVP, false, mvp);
    gl.uniform1f(this.#uPointSize, size);
    this.#bindVAO(this.#program, vao);
    gl.drawArrays(gl.POINTS, 0, vao.count);
  }

  #drawLines(vao, mvp) {
    if (!vao || vao.count === 0) return;
    const gl = this.#gl;
    gl.useProgram(this.#lineProgram);
    gl.uniformMatrix4fv(this.#lineMVP, false, mvp);
    gl.uniform1f(this.#linePointSize, 1.0);
    this.#bindVAO(this.#lineProgram, vao);
    gl.drawArrays(gl.LINES, 0, vao.count);
  }

  #drawLineStrip(vao, mvp) {
    if (!vao || vao.count < 2) return;
    const gl = this.#gl;
    gl.useProgram(this.#lineProgram);
    gl.uniformMatrix4fv(this.#lineMVP, false, mvp);
    gl.uniform1f(this.#linePointSize, 1.0);
    this.#bindVAO(this.#lineProgram, vao);
    gl.drawArrays(gl.LINE_STRIP, 0, vao.count);
  }

  // -----------------------------------------------------------------------
  //  Axis labels (2D canvas overlay)
  // -----------------------------------------------------------------------

  #drawLabels(mvp, _w, _h) {
    const ctx = this.#labelCanvas.getContext('2d');
    if (!ctx) return;

    // Use the WebGL canvas's CSS display size — that's where the 3D content appears
    const w = this.#canvas.clientWidth || _w;
    const h = this.#canvas.clientHeight || _h;

    // Position the label canvas to exactly overlay the WebGL canvas
    this.#labelCanvas.style.width = w + 'px';
    this.#labelCanvas.style.height = h + 'px';

    if (this.#labelCanvas.width !== w || this.#labelCanvas.height !== h) {
      this.#labelCanvas.width = w;
      this.#labelCanvas.height = h;
    }

    ctx.clearRect(0, 0, w, h);
    ctx.font = 'bold 12px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const labels = AXIS_LABELS[this.#spaceId] ||
      this.#engine.spaces.get(this.#spaceId).components.map(c => c.name);
    const cyl = CYLINDER_SPACES[this.#spaceId];

    const drawLabel = (text, pos3d) => {
      const ndc = mat4TransformPoint(mvp, pos3d);
      const px = (ndc[0] * 0.5 + 0.5) * w;
      const py = (-ndc[1] * 0.5 + 0.5) * h;
      if (px < -20 || px > w + 20 || py < -20 || py > h + 20) return;
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillText(text, px + 1, py + 1);
      ctx.fillStyle = '#ddd';
      ctx.fillText(text, px, py);
    };

    if (cyl) {
      // Cylindrical: label height axis + cardinal hue directions
      const heightLabel = labels[cyl.height];
      drawLabel(heightLabel, [0, 1.3, 0]);    // top
      drawLabel('0°', [1.2, 0, 0]);           // hue = 0
      drawLabel('90°', [0, 0, 1.2]);          // hue = 90
      drawLabel('180°', [-1.2, 0, 0]);        // hue = 180
      drawLabel('270°', [0, 0, -1.2]);        // hue = 270
    } else {
      // Cube: label three orthogonal axes
      const tips = [
        [1.2,  0,    0],
        [0,    1.2,  0],
        [0,    0,    1.2],
      ];
      for (let i = 0; i < 3; i++) {
        drawLabel(labels[i], tips[i]);
      }
    }
  }

  // -----------------------------------------------------------------------
  //  Interaction: trackball drag + scroll zoom
  // -----------------------------------------------------------------------

  #initInteraction() {
    const canvas = this.#canvas;

    canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.#dragging = true;
      this.#lastMouse = [e.clientX, e.clientY];
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!this.#dragging) return;
      const dx = e.clientX - this.#lastMouse[0];
      const dy = e.clientY - this.#lastMouse[1];
      this.#lastMouse = [e.clientX, e.clientY];

      if (e.shiftKey) {
        // Shift+drag: rotate the 2D picker's slice plane
        const rot1 = (this.#state.get('picker.rotAngle1') || 0) + dx * 0.5;
        const rot2 = (this.#state.get('picker.rotAngle2') || 0) - dy * 0.5;
        this.#state.batch({
          'picker.rotAngle1': Math.max(-180, Math.min(180, Math.round(rot1))),
          'picker.rotAngle2': Math.max(-180, Math.min(180, Math.round(rot2))),
        });
        // Fire a DOM event so sliders update (bypasses state subscription edge cases)
        document.dispatchEvent(new Event('picker-rotation-changed'));
      } else {
        // Normal drag: rotate the camera view
        this.#rotY += dx * 0.008;
        this.#rotX += dy * 0.008;
        this.#rotX = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, this.#rotX));
      }

      this.#markDirty();
    });

    canvas.addEventListener('pointerup', () => {
      this.#dragging = false;
    });
    canvas.addEventListener('pointercancel', () => {
      this.#dragging = false;
    });

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.#zoom += e.deltaY * 0.005;
      this.#zoom = Math.max(2.0, Math.min(12.0, this.#zoom));
      this.#markDirty();
    }, { passive: false });
  }

  // -----------------------------------------------------------------------
  //  Space selector dropdown
  // -----------------------------------------------------------------------

  #updateSpaceLabel() {
    if (!this.#spaceLabel) return;
    const space = this.#engine.spaces.get(this.#spaceId);
    this.#spaceLabel.textContent = space ? `(${space.name})` : '';
  }

  /** Fill the second-space menu, keeping the current choice if it is still offered. */
  #populateDualSelect() {
    const select = this.#dualSelect;
    if (!select) return;
    select.innerHTML = '';
    const spaces = this.#engine.offeredSpaces();
    for (const space of spaces) {
      const opt = document.createElement('option');
      opt.value = space.id;
      opt.textContent = space.name;
      select.appendChild(opt);
    }
    if (!spaces.some(space => space.id === this.#secondarySpaceId)) {
      // Default secondary to a different space than primary
      this.#secondarySpaceId = spaces.find(space => space.id !== this.#spaceId).id;
      if (this.#dualMode) {
        this.#rebuildSecondary();
        this.#markDirty();
      }
    }
    select.value = this.#secondarySpaceId;
  }

  // -----------------------------------------------------------------------
  //  State subscriptions
  // -----------------------------------------------------------------------

  #initSubscriptions() {
    // Current color changes -> update marker + push to history trace
    this.#unsubs.push(
      this.#state.subscribe('currentColor', () => {
        this.#updateMarker();
        this.#pushHistoryColor();
        this.#markDirty();
      })
    );

    // Picker state changes — subscribe to 'picker' (not 'picker.spaceId') because
    // PickerControls replaces the whole object via state.set('picker', {...}), and
    // the notification system only fires parent-path subscribers, not child-path ones.
    this.#unsubs.push(
      this.#state.subscribe('picker', () => {
        const picker = this.#state.get('picker');
        const newSpace = picker.spaceId;
        if (newSpace && newSpace !== this.#spaceId && this.#engine.spaces.has(newSpace)) {
          this.#spaceId = newSpace;
          this.#updateSpaceLabel();
          this.#rebuildCloud();
          this.#updateMarker();
          this.#updateTrace();
          if (this.#showHistoryTrace) this.#updateHistoryTrace();
        }
        // Always redraw for rotation / excludedValue changes (slice plane)
        this.#markDirty();
      })
    );

    // An ICC profile was loaded or forgotten
    this.#unsubs.push(
      this.#state.subscribe('iccProfiles', () => this.#populateDualSelect())
    );

    // Saved colors -> update trace if we are showing it
    this.#unsubs.push(
      this.#state.subscribe('savedColors', (savedColors) => {
        if (savedColors && savedColors.length >= 2) {
          this.#tracePoints = savedColors;
          this.#updateTrace();
          this.#markDirty();
        } else {
          this.#tracePoints = null;
          if (this.#traceVAO) this.#traceVAO.count = 0;
          this.#markDirty();
        }
      })
    );
  }

  // -----------------------------------------------------------------------
  //  Cleanup
  // -----------------------------------------------------------------------

  destroy() {
    for (const unsub of this.#unsubs) unsub();
    this.#unsubs.length = 0;
    if (this.#rafId) { cancelAnimationFrame(this.#rafId); this.#rafId = 0; }
    if (this.#root && this.#root.parentNode) {
      this.#root.parentNode.removeChild(this.#root);
    }
    // WebGL resources are freed when the canvas is removed from DOM
    this.#gl = null;
  }
}
