/**
 * plane.js — which color each point of the 2D picker's plane stands for
 *
 * The plane is a slice through a color space: two components vary across it and
 * the third is fixed, or, if it is tilted, all three vary. No DOM, no drawing.
 */

/**
 * A color's component values in a space. If it was set there, they are the exact
 * ones, which a conversion would lose (the hue of a gray, for one), unless they
 * lie outside the space's ranges, as after a pick on a tilted slice.
 * @param {ColorEngine} engine
 * @param {{xyz: number[], sourceSpace: string, sourceValues: number[]}} color
 * @param {string} spaceId
 * @returns {number[]}
 */
export function valuesIn(engine, { xyz, sourceSpace, sourceValues }, spaceId) {
  const { components } = engine.spaces.get(spaceId);
  const inRange = (v, i) => v >= components[i].range[0] && v <= components[i].range[1];
  return sourceSpace === spaceId && sourceValues.every(inRange)
    ? [...sourceValues]
    : engine.convert(xyz, 'xyz', spaceId);
}

/** Is the slice of the state's `picker` tilted? */
export function isTilted({ rotAngle1, rotAngle2 }) {
  return Math.abs(rotAngle1 || 0) > 0.5 || Math.abs(rotAngle2 || 0) > 0.5;
}

/**
 * What the points of the plane stand for.
 * @param {object} picker  The state's `picker`
 * @param {ColorEngine} engine
 * @param {object} color  The current color, which a tilted plane is centered on
 * @returns {(x: number, y: number) => number[]} From a place on the plane, 0 to 1
 *   from its left and from its top, to component values. Places outside 0 to 1 are
 *   on the same plane, beyond its edges.
 */
export function planeOf(picker, engine, color) {
  const { spaceId, xAxis, yAxis, excluded, reversed } = picker;
  const { components } = engine.spaces.get(spaceId);
  const half = i => (components[i].range[1] - components[i].range[0]) / 2;
  const middle = i => (components[i].range[1] + components[i].range[0]) / 2;

  // The plane's two directions, in terms of (xAxis, yAxis, excluded), scaled by the
  // components' half-ranges, so that -1 to 1 spans the full range. Rotation 1 tilts
  // X toward the excluded component, rotation 2 tilts Y toward it.
  const tilted = isTilted(picker);
  const a1 = tilted ? (picker.rotAngle1 || 0) * Math.PI / 180 : 0;
  const a2 = tilted ? (picker.rotAngle2 || 0) * Math.PI / 180 : 0;
  const alongX = [Math.cos(a1) * half(xAxis), 0, Math.sin(a1) * half(excluded)];
  const alongY = [0, Math.cos(a2) * half(yAxis), Math.sin(a2) * half(excluded)];

  let center;
  if (tilted) {
    center = valuesIn(engine, color, spaceId);
  } else {
    center = [];
    center[xAxis] = middle(xAxis);
    center[yAxis] = middle(yAxis);
    center[excluded] = picker.excludedValue;
  }

  return (x, y) => {
    const tX = (reversed.x ? 1 - x : x) * 2 - 1;
    const tY = (reversed.y ? y : 1 - y) * 2 - 1; // the top is the maximum
    const values = [0, 0, 0];
    [xAxis, yAxis, excluded].forEach((component, i) => {
      values[component] = center[component] + tX * alongX[i] + tY * alongY[i];
    });
    return values;
  };
}

/**
 * Where on that plane a color is, or, if it lies beyond an edge, where on that edge.
 * @returns {number[]} [x, y], 0 to 1 from the left and from the top
 */
export function placeOnPlane(picker, engine, color) {
  if (isTilted(picker)) return [0.5, 0.5];
  const { components } = engine.spaces.get(picker.spaceId);
  const values = valuesIn(engine, color, picker.spaceId);
  const along = i => {
    const [lo, hi] = components[i].range;
    return Math.max(0, Math.min(1, (values[i] - lo) / (hi - lo)));
  };
  const x = along(picker.xAxis), y = along(picker.yAxis);
  return [picker.reversed.x ? 1 - x : x, picker.reversed.y ? y : 1 - y];
}
