/**
 * ui-picker.js  --  Main UI module for the color picker web app
 *
 * ES module. Provides all interactive picker/slider/swatch/gradient UI classes.
 * All color math is delegated to ColorEngine; all state flows through AppState.
 */

import { ColorEngine } from './color-engine.js';
import { AppState } from './state.js';
import { PickerGLRenderer, SliderGLRenderer } from './gl-renderer.js';

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------

/** Linearly interpolate between a and b. */
function lerp(a, b, t) {
  return a + (b - a) * t;
}

/** Clamp v to [lo, hi]. */
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Map a value from [inLo, inHi] to [outLo, outHi]. */
function mapRange(v, inLo, inHi, outLo, outHi) {
  return outLo + ((v - inLo) / (inHi - inLo)) * (outHi - outLo);
}

/** Get mouse/touch position relative to a canvas element. */
function canvasPos(canvas, evt) {
  const rect = canvas.getBoundingClientRect();
  const clientX = evt.touches ? evt.touches[0].clientX : evt.clientX;
  const clientY = evt.touches ? evt.touches[0].clientY : evt.clientY;
  return {
    x: clamp(clientX - rect.left, 0, rect.width),
    y: clamp(clientY - rect.top, 0, rect.height),
  };
}

/** Create a DOM element with optional className and text. */
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------------------
//  1. Picker2D — The 2D gradient picker
// ---------------------------------------------------------------------------

export class Picker2D {
  /** @type {HTMLCanvasElement} */
  #canvas;
  /** @type {HTMLCanvasElement} for WebGL (overlay or same) */
  #glCanvas;
  /** @type {HTMLElement} */
  #crosshair;
  /** @type {AppState} */
  #state;
  /** @type {ColorEngine} */
  #engine;
  /** @type {CanvasRenderingContext2D|null} */
  #ctx = null;
  /** @type {PickerGLRenderer|null} */
  #glRenderer = null;

  // Render cache (CPU fallback only)
  #cachedImageData = null;
  #cacheKey = '';
  #rafId = 0;
  #dragging = false;

  // Overlay for what the shader cannot draw: a rotated slice, or an ICC profile
  #rotOverlay = null;
  #rotCtx = null;

  // Unsubscribe handles
  #unsubs = [];

  constructor(canvas, crosshairEl, state, engine) {
    this.#canvas = canvas;
    this.#crosshair = crosshairEl;
    this.#state = state;
    this.#engine = engine;

    // Try WebGL first for GPU-accelerated rendering
    this.#glRenderer = new PickerGLRenderer();
    if (this.#glRenderer.init(canvas)) {
      // WebGL active — the canvas context is now WebGL, not 2D
      this.#glCanvas = canvas;
      console.log('[Picker2D] Using WebGL renderer');
    } else {
      // Fallback to CPU rendering via 2D context
      this.#glRenderer = null;
      this.#ctx = canvas.getContext('2d');
      console.log('[Picker2D] WebGL unavailable, using CPU fallback');
    }

    // Watch the panel body for size changes (not the canvas — it doesn't resize itself)
    const ro = new ResizeObserver(() => this.#syncCanvasSize());
    // Observe the picker area's parent (the panel body that the layout system controls)
    const pickerArea = document.getElementById('picker-area');
    const panelBody = pickerArea?.parentElement;
    if (panelBody) ro.observe(panelBody);
    // Defer first sync to let the layout settle
    requestAnimationFrame(() => this.#syncCanvasSize());

    // Create rotation overlay canvas (sits on top, shown only when rotated)
    this.#createRotOverlay();

    // Mouse interaction
    this.#canvas.addEventListener('mousedown', (e) => this.#onPointerDown(e));
    this.#canvas.addEventListener('touchstart', (e) => {
      e.preventDefault();
      this.#onPointerDown(e);
    }, { passive: false });

    // Subscribe to state changes
    this.#unsubs.push(
      state.subscribe('picker', () => this.#scheduleRender()),
      state.subscribe('currentColor', () => this.#onColorChange()),
    );

    this.#scheduleRender();
  }

  #syncCanvasSize() {
    const rightCol = document.getElementById('picker-right-col');
    const pickerArea = document.getElementById('picker-area');
    const container = this.#canvas.parentElement;
    if (!rightCol || !container || !pickerArea) return;

    // Measure the real box available for the square directly from the right
    // column. Its size is dictated by the layout (it stretches to the picker
    // area's height and flexes to its width), so this stays correct even when
    // the controls bar wraps to a variable number of rows — no need to
    // hand-compute the controls-bar height.
    const GAP = 4; // #picker-right-col gap
    const xSlider = document.getElementById('picker-x-slider');
    const excluded = document.getElementById('excluded-slider-container');

    // Vertical space reserved inside the column for the sliders below the canvas
    let reservedH = 0;
    if (xSlider) reservedH += xSlider.offsetHeight + GAP;
    if (excluded && excluded.style.display !== 'none') {
      reservedH += excluded.offsetHeight + GAP;
    }

    const availW = rightCol.clientWidth;
    const availH = rightCol.clientHeight - reservedH;

    // Square, clipped so it never grows wider than the pane.
    const size = Math.max(50, Math.min(availW, availH));

    // Size the canvas container. Pin flex-shrink so the flex column can't
    // squash the height independently of the width (which would break the
    // 1:1 aspect ratio and make the picker grow wide but not tall).
    container.style.flexShrink = '0';
    container.style.width = size + 'px';
    container.style.height = size + 'px';

    // Size the Y slider to match canvas height
    const ySlider = document.getElementById('picker-y-slider');
    if (ySlider) ySlider.style.height = size + 'px';

    // Size the X slider and excluded slider to match canvas width
    if (xSlider) xSlider.style.width = size + 'px';


    // Sync canvas internal resolution
    if (this.#canvas.width !== size || this.#canvas.height !== size) {
      this.#canvas.width = size;
      this.#canvas.height = size;
      this.#cacheKey = '';
      this.#scheduleRender();
    }
  }

  // -- Public ---------------------------------------------------------------

  render() {
    this.#renderInternal();
  }

  updateCrosshair() {
    this.#positionCrosshair();
  }

  // -- Private: rendering ---------------------------------------------------

  #scheduleRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderInternal();
    });
  }

  #renderInternal() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const rotated = this.#isRotated();

    if (rotated) {
      // Show overlay, render rotated gradient on it
      if (this.#rotOverlay) {
        this.#showOverlay();
        this.#renderRotatedCPU(picker, space);
      }
      this.#positionCrosshairRotated();
      return;
    }

    // GPU path: single draw call renders the entire gradient
    if (this.#glRenderer?.render(picker, space)) {
      if (this.#rotOverlay) this.#rotOverlay.style.display = 'none';
    } else {
      // CPU fallback. A canvas that has a WebGL context cannot give a 2D one, so
      // a space the shader does not know is drawn on the overlay instead.
      if (!this.#ctx) this.#showOverlay();
      else if (this.#rotOverlay) this.#rotOverlay.style.display = 'none';
      const w = this.#canvas.width;
      const h = this.#canvas.height;
      const cacheKey = `${picker.spaceId}|${picker.xAxis}|${picker.yAxis}|${picker.excluded}|${picker.excludedValue}|${picker.reversed.x}|${picker.reversed.y}|${w}|${h}`;
      if (cacheKey !== this.#cacheKey) {
        this.#cacheKey = cacheKey;
        this.#cachedImageData = this.#buildGradientCPU(picker, space, w, h);
      }
      (this.#ctx ?? this.#rotCtx).putImageData(this.#cachedImageData, 0, 0);
    }

    this.#positionCrosshair();
  }

  /** Show the overlay on top of the main canvas, at the same resolution. */
  #showOverlay() {
    const overlay = this.#rotOverlay;
    overlay.style.display = 'block';
    if (overlay.width !== this.#canvas.width || overlay.height !== this.#canvas.height) {
      overlay.width = this.#canvas.width;
      overlay.height = this.#canvas.height;
    }
  }

  /** CPU fallback: per-pixel color conversion (slow but always works) */
  #buildGradientCPU(picker, space, w, h) {
    const imageData = new ImageData(w, h);
    const data = imageData.data;
    const { xAxis, yAxis, excluded, excludedValue, reversed } = picker;

    const xRange = space.components[xAxis].range;
    const yRange = space.components[yAxis].range;

    for (let py = 0; py < h; py++) {
      const tY = py / (h - 1);
      const yVal = reversed.y
        ? lerp(yRange[0], yRange[1], tY)
        : lerp(yRange[1], yRange[0], tY);

      for (let px = 0; px < w; px++) {
        const tX = px / (w - 1);
        const xVal = reversed.x
          ? lerp(xRange[1], xRange[0], tX)
          : lerp(xRange[0], xRange[1], tX);

        const values = [0, 0, 0];
        values[xAxis] = xVal;
        values[yAxis] = yVal;
        values[excluded] = excludedValue;

        // toSRGB already does gamma-then-clamp (smooth gamut boundary)
        const [r, g, b] = this.#engine.toSRGB(values, picker.spaceId);
        const idx = (py * w + px) * 4;
        data[idx] = r; data[idx+1] = g; data[idx+2] = b; data[idx+3] = 255;
      }
    }
    return imageData;
  }

  // -- Private: crosshair ---------------------------------------------------

  #positionCrosshair() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const color = this.#state.get('currentColor');
    const values = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    const xComp = space.components[picker.xAxis];
    const yComp = space.components[picker.yAxis];

    // Use CSS dimensions for positioning (crosshair is in CSS space)
    const cw = this.#canvas.clientWidth || this.#canvas.width;
    const ch = this.#canvas.clientHeight || this.#canvas.height;

    // Map component value to normalized 0-1 position
    let tX = (values[picker.xAxis] - xComp.range[0]) / (xComp.range[1] - xComp.range[0]);
    if (picker.reversed.x) tX = 1 - tX;

    let tY = (values[picker.yAxis] - yComp.range[0]) / (yComp.range[1] - yComp.range[0]);
    // Default: top = max, bottom = min
    if (!picker.reversed.y) tY = 1 - tY;

    const px = clamp(tX * cw, 0, cw);
    const py = clamp(tY * ch, 0, ch);

    this.#crosshair.style.left = `${px}px`;
    this.#crosshair.style.top = `${py}px`;
  }

  // -- Private: mouse interaction -------------------------------------------

  #onPointerDown(evt) {
    this.#dragging = true;
    const rotated = this.#isRotated();
    const pick = rotated
      ? (e) => this.#pickFromPointerRotated(e)
      : (e) => this.#pickFromPointer(e);
    pick(evt);

    const canvas = this.#canvas;
    const rect = canvas.getBoundingClientRect();
    let dragChip = null;
    let outsideDrag = false;

    const onMove = (e) => {
      if (!this.#dragging) return;
      e.preventDefault();

      const mx = e.clientX, my = e.clientY;
      const inside = mx >= rect.left && mx <= rect.right &&
                     my >= rect.top && my <= rect.bottom;

      if (inside && !outsideDrag) {
        // Inside the canvas: keep picking colors
        pick(e);
      } else {
        // Outside the canvas: switch to drag mode with a floating color chip
        if (!outsideDrag) {
          outsideDrag = true;
          const color = this.#state.get('currentColor');
          const hex = this.#engine.toHex(color.sourceValues, color.sourceSpace);
          dragChip = document.createElement('div');
          dragChip.style.cssText =
            `position:fixed;width:24px;height:24px;background:${hex};` +
            `border:2px solid #fff;border-radius:4px;pointer-events:none;z-index:10000;`;
          dragChip.dataset.colorHex = hex;
          document.body.appendChild(dragChip);
        }
        if (dragChip) {
          dragChip.style.left = (mx - 12) + 'px';
          dragChip.style.top = (my - 12) + 'px';
        }
        // Highlight any drop target under the cursor
        const target = document.elementFromPoint(mx, my);
        document.querySelectorAll('.drop-highlight').forEach(el =>
          el.classList.remove('drop-highlight'));
        if (target?.closest?.('.gradient-swatch, #current-swatch, #saved-colors-strip')) {
          target.closest('.gradient-swatch, #current-swatch, #saved-colors-strip')
            .classList.add('drop-highlight');
        }
      }
    };

    const onUp = (e) => {
      this.#dragging = false;
      document.querySelectorAll('.drop-highlight').forEach(el =>
        el.classList.remove('drop-highlight'));

      if (outsideDrag && dragChip) {
        // Find drop target and deliver the color
        const target = document.elementFromPoint(e.clientX, e.clientY);
        const hex = dragChip.dataset.colorHex;
        dragChip.remove();

        if (target && hex) {
          // Simulate a drop by dispatching a synthetic drop event with the hex
          const dropTarget = target.closest?.(
            '.gradient-swatch, #current-swatch, #saved-colors-strip, #palette-canvas'
          );
          if (dropTarget) {
            const dt = new DataTransfer();
            dt.setData('text/plain', hex);
            dropTarget.dispatchEvent(new DragEvent('drop', {
              bubbles: true, dataTransfer: dt, clientX: e.clientX, clientY: e.clientY,
            }));
          }
        }
      }

      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    document.addEventListener('touchmove', onMove, { passive: false });
    document.addEventListener('touchend', onUp);
  }

  #pickFromPointer(evt) {
    const { x, y } = canvasPos(this.#canvas, evt);
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    // Use CSS dimensions since canvasPos returns CSS-space coordinates
    const rect = this.#canvas.getBoundingClientRect();
    const w = rect.width || this.#canvas.width;
    const h = rect.height || this.#canvas.height;

    const tX = x / w;
    const tY = y / h;

    const xComp = space.components[picker.xAxis];
    const yComp = space.components[picker.yAxis];

    const xVal = picker.reversed.x
      ? lerp(xComp.range[1], xComp.range[0], tX)
      : lerp(xComp.range[0], xComp.range[1], tX);

    const yVal = picker.reversed.y
      ? lerp(yComp.range[0], yComp.range[1], tY)
      : lerp(yComp.range[1], yComp.range[0], tY);

    const values = [0, 0, 0];
    values[picker.xAxis] = xVal;
    values[picker.yAxis] = yVal;
    values[picker.excluded] = picker.excludedValue;

    const xyz = this.#engine.convert(values, picker.spaceId, 'xyz');

    this.#state.set('currentColor', {
      xyz,
      sourceSpace: picker.spaceId,
      sourceValues: values,
    });
  }

  #onColorChange() {
    // When rotated, the plane is always centered on the current color,
    // so just re-render. No excluded-value sync needed.
    if (this.#isRotated()) {
      this.#scheduleRender();
      return;
    }

    // When the color changes from an external source (hex input, eyedropper,
    // collection click, etc.), sync the excluded value so the 2D picker
    // shows a slice that contains the current color.
    // When the change came from the 2D picker itself or from ColorSliders
    // (which handles picker reconfiguration), the excluded value already
    // matches, so the tolerance check avoids a feedback loop.
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (space) {
      const color = this.#state.get('currentColor');
      const values = color.sourceSpace === picker.spaceId
        ? color.sourceValues
        : this.#engine.convert(color.xyz, 'xyz', picker.spaceId);
      const newExcluded = values[picker.excluded];
      // Relative to the axis: component ranges run from 0.4 wide to 360 wide.
      const { id, range: [lo, hi] } = space.components[picker.excluded];
      const moved = Math.abs(newExcluded - picker.excludedValue) > (hi - lo) * 1e-4;
      // Every slice at a fixed hue contains all the grays, so a gray keeps the slice.
      const inEverySlice = id === 'h' && this.#engine.isAchromatic(color.xyz);
      if (moved && !inEverySlice) {
        this.#state.set('picker.excludedValue', newExcluded);
        return; // picker subscription will re-render and reposition crosshair
      }
    }
    this.#positionCrosshair();
  }

  // -- Rotation overlay -------------------------------------------------------

  #isRotated() {
    const picker = this.#state.get('picker');
    return Math.abs(picker.rotAngle1 || 0) > 0.5 || Math.abs(picker.rotAngle2 || 0) > 0.5;
  }

  #createRotOverlay() {
    const container = this.#canvas.parentElement;
    if (!container) return;
    const overlay = document.createElement('canvas');
    overlay.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;display:none;z-index:1;';
    container.appendChild(overlay);
    this.#rotOverlay = overlay;
    this.#rotCtx = overlay.getContext('2d');

    // Sync size
    const syncSize = () => {
      const w = this.#canvas.width;
      const h = this.#canvas.height;
      if (overlay.width !== w || overlay.height !== h) {
        overlay.width = w;
        overlay.height = h;
      }
    };
    const ro = new ResizeObserver(syncSize);
    ro.observe(this.#canvas);
    syncSize();

    // Mouse interaction on overlay
    overlay.addEventListener('mousedown', (e) => this.#onPointerDown(e));
    overlay.addEventListener('touchstart', (e) => {
      e.preventDefault();
      this.#onPointerDown(e);
    }, { passive: false });
  }

  #computeRotatedAxes(picker, space) {
    const a1 = (picker.rotAngle1 || 0) * Math.PI / 180;
    const a2 = (picker.rotAngle2 || 0) * Math.PI / 180;
    const comps = space.components;
    const xHalf = (comps[picker.xAxis].range[1] - comps[picker.xAxis].range[0]) / 2;
    const yHalf = (comps[picker.yAxis].range[1] - comps[picker.yAxis].range[0]) / 2;
    const eHalf = (comps[picker.excluded].range[1] - comps[picker.excluded].range[0]) / 2;

    const c1 = Math.cos(a1), s1 = Math.sin(a1);
    const c2 = Math.cos(a2), s2 = Math.sin(a2);

    // axisX/axisY are 3-vectors in (xAxis, yAxis, excluded) local space,
    // scaled by component half-ranges so t in [-1,+1] spans the full range.
    // Rotation 1 tilts X toward excluded; Rotation 2 tilts Y toward excluded.
    const axisX = [c1 * xHalf, 0, s1 * eHalf];
    const axisY = [0, c2 * yHalf, s2 * eHalf];

    return { axisX, axisY };
  }

  #renderRotatedCPU(picker, space) {
    const overlay = this.#rotOverlay;
    if (!overlay) return;

    // Render at reduced resolution for performance, then scale up
    const RES = 128;
    const { axisX, axisY } = this.#computeRotatedAxes(picker, space);

    const color = this.#state.get('currentColor');
    const center = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    const imageData = this.#rotCtx.createImageData(RES, RES);
    const data = imageData.data;

    for (let py = 0; py < RES; py++) {
      const tY = (py / (RES - 1)) * 2 - 1;
      const yFlip = picker.reversed.y ? tY : -tY; // top=max by default
      for (let px = 0; px < RES; px++) {
        const tX = (px / (RES - 1)) * 2 - 1;
        const xFlip = picker.reversed.x ? -tX : tX;

        const values = [0, 0, 0];
        values[picker.xAxis]   = center[picker.xAxis]   + xFlip * axisX[0] + yFlip * axisY[0];
        values[picker.yAxis]   = center[picker.yAxis]   + xFlip * axisX[1] + yFlip * axisY[1];
        values[picker.excluded] = center[picker.excluded] + xFlip * axisX[2] + yFlip * axisY[2];

        const [r, g, b] = this.#engine.toSRGB(values, picker.spaceId);
        const idx = (py * RES + px) * 4;
        data[idx] = r; data[idx+1] = g; data[idx+2] = b; data[idx+3] = 255;
      }
    }

    // Draw at low res, then stretch to full canvas with smoothing
    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = RES; tmpCanvas.height = RES;
    const tmpCtx = tmpCanvas.getContext('2d');
    tmpCtx.putImageData(imageData, 0, 0);

    const w = overlay.width, h = overlay.height;
    this.#rotCtx.imageSmoothingEnabled = true;
    this.#rotCtx.drawImage(tmpCanvas, 0, 0, w, h);
  }

  #positionCrosshairRotated() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const { axisX, axisY } = this.#computeRotatedAxes(picker, space);
    const color = this.#state.get('currentColor');
    const center = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);
    const values = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    // delta from center in each local axis
    const dx = values[picker.xAxis] - center[picker.xAxis];
    const dy = values[picker.yAxis] - center[picker.yAxis];

    // For the center point itself, delta is 0 => crosshair at canvas center
    const cw = this.#canvas.clientWidth || this.#canvas.width;
    const ch = this.#canvas.clientHeight || this.#canvas.height;

    // Project: solve for tX, tY from the axis vectors (least-squares 2-component)
    const lenXsq = axisX[0]*axisX[0] + axisX[1]*axisX[1];
    const lenYsq = axisY[0]*axisY[0] + axisY[1]*axisY[1];
    let tX = lenXsq > 1e-10 ? (dx * axisX[0] + dy * axisX[1]) / lenXsq : 0;
    let tY = lenYsq > 1e-10 ? (dx * axisY[0] + dy * axisY[1]) / lenYsq : 0;

    if (picker.reversed.x) tX = -tX;
    if (!picker.reversed.y) tY = -tY;

    const px = clamp((tX + 1) / 2 * cw, 0, cw);
    const py = clamp((tY + 1) / 2 * ch, 0, ch);

    this.#crosshair.style.left = `${px}px`;
    this.#crosshair.style.top = `${py}px`;
  }

  #pickFromPointerRotated(evt) {
    const target = this.#rotOverlay || this.#canvas;
    const { x, y } = canvasPos(target, evt);
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const rect = target.getBoundingClientRect();
    const w = rect.width || target.width;
    const h = rect.height || target.height;

    let tX = (x / w) * 2 - 1;
    let tY = (y / h) * 2 - 1;
    if (picker.reversed.x) tX = -tX;
    if (!picker.reversed.y) tY = -tY;

    const { axisX, axisY } = this.#computeRotatedAxes(picker, space);
    const color = this.#state.get('currentColor');
    const center = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    const values = [0, 0, 0];
    values[picker.xAxis]   = center[picker.xAxis]   + tX * axisX[0] + tY * axisY[0];
    values[picker.yAxis]   = center[picker.yAxis]   + tX * axisX[1] + tY * axisY[1];
    values[picker.excluded] = center[picker.excluded] + tX * axisX[2] + tY * axisY[2];

    const xyz = this.#engine.convert(values, picker.spaceId, 'xyz');
    this.#state.set('currentColor', {
      xyz,
      sourceSpace: picker.spaceId,
      sourceValues: values,
    });
  }
}

// ---------------------------------------------------------------------------
//  2. AxisSliders — X and Y axis gradient sliders along the picker edges
// ---------------------------------------------------------------------------

export class AxisSliders {
  #xCanvas;
  #yCanvas;
  #state;
  #engine;
  #xCtx;
  #yCtx;
  #rafId = 0;
  #unsubs = [];

  constructor(xSliderCanvas, ySliderCanvas, state, engine) {
    this.#xCanvas = xSliderCanvas;
    this.#yCanvas = ySliderCanvas;
    this.#state = state;
    this.#engine = engine;
    this.#xCtx = xSliderCanvas.getContext('2d');
    this.#yCtx = ySliderCanvas.getContext('2d');

    // Sync canvas resolution with CSS display size
    const ro = new ResizeObserver(() => this.#syncSizes());
    ro.observe(this.#xCanvas);
    ro.observe(this.#yCanvas);
    this.#syncSizes();

    this.#unsubs.push(
      state.subscribe('picker', () => this.#scheduleRender()),
      state.subscribe('currentColor', () => this.#scheduleRender()),
    );

    this.#scheduleRender();
  }

  #syncSizes() {
    let dirty = false;
    const xw = this.#xCanvas.clientWidth || 400;
    const xh = this.#xCanvas.clientHeight || 24;
    if (this.#xCanvas.width !== xw || this.#xCanvas.height !== xh) {
      this.#xCanvas.width = xw;
      this.#xCanvas.height = xh;
      dirty = true;
    }
    const yw = this.#yCanvas.clientWidth || 24;
    const yh = this.#yCanvas.clientHeight || 300;
    if (this.#yCanvas.width !== yw || this.#yCanvas.height !== yh) {
      this.#yCanvas.width = yw;
      this.#yCanvas.height = yh;
      dirty = true;
    }
    if (dirty) this.#scheduleRender();
  }

  render() {
    this.#renderInternal();
  }

  #scheduleRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderInternal();
    });
  }

  #renderInternal() {
    this.#renderXSlider();
    this.#renderYSlider();
  }

  #renderXSlider() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const color = this.#state.get('currentColor');
    const currentValues = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    const w = this.#xCanvas.width;
    const h = this.#xCanvas.height;
    const imageData = this.#xCtx.createImageData(w, h);
    const data = imageData.data;

    const xComp = space.components[picker.xAxis];

    for (let px = 0; px < w; px++) {
      const tX = px / (w - 1);
      const xVal = picker.reversed.x
        ? lerp(xComp.range[1], xComp.range[0], tX)
        : lerp(xComp.range[0], xComp.range[1], tX);

      const values = [...currentValues];
      values[picker.xAxis] = xVal;

      const [r, g, b] = this.#engine.toSRGB(values, picker.spaceId);
      const gamut = this.#engine.classifyColor(values, picker.spaceId);
      let cr = r, cg = g, cb = b;
      if (gamut.imaginary) { cr = Math.round(r*0.3)+40; cg = Math.round(g*0.3); cb = Math.round(b*0.3); }
      else if (!gamut.displayable) { cr = Math.round(r*0.85); cg = Math.round(g*0.85); cb = Math.round(b*0.85); }
      // Write the same color to every row in this column
      for (let py = 0; py < h; py++) {
        const idx = (py * w + px) * 4;
        data[idx] = cr; data[idx+1] = cg; data[idx+2] = cb; data[idx+3] = 255;
      }
    }
    this.#xCtx.putImageData(imageData, 0, 0);
  }

  #renderYSlider() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const color = this.#state.get('currentColor');
    const currentValues = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);

    const w = this.#yCanvas.width;
    const h = this.#yCanvas.height;
    const imageData = this.#yCtx.createImageData(w, h);
    const data = imageData.data;

    const yComp = space.components[picker.yAxis];

    for (let py = 0; py < h; py++) {
      const tY = py / (h - 1);
      const yVal = picker.reversed.y
        ? lerp(yComp.range[0], yComp.range[1], tY)
        : lerp(yComp.range[1], yComp.range[0], tY);

      const values = [...currentValues];
      values[picker.yAxis] = yVal;

      const [r, g, b] = this.#engine.toSRGB(values, picker.spaceId);
      const gamut = this.#engine.classifyColor(values, picker.spaceId);
      let cr = r, cg = g, cb = b;
      if (gamut.imaginary) { cr = Math.round(r*0.3)+40; cg = Math.round(g*0.3); cb = Math.round(b*0.3); }
      else if (!gamut.displayable) { cr = Math.round(r*0.85); cg = Math.round(g*0.85); cb = Math.round(b*0.85); }
      // Write the same color to every column in this row
      const rowStart = py * w * 4;
      for (let px = 0; px < w; px++) {
        const idx = rowStart + px * 4;
        data[idx] = cr; data[idx+1] = cg; data[idx+2] = cb; data[idx+3] = 255;
      }
    }
    this.#yCtx.putImageData(imageData, 0, 0);
  }
}

// ---------------------------------------------------------------------------
//  3. ColorSliders — Per-component sliders for active color spaces
// ---------------------------------------------------------------------------

export class ColorSliders {
  #container;
  #state;
  #engine;
  #onColorChange;
  #groups = new Map(); // spaceId -> { el, canvases[], inputs[], unsubs[] }
  #unsubs = [];
  #rafId = 0;
  #suppressUpdate = false;
  /** @type {SliderGLRenderer|null} */
  #sliderGL = null;

  constructor(containerEl, state, engine, onColorChange) {
    this.#container = containerEl;
    this.#state = state;
    this.#engine = engine;
    this.#onColorChange = onColorChange || (() => {});

    // Try GPU-accelerated slider rendering
    try {
      this.#sliderGL = new SliderGLRenderer();
      if (!this.#sliderGL.init()) this.#sliderGL = null;
    } catch { this.#sliderGL = null; }

    const forceGradientRender = () => {
      // Cancel any pending RAF so we don't render stale state
      if (this.#rafId) { cancelAnimationFrame(this.#rafId); this.#rafId = 0; }
      this.#scheduleGradientRender();
    };

    // Synchronous render — no RAF, no scheduling, just render immediately.
    const immediateGradientRender = () => {
      if (this.#rafId) { cancelAnimationFrame(this.#rafId); this.#rafId = 0; }
      console.log('[Sliders] rotation-changed event → rendering gradients');
      this.#renderAllGradients();
    };

    this.#unsubs.push(
      state.subscribe('currentColor', () => {
        if (!this.#suppressUpdate) this.#updateFromColor();
      }),
      state.subscribe('activeSpaces', () => this.render()),
      state.subscribe('picker', forceGradientRender),
      state.subscribe('picker.rotAngle1', forceGradientRender),
      state.subscribe('picker.rotAngle2', forceGradientRender),
      state.subscribe('picker.excludedValue', forceGradientRender),
    );

    // Direct DOM event from 3D Shift+drag and rotation sliders — renders
    // synchronously, bypassing both the state subscription system and RAF
    document.addEventListener('picker-rotation-changed', immediateGradientRender);

    this.render();
  }

  render() {
    const activeSpaces = this.#state.get('activeSpaces') || [];

    // Remove groups that are no longer active
    for (const [sid] of this.#groups) {
      if (!activeSpaces.includes(sid)) {
        this.#removeGroupDOM(sid);
      }
    }

    // Add/reorder groups
    for (const sid of activeSpaces) {
      if (!this.#groups.has(sid)) {
        this.#createGroup(sid);
      }
    }

    // Reorder DOM to match activeSpaces order
    for (const sid of activeSpaces) {
      const group = this.#groups.get(sid);
      if (group) this.#container.appendChild(group.el);
    }

    this.#updateFromColor();
    this.#scheduleGradientRender();
  }

  addSpace(spaceId) {
    const activeSpaces = this.#state.get('activeSpaces') || [];
    if (activeSpaces.includes(spaceId)) return;
    this.#state.set('activeSpaces', [...activeSpaces, spaceId]);
  }

  removeSpace(spaceId) {
    const activeSpaces = this.#state.get('activeSpaces') || [];
    this.#state.set('activeSpaces', activeSpaces.filter(s => s !== spaceId));
  }

  // -- Private: group creation ----------------------------------------------

  #createGroup(spaceId) {
    const space = this.#engine.spaces.get(spaceId);
    if (!space) return;

    const groupEl = el('div', 'slider-group');
    groupEl.dataset.spaceId = spaceId;

    // Header
    const header = el('div', 'slider-group-header');
    const title = el('span', 'slider-group-title', space.name);
    const removeBtn = el('button', 'remove-btn', '\u00D7');
    removeBtn.title = `Remove ${space.name}`;
    removeBtn.addEventListener('click', () => this.removeSpace(spaceId));
    header.appendChild(title);
    header.appendChild(removeBtn);
    groupEl.appendChild(header);

    const canvases = [];
    const inputs = [];
    const labels = [];

    for (let ci = 0; ci < space.components.length; ci++) {
      const comp = space.components[ci];
      const row = el('div', 'slider-row');

      // Label
      const label = el('span', 'slider-label', comp.name);
      labels.push(label);
      row.appendChild(label);

      // Gradient canvas
      const cvs = document.createElement('canvas');
      cvs.className = 'slider-canvas';
      cvs.width = 200;
      cvs.height = 20;

      const thumbOverlay = el('div', 'slider-thumb-overlay');
      const thumb = el('div', 'slider-thumb');
      thumbOverlay.appendChild(thumb);

      const canvasWrap = el('div', 'slider-canvas-wrap');
      canvasWrap.appendChild(cvs);
      canvasWrap.appendChild(thumbOverlay);

      // Drag interaction on canvas
      this.#attachSliderDrag(canvasWrap, cvs, spaceId, ci, comp);

      row.appendChild(canvasWrap);

      // Number input
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'num-input slider-num-input';
      input.min = comp.range[0];
      input.max = comp.range[1];
      input.step = comp.step;
      input.addEventListener('change', () => {
        this.#onInputChange(spaceId, ci, parseFloat(input.value));
      });
      row.appendChild(input);

      groupEl.appendChild(row);

      // Quick value buttons — on a separate row to avoid squeezing the canvas
      const quickVals = this.#getQuickValues(comp);
      if (quickVals.length > 0) {
        const quickDiv = el('div', 'slider-quick-btns');
        for (const qv of quickVals) {
          const qBtn = el('button', 'slider-quick-btn', String(qv));
          qBtn.addEventListener('click', () => {
            this.#onInputChange(spaceId, ci, qv);
          });
          quickDiv.appendChild(qBtn);
        }
        groupEl.appendChild(quickDiv);
      }
      canvases.push({ canvas: cvs, thumb, ctx: cvs.getContext('2d') });
      inputs.push(input);
    }

    this.#container.appendChild(groupEl);
    this.#groups.set(spaceId, { el: groupEl, canvases, inputs, labels });
  }

  #removeGroupDOM(spaceId) {
    const group = this.#groups.get(spaceId);
    if (!group) return;
    group.el.remove();
    this.#groups.delete(spaceId);
  }

  #getQuickValues(comp) {
    const [min, max] = comp.range;
    const name = comp.name.toLowerCase();

    if (name.includes('hue') || comp.id === 'h') {
      return [0, 60, 120, 180, 240, 300];
    }
    if (max === 255 && min === 0) {
      return [0, 128, 255];
    }
    if (max === 100 && min === 0) {
      return [0, 50, 100];
    }
    if (max === 360 && min === 0) {
      return [0, 90, 180, 270];
    }
    // Generic: min, mid, max
    const mid = (min + max) / 2;
    return [min, parseFloat(mid.toFixed(3)), max];
  }

  // -- Private: slider drag -------------------------------------------------

  #attachSliderDrag(wrap, canvas, spaceId, componentIndex, comp) {
    const startDrag = (evt) => {
      evt.preventDefault();
      const pick = (e) => {
        const { x } = canvasPos(canvas, e);
        const rect = canvas.getBoundingClientRect();
        const t = x / (rect.width || canvas.width);
        const val = lerp(comp.range[0], comp.range[1], t);
        this.#onInputChange(spaceId, componentIndex, val);
      };
      pick(evt);

      const onMove = (e) => { e.preventDefault(); pick(e); };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onUp);
    };

    wrap.addEventListener('mousedown', startDrag);
    wrap.addEventListener('touchstart', (e) => { e.preventDefault(); startDrag(e); }, { passive: false });
  }

  // -- Private: value change handler ----------------------------------------

  #onInputChange(spaceId, componentIndex, rawValue) {
    const space = this.#engine.spaces.get(spaceId);
    if (!space) return;

    const comp = space.components[componentIndex];
    const value = clamp(rawValue, comp.range[0], comp.range[1]);

    // Get current color in this space
    const color = this.#state.get('currentColor');
    let values;
    if (color.sourceSpace === spaceId) {
      values = [...color.sourceValues];
    } else {
      values = this.#engine.convert(color.xyz, 'xyz', spaceId);
    }
    values[componentIndex] = value;

    const xyz = this.#engine.convert(values, spaceId, 'xyz');

    // Reconfigure the 2D picker: the dragged component becomes the
    // excluded (depth) dimension, the other two become X and Y axes.
    // BUT: skip reconfiguration when rotation is active (preserves the rotated plane)
    const picker = this.#state.get('picker');
    const isRotated = Math.abs(picker.rotAngle1 || 0) > 0.5 || Math.abs(picker.rotAngle2 || 0) > 0.5;
    const needsReconfig = !isRotated && (picker.spaceId !== spaceId || picker.excluded !== componentIndex);
    const otherAxes = [0, 1, 2].filter(i => i !== componentIndex);

    this.#suppressUpdate = true;
    this.#state.batch({
      'currentColor.xyz': xyz,
      'currentColor.sourceSpace': spaceId,
      'currentColor.sourceValues': values,
      'picker.excludedValue': value,
      ...(needsReconfig ? {
        'picker.spaceId': spaceId,
        'picker.excluded': componentIndex,
        'picker.xAxis': otherAxes[0],
        'picker.yAxis': otherAxes[1],
        'picker.reversed': { x: false, y: false },
      } : {}),
    });
    this.#suppressUpdate = false;

    // Update UI immediately for the changed group
    this.#updateInputsForSpace(spaceId, values);
    this.#scheduleGradientRender();
  }

  // -- Private: update from external color change ---------------------------

  #updateFromColor() {
    const color = this.#state.get('currentColor');

    for (const [spaceId, group] of this.#groups) {
      try {
        let values;
        if (color.sourceSpace === spaceId) {
          values = [...color.sourceValues];
        } else {
          values = this.#engine.convert(color.xyz, 'xyz', spaceId);
        }
        this.#updateInputsForSpace(spaceId, values);
      } catch { /* skip spaces that can't represent this color */ }
    }

    this.#scheduleGradientRender();
  }

  #updateInputsForSpace(spaceId, values) {
    const group = this.#groups.get(spaceId);
    if (!group) return;
    const space = this.#engine.spaces.get(spaceId);
    if (!space) return;

    for (let ci = 0; ci < space.components.length; ci++) {
      const comp = space.components[ci];
      const val = values[ci] ?? comp.defaultValue ?? 0;
      if (typeof val !== 'number' || isNaN(val)) continue;

      // Update number input
      const step = comp.step;
      const decimals = step < 1 ? Math.max(1, -Math.floor(Math.log10(step))) : 0;
      group.inputs[ci].value = val.toFixed(decimals);

      // Update thumb position (use CSS width for positioning)
      const t = (val - comp.range[0]) / (comp.range[1] - comp.range[0]);
      const cssW = group.canvases[ci].canvas.clientWidth || group.canvases[ci].canvas.width;
      const px = clamp(t * cssW, 0, cssW);
      group.canvases[ci].thumb.style.left = `${px}px`;
    }
  }

  // -- Private: gradient rendering ------------------------------------------

  #scheduleGradientRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderAllGradients();
    });
  }

  #renderAllGradients() {
    const color = this.#state.get('currentColor');

    for (const [spaceId, group] of this.#groups) {
      try {
        const space = this.#engine.spaces.get(spaceId);
        if (!space) continue;

        let values;
        if (color.sourceSpace === spaceId) {
          values = [...color.sourceValues];
        } else {
          values = this.#engine.convert(color.xyz, 'xyz', spaceId);
        }

        // Check if this space has rotation active
        const picker = this.#state.get('picker');
        const isRotatedSpace = spaceId === picker.spaceId &&
          (Math.abs(picker.rotAngle1 || 0) > 0.5 || Math.abs(picker.rotAngle2 || 0) > 0.5);

        if (spaceId === picker.spaceId) {
          console.log(`[Sliders] space=${spaceId} rot1=${picker.rotAngle1} rot2=${picker.rotAngle2} isRotated=${isRotatedSpace}`);
        }

        for (let ci = 0; ci < space.components.length; ci++) {
          // Update label with ★ indicator when rotation is active
          const labelEl = group.labels?.[ci];
          if (labelEl) {
            const baseName = space.components[ci].name;
            labelEl.textContent = isRotatedSpace ? baseName + ' ★' : baseName;
          }

          this.#renderSliderGradient(group.canvases[ci], space, ci, values, isRotatedSpace ? picker : null);
        }
      } catch (err) {
        // One space failing shouldn't prevent others from rendering
        console.warn(`[Sliders] Failed to render ${spaceId}:`, err);
      }
    }
  }

  #renderSliderGradient(canvasInfo, space, componentIndex, currentValues, rotPicker = null) {
    const { canvas, ctx } = canvasInfo;
    // Sync canvas internal resolution with its CSS display size
    const cw = canvas.clientWidth || 200;
    const ch = canvas.clientHeight || 20;
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    const comp = space.components[componentIndex];
    const [min, max] = comp.range;

    // GPU path — but NOT when rotation is active (rotation math isn't in GLSL,
    // so rotated gradients must use the CPU path below)
    if (!rotPicker && this.#sliderGL?.isReady) {
      try {
        const ok = this.#sliderGL.renderSliderWithRange(
          ctx, space.id, componentIndex, currentValues,
          min, max, canvas.width, canvas.height
        );
        if (ok) return;
      } catch {
        // GPU failed — fall through to CPU
      }
    }

    // CPU fallback
    const w = canvas.width;
    const h = canvas.height;
    if (w < 1 || h < 1) return;
    const row = new Uint8ClampedArray(w * 4);

    // Precompute rotation axes if rotated
    let rotAxes = null;
    if (rotPicker) {
      const a1 = (rotPicker.rotAngle1 || 0) * Math.PI / 180;
      const a2 = (rotPicker.rotAngle2 || 0) * Math.PI / 180;
      const comps = space.components;
      const xH = (comps[rotPicker.xAxis].range[1] - comps[rotPicker.xAxis].range[0]) / 2;
      const yH = (comps[rotPicker.yAxis].range[1] - comps[rotPicker.yAxis].range[0]) / 2;
      const eH = (comps[rotPicker.excluded].range[1] - comps[rotPicker.excluded].range[0]) / 2;
      // Rotated axis vectors in (xAxis, yAxis, excluded) local space
      const rAxX = [Math.cos(a1) * xH, 0, Math.sin(a1) * eH];
      const rAxY = [0, Math.cos(a2) * yH, Math.sin(a2) * eH];
      if (componentIndex === rotPicker.xAxis) {
        rotAxes = rAxX;
      } else if (componentIndex === rotPicker.yAxis) {
        rotAxes = rAxY;
      } else {
        // Excluded axis: sweep along the normal to the rotated plane
        // normal = cross(rAxX, rAxY) in (xAxis, yAxis, excluded) space
        const nx = rAxX[1] * rAxY[2] - rAxX[2] * rAxY[1];
        const ny = rAxX[2] * rAxY[0] - rAxX[0] * rAxY[2];
        const nz = rAxX[0] * rAxY[1] - rAxX[1] * rAxY[0];
        // Normalize to half-range magnitude so the gradient spans a meaningful range
        const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (len > 1e-6) {
          rotAxes = [nx / len * eH, ny / len * eH, nz / len * eH];
        }
      }
    }

    for (let px = 0; px < w; px++) {
      const t = w > 1 ? px / (w - 1) : 0;
      const val = lerp(min, max, t);
      let values;

      if (rotAxes) {
        // Move along the rotated axis from a stable center.
        // Reset THIS component to its range midpoint so the gradient doesn't
        // shift when you drag this slider (matches non-rotated behavior where
        // the dragged slider's own gradient is independent of its value).
        const tNorm = t * 2 - 1; // -1 to 1
        values = [...currentValues];
        const midVal = (comp.range[0] + comp.range[1]) / 2;
        values[componentIndex] = midVal;
        values[rotPicker.xAxis]    += tNorm * rotAxes[0];
        values[rotPicker.yAxis]    += tNorm * rotAxes[1];
        values[rotPicker.excluded] += tNorm * rotAxes[2];
      } else {
        values = [...currentValues];
        values[componentIndex] = val;
      }

      let r = 0, g = 0, b = 0;
      try {
        [r, g, b] = this.#engine.toSRGB(values, space.id);
      } catch (e) {
        r = 255; g = 0; b = 255;
      }
      if (isNaN(r) || isNaN(g) || isNaN(b)) { r = 255; g = 0; b = 255; }
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(px, 0, 1, h);
    }
  }
}

// ---------------------------------------------------------------------------
//  4. ColorSwatch — Current color display
// ---------------------------------------------------------------------------

export class ColorSwatch {
  #actualEl;
  #intendedEl;
  #state;
  #engine;
  #unsubs = [];

  constructor(actualEl, intendedEl, state, engine) {
    this.#actualEl = actualEl;
    this.#intendedEl = intendedEl;
    this.#state = state;
    this.#engine = engine;

    this.#unsubs.push(
      state.subscribe('currentColor', () => this.render()),
    );

    this.render();
  }

  render() {
    const color = this.#state.get('currentColor');
    const srgb = this.#engine.toSRGB(color.xyz, 'xyz');
    const hex = this.#engine.toHex(color.xyz, 'xyz');

    // The sRGB-clamped version (what the monitor actually displays)
    this.#actualEl.style.backgroundColor = hex;

    // Check if the color is exactly displayable
    const gamut = this.#engine.classifyColor(color.xyz, 'xyz');

    if (gamut.displayable) {
      // Both halves show the same color
      this.#intendedEl.style.backgroundColor = hex;
      this.#intendedEl.title = 'Color is exactly displayable';
      this.#intendedEl.classList.remove('out-of-gamut');
    } else {
      // Intended half shows the clamped approximation with a visual hint
      this.#intendedEl.style.backgroundColor = hex;
      this.#intendedEl.title = 'Color is outside sRGB gamut — shown as nearest displayable';
      this.#intendedEl.classList.add('out-of-gamut');
    }
  }
}

// ---------------------------------------------------------------------------
//  5. HexDisplay — Hex value input and copy/paste
// ---------------------------------------------------------------------------

export class HexDisplay {
  #hexInput;
  #copyBtn;
  #pasteBtn;
  #state;
  #engine;
  #unsubs = [];
  #suppressUpdate = false;

  constructor(hexInput, copyBtn, pasteBtn, state, engine) {
    this.#hexInput = hexInput;
    this.#copyBtn = copyBtn;
    this.#pasteBtn = pasteBtn;
    this.#state = state;
    this.#engine = engine;

    // Hex input change
    this.#hexInput.addEventListener('change', () => this.#onHexInput());
    this.#hexInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.#onHexInput();
    });

    // Copy button
    this.#copyBtn.addEventListener('click', () => this.#copyHex());

    // Paste button
    this.#pasteBtn.addEventListener('click', () => this.#pasteHex());

    // Subscribe to state
    this.#unsubs.push(
      state.subscribe('currentColor', () => {
        if (!this.#suppressUpdate) this.#updateDisplay();
      }),
    );

    this.#updateDisplay();
  }

  #updateDisplay() {
    const color = this.#state.get('currentColor');
    const hex = this.#engine.toHex(color.xyz, 'xyz');
    this.#hexInput.value = hex.toUpperCase();
  }

  #onHexInput() {
    const raw = this.#hexInput.value.trim();
    if (!this.#isValidHex(raw)) {
      // Revert to current color
      this.#updateDisplay();
      return;
    }

    try {
      const parsed = this.#engine.fromHex(raw);
      const xyz = this.#engine.convert(parsed.values, 'srgb', 'xyz');

      this.#suppressUpdate = true;
      this.#state.set('currentColor', {
        xyz,
        sourceSpace: 'srgb',
        sourceValues: parsed.values,
      });
      this.#suppressUpdate = false;

      // Update display to canonical form
      this.#updateDisplay();
    } catch {
      this.#updateDisplay();
    }
  }

  #isValidHex(str) {
    const h = str.replace(/^#/, '');
    return /^[0-9A-Fa-f]{3}$/.test(h) || /^[0-9A-Fa-f]{6}$/.test(h);
  }

  async #copyHex() {
    const color = this.#state.get('currentColor');
    const hex = this.#engine.toHex(color.xyz, 'xyz').toUpperCase();
    try {
      await navigator.clipboard.writeText(hex);
    } catch {
      // Fallback: select the input text
      this.#hexInput.select();
      document.execCommand('copy');
    }
  }

  async #pasteHex() {
    try {
      const text = await navigator.clipboard.readText();
      const trimmed = text.trim();
      if (this.#isValidHex(trimmed)) {
        this.#hexInput.value = trimmed;
        this.#onHexInput();
      }
    } catch {
      // Clipboard access denied — ignore
    }
  }
}

// ---------------------------------------------------------------------------
//  6. ExcludedSlider — Slider for the excluded/fixed dimension
// ---------------------------------------------------------------------------

export class ExcludedSlider {
  #canvas;
  #labelEl;
  #valueInput;
  #state;
  #engine;
  #ctx;
  #rafId = 0;
  #unsubs = [];

  constructor(canvas, labelEl, valueInput, state, engine) {
    this.#canvas = canvas;
    this.#labelEl = labelEl;
    this.#valueInput = valueInput;
    this.#state = state;
    this.#engine = engine;
    this.#ctx = canvas.getContext('2d');

    // Sync canvas internal resolution with CSS
    const ro = new ResizeObserver(() => this.#syncSize());
    ro.observe(this.#canvas);
    this.#syncSize();

    // Drag interaction on canvas
    this.#attachDrag();

    // Number input
    this.#valueInput.addEventListener('change', () => {
      const picker = this.#state.get('picker');
      const space = this.#engine.spaces.get(picker.spaceId);
      if (!space) return;
      const comp = space.components[picker.excluded];
      const val = clamp(parseFloat(this.#valueInput.value) || 0, comp.range[0], comp.range[1]);
      this.#state.set('picker.excludedValue', val);
    });

    this.#unsubs.push(
      state.subscribe('picker', () => this.#scheduleRender()),
      state.subscribe('currentColor', () => this.#scheduleRender()),
    );

    this.#scheduleRender();
  }

  #syncSize() {
    const w = this.#canvas.clientWidth || 400;
    const h = this.#canvas.clientHeight || 24;
    if (this.#canvas.width !== w || this.#canvas.height !== h) {
      this.#canvas.width = w;
      this.#canvas.height = h;
      this.#scheduleRender();
    }
  }

  render() {
    this.#renderInternal();
  }

  #scheduleRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderInternal();
    });
  }

  #renderInternal() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const comp = space.components[picker.excluded];

    // Update label and input
    this.#labelEl.textContent = comp.name;
    this.#valueInput.min = comp.range[0];
    this.#valueInput.max = comp.range[1];
    this.#valueInput.step = comp.step;

    const exVal = picker.excludedValue ?? comp.defaultValue ?? 0;
    const step = comp.step;
    const decimals = step < 1 ? Math.max(1, -Math.floor(Math.log10(step))) : 0;
    this.#valueInput.value = exVal.toFixed(decimals);

    // Render gradient
    const color = this.#state.get('currentColor');
    let currentValues;
    try {
      currentValues = this.#engine.convert(color.xyz, 'xyz', picker.spaceId);
    } catch { return; }

    const w = this.#canvas.width;
    const h = this.#canvas.height;
    const imageData = this.#ctx.createImageData(w, h);
    const data = imageData.data;

    const [min, max] = comp.range;

    for (let px = 0; px < w; px++) {
      const t = px / (w - 1);
      const val = lerp(min, max, t);

      const values = [...currentValues];
      values[picker.excluded] = val;

      const [r, g, b] = this.#engine.toSRGB(values, picker.spaceId);
      const gamut = this.#engine.classifyColor(values, picker.spaceId);

      for (let py = 0; py < h; py++) {
        const idx = (py * w + px) * 4;
        if (gamut.imaginary) {
          data[idx]     = Math.min(255, Math.round(r * 0.4) + 80);
          data[idx + 1] = Math.round(g * 0.3);
          data[idx + 2] = Math.round(b * 0.3);
        } else if (!gamut.displayable) {
          data[idx]     = Math.round(r * 0.85);
          data[idx + 1] = Math.round(g * 0.85);
          data[idx + 2] = Math.round(b * 0.85);
        } else {
          data[idx]     = r;
          data[idx + 1] = g;
          data[idx + 2] = b;
        }
        data[idx + 3] = 255;
      }
    }

    this.#ctx.putImageData(imageData, 0, 0);

    // Draw a position marker for the current excluded value
    const t = (picker.excludedValue - min) / (max - min);
    const markerX = Math.round(clamp(t, 0, 1) * (w - 1));
    this.#ctx.strokeStyle = 'white';
    this.#ctx.lineWidth = 2;
    this.#ctx.beginPath();
    this.#ctx.moveTo(markerX, 0);
    this.#ctx.lineTo(markerX, h);
    this.#ctx.stroke();
    this.#ctx.strokeStyle = 'black';
    this.#ctx.lineWidth = 1;
    this.#ctx.beginPath();
    this.#ctx.moveTo(markerX - 1, 0);
    this.#ctx.lineTo(markerX - 1, h);
    this.#ctx.moveTo(markerX + 1, 0);
    this.#ctx.lineTo(markerX + 1, h);
    this.#ctx.stroke();
  }

  #attachDrag() {
    const startDrag = (evt) => {
      evt.preventDefault();
      const pick = (e) => {
        const { x } = canvasPos(this.#canvas, e);
        const picker = this.#state.get('picker');
        const space = this.#engine.spaces.get(picker.spaceId);
        if (!space) return;
        const comp = space.components[picker.excluded];
        const rect = this.#canvas.getBoundingClientRect();
        const t = x / (rect.width || this.#canvas.width);
        const val = lerp(comp.range[0], comp.range[1], t);
        this.#state.set('picker.excludedValue', clamp(val, comp.range[0], comp.range[1]));
      };
      pick(evt);

      const onMove = (e) => { e.preventDefault(); pick(e); };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onUp);
    };

    this.#canvas.addEventListener('mousedown', startDrag);
    this.#canvas.addEventListener('touchstart', (e) => { e.preventDefault(); startDrag(e); }, { passive: false });
  }
}

// ---------------------------------------------------------------------------
//  7. PickerControls — Axis control buttons and dropdowns
// ---------------------------------------------------------------------------

export class PickerControls {
  #elements;
  #state;
  #engine;
  #unsubs = [];

  constructor(elements, state, engine) {
    this.#elements = elements;
    this.#state = state;
    this.#engine = engine;

    const {
      spaceSelect,
      xSelect,
      ySelect,
      excludedSelect,
      swapBtn,
      reverseXBtn,
      reverseYBtn,
      rotateBtn,
      rot1,
      rot2,
    } = elements;

    // Populate space select
    this.#populateSpaceSelect();

    // Rotation sliders
    if (rot1) rot1.addEventListener('input', () => {
      this.#state.set('picker.rotAngle1', parseFloat(rot1.value));
      document.dispatchEvent(new Event('picker-rotation-changed'));
    });
    if (rot2) rot2.addEventListener('input', () => {
      this.#state.set('picker.rotAngle2', parseFloat(rot2.value));
      document.dispatchEvent(new Event('picker-rotation-changed'));
    });

    // Rotation: draw a line on the picker to set rotation direction
    const rotLineBtn = elements.rotLine;
    if (rotLineBtn) {
      rotLineBtn.addEventListener('click', () => {
        const pickerCanvas = document.getElementById('picker-canvas-container') || document.getElementById('picker-canvas');
        if (!pickerCanvas) return;
        rotLineBtn.style.background = '#4a90d9';
        rotLineBtn.textContent = 'Click start...';

        let startPt = null;
        let cleanup = null;

        const onDown = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const rect = pickerCanvas.getBoundingClientRect();
          const x = (e.clientX - rect.left) / rect.width;
          const y = (e.clientY - rect.top) / rect.height;

          if (!startPt) {
            startPt = { x, y };
            rotLineBtn.textContent = 'Click end...';
          } else {
            const dx = x - startPt.x;
            const dy = y - startPt.y;
            // Gentle rotation: scale so a full-canvas drag = 90 degrees max
            const angle1 = Math.round(dx * 90);
            const angle2 = Math.round(-dy * 90);
            this.#state.batch({
              'picker.rotAngle1': Math.max(-180, Math.min(180, angle1)),
              'picker.rotAngle2': Math.max(-180, Math.min(180, angle2)),
            });
            cleanup();
          }
        };

        cleanup = () => {
          pickerCanvas.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey);
          rotLineBtn.style.background = '';
          rotLineBtn.textContent = 'Line';
        };

        const onKey = (e) => {
          if (e.key === 'Escape') { cleanup(); }
        };

        // Use capture so we intercept before the picker's own mousedown handler
        pickerCanvas.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey);
      });
    }

    // Rotation: pick two colors to define the rotation vector
    const rot2ColorBtn = elements.rot2Color;
    if (rot2ColorBtn) {
      rot2ColorBtn.addEventListener('click', () => {
        const picker = this.#state.get('picker');
        const space = this.#engine.spaces.get(picker.spaceId);
        if (!space) return;

        const color1 = this.#state.get('currentColor');
        const vals1 = this.#engine.convert(color1.xyz, 'xyz', picker.spaceId);

        rot2ColorBtn.style.background = '#4a90d9';
        rot2ColorBtn.textContent = 'Pick 2nd...';

        // Wait for the next color change
        const unsub = this.#state.subscribe('currentColor', () => {
          unsub();
          const color2 = this.#state.get('currentColor');
          const vals2 = this.#engine.convert(color2.xyz, 'xyz', picker.spaceId);

          // Compute the vector between the two colors in the space
          const comps = space.components;
          const dx = (vals2[picker.xAxis] - vals1[picker.xAxis]) /
            (comps[picker.xAxis].range[1] - comps[picker.xAxis].range[0]);
          const dy = (vals2[picker.yAxis] - vals1[picker.yAxis]) /
            (comps[picker.yAxis].range[1] - comps[picker.yAxis].range[0]);
          const de = (vals2[picker.excluded] - vals1[picker.excluded]) /
            (comps[picker.excluded].range[1] - comps[picker.excluded].range[0]);

          // Convert to rotation angles
          const angle1 = Math.atan2(de, Math.max(0.01, Math.abs(dx))) * 180 / Math.PI * Math.sign(dx || 1);
          const angle2 = Math.atan2(de, Math.max(0.01, Math.abs(dy))) * 180 / Math.PI * Math.sign(dy || 1);

          this.#state.batch({
            'picker.rotAngle1': Math.round(angle1),
            'picker.rotAngle2': Math.round(angle2),
          });

          rot2ColorBtn.style.background = '';
          rot2ColorBtn.textContent = '2 Colors';
        });
      });
    }

    // Rotation: reset button
    const rotResetBtn = elements.rotReset;
    if (rotResetBtn) {
      rotResetBtn.addEventListener('click', () => {
        this.#state.batch({ 'picker.rotAngle1': 0, 'picker.rotAngle2': 0 });
      });
    }

    // Space change — reset rotation angles
    spaceSelect.addEventListener('change', () => {
      const spaceId = spaceSelect.value;
      const space = this.#engine.spaces.get(spaceId);
      if (!space) return;

      this.#state.set('picker', {
        spaceId,
        xAxis: 1,
        yAxis: 2,
        excluded: 0,
        excludedValue: space.components[0].defaultValue,
        reversed: { x: false, y: false },
        rotAngle1: 0,
        rotAngle2: 0,
      });
    });

    // X/Y/Excluded axis selects
    xSelect.addEventListener('change', () => {
      this.#updateAxes('x', parseInt(xSelect.value, 10));
    });
    ySelect.addEventListener('change', () => {
      this.#updateAxes('y', parseInt(ySelect.value, 10));
    });
    excludedSelect.addEventListener('change', () => {
      this.#updateAxes('excluded', parseInt(excludedSelect.value, 10));
    });

    // Swap button
    swapBtn.addEventListener('click', () => {
      const picker = this.#state.get('picker');
      this.#state.batch({
        'picker.xAxis': picker.yAxis,
        'picker.yAxis': picker.xAxis,
      });
    });

    // Reverse X
    reverseXBtn.addEventListener('click', () => {
      const picker = this.#state.get('picker');
      this.#state.set('picker.reversed', {
        x: !picker.reversed.x,
        y: picker.reversed.y,
      });
    });

    // Reverse Y
    reverseYBtn.addEventListener('click', () => {
      const picker = this.#state.get('picker');
      this.#state.set('picker.reversed', {
        x: picker.reversed.x,
        y: !picker.reversed.y,
      });
    });

    // Rotate
    rotateBtn.addEventListener('click', () => {
      const picker = this.#state.get('picker');
      // Cycle: (x,y,excluded) -> (y,excluded,x) -> (excluded,x,y)
      const newX = picker.yAxis;
      const newY = picker.excluded;
      const newExcluded = picker.xAxis;

      const space = this.#engine.spaces.get(picker.spaceId);
      const newExcludedVal = space
        ? space.components[newExcluded].defaultValue
        : 0;

      this.#state.set('picker', {
        ...picker,
        xAxis: newX,
        yAxis: newY,
        excluded: newExcluded,
        excludedValue: newExcludedVal,
        rotAngle1: 0,
        rotAngle2: 0,
      });
    });

    // Subscribe for updates. rotAngle1/rotAngle2 need their own subscriptions:
    // setting a child path does not notify parent-path ('picker') subscribers,
    // so the rotation indicator would go stale when only an angle changes.
    this.#unsubs.push(
      state.subscribe('picker', () => this.#updateSelects()),
      state.subscribe('iccProfiles', () => {
        this.#populateSpaceSelect();
        this.#updateSelects();
      }),
      state.subscribe('picker.rotAngle1', () => this.#updateRotationIndicator()),
      state.subscribe('picker.rotAngle2', () => this.#updateRotationIndicator()),
    );

    this.#updateSelects();
  }

  /**
   * Make an active slice-plane rotation obvious.
   *
   * While rotated, the 2D picker re-centres its plane on the current colour on
   * every pick — so the whole gradient shifts and the crosshair stays pinned to
   * the centre. That is by design for the rotated slice, but it looks broken if
   * you didn't realise rotation was on (the Rot1/Rot2 sliders are easy to nudge
   * by accident, especially on touch). Highlight Reset as the way back out.
   */
  #updateRotationIndicator() {
    const btn = this.#elements.rotReset;
    if (!btn) return;
    const picker = this.#state.get('picker');
    const rotated = Math.abs(picker.rotAngle1 || 0) > 0.5 ||
                    Math.abs(picker.rotAngle2 || 0) > 0.5;
    btn.style.background = rotated ? '#a33355' : '';
    btn.style.borderColor = rotated ? '#d94a7a' : '';
    btn.style.color = rotated ? '#fff' : '';
    btn.title = rotated
      ? 'Slice plane is ROTATED — the picker re-centres on the current color at ' +
        'every pick, so the gradient shifts and the crosshair stays centred. ' +
        'Click to reset rotation to 0.'
      : 'Reset rotation to 0';
  }

  #populateSpaceSelect() {
    const select = this.#elements.spaceSelect;
    select.innerHTML = '';
    const spaces = this.#engine.offeredSpaces();
    // Undo can bring back the slice of a forgotten ICC profile: name it then
    const current = this.#engine.spaces.get(this.#state.get('picker.spaceId'));
    if (current?.forgotten) spaces.push(current);
    for (const space of spaces) {
      const opt = document.createElement('option');
      opt.value = space.id;
      opt.textContent = space.name;
      select.appendChild(opt);
    }
  }

  #updateSelects() {
    const picker = this.#state.get('picker');
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const { spaceSelect } = this.#elements;
    spaceSelect.value = picker.spaceId;
    if (spaceSelect.value !== picker.spaceId) {
      this.#populateSpaceSelect();
      spaceSelect.value = picker.spaceId;
    }

    // Populate axis selects with component names
    for (const [selectEl, currentVal] of [
      [this.#elements.xSelect, picker.xAxis],
      [this.#elements.ySelect, picker.yAxis],
      [this.#elements.excludedSelect, picker.excluded],
    ]) {
      selectEl.innerHTML = '';
      for (let i = 0; i < space.components.length; i++) {
        const opt = document.createElement('option');
        opt.value = i;
        opt.textContent = space.components[i].name;
        selectEl.appendChild(opt);
      }
      selectEl.value = currentVal;
    }

    // Sync rotation sliders
    if (this.#elements.rot1) this.#elements.rot1.value = picker.rotAngle1 || 0;
    if (this.#elements.rot2) this.#elements.rot2.value = picker.rotAngle2 || 0;
    this.#updateRotationIndicator();
  }

  #updateAxes(changedAxis, newIndex) {
    const picker = this.#state.get('picker');
    let { xAxis, yAxis, excluded, excludedValue } = picker;
    const space = this.#engine.spaces.get(picker.spaceId);
    if (!space) return;

    const indices = [xAxis, yAxis, excluded];
    const roles = { x: 0, y: 1, excluded: 2 };
    const changedRole = roles[changedAxis];

    // If the new index is already used by another role, swap them
    const oldIndex = indices[changedRole];
    for (let r = 0; r < 3; r++) {
      if (r !== changedRole && indices[r] === newIndex) {
        indices[r] = oldIndex;
        break;
      }
    }
    indices[changedRole] = newIndex;

    const newPicker = {
      ...picker,
      xAxis: indices[0],
      yAxis: indices[1],
      excluded: indices[2],
    };

    // If the excluded axis changed, reset its value to the component's default
    if (newPicker.excluded !== excluded) {
      newPicker.excludedValue = space.components[newPicker.excluded].defaultValue;
    }

    this.#state.set('picker', newPicker);
  }
}

// ---------------------------------------------------------------------------
//  8. Eyedropper — Desktop color sampler
// ---------------------------------------------------------------------------

export class Eyedropper {
  #button;
  #state;
  #engine;

  constructor(buttonEl, state, engine) {
    this.#button = buttonEl;
    this.#state = state;
    this.#engine = engine;

    if (!('EyeDropper' in window)) {
      this.#button.disabled = true;
      this.#button.title = 'Not supported in this browser';
      return;
    }

    this.#button.addEventListener('click', () => this.pick());
  }

  async pick() {
    if (!('EyeDropper' in window)) return;

    try {
      const dropper = new window.EyeDropper();
      const result = await dropper.open();

      // result.sRGBHex is like "#rrggbb"
      const parsed = this.#engine.fromHex(result.sRGBHex);
      const xyz = this.#engine.convert(parsed.values, 'srgb', 'xyz');

      this.#state.set('currentColor', {
        xyz,
        sourceSpace: 'srgb',
        sourceValues: parsed.values,
      });
    } catch {
      // User cancelled or API error — ignore
    }
  }
}

// ---------------------------------------------------------------------------
//  9. GradientUI — Two-color gradient and three-color triangle
// ---------------------------------------------------------------------------

export class GradientUI {
  #elements;
  #state;
  #engine;
  #unsubs = [];
  #rafId = 0;

  // Cached colors for gradient endpoints
  #color1 = null; // {xyz, sourceSpace, sourceValues}
  #color2 = null;
  #triColors = [null, null, null];

  constructor(elements, state, engine) {
    this.#elements = elements;
    this.#state = state;
    this.#engine = engine;

    const {
      color1Swatch,
      color2Swatch,
      gradientBar,
      triCanvas,
      triSwatches, // [swatch1, swatch2, swatch3]
    } = elements;

    // Two-color gradient: click swatches to set from current color
    color1Swatch.addEventListener('click', () => {
      const color = this.#state.get('currentColor');
      const hex = this.#engine.toHex(color.sourceValues, color.sourceSpace);
      console.log(`[Gradient] Setting color1 from currentColor: ${hex} (space=${color.sourceSpace}, vals=${color.sourceValues})`);
      this.#color1 = { ...color };
      this.#state.set('gradient.color1', color);
      this.#scheduleRender();
    });

    color2Swatch.addEventListener('click', () => {
      const color = this.#state.get('currentColor');
      this.#color2 = { ...color };
      this.#state.set('gradient.color2', color);
      this.#scheduleRender();
    });

    // Click on gradient bar to pick an intermediate color
    gradientBar.addEventListener('click', (evt) => {
      if (!this.#color1 || !this.#color2) return;
      const { x } = canvasPos(gradientBar, evt);
      const t = x / gradientBar.width;
      this.#pickGradientColor(t);
    });

    // Three-color triangle: click swatches
    for (let i = 0; i < 3; i++) {
      triSwatches[i].addEventListener('click', () => {
        const color = this.#state.get('currentColor');
        this.#triColors[i] = { ...color };
        const triState = this.#state.get('triangleGradient');
        const newColors = [...(triState.colors || [null, null, null])];
        newColors[i] = color;
        this.#state.set('triangleGradient.colors', newColors);
        this.#scheduleRender();
      });
    }

    // Click on triangle canvas to pick a color
    triCanvas.addEventListener('click', (evt) => {
      if (!this.#triColors[0] || !this.#triColors[1] || !this.#triColors[2]) return;
      const { x, y } = canvasPos(triCanvas, evt);
      this.#pickTriangleColor(x, y, triCanvas.width, triCanvas.height);
    });

    // Drop targets: drag a color onto any gradient/triangle swatch
    const makeDropTarget = (el, setter) => {
      el.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        el.style.outline = '2px dashed #4a90d9';
      });
      el.addEventListener('dragleave', () => { el.style.outline = ''; });
      el.addEventListener('drop', (e) => {
        e.preventDefault();
        el.style.outline = '';
        const hex = e.dataTransfer.getData('text/plain');
        if (hex && /^#?[0-9a-fA-F]{3,6}$/.test(hex.trim())) {
          try {
            const parsed = engine.fromHex(hex.trim());
            const xyz = engine.convert(parsed.values, parsed.spaceId, 'xyz');
            setter({ xyz, sourceSpace: parsed.spaceId, sourceValues: parsed.values });
          } catch {}
        }
      });
    };

    makeDropTarget(color1Swatch, (c) => {
      this.#color1 = c;
      this.#state.set('gradient.color1', c);
      this.#scheduleRender();
    });
    makeDropTarget(color2Swatch, (c) => {
      this.#color2 = c;
      this.#state.set('gradient.color2', c);
      this.#scheduleRender();
    });
    for (let i = 0; i < 3; i++) {
      makeDropTarget(triSwatches[i], (c) => {
        this.#triColors[i] = c;
        const triState = this.#state.get('triangleGradient');
        const newColors = [...(triState.colors || [null, null, null])];
        newColors[i] = c;
        this.#state.set('triangleGradient.colors', newColors);
        this.#scheduleRender();
      });
    }

    // Subscribe to state
    this.#unsubs.push(
      state.subscribe('gradient', () => this.#onGradientStateChange()),
      state.subscribe('triangleGradient', () => this.#onTriangleStateChange()),
    );

    // Initialize from state
    this.#onGradientStateChange();
    this.#onTriangleStateChange();
  }

  renderGradientBar() {
    this.#renderBar();
  }

  renderTriangle() {
    this.#renderTri();
  }

  // -- Private: scheduling --------------------------------------------------

  #scheduleRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderBar();
      this.#renderTri();
      this.#updateSwatches();
    });
  }

  // -- Private: state sync --------------------------------------------------

  #onGradientStateChange() {
    const grad = this.#state.get('gradient');
    if (grad.color1) this.#color1 = grad.color1;
    if (grad.color2) this.#color2 = grad.color2;
    this.#scheduleRender();
  }

  #onTriangleStateChange() {
    const tri = this.#state.get('triangleGradient');
    if (tri.colors) {
      for (let i = 0; i < 3; i++) {
        if (tri.colors[i]) this.#triColors[i] = tri.colors[i];
      }
    }
    this.#scheduleRender();
  }

  // -- Private: swatch updates ----------------------------------------------

  #colorToHex(c) {
    if (!c) return '#888';
    try {
      // Use source values to avoid XYZ round-trip precision loss
      if (c.sourceSpace && c.sourceValues) {
        return this.#engine.toHex(c.sourceValues, c.sourceSpace);
      }
      return this.#engine.toHex(c.xyz, 'xyz');
    } catch { return '#888'; }
  }

  #updateSwatches() {
    const { color1Swatch, color2Swatch, triSwatches } = this.#elements;

    if (this.#color1) color1Swatch.style.backgroundColor = this.#colorToHex(this.#color1);
    if (this.#color2) color2Swatch.style.backgroundColor = this.#colorToHex(this.#color2);

    for (let i = 0; i < 3; i++) {
      if (this.#triColors[i]) {
        triSwatches[i].style.backgroundColor = this.#colorToHex(this.#triColors[i]);
      }
    }
  }

  // -- Private: two-color gradient bar --------------------------------------

  #renderBar() {
    if (!this.#color1 || !this.#color2) return;

    const canvas = this.#elements.gradientBar;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const imageData = ctx.createImageData(w, h);
    const data = imageData.data;

    // Interpolate in L*a*b* for perceptual uniformity
    const lab1 = this.#engine.convert(this.#color1.xyz, 'xyz', 'lab');
    const lab2 = this.#engine.convert(this.#color2.xyz, 'xyz', 'lab');

    for (let px = 0; px < w; px++) {
      const t = px / (w - 1);
      const labMix = [
        lerp(lab1[0], lab2[0], t),
        lerp(lab1[1], lab2[1], t),
        lerp(lab1[2], lab2[2], t),
      ];

      const [r, g, b] = this.#engine.toSRGB(labMix, 'lab');

      for (let py = 0; py < h; py++) {
        const idx = (py * w + px) * 4;
        data[idx]     = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }

    ctx.putImageData(imageData, 0, 0);
  }

  #pickGradientColor(t) {
    t = clamp(t, 0, 1);
    const lab1 = this.#engine.convert(this.#color1.xyz, 'xyz', 'lab');
    const lab2 = this.#engine.convert(this.#color2.xyz, 'xyz', 'lab');

    const labMix = [
      lerp(lab1[0], lab2[0], t),
      lerp(lab1[1], lab2[1], t),
      lerp(lab1[2], lab2[2], t),
    ];

    const xyz = this.#engine.convert(labMix, 'lab', 'xyz');
    this.#state.set('currentColor', {
      xyz,
      sourceSpace: 'lab',
      sourceValues: labMix,
    });
  }

  // -- Private: three-color triangle ----------------------------------------

  #renderTri() {
    const c0 = this.#triColors[0];
    const c1 = this.#triColors[1];
    const c2 = this.#triColors[2];
    if (!c0 || !c1 || !c2) return;

    const canvas = this.#elements.triCanvas;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const imageData = ctx.createImageData(w, h);
    const data = imageData.data;

    // Define triangle vertices in canvas coordinates
    // Equilateral triangle centered in canvas
    const cx = w / 2;
    const cy = h / 2;
    const triSize = Math.min(w, h) * 0.45;

    const v0 = { x: cx, y: cy - triSize }; // top
    const v1 = { x: cx - triSize * Math.cos(Math.PI / 6), y: cy + triSize * Math.sin(Math.PI / 6) }; // bottom-left
    const v2 = { x: cx + triSize * Math.cos(Math.PI / 6), y: cy + triSize * Math.sin(Math.PI / 6) }; // bottom-right

    // L*a*b* values for barycentric interpolation
    const lab0 = this.#engine.convert(c0.xyz, 'xyz', 'lab');
    const lab1 = this.#engine.convert(c1.xyz, 'xyz', 'lab');
    const lab2 = this.#engine.convert(c2.xyz, 'xyz', 'lab');

    // Precompute denominator for barycentric coords
    const denom = (v1.y - v2.y) * (v0.x - v2.x) + (v2.x - v1.x) * (v0.y - v2.y);

    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        // Compute barycentric coordinates
        const w0 = ((v1.y - v2.y) * (px - v2.x) + (v2.x - v1.x) * (py - v2.y)) / denom;
        const w1 = ((v2.y - v0.y) * (px - v2.x) + (v0.x - v2.x) * (py - v2.y)) / denom;
        const w2 = 1 - w0 - w1;

        const idx = (py * w + px) * 4;

        // Outside the triangle
        if (w0 < -0.01 || w1 < -0.01 || w2 < -0.01) {
          data[idx]     = 32;
          data[idx + 1] = 32;
          data[idx + 2] = 32;
          data[idx + 3] = 255;
          continue;
        }

        // Clamp barycentric coords for pixels just outside edges
        const bw0 = Math.max(0, w0);
        const bw1 = Math.max(0, w1);
        const bw2 = Math.max(0, w2);
        const bSum = bw0 + bw1 + bw2;
        const nw0 = bw0 / bSum;
        const nw1 = bw1 / bSum;
        const nw2 = bw2 / bSum;

        const labMix = [
          lab0[0] * nw0 + lab1[0] * nw1 + lab2[0] * nw2,
          lab0[1] * nw0 + lab1[1] * nw1 + lab2[1] * nw2,
          lab0[2] * nw0 + lab1[2] * nw1 + lab2[2] * nw2,
        ];

        const [r, g, b] = this.#engine.toSRGB(labMix, 'lab');

        data[idx]     = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }

    ctx.putImageData(imageData, 0, 0);

    // Draw triangle outline
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(v0.x, v0.y);
    ctx.lineTo(v1.x, v1.y);
    ctx.lineTo(v2.x, v2.y);
    ctx.closePath();
    ctx.stroke();
  }

  #pickTriangleColor(px, py, w, h) {
    const cx = w / 2;
    const cy = h / 2;
    const triSize = Math.min(w, h) * 0.45;

    const v0 = { x: cx, y: cy - triSize };
    const v1 = { x: cx - triSize * Math.cos(Math.PI / 6), y: cy + triSize * Math.sin(Math.PI / 6) };
    const v2 = { x: cx + triSize * Math.cos(Math.PI / 6), y: cy + triSize * Math.sin(Math.PI / 6) };

    const denom = (v1.y - v2.y) * (v0.x - v2.x) + (v2.x - v1.x) * (v0.y - v2.y);
    let w0 = ((v1.y - v2.y) * (px - v2.x) + (v2.x - v1.x) * (py - v2.y)) / denom;
    let w1 = ((v2.y - v0.y) * (px - v2.x) + (v0.x - v2.x) * (py - v2.y)) / denom;
    let w2 = 1 - w0 - w1;

    // Clamp to triangle
    w0 = Math.max(0, w0);
    w1 = Math.max(0, w1);
    w2 = Math.max(0, w2);
    const bSum = w0 + w1 + w2;
    if (bSum < 0.001) return;
    w0 /= bSum;
    w1 /= bSum;
    w2 /= bSum;

    const lab0 = this.#engine.convert(this.#triColors[0].xyz, 'xyz', 'lab');
    const lab1 = this.#engine.convert(this.#triColors[1].xyz, 'xyz', 'lab');
    const lab2 = this.#engine.convert(this.#triColors[2].xyz, 'xyz', 'lab');

    const labMix = [
      lab0[0] * w0 + lab1[0] * w1 + lab2[0] * w2,
      lab0[1] * w0 + lab1[1] * w1 + lab2[1] * w2,
      lab0[2] * w0 + lab1[2] * w1 + lab2[2] * w2,
    ];

    const xyz = this.#engine.convert(labMix, 'lab', 'xyz');
    this.#state.set('currentColor', {
      xyz,
      sourceSpace: 'lab',
      sourceValues: labMix,
    });
  }
}

// ---------------------------------------------------------------------------
//  10. Opponent6D — Six-dimensional color opponent sliders
// ---------------------------------------------------------------------------

export class Opponent6D {
  #container;
  #state;
  #engine;
  #unsubs = [];
  #suppressUpdate = false;
  #rafId = 0;

  // Slider definitions: label, CSS gradient color, and which opponent axis
  static #CHANNELS = [
    { id: 'red',    label: 'Red',    color: [255, 0, 0] },
    { id: 'green',  label: 'Green',  color: [0, 180, 0] },
    { id: 'yellow', label: 'Yellow', color: [230, 210, 0] },
    { id: 'blue',   label: 'Blue',   color: [0, 60, 255] },
    { id: 'white',  label: 'White',  color: [255, 255, 255] },
    { id: 'black',  label: 'Black',  color: [0, 0, 0] },
  ];

  // Each slider row: { canvas, thumb, ctx, input }
  #rows = [];
  // Current 6D values (0-100 each)
  #values = [0, 0, 0, 0, 50, 50];

  constructor(containerEl, state, engine) {
    this.#container = containerEl;
    this.#state = state;
    this.#engine = engine;

    this.#buildDOM();

    this.#unsubs.push(
      state.subscribe('currentColor', () => {
        if (!this.#suppressUpdate) this.#updateFromColor();
      })
    );

    this.#updateFromColor();
  }

  // -- DOM construction -------------------------------------------------------

  #buildDOM() {
    const groupEl = el('div', 'slider-group');
    groupEl.dataset.spaceId = 'opponent-6d';

    // Header
    const header = el('div', 'slider-group-header');
    const title = el('span', 'slider-group-title', '6D Opponent');
    header.appendChild(title);
    groupEl.appendChild(header);

    for (let i = 0; i < Opponent6D.#CHANNELS.length; i++) {
      const ch = Opponent6D.#CHANNELS[i];
      const row = el('div', 'slider-row');

      // Label
      const label = el('span', 'slider-label', ch.label);
      row.appendChild(label);

      // Gradient canvas
      const cvs = document.createElement('canvas');
      cvs.className = 'slider-canvas';
      cvs.width = 200;
      cvs.height = 20;

      const thumbOverlay = el('div', 'slider-thumb-overlay');
      const thumb = el('div', 'slider-thumb');
      thumbOverlay.appendChild(thumb);

      const canvasWrap = el('div', 'slider-canvas-wrap');
      canvasWrap.appendChild(cvs);
      canvasWrap.appendChild(thumbOverlay);

      // Drag interaction
      this.#attachSliderDrag(canvasWrap, cvs, i);

      row.appendChild(canvasWrap);

      // Number input
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'num-input slider-num-input';
      input.min = 0;
      input.max = 100;
      input.step = 0.5;
      input.addEventListener('change', () => {
        this.#onSliderChange(i, parseFloat(input.value));
      });
      row.appendChild(input);

      groupEl.appendChild(row);

      this.#rows.push({
        canvas: cvs,
        thumb,
        ctx: cvs.getContext('2d'),
        input,
      });
    }

    this.#container.appendChild(groupEl);
  }

  // -- Drag handling ----------------------------------------------------------

  #attachSliderDrag(wrap, canvas, index) {
    const startDrag = (evt) => {
      evt.preventDefault();
      const pick = (e) => {
        const rect = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const x = clamp(clientX - rect.left, 0, rect.width);
        const t = x / (rect.width || canvas.width);
        const val = t * 100;
        this.#onSliderChange(index, val);
      };
      pick(evt);

      const onMove = (e) => { e.preventDefault(); pick(e); };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.removeEventListener('touchmove', onMove);
        document.removeEventListener('touchend', onUp);
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onUp);
    };

    wrap.addEventListener('mousedown', startDrag);
    wrap.addEventListener('touchstart', (e) => { e.preventDefault(); startDrag(e); }, { passive: false });
  }

  // -- Slider change → recompose to opponent → XYZ → state -------------------

  #onSliderChange(index, rawValue) {
    const val = clamp(rawValue, 0, 100);
    this.#values[index] = val;

    // Enforce linked pairs: changing one zeroes its opposite
    // Pairs: Red(0)-Green(1), Yellow(2)-Blue(3), White(4)-Black(5)
    const pairMap = { 0: 1, 1: 0, 2: 3, 3: 2, 4: 5, 5: 4 };
    const pairIdx = pairMap[index];

    if (index < 4) {
      // For R/G and Y/B pairs: increasing one side decreases the other proportionally
      // But we allow both to be nonzero only when the user explicitly sets them
      // Simple rule: if we're increasing, reduce the pair
      if (val > 0 && this.#values[pairIdx] > 0) {
        // Both positive — reduce the pair to maintain the net difference
        this.#values[pairIdx] = Math.max(0, this.#values[pairIdx] - val);
        if (this.#values[pairIdx] < 0.5) this.#values[pairIdx] = 0;
      }
    } else {
      // White/Black are complementary: W + K = 100
      this.#values[pairIdx] = clamp(100 - val, 0, 100);
    }

    // Recompose to 3-channel opponent space
    const red = this.#values[0], green = this.#values[1];
    const yellow = this.#values[2], blue = this.#values[3];
    const white = this.#values[4];

    let rg = (red - green) / 100 * 30;       // maps to [-30, 30]
    let yb = (yellow - blue) / 100 * 50;     // maps to [-50, 50]
    const br = white;                          // maps to [0, 100]

    // Clamp chromatic channels so LMS cone values stay non-negative.
    // L = half + diff/2 >= 0  and  M = half - diff/2 >= 0
    //   → |diff| <= 2*half  → |rg| <= 2*br (since diff = rg/100, half = br/100)
    // S = half - yb/100 >= 0  → yb <= br
    const half = br / 100;
    const maxDiff = 2 * half;               // max |rg/100|
    rg = clamp(rg, -maxDiff * 100, maxDiff * 100);
    yb = Math.min(yb, br);                  // yellow can't exceed brightness

    const opponentValues = [yb, rg, br];
    const xyz = this.#engine.convert(opponentValues, 'opponent', 'xyz');

    this.#suppressUpdate = true;
    this.#state.set('currentColor', {
      xyz,
      sourceSpace: 'opponent',
      sourceValues: opponentValues,
    });
    this.#suppressUpdate = false;

    // Update UI immediately
    this.#updateInputs();
    this.#scheduleGradientRender();
  }

  // -- Update from external color change --------------------------------------

  #updateFromColor() {
    const color = this.#state.get('currentColor');
    if (!color || !color.xyz) return;

    // Convert to opponent space
    let opVals;
    if (color.sourceSpace === 'opponent') {
      opVals = [...color.sourceValues];
    } else {
      opVals = this.#engine.convert(color.xyz, 'xyz', 'opponent');
    }

    const [yb, rg, br] = opVals;

    // Decompose into 6 uni-polar values (0-100)
    this.#values[0] = clamp(Math.max(0, rg) / 30 * 100, 0, 100);   // Red
    this.#values[1] = clamp(Math.max(0, -rg) / 30 * 100, 0, 100);  // Green
    this.#values[2] = clamp(Math.max(0, yb) / 50 * 100, 0, 100);   // Yellow
    this.#values[3] = clamp(Math.max(0, -yb) / 50 * 100, 0, 100);  // Blue
    this.#values[4] = clamp(br, 0, 100);                             // White
    this.#values[5] = clamp(100 - br, 0, 100);                      // Black

    this.#updateInputs();
    this.#scheduleGradientRender();
  }

  #updateInputs() {
    for (let i = 0; i < this.#rows.length; i++) {
      const row = this.#rows[i];
      const val = this.#values[i];
      row.input.value = val.toFixed(1);

      // Update thumb position
      const t = val / 100;
      const cssW = row.canvas.clientWidth || row.canvas.width;
      const px = clamp(t * cssW, 0, cssW);
      row.thumb.style.left = `${px}px`;
    }
  }

  // -- Gradient rendering -----------------------------------------------------

  #scheduleGradientRender() {
    if (this.#rafId) return;
    this.#rafId = requestAnimationFrame(() => {
      this.#rafId = 0;
      this.#renderAllGradients();
    });
  }

  #renderAllGradients() {
    for (let i = 0; i < this.#rows.length; i++) {
      try {
        const row = this.#rows[i];
        const { canvas, ctx } = row;

        const cw = canvas.clientWidth || 200;
        const ch2 = canvas.clientHeight || 20;
        if (canvas.width !== cw || canvas.height !== ch2) {
          canvas.width = cw;
          canvas.height = ch2;
        }

        const fromRGB = this.#computeRGBForSliderValue(i, 0);
        const toRGB = this.#computeRGBForSliderValue(i, 100);

        const grad = ctx.createLinearGradient(0, 0, cw, 0);
        grad.addColorStop(0, `rgb(${fromRGB[0]},${fromRGB[1]},${fromRGB[2]})`);
        grad.addColorStop(1, `rgb(${toRGB[0]},${toRGB[1]},${toRGB[2]})`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, cw, ch2);
      } catch { /* skip broken row */ }
    }
  }

  /** Compute the sRGB color if slider `index` were set to `val`, keeping others fixed. */
  #computeRGBForSliderValue(index, val) {
    const vals = [...this.#values];
    vals[index] = val;

    // Apply pair constraint for W/K
    if (index === 4) vals[5] = clamp(100 - val, 0, 100);
    if (index === 5) vals[4] = clamp(100 - val, 0, 100);

    let rg = (vals[0] - vals[1]) / 100 * 30;
    let yb = (vals[2] - vals[3]) / 100 * 50;
    const br = vals[4];

    // Clamp so LMS stays non-negative (same as #onSliderChange)
    const half = br / 100;
    const maxDiff = 2 * half;
    rg = clamp(rg, -maxDiff * 100, maxDiff * 100);
    yb = Math.min(yb, br);

    const opVals = [yb, rg, br];
    try {
      const rgb = this.#engine.toSRGB(opVals, 'opponent');
      // Guard against NaN from out-of-gamut conversions
      return rgb.map(v => isNaN(v) ? 128 : clamp(Math.round(v), 0, 255));
    } catch {
      return [128, 128, 128];
    }
  }
}
