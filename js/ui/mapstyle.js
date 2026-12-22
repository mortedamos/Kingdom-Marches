/**
 * MAP STYLE LAYERS
 * ----------------
 * The three whole-map layers that make the board read as one painted place
 * instead of a grid of squares (2026-12-21, "map cleanup"):
 *
 *   1. LAND LIGHT -- a very soft, large-scale light/shade variation washed
 *      over the ground, so a wide field of one terrain isn't a flat sheet
 *      of repeated tiles.
 *   2. TERRITORY  -- a glow hugging the inside of each kingdom's real
 *      border plus a crisp rounded line along it. Replaces a flat 45% tint
 *      over every owned tile, which buried the terrain art (Human purple
 *      over grass came out grey).
 *   3. FOG        -- textured, soft-edged cover over unexplored land, and
 *      the dimming over explored-but-not-visible land.
 *
 * PURELY COSMETIC: reads game state, never writes it. Every dial is in
 * js/data/config.js's view.mapStyle.
 *
 * HOW IT STAYS CHEAP
 * Each layer is a small offscreen canvas at PX texels per TILE (not per
 * screen pixel), stretched over the map with one drawImage per frame. So the
 * per-frame cost doesn't depend on how intricate the borders are, and zoom
 * or pan costs nothing extra. sync() compares this frame's visibility and
 * ownership against what is already baked, and re-bakes only the tiles that
 * changed (plus their neighbors, since every falloff here reaches less than
 * one tile).
 *
 * WHAT THE VIEWER IS ALLOWED TO KNOW
 * Ownership is only read for tiles the viewer can currently see. An edge
 * against a tile they can't see is left open rather than drawn, because
 * drawing it would reveal whether that hidden tile is claimed.
 */

window.UI = window.UI || {};

(function () {
  const cfg = () => window.GameConfig.view.mapStyle;

  // Texels per tile in the baked layers. 8 is enough for a smooth ramp at
  // maximum zoom; the crisp part (the border line) is drawn as a vector.
  const PX = 8;

  // Per-tile view states.
  const UNEXPLORED = 0, REMEMBERED = 1, VISIBLE = 2;
  // Per-tile ownership codes: 0 = seen and unowned, 1..n = owned by civ n-1.
  const UNKNOWN = 255;

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------
  function parseHex(hex) {
    return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  }

  const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

  function hash2(x, y, seed) {
    let h = (Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed >>> 0, 2246822519)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  /** Smooth 0-1 value noise. Deterministic from the map seed, so the light
   *  and the fog texture are the same every time a map is loaded. */
  function noise(x, y, seed) {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const u = smooth(x - x0), v = smooth(y - y0);
    const a = hash2(x0, y0, seed), b = hash2(x0 + 1, y0, seed);
    const c = hash2(x0, y0 + 1, seed), d = hash2(x0 + 1, y0 + 1, seed);
    return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
  }

  /** The colour a kingdom's border is drawn in. Separate from race.color
   *  (UI accents, unit shadows), which is muted on purpose and disappears
   *  against the terrain that race tends to live on -- Dwarf bronze on
   *  hills, Elf green on grass. */
  function borderColorFor(raceId) {
    const race = window.GameData.getRace(raceId);
    return (race && (race.borderColor || race.color)) || "#888888";
  }

  function makeLayer(w, h) {
    const canvas = document.createElement("canvas");
    canvas.width = w * PX;
    canvas.height = h * PX;
    const ctx = canvas.getContext("2d");
    return { canvas, ctx, img: ctx.createImageData(canvas.width, canvas.height) };
  }

  /** Distance (in tiles) from point (px,py) to the square of tile (tx,ty). */
  function distToTile(px, py, tx, ty) {
    const dx = Math.max(tx - px, 0, px - tx - 1);
    const dy = Math.max(ty - py, 0, py - ty - 1);
    return dx === 0 ? dy : dy === 0 ? dx : Math.hypot(dx, dy);
  }

  // ---------------------------------------------------------------------
  // Cache -- one map at a time
  // ---------------------------------------------------------------------
  let S = null;

  function ensureState(gameState) {
    const map = gameState.map;
    if (S && S.map === map) return S;
    const n = map.width * map.height;
    S = {
      map, W: map.width, H: map.height,
      seed: (gameState.seed || 0) >>> 0,
      // 254 = "never baked", so the first sync() sees every tile as changed.
      view: new Uint8Array(n).fill(254),
      own: new Uint8Array(n).fill(254),
      eff: new Uint8Array(n).fill(254),
      fog: makeLayer(map.width, map.height),
      glow: makeLayer(map.width, map.height),
      light: null,
      borders: [],
      civIds: [],
    };
    return S;
  }

  /** Re-bakes every tile within one step of a changed one, then uploads just
   *  the rectangle that covers them. */
  function rebake(layer, changed, bakeTile) {
    if (!changed.length) return;
    const { W, H } = S;
    const dirty = new Uint8Array(W * H);
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (const i of changed) {
      const cx = i % W, cy = (i / W) | 0;
      for (let y = Math.max(0, cy - 1); y <= Math.min(H - 1, cy + 1); y++) {
        for (let x = Math.max(0, cx - 1); x <= Math.min(W - 1, cx + 1); x++) {
          const j = y * W + x;
          if (dirty[j]) continue;
          dirty[j] = 1;
          bakeTile(x, y, layer.img.data);
          if (x < x0) x0 = x; if (x > x1) x1 = x;
          if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
    }
    layer.ctx.putImageData(layer.img, 0, 0,
      x0 * PX, y0 * PX, (x1 - x0 + 1) * PX, (y1 - y0 + 1) * PX);
  }

  /** Neighbors of (x,y) (including diagonals) that satisfy `test(index)`. */
  function neighborsWhere(x, y, test) {
    const { W, H } = S;
    const out = [];
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        if (test(ny * W + nx)) out.push([nx, ny]);
      }
    }
    return out;
  }

  function nearest(px, py, tiles) {
    let d = Infinity;
    for (const [tx, ty] of tiles) d = Math.min(d, distToTile(px, py, tx, ty));
    return d;
  }

  // ---------------------------------------------------------------------
  // Fog
  // ---------------------------------------------------------------------

  /** Like nearest(), but where fog lies on two sides of a tile the corner
   *  between them is filled in, so a staircase of explored tiles reads as a
   *  wavy edge. Sides and diagonals are kept apart because blending them all
   *  would put a bump at every tile along a straight edge. */
  function fogDistance(px, py, tx, ty, tiles, k) {
    let a = Infinity, b = Infinity, c = Infinity;
    for (const [nx, ny] of tiles) {
      const d = distToTile(px, py, nx, ny);
      if (nx === tx) a = Math.min(a, d);
      else if (ny === ty) b = Math.min(b, d);
      else c = Math.min(c, d);
    }
    let d = Math.min(a, b);
    if (k > 0 && a < Infinity && b < Infinity) {
      const h = Math.max(k - Math.abs(a - b), 0) / k;
      d -= h * h * k * 0.25;
    }
    return Math.max(0, Math.min(d, c));
  }

  function bakeFogTile(tx, ty, data) {
    const { W, view, seed } = S;
    const c = cfg().fog;
    const [fr, fg, fb] = S.fogRgb || (S.fogRgb = parseHex(c.color));
    const [mr, mg, mb] = S.memRgb || (S.memRgb = parseHex(c.rememberedColor));
    const v = view[ty * W + tx];
    const unexplored = v === UNEXPLORED ? [] : neighborsWhere(tx, ty, (j) => view[j] === UNEXPLORED);
    // The dimming ramps across the seen/remembered line instead of jumping,
    // centered on it so neither side is misrepresented by much.
    const across = v === UNEXPLORED ? []
      : neighborsWhere(tx, ty, (j) => view[j] === (v === VISIBLE ? REMEMBERED : VISIBLE));
    const ramp = c.rememberedFeather;

    for (let sy = 0; sy < PX; sy++) {
      for (let sx = 0; sx < PX; sx++) {
        const px = tx + (sx + 0.5) / PX, py = ty + (sy + 0.5) / PX;
        const o = ((ty * PX + sy) * W * PX + tx * PX + sx) * 4;

        let cover = 0;
        if (v === UNEXPLORED) cover = 1;
        else if (unexplored.length) {
          const d = fogDistance(px, py, tx, ty, unexplored, c.cornerFill);
          // Noise stretches and shrinks the falloff so the edge wanders
          // rather than tracing the tile squares. Capped at one tile because
          // only the immediate neighbors are looked at.
          const reach = Math.min(1, c.featherTiles * (0.3 + 1.1 * smooth(noise(px * 0.9, py * 0.9, seed ^ 0x51ed))));
          cover = smooth(1 - d / reach);
        }

        let dim = 0;
        if (cover < 1) {
          if (across.length) {
            const d = nearest(px, py, across) * (v === VISIBLE ? -1 : 1);
            dim = c.rememberedAlpha * smooth(0.5 + d / ramp);
          } else if (v === REMEMBERED) dim = c.rememberedAlpha;
        }

        const under = dim * (1 - cover);
        const a = cover + under;
        if (a <= 0) { data[o + 3] = 0; continue; }
        const t = cover > 0
          ? (noise(px * 0.28, py * 0.28, seed ^ 0x9e37) * 0.65 + noise(px * 0.8, py * 0.8, seed ^ 0x79b9) * 0.35 - 0.5) * 2 * c.texture
          : 0;
        data[o] = ((fr + t * 0.7) * cover + mr * under) / a;
        data[o + 1] = ((fg + t * 0.8) * cover + mg * under) / a;
        data[o + 2] = ((fb + t) * cover + mb * under) / a;
        data[o + 3] = Math.round(a * 255);
      }
    }
  }

  // ---------------------------------------------------------------------
  // Territory
  // ---------------------------------------------------------------------
  function bakeGlowTile(tx, ty, data) {
    const { W, own, eff, civRgb } = S;
    const c = cfg().territory;
    const i = ty * W + tx;
    const who = own[i];
    const owned = who > 0 && who !== UNKNOWN;
    // "Foreign" excludes tiles the viewer can't see (see the header) and
    // small pockets inside the realm, which only get the quiet line.
    const foreign = owned ? neighborsWhere(tx, ty, (j) => own[j] !== UNKNOWN && eff[j] !== who) : [];
    const rgb = owned ? civRgb[who] : null;
    for (let sy = 0; sy < PX; sy++) {
      for (let sx = 0; sx < PX; sx++) {
        const o = ((ty * PX + sy) * W * PX + tx * PX + sx) * 4;
        if (!owned) { data[o + 3] = 0; continue; }
        let a = c.interiorAlpha;
        if (foreign.length) {
          const d = nearest(tx + (sx + 0.5) / PX, ty + (sy + 0.5) / PX, foreign);
          const k = Math.max(0, 1 - d / c.glowWidth);
          a += c.glowAlpha * k * k;
        }
        data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2];
        data[o + 3] = Math.round(Math.min(1, a) * 255);
      }
    }
  }

  /**
   * Fills S.eff: ownership with small enclosed gaps folded into the realm
   * around them. A kingdom's fill-in leaves scattered one- and two-tile
   * gaps for many turns; giving each a full glowing border made the middle
   * of a realm the busiest part of the map. They still show, as a thin line.
   *
   * Gaps join diagonally (8-way) because traceBorders keeps owned tiles that
   * only touch at a corner separate -- the two rules have to agree.
   */
  function foldPockets(own, eff) {
    const { W, H } = S;
    const max = cfg().territory.maxPocketTiles;
    eff.set(own);
    const seen = new Uint8Array(W * H);
    for (let i = 0; i < own.length; i++) {
      if (own[i] !== 0 || seen[i]) continue;
      const tiles = [i];
      seen[i] = 1;
      let around = 0, enclosed = true;
      for (let q = 0; q < tiles.length; q++) {
        const cx = tiles[q] % W, cy = (tiles[q] / W) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) { enclosed = false; continue; }
            const j = ny * W + nx;
            if (own[j] === 0) {
              if (!seen[j]) { seen[j] = 1; tiles.push(j); }
            } else if (own[j] === UNKNOWN || (around && around !== own[j])) enclosed = false;
            else around = own[j];
          }
        }
      }
      if (enclosed && around && tiles.length <= max) for (const j of tiles) eff[j] = around;
    }
  }

  // Directions run clockwise with the owned side always on the right:
  // 0 = east (a tile's top edge), 1 = south, 2 = west, 3 = north.
  const INWARD = [[0, 1], [-1, 0], [0, -1], [1, 0]];

  /**
   * Joins loose border edges into runs and adds them to `path` (in tile
   * units) as lines pulled slightly inside the realm, with rounded corners.
   * A run is closed when it goes all the way round, or left open where it
   * meets land the viewer can't see or the edge of the map.
   */
  function traceBorders(edges, path) {
    const { inset, cornerRadius } = cfg().territory;
    const stride = S.W + 1;
    const startsAt = new Map();
    edges.forEach((e, k) => {
      const key = e.y0 * stride + e.x0;
      if (!startsAt.has(key)) startsAt.set(key, []);
      startsAt.get(key).push(k);
    });
    const next = new Int32Array(edges.length).fill(-1);
    const prev = new Int32Array(edges.length).fill(-1);
    // Right turns claim their partner first: where two owned tiles touch
    // only at a corner, that keeps each one's outline its own.
    for (const turn of [1, 0, 3]) {
      edges.forEach((e, k) => {
        if (next[k] !== -1) return;
        for (const m of startsAt.get(e.y1 * stride + e.x1) || []) {
          if (prev[m] === -1 && edges[m].dir === (e.dir + turn) % 4) { next[k] = m; prev[m] = k; return; }
        }
      });
    }

    const used = new Uint8Array(edges.length);
    const walk = (first, closed) => {
      const pts = [];
      let k = first;
      if (!closed) {
        const e = edges[k], n = INWARD[e.dir];
        pts.push([e.x0 + n[0] * inset, e.y0 + n[1] * inset]);
      }
      for (;;) {
        used[k] = 1;
        const e = edges[k], m = next[k];
        if (m === -1) {
          const n = INWARD[e.dir];
          pts.push([e.x1 + n[0] * inset, e.y1 + n[1] * inset]);
          break;
        }
        if (edges[m].dir !== e.dir) {
          const a = INWARD[e.dir], b = INWARD[edges[m].dir];
          pts.push([e.x1 + (a[0] + b[0]) * inset, e.y1 + (a[1] + b[1]) * inset]);
        }
        if (m === first) break;
        k = m;
      }
      if (closed) {
        const last = pts[pts.length - 1];
        path.moveTo((last[0] + pts[0][0]) / 2, (last[1] + pts[0][1]) / 2);
        pts.forEach((p, q) => {
          const to = pts[(q + 1) % pts.length];
          path.arcTo(p[0], p[1], to[0], to[1], cornerRadius);
        });
        path.closePath();
      } else {
        path.moveTo(pts[0][0], pts[0][1]);
        for (let q = 1; q < pts.length - 1; q++) {
          path.arcTo(pts[q][0], pts[q][1], pts[q + 1][0], pts[q + 1][1], cornerRadius);
        }
        const end = pts[pts.length - 1];
        path.lineTo(end[0], end[1]);
      }
    };
    for (let k = 0; k < edges.length; k++) if (!used[k] && prev[k] === -1) walk(k, false);
    for (let k = 0; k < edges.length; k++) if (!used[k]) walk(k, true);
  }

  function rebuildBorders() {
    const { W, H, own, eff, civIds, civColor } = S;
    const main = civIds.map(() => []), quiet = civIds.map(() => []);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const who = own[y * W + x];
        if (!who || who === UNKNOWN) continue;
        const side = (nx, ny, x0, y0, x1, y1, dir) => {
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
          const j = ny * W + nx;
          if (own[j] === who || own[j] === UNKNOWN) return;
          (eff[j] === who ? quiet : main)[who - 1].push({ x0, y0, x1, y1, dir });
        };
        side(x, y - 1, x, y, x + 1, y, 0);
        side(x + 1, y, x + 1, y, x + 1, y + 1, 1);
        side(x, y + 1, x + 1, y + 1, x, y + 1, 2);
        side(x - 1, y, x, y + 1, x, y, 3);
      }
    }
    S.borders = [];
    civIds.forEach((id, k) => {
      if (!main[k].length && !quiet[k].length) return;
      const b = { color: civColor[k + 1], main: new Path2D(), quiet: new Path2D() };
      traceBorders(main[k], b.main);
      traceBorders(quiet[k], b.quiet);
      S.borders.push(b);
    });
  }

  // ---------------------------------------------------------------------
  // Per-frame entry points (called from render.js, in this order)
  // ---------------------------------------------------------------------

  /** Brings the baked layers up to date. Cheap when nothing changed: one
   *  pass over the tiles comparing small integers. */
  function sync(gameState, visible, explored, showTerritory) {
    ensureState(gameState);
    const { map, W, H, view, own } = S;
    const n = W * H;

    const viewChanged = [];
    S.anyFog = false;
    for (let i = 0; i < n; i++) {
      const v = visible.has(i) ? VISIBLE : explored.has(i) ? REMEMBERED : UNEXPLORED;
      if (v !== VISIBLE) S.anyFog = true;
      if (v !== view[i]) { view[i] = v; viewChanged.push(i); }
    }
    rebake(S.fog, viewChanged, bakeFogTile);

    if (!showTerritory) return;
    const civIds = Object.keys(gameState.civs);
    if (civIds.join() !== S.civIds.join()) {
      S.civIds = civIds;
      S.civColor = [null, ...civIds.map((id) => borderColorFor(gameState.civs[id].raceId))];
      S.civRgb = S.civColor.map((c) => (c ? parseHex(c) : null));
      // Codes and colours may now mean a different kingdom: start over.
      own.fill(254);
      S.baked = null;
    }
    const code = new Map(civIds.map((id, k) => [id, k + 1]));
    let ownChanged = false;
    for (let i = 0; i < n; i++) {
      const t = map.tiles[i];
      const o = view[i] !== VISIBLE ? UNKNOWN
        : t.status === "owned" ? (code.get(t.ownerCivId) || 0) : 0;
      if (o !== own[i]) { own[i] = o; ownChanged = true; }
    }
    if (!ownChanged) return;
    // Compare against what was last BAKED, not last frame's ownership: a
    // pocket opening or closing changes eff on tiles whose owner didn't move.
    const before = S.baked || new Int32Array(n).fill(-1);
    foldPockets(own, S.eff);
    const glowChanged = [];
    for (let i = 0; i < n; i++) {
      const b = (own[i] << 8) | S.eff[i];
      if (b !== before[i]) { before[i] = b; glowChanged.push(i); }
    }
    S.baked = before;
    rebake(S.glow, glowChanged, bakeGlowTile);
    rebuildBorders();
  }

  function stretch(ctx, canvas, offsetX, offsetY, ts) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, offsetX, offsetY, S.W * ts, S.H * ts);
    ctx.restore();
  }

  /** Large soft patches of warm light and cool shade across the ground. */
  function drawLandLight(ctx, offsetX, offsetY, ts) {
    const c = cfg().landLight;
    if (!c.enabled) return;
    if (!S.light) {
      const layer = makeLayer(S.W, S.H);
      const d = layer.img.data, w = S.W * PX;
      const warm = parseHex(c.lightColor), cool = parseHex(c.shadeColor);
      for (let y = 0; y < S.H * PX; y++) {
        for (let x = 0; x < w; x++) {
          const u = x / PX / c.patchTiles, v = y / PX / c.patchTiles;
          const k = (noise(u, v, S.seed ^ 0x3c6e) * 0.7 + noise(u * 2.3, v * 2.3, S.seed ^ 0xa54f) * 0.3 - 0.5) * 2;
          const rgb = k > 0 ? warm : cool;
          const o = (y * w + x) * 4;
          d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2];
          d[o + 3] = Math.round(Math.min(1, Math.abs(k) * 1.5) * (k > 0 ? c.lightAlpha : c.shadeAlpha) * 255);
        }
      }
      layer.ctx.putImageData(layer.img, 0, 0);
      S.light = layer.canvas;
    }
    stretch(ctx, S.light, offsetX, offsetY, ts);
  }

  function drawTerritory(ctx, offsetX, offsetY, ts) {
    const c = cfg().territory;
    stretch(ctx, S.glow.canvas, offsetX, offsetY, ts);
    // Stroked in tile units; the floor keeps the line readable zoomed out.
    const width = Math.max(c.lineWidth, c.minLinePx / ts);
    ctx.save();
    ctx.translate(offsetX, offsetY);
    ctx.scale(ts, ts);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    // Every dark casing first, so where two realms meet neither one's casing
    // is painted over the other's colour.
    ctx.strokeStyle = `rgba(16, 11, 20, ${c.casingAlpha})`;
    ctx.lineWidth = width * 2;
    for (const b of S.borders) ctx.stroke(b.main);
    for (const b of S.borders) {
      ctx.strokeStyle = b.color;
      ctx.lineWidth = width;
      ctx.stroke(b.main);
      ctx.globalAlpha = c.pocketAlpha;
      ctx.lineWidth = width * 0.7;
      ctx.stroke(b.quiet);
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }

  /** Strokes the borders into the night's light mask (see daynight.js's
   *  buildLightMask), so their colour survives the blue wash. */
  function strokeNightBorders(ctx, offsetX, offsetY, ts) {
    const c = cfg().territory;
    if (!S || !(c.nightShine > 0)) return;
    ctx.translate(offsetX, offsetY);
    ctx.scale(ts, ts);
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.globalAlpha = c.nightShine;
    ctx.lineWidth = Math.max(c.lineWidth, c.minLinePx / ts) * 2;
    for (const b of S.borders) ctx.stroke(b.main);
  }

  function drawFog(ctx, offsetX, offsetY, ts) {
    if (S.anyFog) stretch(ctx, S.fog.canvas, offsetX, offsetY, ts);
  }

  // ---------------------------------------------------------------------
  // Flavor-prop placement
  // ---------------------------------------------------------------------
  const propBounds = new WeakMap(); // image -> content box in 0-1 frame units

  /** Opaque bounds of a prop's art. The PNGs all park a small subject in one
   *  corner of an otherwise empty tile, so this is what makes it possible to
   *  move one without knowing how it was authored. */
  function boundsOf(image, f) {
    let b = propBounds.get(image);
    if (b) return b;
    b = { x0: 0, y0: 0, x1: 1, y1: 1 };
    try {
      const c = document.createElement("canvas");
      c.width = f.sw; c.height = f.sh;
      const x = c.getContext("2d", { willReadFrequently: true });
      x.drawImage(image, f.sx, f.sy, f.sw, f.sh, 0, 0, f.sw, f.sh);
      const d = x.getImageData(0, 0, f.sw, f.sh).data;
      let x0 = f.sw, y0 = f.sh, x1 = -1, y1 = -1;
      for (let j = 0; j < f.sh; j++) {
        for (let i = 0; i < f.sw; i++) {
          if (d[(j * f.sw + i) * 4 + 3] < 24) continue;
          if (i < x0) x0 = i; if (i > x1) x1 = i;
          if (j < y0) y0 = j; if (j > y1) y1 = j;
        }
      }
      if (x1 >= 0) b = { x0: x0 / f.sw, y0: y0 / f.sh, x1: (x1 + 1) / f.sw, y1: (y1 + 1) / f.sh };
    } catch (_) { /* unreadable image: leave the prop where it was drawn */ }
    propBounds.set(image, b);
    return b;
  }

  /** Offset (in tiles) that moves a prop from its authored corner to one of
   *  the tile's four corners, nudged a little. Corners only, never the
   *  middle -- that's where a unit stands. `h` is a stable per-tile hash. */
  function propOffset(image, f, h) {
    const b = boundsOf(image, f);
    const w = b.x1 - b.x0, t = b.y1 - b.y0;
    const nudge = (k) => ((h >>> k) & 15) / 15 * 0.14;
    const slackX = Math.max(0, 1 - w), slackY = Math.max(0, 1 - t);
    const x = (h & 1) ? slackX - Math.min(slackX, 0.02 + nudge(4)) : Math.min(slackX, 0.02 + nudge(4));
    const y = (h & 2) ? slackY - Math.min(slackY, 0.02 + nudge(8)) : Math.min(slackY, 0.02 + nudge(8));
    return { dx: x - b.x0, dy: y - b.y0 };
  }

  window.UI.mapstyle = {
    sync, drawLandLight, drawTerritory, strokeNightBorders, drawFog,
    propOffset, borderColorFor, noise, hash2,
  };
})();
