/**
 * gamut-line.js — the line where the colors shown leave sRGB
 *
 * The line is where ColorEngine.srgbMargin() is zero: it is positive for a color
 * that sRGB has, and negative for one that can only be shown as its nearest.
 */

/**
 * Find where a function on the unit square is zero.
 * @param {(x: number, y: number) => number} f  x and y run from 0 to 1
 * @param {number} cells  The square is searched on a grid this many cells wide.
 *   What is smaller than a cell can be missed.
 * @returns {number[][]} Line pieces, each [x0, y0, x1, y1]
 */
export function zeroLine(f, cells = 96) {
  const at = i => i / cells;
  const row = y => Array.from({ length: cells + 1 }, (_, i) => f(at(i), y));
  const pieces = [];

  // Within a triangle f is taken to be flat, so the line crosses it straight,
  // through the two sides whose ends have different signs.
  const cross = corners => {
    const points = [];
    for (let i = 0; i < 3; i++) {
      const [ax, ay, a] = corners[i], [bx, by, b] = corners[(i + 1) % 3];
      if ((a >= 0) === (b >= 0)) continue;
      const t = a / (a - b);
      points.push(ax + t * (bx - ax), ay + t * (by - ay));
    }
    if (points.length) pieces.push(points);
  };

  let above = row(0);
  for (let j = 1; j <= cells; j++) {
    const below = row(at(j));
    for (let i = 1; i <= cells; i++) {
      const [l, r, t, b] = [at(i - 1), at(i), at(j - 1), at(j)];
      const topRight = [r, t, above[i]], bottomLeft = [l, b, below[i - 1]];
      cross([[l, t, above[i - 1]], topRight, bottomLeft]);
      cross([[r, b, below[i]], topRight, bottomLeft]);
    }
    above = below;
  }
  return pieces;
}

/** Find where a function on 0 to 1 is zero. Returns the places, in order. */
export function zeroPoints(f, steps = 256) {
  const places = [];
  let a = f(0);
  for (let i = 1; i <= steps; i++) {
    const b = f(i / steps);
    if ((a >= 0) !== (b >= 0)) places.push((i - 1 + a / (a - b)) / steps);
    a = b;
  }
  return places;
}

/**
 * Draw line pieces so that they show on any color: white with a dark edge.
 * @param {CanvasRenderingContext2D} ctx
 * @param {number[][]} pieces  Each [x0, y0, x1, y1], in pixels
 * @param {number[]} [dash]  A dash pattern, as for setLineDash()
 */
export function drawLine(ctx, pieces, dash = []) {
  ctx.save();
  ctx.beginPath();
  for (const [x0, y0, x1, y1] of pieces) {
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
  }
  ctx.lineCap = dash.length ? 'butt' : 'round';
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.setLineDash(dash);
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.restore();
}
