/**
 * RIVERS -- where each river runs, and its shape (2026-12-22)
 * -----------------------------------------------------------
 * The map only stores which tile edges a river crosses (tile.hasRiver) and
 * which way it leaves (tile.riverFlowTo). This turns that into whole rivers:
 * one smooth line from spring to mouth, winding where the land is flat,
 * wider the more has flowed into it, its streams joining at a slant.
 *
 * WHO PAINTS IT
 * landscape.js, into the ground itself (shapesFor), before it plants the
 * trees, hills and peaks. That is what puts a river behind the tree on its
 * bank and gives it the colors of the land it crosses. Only what moves, the
 * glints on the water (drawFlow), is drawn per frame. drawPlain is the
 * stand-in for when landscape.js is off or its art hasn't loaded.
 *
 * WHERE IT MAY GO
 * A river's water stays inside the tiles that carry it, give or take a hair
 * at the corners. Those tiles pay a bonus and some units move faster on them,
 * so what is seen has to match.
 *
 * Works for any saved map: ones made before rivers followed the height map
 * have loops and divides, and the oldest don't say which way anything flows.
 *
 * All positions are in tiles, from the map's top-left corner. PURELY
 * COSMETIC: reads the map, never writes it. Dials are in config's view.rivers.
 */

window.UI = window.UI || {};

(function () {
  const cfg = () => window.GameConfig.view.rivers;
  const DIRS = [["n", 0, -1], ["e", 1, 0], ["s", 0, 1], ["w", -1, 0]];
  const BACK = { n: "s", s: "n", e: "w", w: "e" };
  const STEP = 0.08; // tiles between the points of a course
  const INTO_SEA = 0.42; // how far past the tile edge a river runs into water

  const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
  const smooth = (t) => { const c = clamp01(t); return c * c * (3 - 2 * c); };
  const noise = (x, y, seed) => window.UI.mapstyle.noise(x, y, seed);
  const hash = (x, y, seed) => window.UI.mapstyle.hash2(x, y, seed);
  const isWaterTile = (tile) => window.GameData.TERRAIN[tile.terrain].isWater;
  const hasRiver = (tile) => !!tile.hasRiver && DIRS.some(([d]) => tile.hasRiver[d]);

  /** The rivers of the map last asked about. */
  let R = null;

  function forMap(map) {
    if (!R || R.map !== map) R = layOut(map);
    return R;
  }

  // ---------------------------------------------------------------------
  // From tile edges to whole rivers
  // ---------------------------------------------------------------------

  /** Every place a river crosses from one tile to the next, as { from, to,
   *  main }, pointing downstream. `main` is the way a tile's water leaves; old
   *  maps have tiles with a second way out as well. */
  function findLinks(map) {
    const { width, height, tiles } = map;
    const out = new Map(), into = new Map(), loose = [];
    const add = (list, key, link) => { if (list.has(key)) list.get(key).push(link); else list.set(key, [link]); };
    const join = (from, to, main) => {
      const link = { from, to, main, size: 1 };
      add(out, from, link);
      add(into, to, link);
    };
    tiles.forEach((tile, i) => {
      if (!hasRiver(tile)) return;
      for (const [d, dx, dy] of DIRS) {
        const x = i % width + dx, y = Math.floor(i / width) + dy;
        if (!tile.hasRiver[d] || x < 0 || y < 0 || x >= width || y >= height) continue;
        const j = y * width + x, other = tiles[j];
        if (tile.riverFlowTo === d) join(i, j, true);
        else if (isWaterTile(other)) {
          if (tile.riverFlowTo) join(j, i, false); // out of a lake
          else loose.push([i, j]);
        } else if (other.riverFlowTo !== BACK[d] && i < j) loose.push([i, j]);
      }
    });
    // What is left doesn't say which way it runs. Toward the sea if that can
    // be told, else away from a tile known to have a way out.
    const steps = new Map();
    let edge = loose.filter(([, j]) => isWaterTile(tiles[j])).map(([i]) => i);
    for (let n = 0; edge.length; n++) {
      edge = edge.filter((i) => !steps.has(i));
      edge.forEach((i) => steps.set(i, n));
      edge = loose.flatMap(([a, b]) => (edge.includes(a) ? [b] : edge.includes(b) ? [a] : []))
        .filter((i) => !steps.has(i) && !isWaterTile(tiles[i]));
    }
    const far = (i) => (isWaterTile(tiles[i]) ? -1 : steps.get(i) ?? (tiles[i].riverFlowTo ? 1e6 : 1e5));
    for (const [a, b] of loose) {
      const [from, to] = far(a) >= far(b) ? [a, b] : [b, a];
      join(from, to, !(out.get(from) || []).some((link) => link.main));
    }
    return { out, into };
  }

  /** How many river tiles drain through each tile, itself included, also by
   *  way of a lake. What a river's width goes by. */
  function measure(map, { out }) {
    const { width, height, tiles } = map;
    const outlet = new Map(); // lake tile -> the river tile its water leaves by
    for (const [from, links] of out) {
      if (!isWaterTile(tiles[from]) || outlet.has(from)) continue;
      const body = [from], seen = new Set(body);
      const most = window.GameConfig.world.rivers.lakeTiles;
      for (let k = 0; k < body.length && body.length <= most; k++) {
        for (const [, dx, dy] of DIRS) {
          const x = body[k] % width + dx, y = Math.floor(body[k] / width) + dy, j = y * width + x;
          if (x < 0 || y < 0 || x >= width || y >= height || seen.has(j) || !isWaterTile(tiles[j])) continue;
          seen.add(j);
          body.push(j);
        }
      }
      if (body.length <= most) body.forEach((i) => outlet.set(i, links[0].to));
    }
    const size = new Map();
    tiles.forEach((tile, i) => {
      if (!hasRiver(tile)) return;
      const seen = new Set();
      for (let at = i; at !== undefined && !seen.has(at);) {
        seen.add(at);
        if (isWaterTile(tiles[at])) { at = outlet.get(at); continue; }
        size.set(at, (size.get(at) || 0) + 1);
        const main = (out.get(at) || []).find((link) => link.main);
        at = main && main.to;
      }
    });
    for (const [from, links] of out) {
      for (const link of links) {
        link.size = isWaterTile(tiles[from]) ? size.get(link.to)
          : link.main ? size.get(from) : Math.min(size.get(from), size.get(link.to) || 1);
      }
    }
  }

  /**
   * Strings the links into courses: from a spring, a lake or a divide down to
   * the sea, a pool, or the bigger river it joins. At a confluence the bigger
   * river runs on and the smaller one ends.
   */
  function findCourses(map, { out, into }) {
    const { tiles } = map;
    const wet = (i) => isWaterTile(tiles[i]);
    const biggest = (links) => links && links.reduce((a, b) => (b.size > a.size ? b : a));
    const mainOut = (i) => (wet(i) ? undefined : (out.get(i) || []).find((link) => link.main));
    const used = new Set(), courses = [];
    const follow = (first) => {
      if (used.has(first)) return;
      const links = [];
      let last = null;
      for (let link = first; link && !used.has(link);) {
        used.add(link);
        links.push(link);
        last = link;
        link = !wet(link.to) && biggest(into.get(link.to)) === link ? mainOut(link.to) : null;
      }
      const start = wet(first.from) ? "lake" : !first.main ? "divide" : "spring";
      const ownEnd = !wet(last.to) && biggest(into.get(last.to)) === last && !mainOut(last.to);
      const end = wet(last.to) ? "sea" : ownEnd ? "pool" : "join";
      const run = links.map((link) => ({ tile: link.from, size: link.size }));
      if (start !== "spring") run.shift();
      if (end === "pool") run.push({ tile: last.to, size: last.size });
      courses.push({ start, end, first, last, run });
    };
    const all = [...out.values()].flat();
    all.filter((link) => wet(link.from) || !into.has(link.from) || !link.main).forEach(follow);
    all.forEach(follow); // rings, on old maps
    return courses;
  }

  // ---------------------------------------------------------------------
  // The line a course takes
  // ---------------------------------------------------------------------

  /** Evens out a row of numbers, keeping both ends where they are. */
  function relax(values, passes) {
    let from = values, to = new Float64Array(values.length);
    for (let pass = 0; pass < passes; pass++) {
      to[0] = from[0];
      to[to.length - 1] = from[from.length - 1];
      for (let k = 1; k < from.length - 1; k++) to[k] = (from[k - 1] + 2 * from[k] + from[k + 1]) / 4;
      [from, to] = [to, from === values ? new Float64Array(values.length) : from];
    }
    return Float64Array.from(from);
  }

  /** The points of a line `STEP` apart. Each node is [x, y, size]. */
  function resample(nodes) {
    const x = [], y = [], size = [];
    for (let n = 1; n < nodes.length; n++) {
      const a = nodes[n - 1], b = nodes[n];
      const parts = Math.max(1, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) / STEP));
      for (let k = n === 1 ? 0 : 1; k <= parts; k++) {
        const t = k / parts;
        x.push(a[0] + (b[0] - a[0]) * t);
        y.push(a[1] + (b[1] - a[1]) * t);
        size.push(a[2] + (b[2] - a[2]) * t);
      }
    }
    return { x: Float64Array.from(x), y: Float64Array.from(y), size: Float64Array.from(size) };
  }

  /** Unit vectors to the right of the line at each of its points. */
  function sideways(x, y) {
    const nx = new Float64Array(x.length), ny = new Float64Array(x.length);
    for (let k = 0; k < x.length; k++) {
      const a = Math.max(0, k - 1), b = Math.min(x.length - 1, k + 1);
      const dx = x[b] - x[a], dy = y[b] - y[a], long = Math.hypot(dx, dy) || 1;
      nx[k] = -dy / long;
      ny[k] = dx / long;
    }
    return { nx, ny };
  }

  function shapeCourse(map, course, id, pointOn) {
    const c = cfg(), { width, tiles } = map, seed = (map.seed || 0) >>> 0;
    const { run, start, end, first, last } = course;
    const col = (i) => i % width, row = (i) => Math.floor(i / width);
    const nodes = run.map(({ tile, size }) => [
      col(tile) + 0.5 + (hash(col(tile), row(tile), seed ^ 0x3b11) - 0.5) * 0.3,
      row(tile) + 0.5 + (hash(col(tile), row(tile), seed ^ 0x3b13) - 0.5) * 0.3, size]);
    /** Just off the shore of `land`, in the water tile next to it. */
    const offshore = (land, sea) => {
      const dx = col(sea) - col(land), dy = row(sea) - row(land);
      const drift = (hash(col(land), row(land), seed ^ 0x3b17) - 0.5) * 0.3;
      return [col(land) + 0.5 + dx * (0.5 + INTO_SEA) + dy * drift, row(land) + 0.5 + dy * (0.5 + INTO_SEA) + dx * drift];
    };
    if (start === "lake") nodes.unshift([...offshore(first.to, first.from), first.size]);
    if (start === "divide") nodes.unshift([...pointOn(first.from, 0), first.size]);
    if (end === "sea") nodes.push([...offshore(last.from, last.to), last.size]);
    if (end === "join") nodes.push([...pointOn(last.to, 0.24), last.size]);
    if (nodes.length < 2) return null;
    if (start === "spring") {
      // Rises a little uphill of the middle of its tile.
      const [a, b] = nodes, long = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
      a[0] += (a[0] - b[0]) / long * 0.22;
      a[1] += (a[1] - b[1]) / long * 0.22;
    }

    // The tiles' steps smoothed into a line, a staircase into a diagonal.
    let { x, y, size } = resample(nodes);
    const n = x.length;
    x = relax(x, 55);
    y = relax(y, 55);
    size = relax(size, 40);

    // Then bends of its own, more on flat land than between hills, and only
    // as far out as the river's own tiles go.
    const own = new Set(run.map(({ tile }) => tile));
    if (end === "sea") own.add(last.to);
    if (start === "lake") own.add(first.from);
    const tileAt = (px, py) => {
      const tx = Math.floor(px), ty = Math.floor(py);
      return tx < 0 || ty < 0 || tx >= width || ty >= map.height ? -1 : ty * width + tx;
    };
    let side = sideways(x, y);
    const half = new Float64Array(n), bend = new Float64Array(n);
    let phase = hash(id, 1, seed) * 6.28;
    for (let k = 0; k < n; k++) {
      half[k] = Math.min(c.maxWidth, c.width + c.widening * Math.sqrt(size[k])) / 2;
      const along = k * STEP, tile = tiles[tileAt(x[k], y[k])];
      phase += STEP * 6.28 / (c.bendLength + half[k] * 8) * (0.7 + 0.6 * noise(along * 0.8, id, seed ^ 0x51a3));
      const swing = Math.sin(phase) * (0.45 + 0.75 * noise(along * 0.6, id, seed ^ 0x77c1));
      const want = c.bends * swing * ((tile && c.winding[tile.terrain]) ?? 0.5)
        * smooth(along / 0.7) * smooth((n - 1 - k) * STEP / 0.7);
      let room = 0;
      while (room < 0.5 && own.has(tileAt(x[k] + side.nx[k] * Math.sign(want) * (room + 0.06),
        y[k] + side.ny[k] * Math.sign(want) * (room + 0.06)))) room += 0.06;
      bend[k] = Math.sign(want) * Math.min(Math.abs(want), Math.max(0, room - half[k] - 0.03));
    }
    const eased = relax(bend, 10);
    x = relax(x.map((v, k) => v + side.nx[k] * eased[k]), 6);
    y = relax(y.map((v, k) => v + side.ny[k] * eased[k]), 6);
    side = sideways(x, y);

    // Width: a trickle at the spring, a funnel at the sea, uneven banks.
    const right = new Float64Array(n), left = new Float64Array(n), gap = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const up = k * STEP, down = (n - 1 - k) * STEP;
      if (start === "spring") half[k] *= 0.35 + 0.65 * smooth(up / 1.1);
      if (end === "sea") half[k] *= 1 + (c.mouthFlare - 1) * smooth((INTO_SEA + 0.55 - down) / 0.8);
      if (start === "lake") half[k] *= 1 + (c.mouthFlare - 1) * 0.6 * smooth((INTO_SEA + 0.35 - up) / 0.6);
      right[k] = half[k] * (1 + c.raggedness * (noise(up * 2.1, id * 3.7, seed ^ 0x1d0f) * 2 - 1));
      left[k] = half[k] * (1 + c.raggedness * (noise(up * 2.1, id * 3.7, seed ^ 0x6ab5) * 2 - 1));
    }
    const made = {
      start, end, n, x, y, nx: side.nx, ny: side.ny, half, right, left, gap,
      tile: Int32Array.from(x, (v, k) => tileAt(v, y[k])),
      open: new Float32Array(n), // 0 where a tree or hill stands in front
      pool: end === "pool" ? { x: x[n - 1], y: y[n - 1], r: c.poolSize * (0.85 + 0.3 * hash(id, 2, seed)) } : null,
      box: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)],
    };
    addIslands(map, course, made);
    return made;
  }

  /**
   * Now and then a river parts around a long island and closes again behind it
   * (2026-09-09, user-directed). `gap` is half the island's width, along the
   * middle of the river; the banks move out to make room.
   */
  function addIslands(map, { run }, made) {
    const c = cfg(), { width } = map, seed = (map.seed || 0) >>> 0, long = c.islandLength;
    for (const { tile, size } of run) {
      if (size < 4 || hash(tile % width, Math.floor(tile / width), seed ^ 0x3b35) >= c.islandChance) continue;
      const mid = nearestPoint(made, tile % width + 0.5, Math.floor(tile / width) + 0.5);
      const reach = Math.round(long / 2 / STEP);
      if (mid < reach + 8 || mid > made.n - reach - 14) continue;
      for (let k = mid - reach; k <= mid + reach; k++) {
        const swell = c.islandWidth * smooth(1 - Math.abs(k - mid) / reach);
        made.right[k] += swell;
        made.left[k] += swell;
        // Each arm carries a little more than half the river.
        made.gap[k] = Math.max(0, Math.min(made.right[k], made.left[k]) - made.half[k] * 1.25);
      }
    }
  }

  function nearestPoint(course, px, py) {
    let best = 0, near = Infinity;
    for (let k = 0; k < course.n; k++) {
      const d = (course.x[k] - px) ** 2 + (course.y[k] - py) ** 2;
      if (d < near) { near = d; best = k; }
    }
    return best;
  }

  function layOut(map) {
    const links = findLinks(map);
    measure(map, links);
    const found = findCourses(map, links);
    const through = new Map(); // tile -> the course that runs on through it
    for (const course of found) for (const { tile } of course.run) if (!through.has(tile)) through.set(tile, course);
    // A river's line has to be there before a stream can be led up to it.
    const shape = (course) => {
      if (course.made !== undefined) return course.made;
      course.made = null; // also stops two that lead to each other
      course.made = shapeCourse(map, course, found.indexOf(course), (tile, past) => {
        const on = through.get(tile) && through.get(tile) !== course && shape(through.get(tile));
        const cx = tile % map.width + 0.5, cy = Math.floor(tile / map.width) + 0.5;
        if (!on) return [cx, cy];
        const k = Math.min(on.n - 1, nearestPoint(on, cx, cy) + Math.round(past / STEP));
        return [on.x[k], on.y[k]];
      });
      return course.made;
    };
    const courses = found.map(shape).filter(Boolean);

    // What each tile has in it, for everything that must keep out of the way.
    const byTile = new Map();
    const inTile = (i) => { if (!byTile.has(i)) byTile.set(i, { points: [], mouths: [], parts: [] }); return byTile.get(i); };
    for (const course of courses) {
      let part = null; // [course, first point, last point] within one tile
      for (let k = 0; k < course.n; k++) {
        if (course.tile[k] < 0) continue;
        if (k && part && course.tile[k] === course.tile[k - 1]) part[2] = k;
        else inTile(course.tile[k]).parts.push(part = [course, k, k]);
        inTile(course.tile[k]).points.push({ x: course.x[k], y: course.y[k], r: Math.max(course.right[k], course.left[k]) });
      }
      if (course.pool) inTile(course.tile[course.n - 1]).points.push({ ...course.pool });
      for (const [touches, from, step] of [[course.end === "sea", course.n - 1, -1], [course.start === "lake", 0, 1]]) {
        if (!touches) continue;
        // The sea reaches a little way up the mouth, narrowing.
        let shore = from;
        while (shore > 0 && shore < course.n - 1 && course.tile[shore] === course.tile[from]) shore += step;
        const land = course.tile[shore], sea = course.tile[from];
        for (let k = 0; k < 4; k++) {
          const at = shore + step * (k * 2 - 1);
          if (at < 0 || at >= course.n) continue;
          inTile(land).mouths.push({ x: course.x[at], y: course.y[at], r: 2 * course.half[at] * (1.25 - k * 0.2) + 0.06,
            toX: sea % map.width, toY: Math.floor(sea / map.width) });
        }
      }
    }
    return { map, courses, byTile };
  }

  // ---------------------------------------------------------------------
  // Questions others ask
  // ---------------------------------------------------------------------
  const NOTHING = { points: [], mouths: [] };

  /** A tile's piece of river: { points: [{x, y, r}], mouths: [{x, y, r, toX,
   *  toY}] }, r being how far the water reaches from there. */
  function inTile(map, tx, ty) {
    return forMap(map).byTile.get(ty * map.width + tx) || NOTHING;
  }

  /** How far a point is from the nearest river's edge, in tiles; negative in
   *  the water. Only looks in the point's own tile. For the map drawn last. */
  function clearance(px, py) {
    const here = R && R.byTile.get(Math.floor(py) * R.map.width + Math.floor(px));
    let near = Infinity;
    if (here) for (const p of here.points) near = Math.min(near, Math.hypot(p.x - px, p.y - py) - p.r);
    return near;
  }

  // ---------------------------------------------------------------------
  // Painting
  // ---------------------------------------------------------------------

  /**
   * Strokes the part of every river within `box` ([x0, y0, x1, y1]) onto
   * `pen`, which is scaled to tiles. `widthOf(course, k)` is the full width of
   * the stroke at a point; `before(course, k)`, if given, may set a color.
   */
  function stroke(pen, rivers, box, widthOf, before) {
    pen.lineCap = "round";
    const near = (x, y, more) => x > box[0] - more && y > box[1] - more && x < box[2] + more && y < box[3] + more;
    for (const course of rivers.courses) {
      const { x, y, nx, ny, right, left, box: b } = course;
      if (b[0] > box[2] + 0.5 || b[1] > box[3] + 0.5 || b[2] < box[0] - 0.5 || b[3] < box[1] - 0.5) continue;
      for (let k = 1; k < course.n; k++) {
        if (!near(x[k], y[k], 0.5)) continue;
        const w = widthOf(course, k);
        if (w <= 0) continue;
        if (before) before(course, k);
        // Banks differ, so the middle of the water is a little off the line.
        const a = (right[k - 1] - left[k - 1]) / 2, c = (right[k] - left[k]) / 2;
        pen.lineWidth = w;
        pen.beginPath();
        pen.moveTo(x[k - 1] + nx[k - 1] * a, y[k - 1] + ny[k - 1] * a);
        pen.lineTo(x[k] + nx[k] * c, y[k] + ny[k] * c);
        pen.stroke();
      }
    }
  }

  function fillPools(pen, rivers, grow) {
    for (const { pool } of rivers.courses) {
      if (!pool) continue;
      pen.beginPath();
      pen.ellipse(pool.x, pool.y, pool.r + grow, pool.r * 0.62 + grow, 0, 0, Math.PI * 2);
      pen.fill();
    }
  }

  const waterWidth = (more) => (course, k) => course.right[k] + course.left[k] + more * 2;

  /** Bare bank at a point: a lot here, hardly any there. */
  const bankAt = (course, k) => cfg().bankWidth * 2 * noise(course.x[k] * 4.3, course.y[k] * 4.3, 0x3e29);

  /** Water with its islands left out, wider on every side by `more(course, k)`
   *  tiles. */
  function fillShape(pen, rivers, box, more) {
    stroke(pen, rivers, box, (course, k) => course.right[k] + course.left[k] + more(course, k) * 2);
    fillPools(pen, rivers, more === bankAt ? cfg().bankWidth : 0);
    pen.globalCompositeOperation = "destination-out";
    stroke(pen, rivers, box, (course, k) => (course.gap[k] - more(course, k)) * 2);
    pen.globalCompositeOperation = "source-over";
  }

  let sheets = null;

  /**
   * The rivers in a square of the map as stencils (opaque where the river is,
   * clear elsewhere) for landscape.js to paint through, or null if there are
   * none. Reused, so they only last until the next call.
   *
   *   water   the water itself
   *   bed     the same and its banks
   *   deep    the middle of the wider rivers
   *   light   streaks of light along the current
   *   ground  how far around it the land is greener or wetter, soft-edged; a
   *           small canvas, to be stretched over the square
   *
   * size: pixels across; res: pixels per tile; pad: pixels around the square.
   */
  function shapesFor(map, x0, y0, { size, res, pad }) {
    const rivers = forMap(map), c = cfg();
    const box = [x0 - pad / res, y0 - pad / res, x0 + (size - pad) / res, y0 + (size - pad) / res];
    const reach = c.greenReach;
    const any = rivers.courses.some((course) => course.box[0] < box[2] + reach && course.box[1] < box[3] + reach
      && course.box[2] > box[0] - reach && course.box[3] > box[1] - reach
      && course.x.some((x, k) => x > box[0] - reach && x < box[2] + reach && course.y[k] > box[1] - reach && course.y[k] < box[3] + reach));
    if (!any) return null;
    const SOFT = 8; // how much smaller `ground` is, which is what makes it soft
    if (!sheets || sheets.water.width !== size) {
      sheets = {};
      for (const name of ["water", "bed", "deep", "light", "ground"]) {
        const s = sheets[name] = document.createElement("canvas");
        s.width = s.height = name === "ground" ? size / SOFT : size;
        s.getContext("2d", { willReadFrequently: true }); // see landscape.js's makeSheet
      }
    }
    const pens = {};
    for (const [name, sheet] of Object.entries(sheets)) {
      const pen = pens[name] = sheet.getContext("2d"), k = name === "ground" ? 1 / SOFT : 1;
      pen.setTransform(1, 0, 0, 1, 0, 0);
      pen.clearRect(0, 0, sheet.width, sheet.height);
      pen.setTransform(res * k, 0, 0, res * k, (pad - x0 * res) * k, (pad - y0 * res) * k);
    }
    fillShape(pens.water, rivers, box, () => 0);
    fillShape(pens.bed, rivers, box, bankAt);
    stroke(pens.ground, rivers, box, waterWidth(reach));
    fillPools(pens.ground, rivers, reach);
    stroke(pens.deep, rivers, box, (course, k) => (course.gap[k] > 0 ? 0 : (course.half[k] - 0.03) * 1.2));
    pens.light.lineCap = "round";
    pens.light.lineWidth = 0.014;
    rivers.courses.forEach((course, id) => {
      const { x, y, nx, ny, half, gap } = course;
      pens.light.beginPath();
      for (let k = 1; k < course.n; k++) {
        if (x[k] < box[0] || x[k] > box[2] || y[k] < box[1] || y[k] > box[3]) continue;
        if (half[k] < 0.03 || gap[k] > 0 || noise(k * STEP * 2.6, id * 5.3, 0x2f6b) < 0.62) continue;
        const off = (noise(k * STEP * 0.9, id * 5.3, 0x4c91) * 2 - 1) * half[k] * 0.8;
        pens.light.moveTo(x[k - 1] + nx[k - 1] * off, y[k - 1] + ny[k - 1] * off);
        pens.light.lineTo(x[k] + nx[k] * off, y[k] + ny[k] * off);
      }
      pens.light.stroke();
    });
    return sheets;
  }

  /**
   * Reeds, scrub and stones along the banks within `box`, so that they aren't
   * a clean line. `pen` is scaled to tiles; `lookAt(x, y)` is the river's look
   * on the terrain there (see terrain.js), or nothing.
   */
  function dressBanks(pen, map, box, lookAt) {
    const share = cfg().bankside, things = [];
    forMap(map).courses.forEach((course, id) => {
      const { x, y, nx, ny, right, left, box: b, n } = course;
      if (b[0] > box[2] || b[1] > box[3] || b[2] < box[0] || b[3] < box[1]) return;
      for (let k = 2; k < n - 2; k++) {
        if (x[k] < box[0] || y[k] < box[1] || x[k] > box[2] || y[k] > box[3]) continue;
        for (const side of [1, -1]) {
          const r = hash(id * 2 + (side > 0 ? 1 : 0), k, 0x7a21);
          // In clumps, with bare stretches between.
          if (r > share * 2 * noise(x[k] * 1.3, y[k] * 1.3, 0x5b0d + side)) continue;
          const off = side * ((side > 0 ? right[k] : left[k]) + 0.005 + 0.055 * hash(id, k, 0x7a22 + side));
          const px = x[k] + nx[k] * off, py = y[k] + ny[k] * off;
          if (clearance(px, py) < 0) continue; // where another river joins
          const look = lookAt(px, py);
          if (look) things.push({ x: px, y: py, look, r: hash(id, k, 0x7a25 + side), s: hash(id, k, 0x7a28 + side) });
        }
      }
    });
    things.sort((a, b) => a.y - b.y);
    pen.lineCap = "round";
    for (const { x, y, look, r, s } of things) {
      if (r < look.stones) {
        const w = 0.02 + 0.022 * s;
        for (const [color, dy, k] of [[look.shade, 0.008, 1.1], [look.stone, 0, 1], [look.stoneTop, -w * 0.25, 0.6]]) {
          pen.fillStyle = color;
          pen.beginPath();
          pen.ellipse(x, y + dy, w * k, w * 0.68 * k, 0, 0, Math.PI * 2);
          pen.fill();
        }
        continue;
      }
      const tall = 0.05 + 0.06 * s;
      pen.lineWidth = 0.014;
      for (let blade = 0; blade < 4; blade++) {
        const lean = (blade - 1.5) * 0.022 + (r - 0.5) * 0.02;
        pen.strokeStyle = blade % 2 ? look.reedLight : look.reed;
        pen.beginPath();
        pen.moveTo(x + lean * 0.35, y);
        pen.lineTo(x + lean, y - tall * (1 - Math.abs(blade - 1.5) * 0.22));
        pen.stroke();
      }
    }
  }

  /** landscape.js reports what it has stood in front of the water in a square
   *  of the map, so that no glint shows through a tree. */
  function noteCover(map, x0, y0, tiles, isCovered) {
    for (const course of forMap(map).courses) {
      const { x, y, open, n, box } = course;
      if (box[0] > x0 + tiles || box[1] > y0 + tiles || box[2] < x0 || box[3] < y0) continue;
      for (let k = 0; k < n; k++) {
        if (x[k] < x0 || y[k] < y0 || x[k] >= x0 + tiles || y[k] >= y0 + tiles) continue;
        open[k] = isCovered(x[k], y[k]) ? 0 : 1;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Moving water
  // ---------------------------------------------------------------------
  // A faint highlight slides down every tile's length of river.
  //
  // On the project's no-flashing rule (photosensitivity), the same reasoning
  // daynight.js's flickerWave sets out applies here:
  //  - 0.36Hz, two orders of magnitude below the 3-60Hz band that provokes
  //    photosensitive responses, and slow enough to read as a current rather
  //    than a blink;
  //  - a sin() envelope over the glint's whole travel, so it ramps in and
  //    back out instead of ever switching on, and the same easing where it
  //    slips behind a tree;
  //  - a second, non-harmonic period on the amplitude so the cycle never
  //    settles into a visible loop;
  //  - phase hashed per stretch, so there is no synchronized brightness change
  //    anywhere on screen;
  //  - low amplitude, on a ribbon a tenth of a tile wide.
  /** ms for one glint to travel its stretch: 0.36Hz. */
  const GLINT_PERIOD_MS = 2800;
  /** Second, deliberately non-harmonic period modulating amplitude. */
  const GLINT_BREATH_MS = 3700;
  const GLINT_ALPHA = 0.24;
  const GLINT_COLOR = "#a8d2e6";
  const GLINT_SPAN = 12;  // points of a course one glint travels, about a tile
  const GLINT_HALF = 1.1; // half its length, in points
  /** Below this tile size a highlight on a river is sub-pixel: it stops
   *  reading as a current and starts reading as shimmer on a line. */
  const GLINT_MIN_TS = 24;

  /** The glint as a picture, a dash with round ends, stamped wherever one is
   *  needed: hundreds of little strokes a frame are far slower. */
  const GLINT_SHAPE = { length: 96, width: 28, edge: 2 };
  let glint = null;
  function glintStamp() {
    if (glint) return glint;
    const { length, width, edge } = GLINT_SHAPE;
    glint = document.createElement("canvas");
    glint.width = length + edge * 2;
    glint.height = width + edge * 2;
    const pen = glint.getContext("2d");
    pen.strokeStyle = GLINT_COLOR;
    pen.lineWidth = width;
    pen.lineCap = "round";
    pen.beginPath();
    pen.moveTo(edge + width / 2, edge + width / 2);
    pen.lineTo(edge + length - width / 2, edge + width / 2);
    pen.stroke();
    return glint;
  }

  /**
   * The glints, on tiles in view only -- the rest of what moves on the ground
   * stands still on remembered land too.
   *
   * view: { offsetX, offsetY, ts, now, width, height, visible, inFront }
   *   inFront  whether noteCover has said what stands before the water
   */
  function drawFlow(ctx, map, view) {
    const { offsetX, offsetY, ts, now, visible } = view;
    if (ts < GLINT_MIN_TS || (window.UI.motion && window.UI.motion.isReduced())) return;
    const stamp = glintStamp(), { length, width: across } = GLINT_SHAPE;
    ctx.save();
    const m = ctx.getTransform();
    const x0 = -offsetX / ts, y0 = -offsetY / ts, x1 = x0 + view.width / ts, y1 = y0 + view.height / ts;
    forMap(map).courses.forEach((course, id) => {
      const { x, y, half, open, tile, box, n } = course;
      if (box[0] > x1 || box[1] > y1 || box[2] < x0 || box[3] < y0) return;
      for (let from = 0; from + GLINT_SPAN < n; from += GLINT_SPAN) {
        const phase = hash(id, from, 0x29);
        const t = (now / GLINT_PERIOD_MS + phase) % 1, at = from + t * GLINT_SPAN, k = Math.floor(at);
        if (x[k] < x0 || y[k] < y0 || x[k] > x1 || y[k] > y1 || !visible.has(tile[k])) continue;
        const seen = view.inFront ? open[k] + (open[k + 1] - open[k]) * (at - k) : 1;
        if (seen <= 0) continue;
        const breath = 0.8 + 0.2 * Math.sin(now / GLINT_BREATH_MS + phase * Math.PI * 2);
        const point = (q) => {
          const p = Math.max(0, Math.min(n - 1.001, q)), i = Math.floor(p), f = p - i;
          return [x[i] + (x[i + 1] - x[i]) * f, y[i] + (y[i + 1] - y[i]) * f];
        };
        const [ax, ay] = point(at - GLINT_HALF), [bx, by] = point(at + GLINT_HALF);
        const dx = (bx - ax) * ts, dy = (by - ay) * ts, long = Math.hypot(dx, dy) || 1;
        const c = dx / long, s = dy / long;
        const width = Math.max(1, ts * Math.min(0.05, half[k] * 0.9));
        const w = (long + width) * stamp.width / length, h = width * stamp.height / across;
        ctx.globalAlpha = Math.sin(Math.PI * t) * GLINT_ALPHA * breath * seen;
        ctx.setTransform(m.a * c, m.d * s, -m.a * s, m.d * c,
          m.a * ((ax + bx) / 2 * ts + offsetX) + m.e, m.d * ((ay + by) / 2 * ts + offsetY) + m.f);
        ctx.drawImage(stamp, -w / 2, -h / 2, w, h);
      }
    });
    ctx.restore();
  }

  /**
   * Adds the water in one tile to `path` as an outline, for daynight.js to lay
   * moonlight on, leaving out what stands behind a tree. (x, y) is where the
   * tile's corner goes and `size` how big the tile is there.
   */
  function traceTile(path, map, tx, ty, x, y, size, inFront) {
    const rivers = forMap(map), i = ty * map.width + tx, here = rivers.byTile.get(i);
    if (!here) return;
    for (const [course, from, to] of here.parts) {
      const edge = [];
      const at = (k, w) => [x + (course.x[k] + course.nx[k] * w - tx) * size, y + (course.y[k] + course.ny[k] * w - ty) * size];
      const close = () => {
        if (edge.length > 1) {
          edge.forEach((k, n) => { const [px, py] = at(k, course.right[k]); if (n) path.lineTo(px, py); else path.moveTo(px, py); });
          edge.reverse().forEach((k) => path.lineTo(...at(k, -course.left[k])));
          path.closePath();
        }
        edge.length = 0;
      };
      // One point on into the next tile, so that no gap shows between them.
      for (let k = from; k <= Math.min(to + 1, course.n - 1); k++) {
        if (inFront && !course.open[k]) close(); else edge.push(k);
      }
      close();
    }
  }

  // ---------------------------------------------------------------------
  // Without landscape.js
  // ---------------------------------------------------------------------

  /** Banks and water in the colors of the tiles underneath. */
  function paintPlain(pen, rivers, box, terrainAt) {
    const { river } = window.GameData.TERRAIN_DECALS;
    const color = (part) => (course, k) => { pen.strokeStyle = (river[terrainAt(course.tile[k])] || river.plains)[part]; };
    stroke(pen, rivers, box, waterWidth(cfg().bankWidth), color("bank"));
    stroke(pen, rivers, box, waterWidth(0), color("water"));
    pen.fillStyle = river.plains.water;
    fillPools(pen, rivers, 0);
  }

  const PLAIN_RES = 40; // pixels per tile

  /** All rivers on known tiles, from one picture of the whole map.
   *  view: { offsetX, offsetY, ts, width, height, isKnown(i) } */
  function drawPlain(ctx, map, view) {
    const rivers = forMap(map), { width, tiles } = map, { offsetX, offsetY, ts } = view;
    if (!rivers.plain) {
      rivers.plain = document.createElement("canvas");
      rivers.plain.width = width * PLAIN_RES;
      rivers.plain.height = map.height * PLAIN_RES;
      const pen = rivers.plain.getContext("2d");
      pen.scale(PLAIN_RES, PLAIN_RES);
      paintPlain(pen, rivers, [0, 0, width, map.height], (i) => tiles[i] && tiles[i].terrain);
    }
    for (const i of rivers.byTile.keys()) {
      const tx = i % width, ty = Math.floor(i / width), x = tx * ts + offsetX, y = ty * ts + offsetY;
      if (x < -ts || y < -ts || x > view.width || y > view.height || !hasRiver(tiles[i]) || !view.isKnown(i)) continue;
      ctx.drawImage(rivers.plain, tx * PLAIN_RES, ty * PLAIN_RES, PLAIN_RES, PLAIN_RES, x, y, ts, ts);
    }
  }

  /** A sample of river for the Knowledge Base's River entry, crossing a
   *  square of `size` pixels. */
  function drawPreview(ctx, size) {
    const plain = (flow) => ({ terrain: "plains", hasRiver: { n: false, s: false, e: true, w: true }, riverFlowTo: flow });
    const map = { width: 5, height: 1, seed: 6, tiles: [0, 1, 2, 3, 4].map(() => plain("e")) };
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, size, size);
    ctx.clip();
    ctx.scale(size, size);
    ctx.translate(-2, 0);
    paintPlain(ctx, layOut(map), [1.5, -0.5, 3.5, 1.5], () => "plains");
    ctx.restore();
  }

  window.UI.rivers = { forMap, inTile, clearance, shapesFor, dressBanks, noteCover, traceTile, drawFlow, drawPlain, drawPreview };
})();
