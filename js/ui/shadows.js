/**
 * SHADOWS -- what everything on the map casts on the ground (2026-12-22)
 * ----------------------------------------------------------------------
 * Soft layers, each drawn over what lies on the ground and under what stands
 * on it. The sun is always on the left and a little in front; what the time of
 * day changes is how LOW it is, so shadows are short at noon and long at dawn
 * and dusk.
 *
 * A SHADOW MUST TOUCH WHAT CASTS IT, or the thing seems to hover. That is why
 * shadows fall to the right and slightly BEHIND, never toward the viewer:
 * their near end is then always under the thing itself. The same goes for
 * whatever else is drawn at its feet -- a unit's coloured disc goes down
 * before its shadow, not after.
 *
 * NO NEW ART. A shadow is the sprite's own outline, blurred once and kept, and
 * cast in one of three ways:
 *   upright()  things painted standing up (units, cities, buildings, trees,
 *              peaks): the outline is laid down on the ground from its foot,
 *              with a dark patch right where it touches.
 *   flat()     things painted from above (walls): the outline slides sideways
 *              by the height of the thing, which gives a run of wall one
 *              straight band instead of a row of teeth.
 *   hover()    things painted in the air: a small shadow straight below.
 *
 * Everything is first drawn solid on a half-size canvas and that is laid over
 * the map in one go, see-through. That is what keeps two shadows that overlap
 * from going twice as dark, and the half size is also most of the softness.
 *
 * PURELY COSMETIC, like daynight.js, which decides the time. How long and how
 * strong per time of day is `shadow` in config's dayNight.slots; the rest is
 * config's view.shadows. It moves only when the sky does, on the same slow
 * ramp, so nothing here can flash.
 */
window.UI = window.UI || {};

(function () {
  const cfg = () => window.GameConfig.view.shadows;

  const SCALE = 0.5;   // of the map canvas, for the layer
  const OUTLINE = 44;  // longest side of a kept outline, px
  const MARGIN = 5;    // room around it for the blur to spread into
  const SUN_STEPS = 25; // see sun()

  // What is being drawn on, and how many of its pixels a unit of the caller's
  // coordinates is. Usually the layer; for a moment something else, in bake().
  let pen = null, scale = SCALE;
  // One canvas per layer of a frame. Using one for all of them makes the
  // browser wait for the first to be drawn before it can be wiped for the
  // second: 5 ms a frame (2026-12-22, measured).
  const layers = [];
  let layer = null;
  let on = false;
  let tile = 1, reach = 0, strength = 0;
  let view = null; // [width, height] of the map on screen; null in bake()

  const outlines = new WeakMap(); // image -> { "sx,sy": outline }

  function makeCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    return c;
  }

  function startLayer(n, w, h) {
    layer = layers[n] || (layers[n] = makeCanvas(w, h));
    if (layer.width !== w || layer.height !== h) { layer.width = w; layer.height = h; }
    pen = layer.getContext("2d");
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.clearRect(0, 0, w, h);
    pen.imageSmoothingEnabled = true;
    pen.globalAlpha = 1;
  }

  /** The single-colour outline of one frame of an image: `canvas` is blurred,
   *  `sharp` isn't. `foot` is how far up from the frame's bottom the lowest
   *  painted row is, 0-1; `spans` is where each row's paint starts and ends. */
  function outlineOf(image, f) {
    let frames = outlines.get(image);
    if (!frames) outlines.set(image, frames = {});
    const key = `${f.sx},${f.sy}`;
    if (frames[key]) return frames[key];
    const k = OUTLINE / Math.max(f.sw, f.sh);
    const w = Math.max(1, Math.round(f.sw * k)), h = Math.max(1, Math.round(f.sh * k));
    const sharp = makeCanvas(w + MARGIN * 2, h + MARGIN * 2);
    const sx = sharp.getContext("2d", { willReadFrequently: true });
    sx.imageSmoothingQuality = "high";
    sx.drawImage(image, f.sx, f.sy, f.sw, f.sh, MARGIN, MARGIN, w, h);
    let foot = 0;
    const spans = [];
    try {
      const px = sx.getImageData(MARGIN, MARGIN, w, h).data;
      for (let y = 0; y < h; y++) {
        let from = -1, to = -1;
        for (let x = 0; x < w; x++) if (px[(y * w + x) * 4 + 3] > 90) { if (from < 0) from = x; to = x + 1; }
        spans.push(from < 0 ? null : [from, to]);
      }
      let row = h - 1;
      while (row > 0 && !spans[row]) row--;
      foot = (h - 1 - row) / h;
    } catch (err) { /* unreadable image: treat its bottom edge as the foot */ }
    // A box blur by hand: canvas filters don't exist in every browser.
    const soft = makeCanvas(sharp.width, sharp.height), x = soft.getContext("2d");
    x.globalCompositeOperation = "lighter";
    x.globalAlpha = 1 / 9;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) x.drawImage(sharp, dx * 1.3, dy * 1.3);
    x.globalAlpha = 1;
    x.globalCompositeOperation = "source-in";
    x.fillStyle = cfg().color;
    x.fillRect(0, 0, soft.width, soft.height);
    sx.globalCompositeOperation = "source-in";
    sx.fillStyle = cfg().color;
    sx.fillRect(0, 0, sharp.width, sharp.height);
    return (frames[key] = { canvas: soft, sharp, w, h, foot, spans, bases: {} });
  }

  /** What an outline stands on: left and right end of its lowest part, as
   *  shares of its width, for a foot `up` of the way from the bottom. */
  function baseOf(o, up) {
    const key = Math.round(up * 100);
    if (o.bases[key] !== undefined) return o.bases[key];
    const last = Math.round(o.h * (1 - up));
    let from = o.w, to = 0;
    for (let y = Math.max(0, Math.floor(last - o.h * 0.1)); y < last; y++) {
      if (o.spans[y]) { from = Math.min(from, o.spans[y][0]); to = Math.max(to, o.spans[y][1]); }
    }
    return (o.bases[key] = to > from ? [from / o.w, to / o.w] : null);
  }

  /** True if nothing this box could cast would show on screen. The callers
   *  go through everything a kingdom owns, wherever on the map it is. */
  function offScreen(x, y, w, h) {
    return !!view && (x > view[0] || y > view[1] || x + w + tile * 1.5 < 0 || y + h + tile * 0.5 < 0);
  }

  /** A soft round spot, stretched to size wherever something touches ground. */
  let spot = null;
  function drawSpot(cx, cy, rx, ry) {
    if (!spot) {
      spot = makeCanvas(32, 32);
      const x = spot.getContext("2d"), g = x.createRadialGradient(16, 16, 0, 16, 16, 16);
      g.addColorStop(0, "rgba(0,0,0,1)"); g.addColorStop(0.45, "rgba(0,0,0,0.85)"); g.addColorStop(1, "rgba(0,0,0,0)");
      x.fillStyle = g; x.fillRect(0, 0, 32, 32);
      x.globalCompositeOperation = "source-in";
      x.fillStyle = cfg().color; x.fillRect(0, 0, 32, 32);
    }
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.drawImage(spot, cx - rx, cy - ry, rx * 2, ry * 2);
  }

  /**
   * Starts a frame. Returns false when there is nothing to cast (switched off),
   * in which case every other call here does nothing.
   */
  function begin(width, height, ts) {
    const c = cfg();
    const day = window.UI.daynight;
    const cycle = day.isEnabled();
    const sky = day.current();
    [reach, strength] = cycle ? [sky.shadowReach, sky.shadowStrength] : c.noCycle;
    // Under an overcast sky there is no one direction for light to come from.
    const weather = window.UI.weather && window.UI.weather.isEnabled() ? window.UI.weather.current() : null;
    if (weather) strength *= 1 - c.rainFade * Math.min(1, Math.max(weather.rain, weather.storm));
    on = c.enabled && strength > 0.01;
    if (!on) return false;
    tile = ts;
    view = [width, height];
    startLayer(0, Math.ceil(width * SCALE), Math.ceil(height * SCALE));
    return true;
  }

  /**
   * Something painted standing up, whose sprite is drawn at (x, y, w, h).
   *   foot     where it meets the ground, as a share of h up from the bottom;
   *            left out, it is the lowest painted row
   *   patch    how much of h, up from that row, is ground painted with it
   *   contact  false for no dark patch at the foot
   *   alpha    for something fading out
   *   cut      an outline somebody else made, used instead of image and f:
   *            { canvas, x, y, w, h, margin, base }, see unitanim.js
   *   flip     draw it the other way round (`base` is already as drawn)
   */
  function upright(image, f, x, y, w, h, { foot, patch = 0, contact = true, alpha = 1, cut, flip } = {}) {
    if (!on || alpha <= 0 || offScreen(x, y, w, h)) return;
    const o = cut || outlineOf(image, f), margin = cut ? cut.margin : MARGIN;
    const up = foot === undefined ? o.foot + patch : foot;
    const footY = y + h * (1 - up);
    const { rise, maxLength, contactSize } = cfg();
    pen.globalAlpha = alpha;
    const base = contact && (cut ? cut.base : baseOf(o, up));
    if (base) {
      const half = (base[1] - base[0]) * w / 2 * contactSize;
      drawSpot(x + (base[0] + base[1]) / 2 * w + half * 0.12, footY, half, Math.min(half * 0.36, tile * 0.13));
    }
    // A tall tower's shadow stops at maxLength, or at dusk it would cross
    // several tiles and stop looking like it belongs to the tower.
    const r = Math.min(reach, maxLength * tile / Math.max(1, h * (1 - up)));
    pen.setTransform(scale, 0, -r * scale, rise * scale, r * footY * scale, footY * (1 - rise) * scale);
    // Only what is above the foot: the rest is ground the sprite brings along.
    const rows = Math.min(o.h + margin * 2, margin + o.h * (1 - up)), cols = o.w + margin * 2;
    const sx = w / o.w, sy = h / o.h;
    if (flip) pen.transform(-1, 0, 0, 1, 2 * x + w, 0);
    pen.drawImage(o.canvas, cut ? cut.x : 0, cut ? cut.y : 0, cols, rows,
      x - margin * sx, y - margin * sy, cols * sx, rows * sy);
    pen.globalAlpha = 1;
  }

  /** Something in the air above (cx, cy), w x h big. Its shadow stays right
   *  below it: far off to the side nobody would know whose it is. */
  function hover(image, f, cx, cy, w, h, alpha = 1) {
    if (!on || alpha <= 0 || offScreen(cx - w / 2, cy - h / 2, w, h)) return;
    const o = outlineOf(image, f), sx = w * 0.8 / o.w, sy = h * 0.3 / o.h;
    pen.globalAlpha = alpha;
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.drawImage(o.canvas, cx - o.canvas.width * sx / 2, cy - o.canvas.height * sy / 2, o.canvas.width * sx, o.canvas.height * sy);
    pen.globalAlpha = 1;
  }

  /** Whether a frame is painted clear of the ground, wings spread, rather than
   *  standing on it. */
  function isAloft(image, f) { return outlineOf(image, f).foot > 0.13; }

  /** What an outline seen from above casts at `height` tiles tall, as a picture
   *  of its own: a late game has hundreds of walls in view, all casting one of
   *  a few shapes. `wide` and `high` are its size in outlines. */
  function smearOf(o, height) {
    const now = `${height} ${sun()}`;
    if (o.smear && o.smear.of === now) return o.smear;
    const dx = sun() / SUN_STEPS * height * o.w, dy = cfg().rise * height * o.h;
    // Close enough together to run into one band even at the longest, and the
    // same number all day: one more or less shows as a small jump.
    const steps = Math.ceil(height / 0.08);
    const left = dx < 0 ? -dx : 0, w = Math.ceil(o.w + Math.abs(dx)), h = Math.ceil(o.h + dy);
    const canvas = o.smear ? o.smear.canvas : makeCanvas(w, h);
    canvas.width = w; canvas.height = h;
    const x = canvas.getContext("2d");
    // The unblurred outline, without its margin: wall art runs to the tile
    // edge, and soft ends would leave a pale notch between two pieces of wall.
    for (let k = 1; k <= steps; k++) {
      x.drawImage(o.sharp, MARGIN, MARGIN, o.w, o.h, left + dx * k / steps, dy - dy * k / steps, o.w, o.h);
    }
    return (o.smear = { of: now, canvas, left: left / o.w, top: dy / o.h, wide: w / o.w, high: h / o.h });
  }

  /** Something painted from above, `height` tiles tall. */
  function flat(image, f, x, y, w, h, height) {
    if (!on || offScreen(x, y, w, h)) return;
    const s = smearOf(outlineOf(image, f), height);
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.drawImage(s.canvas, x - s.left * w, y - s.top * h, s.wide * w, s.high * h);
  }

  /** Takes the shape of `canvas` back out of what has been cast so far, for
   *  things that are already part of the ground picture and would otherwise
   *  be darkened by their own shadow. */
  function clear(canvas, x, y, w, h) {
    if (!on) return;
    pen.setTransform(scale, 0, 0, scale, 0, 0);
    pen.globalCompositeOperation = "destination-out";
    pen.drawImage(canvas, x, y, w, h);
    pen.globalCompositeOperation = "source-over";
  }

  /** Which way and how far shadows fall, as a number that changes in small
   *  steps: a baked shadow is still right for as long as this stays the same. */
  function sun() { return Math.round(reach * SUN_STEPS); }

  /** Casts whatever `cast` casts onto a canvas of the caller's own instead,
   *  `ts` pixels to the tile, to be laid on the layer with place(). For things
   *  that never move: there can be hundreds in view. */
  function bake(canvas, ts, cast) {
    const keep = [pen, scale, tile, view];
    pen = canvas.getContext("2d"); scale = 1; tile = ts; view = null;
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.clearRect(0, 0, canvas.width, canvas.height);
    pen.imageSmoothingEnabled = true;
    cast();
    [pen, scale, tile, view] = keep;
  }

  /** Lays part of a baked canvas on the layer. On whole pixels, so that two
   *  side by side meet without a line between them. */
  function place(canvas, sx, sy, sw, sh, x, y, w, h) {
    if (!on) return;
    const x0 = Math.round(x * scale), y0 = Math.round(y * scale);
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.drawImage(canvas, sx, sy, sw, sh, x0, y0, Math.round((x + w) * scale) - x0, Math.round((y + h) * scale) - y0);
  }

  /** Lays everything cast so far over the map. `more`: there is another layer
   *  to come on top of it, and what is cast from here on goes there. */
  function finish(ctx, more) {
    if (!on) return;
    ctx.save();
    ctx.globalAlpha = strength;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(layer, 0, 0, layer.width / SCALE, layer.height / SCALE);
    ctx.restore();
    if (more) startLayer(layers.indexOf(layer) + 1, layer.width, layer.height);
  }

  window.UI.shadows = { begin, upright, hover, isAloft, flat, clear, sun, bake, place, finish };
})();
