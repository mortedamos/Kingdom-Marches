/**
 * UNIT ANIMATION -- plays the drawn-out units (2026-12-23)
 * --------------------------------------------------------
 * Units listed in js/data/unit-animations.js have a picture sheet with every
 * drawing of standing, walking, two attacks, being hit and dying. This module
 * decides which drawing a unit shows right now and where it stands; render.js,
 * overlays.js and battlefx.js ask it, and do what they always did for a unit
 * it knows nothing about.
 *
 * ONE CLOCK. Time is counted in ticks, 24 a second. A unit, its shadow, its
 * coloured disc, its weapon's effects and its place on the map all change on
 * the same tick, or the parts of one figure seem to come loose from each
 * other. Standing still changes every second tick. Grass, water, weather and
 * scrolling are not on this clock and stay smooth.
 *
 * FEET DON'T SLIDE because the drawing decides where the unit is, never the
 * other way round: each walking drawing is one step further along the route.
 * A long march shows fewer of them, but always the right one for its place.
 *
 * GAME LOGIC DOESN'T WAIT. A move or an attack is over the moment it is
 * ordered; what is seen afterwards is a plan made here. A unit first finishes
 * walking, then strikes, and everything about the blow (damage bar, words,
 * sound, the target's flinch or fall) is moved to the drawing it lands in.
 *
 * Off (config's view.unitAnimation.enabled, or reduced motion), or while a
 * sheet is still loading, units look and move as they did before.
 */
window.UI = window.UI || {};

(function () {
  const cfg = () => window.GameConfig.view.unitAnimation;
  const DATA = () => window.GameData.UNIT_ANIMATIONS || {};

  const RATE = 24;
  const TICK = 1000 / RATE;     // ms
  const BOX = 128;              // the drawings' own box, px
  const SOFT = 44 / BOX;        // size of the shadow copy of a sheet
  const ROOM = 6;               // free px around each drawing in its sheet
  const WAIT_MAX = 3.5 * RATE;  // a blow further off than this isn't worth waiting for
  const FAR = 6;                // tiles; further than this nobody walks unseen
  const LIE = 350, FADE = 700;  // ms a fallen unit lies there, then fades

  const tickAt = (ms) => Math.floor(ms / TICK + 1e-6);
  const tickAfter = (ms) => Math.ceil(ms / TICK - 1e-6);
  const smooth = (k) => { const t = Math.max(0, Math.min(1, k)); return t * t * (3 - 2 * t); };

  let T = 0;                    // this frame's tick
  const states = new WeakMap(); // unit -> what it is doing
  const sheets = {};            // unit type -> { image, half, soft }, once loaded
  let pending = [];             // walks and blows still to be seen, for holding()

  /** Called first in every frame. */
  function begin(now) { T = tickAt(now); }

  function isOn() {
    return cfg().enabled && !(window.UI.motion && window.UI.motion.isReduced());
  }

  // ---------------------------------------------------------------------
  // Sheets
  // ---------------------------------------------------------------------

  function makeCanvas(w, h) {
    const c = document.createElement("canvas");
    c.width = Math.ceil(w); c.height = Math.ceil(h);
    return c;
  }

  /** The sheet as soft single-colour shapes, small, for shadows.js. Made once:
   *  taking an outline of every drawing as it comes up would cost a wait each. */
  function softCopy(image, w, h) {
    const small = makeCanvas(w * SOFT, h * SOFT), s = small.getContext("2d");
    s.imageSmoothingQuality = "high";
    s.drawImage(image, 0, 0, w * SOFT, h * SOFT);
    const soft = makeCanvas(w * SOFT, h * SOFT), x = soft.getContext("2d");
    x.globalCompositeOperation = "lighter";
    x.globalAlpha = 1 / 9;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) x.drawImage(small, dx * 1.2, dy * 1.2);
    x.globalAlpha = 1;
    x.globalCompositeOperation = "source-in";
    x.fillStyle = window.GameConfig.view.shadows.color;
    x.fillRect(0, 0, soft.width, soft.height);
    return soft;
  }

  /** Loads a unit type's sheet the first time one of them is seen: all of them
   *  together would be over 100 MB of memory once unpacked. */
  function load(typeId) {
    sheets[typeId] = {};
    const [w, h] = DATA()[typeId].size;
    fetch(`assets/units/animated/${typeId}.webp`)
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
      .then((b) => createImageBitmap(b))
      .then((image) => {
        // Half size for the usual zooms: shrinking to a third in one go drops
        // thin lines in some drawings and not in others, which shimmers.
        const half = makeCanvas(w / 2, h / 2), x = half.getContext("2d");
        x.imageSmoothingQuality = "high";
        x.drawImage(image, 0, 0, w / 2, h / 2);
        sheets[typeId] = { image, half, soft: softCopy(image, w, h) };
      })
      // Old pictures until then; the next unit seen after a while tries again.
      .catch(() => { setTimeout(() => { delete sheets[typeId]; }, 20000); });
  }

  /** The numbered picture of `typeId` that has an animation, if units should
   *  be given that one when they can have it (sprites.js's pick). */
  function preferredPicture(typeId) {
    const info = DATA()[typeId];
    return info && cfg().enabled && cfg().preferAnimated ? info.picture : null;
  }

  // ---------------------------------------------------------------------
  // What each unit is doing
  // ---------------------------------------------------------------------

  /** Tells this module which picture a living unit wears. */
  function meet(unit, sprite) {
    const info = DATA()[unit.typeId];
    let s = states.get(unit);
    if (!info || !sprite || !isOn() || (info.picture !== null && sprite.variantNumber !== info.picture)) {
      if (s) s.info = null;
      return;
    }
    if (!sheets[unit.typeId]) load(unit.typeId);
    if (!s) {
      // Out of step with its neighbours, facing the way it was painted.
      s = { face: 1, idleFrom: T - Math.floor(Math.random() * 2 * info.clips.idle.n), acts: [], walk: null, later: null };
      states.set(unit, s);
    }
    s.info = info;
    s.type = unit.typeId;
    s.dead = null;
  }

  /** For a unit that fights before it has ever been drawn, such as one that
   *  steps out of the fog and strikes at once. Doesn't load anything: most
   *  fights nobody has seen yet stay unseen. Walls and towers strike through a
   *  stand-in that has no place on the map; those are left alone. */
  function introduce(unit) {
    if (!unit || unit.x === undefined || states.has(unit) || !sheets[unit.typeId] || !sheets[unit.typeId].image) return;
    meet(unit, window.UI.sprites.pickUnit(unit.typeId, null, unit));
  }

  /** The state of a unit that is animated right now, or null. */
  function known(unit) {
    const s = unit && states.get(unit);
    return s && s.info && isOn() && sheets[s.type] && sheets[s.type].image ? s : null;
  }

  // --- Walking ---------------------------------------------------------

  /** The clips one walk uses, and how many drawings it takes per tile. */
  function gaitOf(info, tiles) {
    const run = info.clips.walkRun && tiles >= 3 ? "Run" : "";
    return { run, loop: info.clips["walk" + run], set: info.clips["set" + run], per: run ? 10 : 20 };
  }

  /** Steps already taken at tick t (below 0: still getting ready to go). */
  function stepsAt(w, t) {
    const n = t - w.from - w.gait.set.lead;
    return n < 0 ? n : Math.min(w.steps, Math.floor(n * w.rate + 1e-6));
  }

  function settle(w, info) {
    w.steps = w.gait.per * (w.legs.length - 1);
    const done = Math.max(0, stepsAt(w, T));
    // Never slower than the real pace; faster only so a march fits the limit.
    const rate = Math.max(1, (w.steps - done) / (cfg().moveMaxMs / TICK));
    if (done > 0) w.from = T - w.gait.set.lead - done / rate;
    w.rate = rate;
    w.arrives = Math.ceil(w.from + w.gait.set.lead + w.steps / rate - 1e-6);
    // Which foot it ends on decides which way it comes to rest.
    const half = w.steps % w.gait.loop.n !== 0;
    w.stop = info.clips[(half ? "stopHalf" : "stop0") + w.gait.run] || info.clips["stop0" + w.gait.run];
    w.rests = w.arrives + w.stop.n - w.stop.tail;
  }

  /** Sends a unit along `legs` (points in tiles, where it is drawn now first).
   *  `origin` is the tile the route really began on. False if not animated. */
  function walk(unit, legs, origin) {
    const s = known(unit);
    if (!s) return false;
    const old = s.later || s.walk, last = s.acts[s.acts.length - 1];
    const free = Math.max(T, last ? last.end : T); // when it has nothing else left to do
    // Last drawn further off than a walk cut short explains: it moved twice at
    // once, and walks the first stretch too, or it has been out of sight since.
    const gap = Math.max(Math.abs(legs[0].x - origin.x), Math.abs(legs[0].y - origin.y));
    if (gap > FAR) legs = [origin].concat(legs.slice(1));
    else if (gap > 1.01) {
      const n = Math.ceil(gap), first = legs[0];
      const missing = Array.from({ length: n + 1 }, (_, i) => ({ x: first.x + (origin.x - first.x) * i / n, y: first.y + (origin.y - first.y) * i / n }));
      legs = missing.concat(legs.slice(1));
    }
    if (old && T < old.arrives) {
      const end = old.legs[old.legs.length - 1];
      if (end.x === origin.x && end.y === origin.y) {
        if (!last || last.end <= old.from) {
          // Ordered on while still walking: the new stretch joins the old one.
          old.legs = old.legs.concat(legs.slice(1));
          settle(old, s.info);
          pending.push({ unit, until: old.arrives * TICK });
          return true;
        }
        // Walk, strike, walk on: the second walk waits its turn.
        legs = [old.legs[old.legs.length - 1]].concat(legs.slice(1));
        s.later = newWalk(s, legs, origin, free);
        pending.push({ unit, until: s.later.arrives * TICK });
        return true;
      }
    }
    s.later = null;
    s.walk = newWalk(s, legs, origin, free);
    pending.push({ unit, until: s.walk.arrives * TICK });
    return true;
  }

  function newWalk(s, legs, origin, from) {
    const w = { legs, origin, from, gait: gaitOf(s.info, legs.length - 1), rate: 1, steps: 0, made: T };
    settle(w, s.info);
    return w;
  }

  /** Where a walking unit is, in tiles; null when it isn't walking. */
  function position(unit) {
    const s = states.get(unit), w = s && s.walk;
    if (!w) return null;
    const route = (s.later || w).legs, end = route[route.length - 1];
    // Moved by something other than its feet, or no longer animated.
    if (end.x !== unit.x || end.y !== unit.y || !known(unit)) { s.walk = s.later = null; unit._renderX = unit.x; unit._renderY = unit.y; return null; }
    const n = Math.max(0, stepsAt(w, T)), leg = Math.min(w.legs.length - 2, Math.floor(n / w.gait.per));
    const a = w.legs[leg], b = w.legs[leg + 1], k = Math.min(1, n / w.gait.per - leg);
    if (T >= w.from && T < w.arrives && Math.abs(b.x - a.x) > 0.01) s.face = b.x > a.x ? 1 : -1;
    unit._renderX = a.x + (b.x - a.x) * k;
    unit._renderY = a.y + (b.y - a.y) * k;
    if (T >= w.rests) { s.walk = s.later; s.later = null; s.idleFrom = w.arrives; }
    return { x: unit._renderX, y: unit._renderY, bounce: 0 };
  }

  function walkDrawing(w) {
    const { set, loop } = w.gait, n = stepsAt(w, T);
    if (T >= w.arrives) return w.stop.from + w.stop.tail + Math.min(w.stop.n - w.stop.tail - 1, T - w.arrives); // coming to rest
    if (n < set.n - set.lead) return set.from + set.lead + n;
    if (n >= w.steps - w.stop.tail) return w.stop.from + n - (w.steps - w.stop.tail);
    return loop.from + (n % loop.n);
  }

  // --- Fighting --------------------------------------------------------

  /** Before battlefx.js works out what an attack looks like: which of the
   *  attacker's two attacks it is. A spell and its gesture belong together. */
  function chooseAttack(evt) {
    introduce(evt.atkUnit);
    introduce(evt.defUnit);
    const s = known(evt.atkUnit);
    if (!s) return evt;
    const spell = s.info.spell;
    let clip = Math.random() < 0.5 ? "attack" : "attack2", attackFx = evt.attackFx;
    if (evt.delayMs && s.lastAttack) clip = s.lastAttack === "attack" ? "attack2" : "attack"; // a second blow is a different one
    if (spell && spell.attack !== spell.attack2) {
      if (attackFx) clip = attackFx.includes(spell.attack2) ? "attack2" : "attack";
      else if (clip === "attack2") attackFx = [spell.attack2];
      else attackFx = window.GameData.getUnit(evt.atkUnit.typeId).attackFx.filter((n) => n !== spell.attack2);
    }
    s.lastAttack = clip;
    return { ...evt, attackFx, clip };
  }

  /** Puts an act in a unit's plan, cutting short one that it interrupts. */
  function schedule(s, act) {
    for (const o of s.acts) if (o.end > act.from) o.end = act.from;
    s.acts = s.acts.filter((o) => o.end > o.from);
    s.acts.push(act);
  }

  /**
   * Fits a new attack (battlefx.js's makeAttack) into what both sides are
   * doing: moves its start and landing to the right drawing, and has the
   * target flinch when it lands. Leaves an attack between two units that
   * aren't animated as it is.
   */
  function planAttack(a) {
    const s = a.clip && known(a.atkUnit), d = known(a.defUnit);
    if (s) planAttacker(a, s, d);
    if (!d || a.missed) return;
    const from = tickAfter(a.hitAt), hurt = d.info.clips.hurt;
    const busy = d.acts.some((o) => o.end > from && (o.clip !== "hurt" || from - o.from < 10));
    if (busy || (d.walk && from < d.walk.arrives)) return;
    schedule(d, { clip: "hurt", from, end: from + hurt.n, face: Math.sign(a.ax - a.dx) || 0 });
    a.flinches = true; // instead of the old wobble
  }

  function planAttacker(a, s, d) {
    const u = a.atkUnit, clip = s.info.clips[a.clip];
    // A move made in the same instant is only noticed when somebody asks.
    window.UI.render.getVisualPos(u);
    if (a.defUnit && d) window.UI.render.getVisualPos(a.defUnit);
    const w = s.later || s.walk;
    // Struck first and walked off after, or walked up and then struck?
    const before = w && w.made === T && w.origin.x === a.ax && w.origin.y === a.ay && (u.x !== a.ax || u.y !== a.ay);
    if (!before && (u.x !== a.ax || u.y !== a.ay)) return;
    let from = T + tickAfter(a.delayMs || 0);
    if (w && !before) from = Math.max(from, w.rests);
    for (const o of s.acts) from = Math.max(from, o.end);
    if (d && d.walk) from = Math.max(from, d.walk.rests - clip.blow);
    if (from - T > WAIT_MAX + (a.delayMs ? 2 * RATE : 0)) return;
    from = Math.ceil(from);

    const blow = (from + clip.blow) * TICK, dx = a.dx - a.ax, dy = a.dy - a.ay, was = a.hitAt;
    if (a.isRanged) {
      a.start = blow; // the drawing the shot leaves in
      a.hitAt = blow + a.hitMs;
      if (a.look.sprite === "arrow" && s.info.release) a.look = { ...a.look, scale: 0.5, arc: 0.05 }; // the size of the one on the string
    } else {
      // Its own weapon is seen to land. Only toward a target above or below,
      // where a sideways swing doesn't say who is meant, the old stroke is
      // painted as well.
      a.ownWeapon = dy === 0 && Math.abs(dx) === 1;
      a.hitAt = blow;
      a.start = a.ownWeapon ? blow : blow - a.hitMs;
    }
    a.endAt += a.hitAt - was;
    a.ticks = true;

    const reach = s.info.reach && s.info.reach[a.clip];
    const lunge = a.isRanged ? (reach ? 0.12 : 0) : a.ownWeapon ? Math.max(0, 1 - reach) : 0.3;
    const act = { clip: a.clip, from, end: from + clip.n, face: Math.sign(dx) || 0, nx: a.nx, ny: a.ny, lunge };
    s.acts.push(act);
    if (before) {
      w.from = Math.max(w.from, act.end);
      settle(w, s.info);
    }
    a.act = act;
    for (const unit of [u, a.defUnit]) if (unit) holdBar(unit, a.hitAt);
    pending.push({ unit: u, foe: a.defUnit, until: a.hitAt, blow: true });
  }

  /** How far into its lunge an attacker is, 0-1. */
  function lungeAt(act, clip) {
    const k = T - act.from;
    if (k <= clip.gather) return 0;
    if (k <= clip.blow) return smooth((k - clip.gather) / (clip.blow - clip.gather));
    const back = clip.blow + 5;
    return k <= back ? 1 : 1 - smooth((k - back) / (clip.n - clip.ease - back));
  }

  /** Where a shot leaves from, as the middle of the tile battlefx.js would
   *  have to be told so that it starts at the bow, staff or hand. */
  function shotFrom(a) {
    const u = a.atkUnit, s = a.act && states.get(u), at = s && s.info && s.info.release && s.info.release[a.clip];
    if (!at) return null;
    const size = 0.78 * window.UI.sprites.unitScale(u), gx = s.face < 0 ? BOX - at[0] : at[0];
    const x = u._renderX + 0.5 + (gx / BOX - 0.5) * size, y = u._renderY + 0.89 - size * (1 - at[1] / BOX);
    return a.look.move === "bolt" ? { x: x - 0.5, y: y - 0.2 } : { x: x - 0.5 - 0.24 * a.nx, y: y - 0.44 - 0.2 * a.ny };
  }

  /**
   * A unit has died (battlefx.js's makeDeath): gives it its own fall instead
   * of the picture tipping over. `faces` is the side the blow came from.
   */
  function planFall(e, faces) {
    introduce(e.unit);
    const s = e.style === "fall" ? known(e.unit) : null;
    if (!s) return;
    let from = tickAfter(e.start);
    for (const o of s.acts) if (o.clip !== "hurt" && o.from < from && o.end > from) from = o.end; // finishes its own blow first
    s.acts = s.acts.filter((o) => o.from < from);
    s.dead = { from, face: faces };
    const lasts = s.info.clips.death.n * TICK;
    e.start = from * TICK;
    e.own = { lasts, lands: s.info.lands, goes: s.info.goes, gone: lasts + LIE + FADE, fades: lasts + LIE, down: s.info.lands[s.info.lands.length - 1][0] };
    e.look = { ...e.look, ms: e.own.fades };
    e.endAt = e.start + e.own.gone + 700;
    holdBar(e.unit, e.start);
    pending.push({ unit: e.unit, until: e.start + e.own.down, blow: true });
  }

  // ---------------------------------------------------------------------
  // What is shown
  // ---------------------------------------------------------------------

  /** The drawing a unit shows now: { n, flip, dx, dy (tiles it has lunged),
   *  sheet, info }, or null if it isn't animated. */
  function pose(unit) {
    const s = known(unit);
    if (!s) return null;
    const C = s.info.clips;
    let n, dx = 0, dy = 0;
    while (s.acts.length && T >= s.acts[0].end) {
      const done = s.acts.shift();
      // Its last drawings (`ease`) already lead back into standing.
      if (!s.walk || s.walk.from > done.end) s.idleFrom = done.end - C[done.clip].ease;
    }
    const act = s.acts[0] && T >= s.acts[0].from ? s.acts[0] : null;
    if (s.dead && T >= s.dead.from) {
      s.face = s.dead.face || s.face;
      n = C.death.from + Math.min(C.death.n - 1, T - s.dead.from);
    } else if (act) {
      s.face = act.face || s.face;
      n = C[act.clip].from + T - act.from;
      if (act.lunge) { const k = act.lunge * lungeAt(act, C[act.clip]); dx = act.nx * k; dy = act.ny * k; }
    } else if (s.walk && T >= s.walk.from && T < s.walk.rests) {
      const lead = T - s.walk.from;
      n = lead < s.walk.gait.set.lead ? s.walk.gait.set.from + Math.max(0, Math.floor(lead)) : walkDrawing(s.walk);
    } else {
      n = C.idle.from + Math.floor(Math.max(0, T - s.idleFrom) / 2) % C.idle.n;
    }
    return { n, flip: s.face < 0, dx, dy, sheet: sheets[s.type], info: s.info };
  }

  /** Draws a pose into the box a unit's old picture would fill. `tinted` is a
   *  recoloured copy of just that drawing (overlays.js's tintedFrame). */
  function paint(ctx, pic, x, y, size, tinted) {
    const at = pic.info.at, i = pic.n * 8, k = size / BOX;
    const [sx, sy, w, h] = [at[i], at[i + 1], at[i + 2], at[i + 3]];
    const px = size * (window.devicePixelRatio || 1);
    ctx.save();
    if (pic.flip) { ctx.translate(x + size, y); ctx.scale(-1, 1); } else ctx.translate(x, y);
    const to = [at[i + 4] * k, at[i + 5] * k, w * k, h * k];
    if (tinted) ctx.drawImage(tinted, 0, 0, w, h, ...to);
    else if (px <= BOX * 0.55) ctx.drawImage(pic.sheet.half, sx / 2, sy / 2, w / 2, h / 2, ...to);
    else ctx.drawImage(pic.sheet.image, sx, sy, w, h, ...to);
    ctx.restore();
  }

  /** The part of the sheet a pose is, as overlays.js names picture frames. */
  function frameOf(pic) {
    const at = pic.info.at, i = pic.n * 8;
    return { sx: at[i], sy: at[i + 1], sw: at[i + 2], sh: at[i + 3] };
  }

  /** Casts a pose's shadow (shadows.js) for a unit drawn in the box (x, y). */
  function castShadow(pic, x, y, size, alpha) {
    const { at, smears, sole } = pic.info, k = size / BOX;
    let n = pic.n;
    while (smears.includes(n)) n--; // a painted swing is not a thing
    const i = n * 8, [sx, sy, w, h, ox, oy, f0, f1] = at.slice(i, i + 8);
    const left = pic.flip ? BOX - ox - w : ox, base = pic.flip ? [BOX - f1, BOX - f0] : [f0, f1];
    window.UI.shadows.upright(null, null, x + left * k, y + oy * k, w * k, h * k, {
      foot: (oy + h - sole) / h, alpha, flip: pic.flip,
      cut: {
        canvas: pic.sheet.soft, margin: ROOM * SOFT, w: w * SOFT, h: h * SOFT,
        x: (sx - ROOM) * SOFT, y: (sy - ROOM) * SOFT, base: [(base[0] - left) / w, (base[1] - left) / w],
      },
    });
  }

  /** Where the light a unit carries is, as shares of its box; null if it has none. */
  function lampOf(pic) {
    const l = pic.info.lamp;
    if (!l) return null;
    const x = l[pic.n * 2] / BOX;
    return [pic.flip ? 1 - x : x, l[pic.n * 2 + 1] / BOX];
  }

  // --- Things that wait for the blow -----------------------------------

  const bars = new WeakMap(); // unit -> { hp: as last shown, until }

  function holdBar(unit, until) {
    const b = bars.get(unit);
    if (b) b.until = Math.max(b.until, until);
  }

  /** A unit's hit points as far as the player has seen the fight. */
  function shownHp(unit, now) {
    const b = bars.get(unit);
    if (b && now < b.until && b.hp > unit.hp) return b.hp;
    if (b) { b.hp = unit.hp; b.until = 0; } else bars.set(unit, { hp: unit.hp, until: 0 });
    return unit.hp;
  }

  /** When words about a unit's fight should appear. */
  function wordsFrom(unit, now) {
    const b = bars.get(unit);
    return b ? Math.max(now, b.until) : now;
  }

  /** The time effects of an animated unit are drawn for. */
  const onTick = () => T * TICK;

  /** True while something `counts` accepts is still to be seen: a walk under
   *  way, or a blow (`blow`) that hasn't landed. */
  function holding(counts) {
    const now = performance.now();
    pending = pending.filter((p) => p.until > now);
    return pending.some(counts);
  }

  window.UI.unitanim = {
    begin, isOn, preferredPicture, meet, known: (unit) => !!known(unit), walk, position,
    chooseAttack, planAttack, planFall, shotFrom, pose, paint, frameOf, castShadow, lampOf,
    shownHp, wordsFrom, onTick, holding,
  };
})();
