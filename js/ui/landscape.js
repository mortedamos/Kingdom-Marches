/**
 * LANDSCAPE -- the natural-looking ground (2026-12-22)
 * ----------------------------------------------------
 * Draws all LAND terrain as one continuous picture instead of one framed
 * picture per tile: terrain edges and coastlines wander instead of following
 * the grid, and trees, mounds and peaks are scattered in clusters that cross
 * from tile to tile. Rivers (rivers.js) are painted into it as well, before
 * the trees and peaks, which is why they pass behind those. The waves are
 * still render.js's own (drawWaterTile); this lays the land over them, and the
 * deep-water shading under them.
 *
 * NO NEW ART. The tile PNGs each hold a few objects on a flat ground colour,
 * so the objects are lifted off that colour once at load and reused as
 * separate sprites. js/data/terrain.js's TERRAIN_DECALS says where they are.
 *
 * HOW IT STAYS CHEAP
 * Terrain never changes during a game, so the ground is baked into cached
 * canvases of CHUNK x CHUNK tiles and a frame only has to stretch those over
 * the map. A chunk is baked the first time it is needed, and again only when
 * something the trees have to stand clear of appears or goes (a road, a city,
 * a resource) or when the viewer learns about more land.
 *
 * WHAT THE VIEWER IS ALLOWED TO KNOW
 * Everything here is driven by what `lookAt` returns: the live tile if it is
 * in view, the remembered snapshot if it was seen before, null if never. An
 * unknown tile contributes nothing, not even a tree leaning over the edge,
 * and a road built out of sight doesn't open a gap in a remembered forest.
 *
 * PURELY COSMETIC: reads game state, never writes it. A tile's MIDDLE always
 * shows its own terrain -- only the outer part of a tile can be overlapped --
 * so what a tile is stays readable. Dials are in config's view.landscape.
 */

window.UI = window.UI || {};

(function () {
  const cfg = () => window.GameConfig.view.landscape;

  const CHUNK = 4;   // tiles per side of one baked canvas
  const RES = 64;    // baked pixels per tile -- the terrain art's own size
  const PAD = 4;     // baked margin around it, so shrunk copies blend right to the rim
  const MASK = 16;   // terrain-edge samples per tile
  const SHADE = 20;  // baked pixels per tile for shadows, which are soft anyway
  const REACH = 1;   // tiles around a chunk whose shadows can fall into it
  const RECASTS = 500; // trees and peaks whose shadows may follow the sun per frame
  const WHOLE = { sx: 0, sy: 0, sw: RES, sh: RES }; // a lifted object's frame

  // Bits of what is known about a tile that the ground has to react to.
  const KNOWN = 1, ROAD = 2, ICON = 4, SITE = 8;

  // Extra layers after the land ones, for what the sea is at a point.
  const SEA = ["coast", "ocean"];

  const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
  const noise = (x, y, seed) => window.UI.mapstyle.noise(x, y, seed);
  const hash = (x, y, seed) => window.UI.mapstyle.hash2(x, y, seed);

  function makeCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    return c;
  }

  /** A canvas kept in ordinary memory instead of the graphics card's. Whatever
   *  is painted, used, wiped and painted again many times over belongs in one:
   *  on the card, each round waits for the one before. */
  function makeSheet(w, h) {
    const c = makeCanvas(w, h);
    c.getContext("2d", { willReadFrequently: true });
    return c;
  }

  // ---------------------------------------------------------------------
  // Lifting objects out of the tile art
  // ---------------------------------------------------------------------

  /** One 64x64 frame of a terrain tile, plus its flat ground colour (the
   *  median along the frame's border, which no object covers entirely). */
  function readFrame(variant) {
    const c = makeSheet(RES, RES), x = c.getContext("2d");
    const { frameWidth, frameHeight } = variant.manifest;
    x.drawImage(variant.image, 0, 0, frameWidth, frameHeight, 0, 0, RES, RES);
    const img = x.getImageData(0, 0, RES, RES);
    const channels = [[], [], []];
    for (let p = 1; p < RES - 1; p++) {
      for (const [a, b] of [[p, 1], [p, RES - 2], [1, p], [RES - 2, p]]) {
        const o = (b * RES + a) * 4;
        for (let k = 0; k < 3; k++) channels[k].push(img.data[o + k]);
      }
    }
    const ground = channels.map((v) => v.sort((m, n) => m - n)[v.length >> 1]);
    return { img, ground };
  }

  /**
   * Returns the frame with its ground colour removed. Soft parts (a shadow, a
   * mound fading into the land) come out part-transparent and keep the exact
   * look they had over that ground.
   *
   * `solid` fills in everything enclosed by the object, so a mound in front
   * properly hides the one behind instead of being see-through wherever its
   * colour happens to match the ground.
   */
  function liftOff(frame, { solid, edgeFade }) {
    const { img, ground } = frame;
    const src = img.data, n = RES * RES;
    const diff = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      diff[i] = Math.max(Math.abs(src[o] - ground[0]), Math.abs(src[o + 1] - ground[1]), Math.abs(src[o + 2] - ground[2]));
    }
    let outside = null;
    if (solid) {
      outside = new Uint8Array(n);
      const queue = [];
      const visit = (x, y) => {
        if (x < 0 || y < 0 || x >= RES || y >= RES) return;
        const i = y * RES + x;
        if (outside[i] || diff[i] > 12) return;
        outside[i] = 1;
        queue.push(i);
      };
      for (let p = 0; p < RES; p++) { visit(p, 0); visit(p, RES - 1); visit(0, p); visit(RES - 1, p); }
      while (queue.length) {
        const i = queue.pop(), x = i % RES, y = (i / RES) | 0;
        visit(x - 1, y); visit(x + 1, y); visit(x, y - 1); visit(x, y + 1);
      }
    }
    const c = makeSheet(RES, RES), ctx = c.getContext("2d");
    const out = ctx.createImageData(RES, RES);
    for (let i = 0; i < n; i++) {
      const o = i * 4, x = i % RES, y = (i / RES) | 0;
      let a = clamp01((diff[i] - 5) / 26);
      if (solid && !outside[i]) a = 1;
      if (a <= 0) continue;
      for (let k = 0; k < 3; k++) {
        out.data[o + k] = Math.max(0, Math.min(255, ground[k] + (src[o + k] - ground[k]) / a));
      }
      const rim = Math.min(x, y, RES - 1 - x, RES - 1 - y);
      out.data[o + 3] = 255 * a * (edgeFade ? clamp01(rim / edgeFade) : 1);
    }
    ctx.putImageData(out, 0, 0);
    return c;
  }

  /** One round tree out of a clump: the crown as a circle, the trunk as the
   *  strip under it, and a soft shadow of its own. Tinted copies keep a wood
   *  from being the same few trees over and over. */
  function cutTree(variant, spec, tint) {
    const s = 2, pad = 6; // cut at double size so the round edge stays smooth
    const w = Math.ceil(spec.r * 2 + pad * 2), h = Math.ceil(spec.foot - (spec.cy - spec.r) + pad * 2);
    const c = makeSheet(w * s, h * s), x = c.getContext("2d");
    const cx = w / 2, cy = pad + spec.r, foot = pad + spec.foot - (spec.cy - spec.r);
    x.scale(s, s);
    x.save();
    x.beginPath();
    x.arc(cx, cy, spec.r, 0, Math.PI * 2);
    x.rect(cx - 1.6, cy, 3.2, foot - cy);
    x.clip();
    x.drawImage(variant.image, 0, 0, RES, RES, cx - spec.cx, cy - spec.cy, RES, RES);
    x.restore();
    if (tint) {
      x.globalCompositeOperation = "source-atop";
      x.fillStyle = tint;
      x.fillRect(0, 0, w, h);
    }
    x.globalCompositeOperation = "destination-over";
    const g = x.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, "rgba(18,38,16,0.5)");
    g.addColorStop(0.55, "rgba(18,38,16,0.32)");
    g.addColorStop(1, "rgba(18,38,16,0)");
    x.translate(cx + 1.5, foot - 1);
    x.scale(spec.r * 1.15, spec.r * 0.5);
    x.fillStyle = g;
    x.fillRect(-1, -1, 2, 2);
    return { canvas: c, w: w / RES, h: h / RES, ax: cx / w, ay: (foot - 1) / h };
  }

  /** Everything cut from the art, or null until all of it has loaded. */
  let art = null;
  let artFailed = false;

  function loadArt() {
    if (art || artFailed) return art;
    const D = window.GameData.TERRAIN_DECALS;
    const pools = {};
    for (const id of Object.keys(D.ground)) {
      const list = [];
      for (let i = 0; ; i++) {
        const v = window.UI.sprites.pickDeterministic(`terrain/${id}`, i);
        if (!v || list.includes(v)) break;
        list.push(v);
      }
      if (!list.length) return null; // still loading
      pools[id] = list;
    }
    const byNumber = (id, k) => pools[id].find((v) => v.variantNumber === k);
    try {
      const made = { ground: D.ground, texture: {}, objects: {} };
      for (const [id, t] of Object.entries(D.textured)) {
        made.texture[id] = pools[id].map((v) => liftOff(readFrame(v), { edgeFade: t.drift ? 3 : 0 }));
      }
      for (const [name, list] of Object.entries(D.objects)) {
        made.objects[name] = list.filter((o) => byNumber(o.terrain, o.variant)).map((o) => ({
          canvas: liftOff(readFrame(byNumber(o.terrain, o.variant)), { solid: true, edgeFade: 5 }),
          w: 1, h: 1, ax: o.foot[0] / 64, ay: o.foot[1] / 64,
        }));
      }
      made.objects.tree = [];
      for (const spec of D.trees) {
        const v = byNumber("forest", spec.variant);
        if (v) for (const tint of D.treeTints) made.objects.tree.push(cutTree(v, spec, tint));
      }
      if (Object.values(made.objects).some((l) => !l.length)) throw new Error("terrain art incomplete");
      art = made;
    } catch (err) {
      // Art that can't be read or doesn't match TERRAIN_DECALS: the caller
      // falls back to plain tiles, which only need the PNGs themselves.
      console.warn("Landscape: using plain terrain tiles --", err);
      artFailed = true;
    }
    return art;
  }

  // ---------------------------------------------------------------------
  // Per-map state
  // ---------------------------------------------------------------------
  let S = null;

  function ensureState(gameState) {
    const map = gameState.map;
    if (S && S.map === map) return S;
    const T = window.GameData.TERRAIN;
    // Painting order, low ground first (see terrain.js's blendPriority).
    const order = Object.keys(T).filter((id) => !T[id].isWater)
      .sort((a, b) => T[a].blendPriority - T[b].blendPriority);
    const rank = Object.fromEntries(order.map((id, k) => [id, k]));
    S = {
      map, W: map.width, H: map.height, seed: (gameState.seed || 0) >>> 0, order, rank,
      layer: Int8Array.from(map.tiles, (t) => (T[t.terrain].isWater
        ? order.length + (T[t.terrain].isDeepWater ? 1 : 0) : rank[t.terrain])),
      mouths: [],
      facts: new Uint8Array(map.tiles.length),
      cut: new Uint8Array(map.tiles.length), // 1 = land tile with some sea in it
      chunks: new Map(),
      cols: Math.ceil(map.width / CHUNK), rows: Math.ceil(map.height / CHUNK),
      obstacles: new Map(),
      shown: [], // [chunk, column, row] on screen this frame
      shadeTurn: 0,
      aheadDone: false, // all known land is painted, seen or not
    };
    return S;
  }

  /** Layer of a tile: the land ones in painting order, then SEA. -1 for one
   *  the viewer doesn't know, or off the map. */
  function layerAt(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= S.W || ty >= S.H) return -1;
    const i = ty * S.W + tx;
    return S.facts[i] & KNOWN ? S.layer[i] : -1;
  }

  // ---------------------------------------------------------------------
  // Where one terrain ends and the next begins
  // ---------------------------------------------------------------------
  const weight = new Float32Array(16);

  /**
   * Fills `weight` with how strongly each terrain layer claims the point
   * (px,py), in tiles. Between tile centers the claim passes from one tile to
   * the next, which rounds off corners and joins tiles that touch
   * diagonally; shifting the point by noise first is what makes the edge
   * wander. Returns false if nothing is known there.
   *
   * S.mouths holds the river mouths near the piece of map being worked on.
   * They pull the sea in, a little way up the river: a coast that wandered
   * seaward there would leave it ending on the beach.
   */
  function claimsAt(px, py) {
    const c = cfg();
    const own = layerAt(Math.floor(px), Math.floor(py));
    const qx = px + (noise(px * 1.55, py * 1.55, S.seed ^ 0x2f1d) - 0.5) * 2 * c.edgeWander - 0.5;
    const qy = py + (noise(px * 1.55, py * 1.55, S.seed ^ 0x77a3) - 0.5) * 2 * c.edgeWander - 0.5;
    const x0 = Math.floor(qx), y0 = Math.floor(qy);
    // Steeper than a plain blend, so rounding stays in the corners.
    const fx = clamp01((qx - x0 - 0.5) * 1.5 + 0.5), fy = clamp01((qy - y0 - 0.5) * 1.5 + 0.5);
    weight.fill(0);
    let any = false;
    for (let k = 0; k < 4; k++) {
      const w = (k & 1 ? fx : 1 - fx) * (k & 2 ? fy : 1 - fy);
      if (w <= 0) continue;
      let l = layerAt(x0 + (k & 1), y0 + (k >> 1));
      if (l < 0) l = own; // what the viewer doesn't know has no say
      if (l < 0) continue;
      weight[l] += w;
      any = true;
    }
    if (any) {
      for (const m of S.mouths) {
        const d = Math.hypot(px - m.x, py - m.y);
        if (d < m.r) weight[S.order.length] += 2 * (1 - d / m.r);
      }
    }
    return any;
  }

  /** The land layer showing at a point, or -1 for sea. Same rule the ground
   *  is painted by, so a wood's trees stop where its forest floor does. */
  function layerShowing(px, py) {
    if (!claimsAt(px, py)) return -1;
    let total = 0, sum = 0;
    for (let k = 0; k < S.order.length + SEA.length; k++) total += weight[k];
    for (let k = S.order.length - 1; k >= 0; k--) {
      sum += weight[k];
      if (sum >= total * 0.5) return k;
    }
    return -1;
  }

  /**
   * How far a point in a swamp is above (positive) or below the bog's water
   * line, given how much of the point is swamp at all: pools keep away from
   * the edge. Two scales of noise, so a swamp has a wet part and a wooded
   * part, and pools rather than one lake. Squeezed top to bottom, like
   * everything else seen from this angle.
   */
  function bogDepth(px, py, share) {
    const region = noise(px * 0.45, py * 0.45, S.seed ^ 0x7e15);
    const local = noise(px * 1.25, py * 2.3, S.seed ^ 0x2c91) * 0.75 + noise(px * 3.1, py * 5.2, S.seed ^ 0x61d7) * 0.25;
    return local + (region - 0.5) * 0.6 - (1 - share) * 0.9 - (1 - cfg().bogWater);
  }

  // ---------------------------------------------------------------------
  // What trees and mounds have to stand clear of
  // ---------------------------------------------------------------------

  /** Keep-clear circles for one tile, as [x, y, radius, is it a river] in
   *  tiles. */
  function obstaclesFor(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= S.W || ty >= S.H) return [];
    const i = ty * S.W + tx;
    let list = S.obstacles.get(i);
    if (list) return list;
    list = [];
    const f = S.facts[i];
    if (f & KNOWN) {
      const cx = tx + 0.5, cy = ty + 0.5;
      if (f & SITE) list.push([cx, cy + 0.05, 0.42]);
      if (f & ICON) list.push([S.iconX(tx, ty), ty + 0.72, 0.24]);
      if (f & ROAD) {
        list.push([cx, cy, 0.11]);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = tx + dx, ny = ty + dy;
            if (nx < 0 || ny < 0 || nx >= S.W || ny >= S.H || !(S.facts[ny * S.W + nx] & ROAD)) continue;
            for (const t of [0.17, 0.34, 0.5]) list.push([cx + dx * t, cy + dy * t, 0.11]);
          }
        }
      }
      for (const p of window.UI.rivers.inTile(S.map, tx, ty).points) list.push([p.x, p.y, p.r + 0.02, true]);
    }
    S.obstacles.set(i, list);
    return list;
  }

  /** Whether an object's picture covers a point on the ground, going by a
   *  coarse copy of its outline. */
  const OUTLINE = 16;
  function standsAt(o, px, py) {
    const { sprite, scale } = o, w = sprite.w * scale, h = sprite.h * scale;
    const u = (px - o.x) / w + sprite.ax, v = (py - o.y) / h + sprite.ay;
    if (u < 0 || v < 0 || u >= 1 || v >= 1) return false;
    if (!sprite.outline) {
      const c = makeSheet(OUTLINE, OUTLINE), x = c.getContext("2d");
      x.drawImage(sprite.canvas, 0, 0, OUTLINE, OUTLINE);
      sprite.outline = x.getImageData(0, 0, OUTLINE, OUTLINE).data.filter((_, i) => i % 4 === 3);
    }
    return sprite.outline[Math.floor(v * OUTLINE) * OUTLINE + Math.floor(u * OUTLINE)] > 150;
  }

  /**
   * True if an object standing at (px,py) is in nothing's way: its footprint,
   * `half` wide, touches nothing it mustn't, and its picture covers none of a
   * river. `hides` lifts that last rule. Some must have it, or no river would
   * ever pass behind anything; if all did, a wood would swallow its rivers.
   */
  function isClear(px, py, half, sprite, scale, hides) {
    const tx = Math.floor(px), ty = Math.floor(py);
    const object = { x: px, y: py, sprite, scale };
    for (let y = ty - 1; y <= ty + 1; y++) {
      for (let x = tx - 1; x <= tx + 1; x++) {
        for (const [ox, oy, r, river] of obstaclesFor(x, y)) {
          // Footprints are wide and shallow, seen from above at an angle.
          const dx = Math.max(0, Math.abs(ox - px) - half), dy = (oy - py) * 1.15;
          if (dx * dx + dy * dy < r * r) return false;
          if (river && !hides && (standsAt(object, ox, oy + r * 0.7) || standsAt(object, ox, oy - r * 0.7))) return false;
        }
      }
    }
    return true;
  }

  // ---------------------------------------------------------------------
  // Scattering
  // ---------------------------------------------------------------------

  /**
   * The objects whose base stands in tile (tx,ty). Depends only on the map
   * seed and the facts about this tile and its neighbors, so two chunks that
   * share an object always agree about it.
   */
  function objectsFor(tx, ty, out) {
    if (layerAt(tx, ty) < 0) return;
    const c = cfg();
    const kinds = art.objects;
    const here = new Set();
    for (let y = ty - 1; y <= ty + 1; y++) for (let x = tx - 1; x <= tx + 1; x++) here.add(layerAt(x, y));
    const own = layerAt(tx, ty);
    const seed = S.seed;

    /** Tries one spot per cell of an n x n grid over the tile, each nudged at
     *  random -- even cover without a pattern. `place` returns an object or
     *  null. Returns how many were placed. */
    const scatter = (id, n, salt, jitter, place) => {
      const layer = S.rank[id];
      if (layer === undefined || !here.has(layer)) return 0;
      let count = 0;
      for (let j = 0; j < n; j++) {
        for (let i = 0; i < n; i++) {
          const gx = tx * n + i, gy = ty * n + j;
          const px = (gx + 0.5 + (hash(gx, gy, seed ^ salt) - 0.5) * jitter) / n;
          const py = (gy + 0.5 + (hash(gx, gy, seed ^ salt ^ 0x1b56) - 0.5) * jitter) / n;
          if (layerShowing(px, py) !== layer) continue;
          const o = place(px, py, hash(gx, gy, seed ^ salt ^ 0x6c8e), hash(gx, gy, seed ^ salt ^ 0x35d1));
          // Not a mound: too low for anything to pass behind, it would only
          // look like a gap in the river.
          const hides = (!o || o.relief !== "mound") && hash(gx, gy, seed ^ salt ^ 0x2ad7) < c.riverCover;
          if (!o || !isClear(px, py, o.half, o.sprite, o.scale, hides)) continue;
          out.push({ x: px, y: py, sprite: o.sprite, scale: o.scale, relief: o.relief });
          count++;
        }
      }
      return count;
    };
    const oneOf = (name, r) => kinds[name][Math.floor(r * kinds[name].length) % kinds[name].length];

    scatter("forest", 4, 0x11a7, 0.95, (px, py, r1, r2) => {
      const thick = noise(px * 0.55, py * 0.55, seed ^ 0x4d2b);
      if (r1 > c.forestDensity * (0.72 + 0.5 * thick)) return null;
      return { sprite: oneOf("tree", r2), scale: 0.82 + 0.4 * thick + 0.22 * ((r2 * 97) % 1), half: 0.06 };
    });

    // A small tree here and there where a river waters open grass.
    if (window.UI.rivers.inTile(S.map, tx, ty).points.length) {
      scatter("plains", 4, 0x2b9d, 0.95, (px, py, r1, r2) => {
        const off = window.UI.rivers.clearance(px, py);
        if (off > 0.2 || r1 > c.riversideTrees) return null;
        return { sprite: oneOf("tree", r2), scale: 0.5 + 0.3 * ((r2 * 97) % 1), half: 0.04 };
      });
    }

    // Groves on the drier ground, a few trees along the pools, none in them.
    scatter("swamp", 3, 0x5fd3, 0.95, (px, py, r1, r2) => {
      const depth = bogDepth(px, py, 1);
      if (depth > -0.05 || r1 > c.swampDensity * clamp01(0.35 - depth * 2.2)) return null;
      return { sprite: oneOf("swampTree", r2), scale: 0.5 + 0.38 * ((r2 * 61) % 1), half: 0.07 };
    });

    const relief = (id, name, salt, density, small, large, half) => {
      const layer = S.rank[id];
      const tall = S.isTallPeak(tx, ty);
      const place = (px, py, r1, r2) => {
        const high = noise(px * 0.6, py * 0.6, seed ^ salt ^ 0x0a5b);
        if (r1 > density * (0.6 + 0.8 * high)) return null;
        // render.js draws the tall peaks itself, over everything here, so
        // nothing may stand in front of one.
        if (tall && py - ty > 0.7) return null;
        let scale = small + (large - small) * (0.6 * high + 0.4 * ((r1 * 53) % 1));
        // Only the heart of a range gets the big ones: at the rim they would
        // lean over a neighbor of another kind and hide what it is.
        const reach = 0.3 * scale;
        if (layerShowing(px - reach, py) !== layer || layerShowing(px + reach, py) !== layer
            || layerShowing(px, py - reach * 2) !== layer) scale = Math.min(scale, small);
        return { sprite: oneOf(name, r2), scale, half, relief: name };
      };
      const placed = scatter(id, 2, salt, 0.8, place);
      // A hill or mountain tile always shows at least one, whatever the dice
      // said: these two decide where units can go. Beside the river, if there
      // is one: the first spot that is free, or else the driest of them.
      if (!placed && !tall && own === layer && !(S.facts[ty * S.W + tx] & SITE)) {
        const r = hash(tx, ty, seed ^ salt ^ 0x44c9), sprite = oneOf(name, r);
        let best = null, dry = -Infinity;
        for (let k = 0; k < 12; k++) {
          const x = tx + (k ? 0.15 + 0.7 * hash(tx, ty, seed ^ salt ^ (0x71 + k)) : 0.4 + r * 0.2);
          const y = ty + (k ? 0.3 + 0.6 * hash(tx, ty, seed ^ salt ^ (0x91 + k)) : 0.62);
          const scale = k < 6 ? small : small * 0.65; // no luck yet: a lesser one
          const free = isClear(x, y, half, sprite, scale, false);
          const room = free ? Infinity : window.UI.rivers.clearance(x, y);
          if (room > dry) { dry = room; best = { x, y, sprite, scale, relief: name }; }
          if (free) break;
        }
        out.push(best);
      }
    };
    relief("hills", "mound", 0x39e5, c.hillDensity, 0.75, 1.3, 0.14);
    relief("mountains", "peak", 0x4a17, c.mountainDensity, 0.85, 1.45, 0.12);
  }

  // ---------------------------------------------------------------------
  // Baking
  // ---------------------------------------------------------------------
  const SIZE = CHUNK * RES + PAD * 2;
  const EDGE = 2;    // samples beyond the chunk, enough to interpolate all of PAD
  const MSIZE = CHUNK * MASK + EDGE * 2;
  let easel = null, scratch = null, maskCanvas = null, maskImg = null;

  /** Cuts what is on the scratch canvas down to `cover` (0-255 per mask
   *  sample) and lays it on `ctx`. */
  function stamp(ctx, cover, alpha) {
    const px = maskImg.data, step = RES / MASK;
    for (let o = 0; o < cover.length; o++) px[o * 4 + 3] = cover[o];
    maskCanvas.getContext("2d").putImageData(maskImg, 0, 0);
    const sctx = scratch.getContext("2d");
    sctx.globalCompositeOperation = "destination-in";
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(maskCanvas, PAD - EDGE * step, PAD - EDGE * step, MSIZE * step, MSIZE * step);
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = false; // same size: smoothing only costs time
    ctx.drawImage(scratch, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 1;
  }

  /** Starts the scratch canvas off as one flat colour. */
  function flood(color) {
    const sctx = scratch.getContext("2d");
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, SIZE, SIZE);
    sctx.fillStyle = color;
    sctx.fillRect(0, 0, SIZE, SIZE);
    return sctx;
  }

  /** Lays what `fill` puts on the scratch canvas on `ctx`, wherever a stencil
   *  from rivers.js lets it through. `drop` moves a second copy of the stencil
   *  down by that many pixels, which leaves out a strip along upper edges. */
  function stencil(ctx, fill, sheet, alpha, drop) {
    const sctx = scratch.getContext("2d");
    sctx.globalCompositeOperation = "source-over";
    sctx.clearRect(0, 0, SIZE, SIZE);
    fill(sctx);
    sctx.globalCompositeOperation = "destination-in";
    sctx.drawImage(sheet, 0, 0, SIZE, SIZE);
    if (drop) sctx.drawImage(sheet, 0, drop, SIZE, SIZE);
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(scratch, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = 1;
  }

  const RIVER_PARTS = ["ground", "bank", "shade", "water", "light"];
  let riverTints = null;

  /**
   * What color each part of a river is across a chunk, one small picture per
   * part: every terrain's own (TERRAIN_DECALS.river), running into each other
   * where one terrain gives way to the next, and clear where there is no land.
   */
  function mixRiverTints(cover) {
    const looks = window.GameData.TERRAIN_DECALS.river;
    if (!riverTints) {
      riverTints = {};
      for (const part of RIVER_PARTS) {
        const canvas = makeSheet(MSIZE, MSIZE);
        riverTints[part] = { canvas, img: canvas.getContext("2d").createImageData(MSIZE, MSIZE) };
      }
    }
    const rgb = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
    const palette = S.order.map((id) => ({ ...looks[id], colors: RIVER_PARTS.map((part) => rgb(looks[id][part])) }));
    for (let o = 0; o < MSIZE * MSIZE; o++) {
      const mixed = RIVER_PARTS.map(() => [0, 0, 0]);
      let all = 0, wash = 0;
      for (let k = 0; k < cover.length; k++) {
        const share = cover[k][o] - (k + 1 < cover.length ? cover[k + 1][o] : 0);
        if (share <= 0) continue;
        all += share;
        wash += share * palette[k].groundAlpha;
        palette[k].colors.forEach((color, p) => { for (let c = 0; c < 3; c++) mixed[p][c] += color[c] * share; });
      }
      RIVER_PARTS.forEach((part, p) => {
        const px = riverTints[part].img.data;
        for (let c = 0; c < 3; c++) px[o * 4 + c] = all ? mixed[p][c] / all : 0;
        px[o * 4 + 3] = p ? all : wash;
      });
    }
    for (const { canvas, img } of Object.values(riverTints)) canvas.getContext("2d").putImageData(img, 0, 0);
  }

  /**
   * Paints a chunk's rivers. They lie in the ground, not on it: the land is
   * greener or wetter on both sides, then comes the bank, and the far one,
   * whose face is what you see from this angle, darkens the water below it.
   */
  function paintRiver(ctx, river, cover) {
    mixRiverTints(cover);
    const at = PAD - EDGE * RES / MASK, across = MSIZE * RES / MASK;
    const tint = (part) => (sctx) => sctx.drawImage(riverTints[part].canvas, at, at, across, across);
    stencil(ctx, tint("ground"), river.ground, 1);
    stencil(ctx, tint("bank"), river.bed, 0.8);
    stencil(ctx, tint("shade"), river.water, 1);
    stencil(ctx, tint("water"), river.water, 1, 2);
    stencil(ctx, tint("shade"), river.deep, 0.35);
    stencil(ctx, tint("light"), river.light, 0.5);
  }

  function bakeChunk(cx, cy, chunk) {
    const { order } = S;
    const x0 = cx * CHUNK, y0 = cy * CHUNK, layers = order.length;
    S.mouths = [];
    for (let ty = y0 - 2; ty <= y0 + CHUNK + 1; ty++) {
      for (let tx = x0 - 2; tx <= x0 + CHUNK + 1; tx++) {
        const l = layerAt(tx, ty);
        if (l < 0 || l >= layers) continue;
        for (const m of window.UI.rivers.inTile(S.map, tx, ty).mouths) if (layerAt(m.toX, m.toY) >= layers) S.mouths.push(m);
      }
    }
    if (!scratch) {
      easel = makeSheet(SIZE, SIZE); // the chunk being painted
      scratch = makeSheet(SIZE, SIZE);
      maskCanvas = makeSheet(MSIZE, MSIZE);
      maskImg = maskCanvas.getContext("2d").createImageData(MSIZE, MSIZE);
    }
    if (!chunk.sizes) chunk.sizes = [SIZE, SIZE / 2, SIZE / 4].map((s) => makeCanvas(s, s));
    const ctx = easel.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    // Which layers appear here, and how much of each sample is covered by
    // layer k OR ANYTHING ABOVE IT. Nesting them that way means the layers
    // can be painted bottom up with no gap ever showing between two.
    const cover = [];
    for (let k = 0; k < layers; k++) cover.push(new Uint8Array(MSIZE * MSIZE));
    const sand = new Uint8Array(MSIZE * MSIZE), foam = new Uint8Array(MSIZE * MSIZE), deep = new Uint8Array(MSIZE * MSIZE);
    const bog = [0, 1, 2].map(() => new Uint8Array(MSIZE * MSIZE)); // mud rim, water, sheen
    const swamp = S.rank.swamp;
    let anyBog = false;
    for (let ty = y0; ty < Math.min(S.H, y0 + CHUNK); ty++) {
      for (let tx = x0; tx < Math.min(S.W, x0 + CHUNK); tx++) S.cut[ty * S.W + tx] = 0;
    }
    const { edgeSoftness, beachWidth, foamWidth } = cfg();
    const soft = Math.max(0.01, edgeSoftness);
    // Claims change by about 1.5 per tile across an edge.
    const sandAt = 0.5 - beachWidth * 1.5, foamAt = sandAt - foamWidth * 1.5;
    let anyShore = false, anyDeep = false;
    for (let j = 0; j < MSIZE; j++) {
      for (let i = 0; i < MSIZE; i++) {
        const o = j * MSIZE + i;
        if (!claimsAt(x0 + (i - EDGE + 0.5) / MASK, y0 + (j - EDGE + 0.5) / MASK)) continue;
        let total = 0, sum = 0;
        for (let k = 0; k < layers + SEA.length; k++) total += weight[k];
        for (let k = layers - 1; k >= 0; k--) {
          sum += weight[k];
          cover[k][o] = 255 * clamp01((sum / total - 0.5) / soft + 0.5);
        }
        if (sum < total) {
          anyShore = anyShore || sum > 0;
          sand[o] = 255 * clamp01((sum / total - sandAt) / 0.08 + 0.5);
          foam[o] = 255 * clamp01((sum / total - foamAt) / 0.12 + 0.5);
          // Wide and gradual: the sea bed drops away, it has no edge.
          deep[o] = 255 * clamp01(((weight[layers + 1] / (total - sum)) - 0.5) / 0.9 + 0.5);
          anyDeep = anyDeep || deep[o] > 0;
          if (sand[o] < 255) {
            const tx = x0 + Math.floor((i - EDGE + 0.5) / MASK), ty = y0 + Math.floor((j - EDGE + 0.5) / MASK);
            if (i >= EDGE && j >= EDGE && i < EDGE + CHUNK * MASK && j < EDGE + CHUNK * MASK && tx < S.W && ty < S.H) S.cut[ty * S.W + tx] = 1;
          }
        } else sand[o] = foam[o] = 255;
        if (weight[swamp] > total * 0.5) {
          const depth = bogDepth(x0 + (i - EDGE + 0.5) / MASK, y0 + (j - EDGE + 0.5) / MASK, weight[swamp] / total);
          if (depth > -0.08) {
            anyBog = true;
            bog[0][o] = 255 * clamp01((depth + 0.08) / 0.07);
            bog[1][o] = 255 * clamp01(depth / 0.1 + 0.5);
            bog[2][o] = 255 * clamp01((depth - 0.05) / 0.12);
          }
        }
      }
    }
    const full = (k) => cover[k].every((v) => v === 255);
    const used = (k) => cover[k].some((v) => v > 0);
    let bottom = 0;
    for (let k = layers - 1; k > 0; k--) if (full(k)) { bottom = k; break; }

    // Deep water is only shading, so the small mask itself is enough -- it
    // goes under the waves, stretched over the chunk.
    chunk.deep = null;
    if (anyDeep) {
      chunk.deep = makeCanvas(MSIZE, MSIZE);
      const dctx = chunk.deep.getContext("2d");
      const img = dctx.createImageData(MSIZE, MSIZE);
      const color = window.GameData.TERRAIN.ocean.waterColor;
      const rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
      for (let o = 0; o < deep.length; o++) {
        for (let k = 0; k < 3; k++) img.data[o * 4 + k] = rgb[k];
        img.data[o * 4 + 3] = deep[o];
      }
      dctx.putImageData(img, 0, 0);
    }
    const river = window.UI.rivers.shapesFor(S.map, x0, y0, { size: SIZE, res: RES, pad: PAD });
    if (anyShore) {
      flood(cfg().foamColor);
      stamp(ctx, foam, 0.55);
      flood(cfg().beachColor);
      stamp(ctx, sand, 1);
      // Out across the beach a river is already the color of the sea.
      if (river) {
        flood(window.GameData.TERRAIN.coast.waterColor).globalCompositeOperation = "destination-in";
        scratch.getContext("2d").drawImage(river.water, 0, 0);
        stamp(ctx, foam, 1);
      }
    }

    for (let k = bottom; k < layers; k++) {
      if (!used(k)) continue;
      const id = order[k];
      const sctx = flood(art.ground[id]);
      const textures = art.texture[id];
      if (textures) {
        const { weights, drift } = window.GameData.TERRAIN_DECALS.textured[id];
        for (let ty = y0 - 1; ty <= y0 + CHUNK; ty++) {
          for (let tx = x0 - 1; tx <= x0 + CHUNK; tx++) {
            let r = hash(tx, ty, S.seed ^ 0x6e21), v = 0;
            while (v < weights.length && r >= weights[v]) r -= weights[v++];
            if (v >= textures.length) continue; // left bare
            const dx = (hash(tx, ty, S.seed ^ 0x18c3) - 0.5) * 2 * (drift || 0);
            const dy = (hash(tx, ty, S.seed ^ 0x52f7) - 0.5) * 2 * (drift || 0);
            sctx.drawImage(textures[v], PAD + (tx - x0 + dx) * RES, PAD + (ty - y0 + dy) * RES, RES, RES);
          }
        }
      }
      stamp(ctx, cover[k], 1);
      if (k === swamp && anyBog) {
        window.GameData.TERRAIN_DECALS.bog.forEach(([color, alpha], n) => {
          flood(color);
          stamp(ctx, bog[n], alpha);
        });
      }
    }
    if (river) paintRiver(ctx, river, cover);

    if (river) {
      const looks = window.GameData.TERRAIN_DECALS.river, rim = PAD / RES + 0.12;
      ctx.save();
      ctx.setTransform(RES, 0, 0, RES, PAD - x0 * RES, PAD - y0 * RES);
      window.UI.rivers.dressBanks(ctx, S.map, [x0 - rim, y0 - rim, x0 + CHUNK + rim, y0 + CHUNK + rim], (px, py) => {
        const layer = layerAt(Math.floor(px), Math.floor(py)) < 0 ? -1 : layerShowing(px, py);
        return layer >= 0 && looks[order[layer]];
      });
      ctx.restore();
    }

    // Objects standing in this chunk or in the ring of tiles around it, since
    // those can reach over. Back to front, so nearer ones overlap farther.
    const objects = [];
    for (let ty = y0 - 1; ty <= y0 + CHUNK; ty++) {
      for (let tx = x0 - 1; tx <= x0 + CHUNK; tx++) objectsFor(tx, ty, objects);
    }
    objects.sort((a, b) => a.y - b.y || a.x - b.x);
    for (const o of objects) {
      const w = o.sprite.w * o.scale * RES, h = o.sprite.h * o.scale * RES;
      ctx.drawImage(o.sprite.canvas,
        PAD + (o.x - x0) * RES - w * o.sprite.ax, PAD + (o.y - y0) * RES - h * o.sprite.ay, w, h);
    }
    noteCasters(chunk, objects, x0, y0);
    if (river) window.UI.rivers.noteCover(S.map, x0, y0, CHUNK, (px, py) => objects.some((o) => standsAt(o, px, py)));
    // Full size, and ready-shrunk copies for the zoomed-out views, so a frame
    // never has to squeeze a big picture into a small space.
    for (const s of chunk.sizes) {
      const x = s.getContext("2d");
      x.clearRect(0, 0, s.width, s.height);
      x.imageSmoothingEnabled = s.width !== SIZE;
      x.imageSmoothingQuality = "high";
      x.drawImage(easel, 0, 0, s.width, s.height);
    }
    chunk.dirty = chunk.missing = false;
  }

  /**
   * Keeps what a chunk's shadows are made of, since its trees and peaks are
   * part of the ground picture by the time a shadow could fall: `standing`,
   * the things that cast one, and `shape`, the outline of everything there, to
   * keep shadows off the very things that cast them. Mounds cast none: they
   * are gentle slopes, already shaded in the art, and with shadows a range of
   * hills only looks dirty.
   */
  function noteCasters(chunk, objects, x0, y0) {
    const place = (o) => {
      const w = o.sprite.w * o.scale * SHADE, h = o.sprite.h * o.scale * SHADE;
      return { canvas: o.sprite.canvas, w, h, foot: 1 - o.sprite.ay, tree: !o.relief,
        x: (REACH + o.x - x0) * SHADE - w * o.sprite.ax, y: (REACH + o.y - y0) * SHADE - h * o.sprite.ay };
    };
    const standing = objects.filter((o) => o.relief !== "mound").map(place);
    chunk.casters = null;
    chunk.shadeSun = null;
    if (!standing.length) return;
    const n = (CHUNK + REACH * 2) * SHADE, shape = makeCanvas(n, n), x = shape.getContext("2d");
    x.imageSmoothingQuality = "high";
    for (const o of objects.map(place)) x.drawImage(o.canvas, o.x, o.y, o.w, o.h);
    // Without its faint rim, which at this size would push shadows a few
    // pixels away from what they belong to.
    x.globalCompositeOperation = "destination-in";
    for (let k = 0; k < 2; k++) x.drawImage(shape, 0, 0);
    chunk.casters = { standing, shape };
  }

  /** Casts a chunk's shadows for where the sun is now. */
  function bakeShade(chunk, shadows) {
    const { standing, shape } = chunk.casters, n = (CHUNK + REACH * 2) * SHADE;
    if (!chunk.shade) chunk.shade = makeCanvas(n, n);
    shadows.bake(chunk.shade, SHADE, () => {
      for (const o of standing) shadows.upright(o.canvas, WHOLE, o.x, o.y, o.w, o.h, { foot: o.foot, contact: o.tree });
      shadows.clear(shape, 0, 0, n, n);
    });
    chunk.shadeSun = shadows.sun();
  }

  /**
   * Casts the shadows of the land drawn by the last draw(). They only change
   * when the sun moves, once a turn; the chunks then catch up a few at a time,
   * taking turns, over the same second or so the sky takes to change.
   */
  function castShadows(shadows, view) {
    const { offsetX, offsetY, ts } = view;
    const span = CHUNK * ts, sun = shadows.sun(), at = REACH * SHADE, size = CHUNK * SHADE;
    const cast = S.shown.filter(([chunk]) => chunk.casters);
    // Counted, not timed: the work is the graphics card's, so a clock here
    // would see almost none of it.
    let left = RECASTS;
    const first = S.shadeTurn % Math.max(1, cast.length);
    for (let k = 0; k < cast.length; k++) {
      const [chunk] = cast[(first + k) % cast.length];
      if (chunk.shadeSun === sun) continue;
      if (chunk.shade && left <= 0) continue;
      left -= chunk.casters.standing.length;
      bakeShade(chunk, shadows);
      S.shadeTurn = first + k + 1;
    }
    for (const [chunk, cx, cy] of cast) {
      shadows.place(chunk.shade, at, at, size, size, offsetX + cx * span, offsetY + cy * span, span, span);
    }
  }

  /**
   * Gets known land outside the view ready, one chunk every so often and only
   * while the map stands still, when nobody notices a frame taking longer.
   * Otherwise the first look at the whole map would have to wait for all of it.
   */
  let stillSince = 0, lastView = "", lastAhead = 0;
  function bakeAhead(offsetX, offsetY, ts) {
    const now = performance.now(), here = `${offsetX},${offsetY},${ts}`;
    if (here !== lastView) { lastView = here; stillSince = now; }
    if (now - stillSince < 400 || now - lastAhead < cfg().bakeAheadMs) return;
    if (S.aheadDone) return;
    for (let key = 0; key < S.cols * S.rows; key++) {
      const cx = key % S.cols, cy = Math.floor(key / S.cols), chunk = S.chunks.get(key);
      if (chunk && !chunk.missing) continue;
      let known = false;
      for (let ty = cy * CHUNK; ty < Math.min(S.H, (cy + 1) * CHUNK) && !known; ty++) {
        for (let tx = cx * CHUNK; tx < Math.min(S.W, (cx + 1) * CHUNK) && !known; tx++) known = S.facts[ty * S.W + tx] !== 0;
      }
      if (!known) continue;
      const made = chunk || { sizes: null, deep: null, dirty: true, missing: true };
      S.chunks.set(key, made);
      bakeChunk(cx, cy, made);
      lastAhead = performance.now();
      return;
    }
    S.aheadDone = true; // until more land is discovered
  }

  // ---------------------------------------------------------------------
  // Per-frame entry point
  // ---------------------------------------------------------------------

  /**
   * Draws the land, and the sea bed under it, for the visible part of the
   * map. Returns false if it couldn't (switched off, or art not loaded yet),
   * in which case render.js draws its own tile sprites instead.
   *
   * view: { offsetX, offsetY, ts, width, height,
   *         pixelRatio         screen pixels per canvas unit,
   *         lookAt(i)          live tile, remembered snapshot, or null,
   *         isSite(i, look)    true under a city or structure,
   *         iconX(tx, ty)      where a resource icon stands, in tiles,
   *         isTallPeak(tx, ty),
   *         drawWater(tx, ty)  shallow-water fill for a tile,
   *         drawWaves(tiles)   the waves on sea tiles, [tx, ty, tx, ty, ...] }
   */
  function draw(ctx, gameState, view) {
    if (!cfg().enabled || !loadArt()) return false;
    ensureState(gameState);
    S.iconX = view.iconX;
    S.isTallPeak = view.isTallPeak;

    const { W, H, facts, chunks, cols, rows } = S;
    for (let i = 0; i < facts.length; i++) {
      const look = view.lookAt(i);
      const f = !look ? 0 : KNOWN | (look.hasRoad ? ROAD : 0)
        | (look.resource || look.isRuin || look.isCave ? ICON : 0) | (view.isSite(i, look) ? SITE : 0);
      if (f === facts[i]) continue;
      const tx = i % W, ty = (i / W) | 0;
      if (!facts[i]) {
        const chunk = chunks.get(Math.floor(ty / CHUNK) * cols + Math.floor(tx / CHUNK));
        if (chunk) chunk.missing = true;
      }
      facts[i] = f;
      S.aheadDone = false;
      for (let y = ty - 1; y <= ty + 1; y++) for (let x = tx - 1; x <= tx + 1; x++) S.obstacles.delete(y * W + x);
      // Two tiles out: an object one tile outside a chunk can lean into it,
      // and where that object stands depends on the tiles around IT.
      for (let cy = Math.floor(Math.max(0, ty - 2) / CHUNK); cy <= Math.min(rows - 1, Math.floor((ty + 2) / CHUNK)); cy++) {
        for (let cx = Math.floor(Math.max(0, tx - 2) / CHUNK); cx <= Math.min(cols - 1, Math.floor((tx + 2) / CHUNK)); cx++) {
          const chunk = chunks.get(cy * cols + cx);
          if (chunk) chunk.dirty = true;
        }
      }
    }

    const { offsetX, offsetY, ts } = view;
    const span = CHUNK * ts;
    // Pieces are laid edge to edge on whole screen pixels. Overlapping them
    // would draw see-through surf and beach twice, as a pale block.
    const snap = (v) => Math.round(v * view.pixelRatio) / view.pixelRatio;
    const lay = (image, sx, sw, x, y) => {
      const x0 = snap(x), y0 = snap(y);
      ctx.drawImage(image, sx, sx, sw, sw, x0, y0, snap(x + span) - x0, snap(y + span) - y0);
    };
    const cx0 = Math.max(0, Math.floor(-offsetX / span)), cy0 = Math.max(0, Math.floor(-offsetY / span));
    const cx1 = Math.min(cols - 1, Math.floor((view.width - offsetX) / span));
    const cy1 = Math.min(rows - 1, Math.floor((view.height - offsetY) / span));
    const deadline = performance.now() + cfg().rebakeBudgetMs;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    const shown = [];
    S.shown = [];
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cy * cols + cx;
        let chunk = chunks.get(key);
        if (!chunk) chunks.set(key, chunk = { sizes: null, deep: null, dirty: true, missing: true });
        // Land not in the picture yet: must bake now, or it would show as a
        // hole. Merely out of date: spread the work over a few frames, the old
        // picture is still right in all but details.
        if (chunk.missing || (chunk.dirty && performance.now() < deadline)) bakeChunk(cx, cy, chunk);
        shown.push([chunk, offsetX + cx * span, offsetY + cy * span]);
        S.shown.push([chunk, cx, cy]);
      }
    }

    bakeAhead(offsetX, offsetY, ts);

    // The sea goes down first, also on land tiles whose edge the coast cuts
    // off. No waves there: hardly any of it is left clear of the beach.
    const sea = S.order.length, seaTiles = [];
    for (let ty = Math.max(0, Math.floor(-offsetY / ts)); ty <= Math.min(H - 1, Math.floor((view.height - offsetY) / ts)); ty++) {
      for (let tx = Math.max(0, Math.floor(-offsetX / ts)); tx <= Math.min(W - 1, Math.floor((view.width - offsetX) / ts)); tx++) {
        const l = layerAt(tx, ty);
        if (l >= sea) seaTiles.push(tx, ty);
        if (l >= sea || (l >= 0 && S.cut[ty * W + tx])) view.drawWater(tx, ty);
      }
    }
    for (const [chunk, x, y] of shown) {
      if (chunk.deep) lay(chunk.deep, EDGE, CHUNK * MASK, x, y);
    }
    view.drawWaves(seaTiles);
    const need = ts * view.pixelRatio;
    const size = need <= RES / 4 ? 2 : need <= RES / 2 ? 1 : 0;
    for (const [chunk, x, y] of shown) {
      lay(chunk.sizes[size], PAD >> size, (CHUNK * RES) >> size, x, y);
    }
    ctx.restore();
    return true;
  }

  window.UI.landscape = { draw, castShadows };
})();
