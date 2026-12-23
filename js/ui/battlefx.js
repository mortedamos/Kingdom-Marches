/**
 * BATTLE EFFECTS -- painted attacks, impacts, spells and deaths (2026-12-22)
 * ---------------------------------------------------------------------------
 * Replaces the text glyphs and emoji that used to stand in for them. What each
 * one looks like is data, in js/data/battle-fx.js; this file is only the brush.
 * overlays.js owns the event queues and calls in here with a screen position,
 * so both renderers share it.
 *
 * NOTHING IS SIMULATED. Every particle's place is worked out from the effect's
 * seed and its age, so there is no per-frame state to update, a dropped frame
 * changes nothing, and any moment can be drawn on its own to look at it.
 *
 * SAFETY (the no-flashing rule): every light eases in once and out once and
 * stays small and dim. Nothing blinks and nothing covers the screen.
 *
 * REDUCED MOTION: effects still play, since they are the only sign that an
 * attack or a death happened (see motion.js), but particles barely travel,
 * nothing spins, and a dying unit fades where it stands.
 */

window.UI = window.UI || {};

(function () {
  const D = () => window.GameData;
  const TAU = Math.PI * 2;
  const INK = "rgba(38,28,22,0.75)"; // outline, a shade softer than the units' own

  const IMPACT_MS = 640;   // longest-lived part of an impact
  const SWING_FADE_MS = 210;
  const STUCK_MS = 700;    // an arrow that missed, before it fades
  const VOLLEY_MS = 28;    // between the shots of a volley

  const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - (1 - t) * (1 - t) * (1 - t);
  const easeIn = (t) => t * t;
  const reduced = () => !!(window.UI.motion && window.UI.motion.isReduced());

  /** Repeatable 0-1 random number: the k-th one belonging to `seed`. */
  function rnd(seed, k) {
    let h = Math.imul((seed | 0) ^ Math.imul(k + 1, 0x9e3779b1), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  // ---------------------------------------------------------------------
  // Little pictures, painted once and reused
  // ---------------------------------------------------------------------
  const S = 64;
  const stamps = new Map();

  const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const rgbOf = (hex) => channels(hex).join(",");

  function shade(hex, f) {
    const c = channels(hex);
    return `rgb(${c.map((v) => Math.round(f < 0 ? v * (1 + f) : v + (255 - v) * f)).join(",")})`;
  }

  function polygon(x, pts) {
    x.beginPath();
    pts.forEach(([px, py], i) => (i ? x.lineTo(px, py) : x.moveTo(px, py)));
    x.closePath();
  }

  function inked(x, fill, width = 3) {
    x.lineJoin = "round";
    x.lineWidth = width * 2;
    x.strokeStyle = INK;
    x.stroke();
    x.fillStyle = fill;
    x.fill();
  }

  /** Each painter works in a box from -32 to 32; things that fly point right. */
  const PAINT = {
    arrow(x) {
      x.beginPath(); x.moveTo(-25, 0); x.lineTo(20, 0);
      x.lineCap = "round"; x.lineWidth = 7; x.strokeStyle = INK; x.stroke();
      x.lineWidth = 3.4; x.strokeStyle = "#a9793f"; x.stroke();
      for (const s of [-1, 1]) {
        polygon(x, [[-28, s * 8], [-17, s * 7], [-11, 0], [-22, 0]]);
        inked(x, "#f4ead2", 1.6);
      }
      polygon(x, [[30, 0], [16, -7], [19, 0], [16, 7]]);
      inked(x, "#dfe5ea", 1.8);
    },
    javelin(x) {
      x.beginPath(); x.moveTo(-29, 0); x.lineTo(18, 0);
      x.lineCap = "round"; x.lineWidth = 7; x.strokeStyle = INK; x.stroke();
      x.lineWidth = 3.6; x.strokeStyle = "#8f6636"; x.stroke();
      polygon(x, [[31, 0], [17, -5.5], [12, 0], [17, 5.5]]);
      inked(x, "#d5dbe0", 1.8);
    },
    stone(x) {
      polygon(x, [[-24, -4], [-15, -21], [6, -25], [22, -13], [25, 6], [12, 23], [-10, 24], [-23, 12]]);
      inked(x, "#8c867c", 3);
      polygon(x, [[-19, -4], [-12, -17], [5, -21], [13, -14], [-2, -8], [-10, 3]]);
      x.fillStyle = "#b3ada1"; x.fill();
      polygon(x, [[23, 5], [11, 21], [-9, 22], [4, 13], [14, 2]]);
      x.fillStyle = "rgba(50,42,38,0.35)"; x.fill();
    },
    firestone(x) {
      PAINT.fireGlow(x, 31);
      x.save(); x.scale(0.74, 0.74); PAINT.stone(x); x.restore();
      polygon(x, [[-12, -6], [-2, -2], [3, 8], [9, 4], [5, -8], [-4, -12]]);
      x.fillStyle = "rgba(255,176,74,0.9)"; x.fill();
    },
    fireGlow(x, r) {
      const g = x.createRadialGradient(0, 0, 0, 0, 0, r);
      g.addColorStop(0, "rgba(255,214,120,0.95)");
      g.addColorStop(0.45, "rgba(247,140,50,0.8)");
      g.addColorStop(1, "rgba(214,72,24,0)");
      x.fillStyle = g; x.fillRect(-32, -32, 64, 64);
    },
    cannonball(x) {
      x.beginPath(); x.arc(0, 0, 24, 0, TAU);
      inked(x, "#4a4a52", 3);
      x.beginPath(); x.ellipse(-8, -10, 8, 5.5, -0.6, 0, TAU);
      x.fillStyle = "rgba(225,230,240,0.7)"; x.fill();
    },
    bullet(x) {
      x.beginPath(); x.ellipse(0, 0, 26, 12, 0, 0, TAU);
      inked(x, "#e9dcc0", 3);
    },
    barrel(x) {
      x.beginPath();
      x.moveTo(-22, -15); x.quadraticCurveTo(0, -25, 22, -15);
      x.lineTo(22, 15); x.quadraticCurveTo(0, 25, -22, 15); x.closePath();
      inked(x, "#9a6a3a", 3);
      x.fillStyle = "rgba(255,226,170,0.25)"; x.fillRect(-20, -14, 40, 8);
      x.fillStyle = "#59534e";
      for (const bx of [-15, 9]) x.fillRect(bx, -19, 6, 38);
    },
    bomb(x) {
      x.beginPath(); x.moveTo(8, -14); x.quadraticCurveTo(16, -28, 25, -23);
      x.lineWidth = 4; x.strokeStyle = "#c9a86a"; x.lineCap = "round"; x.stroke();
      x.beginPath(); x.arc(-2, 5, 21, 0, TAU);
      inked(x, "#45444d", 3);
      x.beginPath(); x.ellipse(-9, -4, 7, 5, -0.6, 0, TAU);
      x.fillStyle = "rgba(225,230,240,0.6)"; x.fill();
      const g = x.createRadialGradient(25, -23, 0, 25, -23, 8);
      g.addColorStop(0, "rgba(255,226,140,1)"); g.addColorStop(1, "rgba(244,130,40,0)");
      x.fillStyle = g; x.fillRect(16, -32, 16, 18);
    },
    boomerang(x) {
      x.beginPath(); x.moveTo(-23, -14); x.quadraticCurveTo(12, -20, 14, 22);
      x.lineCap = "round"; x.lineJoin = "round";
      x.lineWidth = 17; x.strokeStyle = INK; x.stroke();
      x.lineWidth = 11; x.strokeStyle = "#b98242"; x.stroke();
      x.lineWidth = 3; x.strokeStyle = "#e8c78c"; x.stroke();
    },
    spoon(x) {
      x.beginPath(); x.moveTo(-28, 0); x.lineTo(10, 0);
      x.lineCap = "round"; x.lineWidth = 10; x.strokeStyle = INK; x.stroke();
      x.lineWidth = 5.5; x.strokeStyle = "#b07b42"; x.stroke();
      x.beginPath(); x.ellipse(17, 0, 13, 10, 0, 0, TAU);
      inked(x, "#c08d50", 2.4);
      x.beginPath(); x.ellipse(18, 0, 8, 5.5, 0, 0, TAU);
      x.fillStyle = "#94632f"; x.fill();
    },
    web(x) {
      x.strokeStyle = "rgba(60,54,50,0.4)"; x.lineWidth = 4;
      for (const pass of [0, 1]) {
        if (pass) { x.strokeStyle = "#fbfaf2"; x.lineWidth = 2; }
        x.beginPath();
        for (let k = 0; k < 8; k++) { x.moveTo(0, 0); x.lineTo(Math.cos(k * TAU / 8) * 29, Math.sin(k * TAU / 8) * 29); }
        for (const r of [11, 20, 28]) {
          for (let k = 0; k <= 8; k++) {
            const a = k * TAU / 8, p = [Math.cos(a) * r, Math.sin(a) * r], m = a - TAU / 16;
            if (k) x.quadraticCurveTo(Math.cos(m) * r * 0.8, Math.sin(m) * r * 0.8, p[0], p[1]); else x.moveTo(p[0], p[1]);
          }
        }
        x.stroke();
      }
    },
    coin(x) {
      x.beginPath(); x.ellipse(0, 0, 21, 24, 0, 0, TAU);
      inked(x, "#e8b93e", 3);
      x.beginPath(); x.ellipse(0, 0, 13, 16, 0, 0, TAU);
      x.lineWidth = 3; x.strokeStyle = "#b98420"; x.stroke();
      x.beginPath(); x.ellipse(-8, -11, 5, 7, 0.6, 0, TAU);
      x.fillStyle = "rgba(255,248,214,0.8)"; x.fill();
    },
    fire(x) {
      PAINT.fireGlow(x, 31);
      polygon(x, [[22, 0], [12, -14], [-8, -15], [-27, -5], [-16, 0], [-28, 8], [-6, 14], [13, 13]]);
      x.fillStyle = "rgba(238,112,36,0.95)"; x.fill();
      x.beginPath(); x.ellipse(6, 0, 13, 9, 0, 0, TAU);
      x.fillStyle = "#ffd773"; x.fill();
      x.beginPath(); x.ellipse(10, -1, 6, 4.5, 0, 0, TAU);
      x.fillStyle = "#fff6d4"; x.fill();
    },
    ice(x) {
      polygon(x, [[31, 0], [8, -10], [-22, -7], [-29, 1], [-20, 8], [9, 9]]);
      inked(x, "#a9dcf3", 2);
      polygon(x, [[31, 0], [8, -10], [-22, -7], [-4, -1]]);
      x.fillStyle = "#eafaff"; x.fill();
      polygon(x, [[31, 0], [-4, -1], [-20, 8], [9, 9]]);
      x.fillStyle = "rgba(92,160,205,0.45)"; x.fill();
    },
    arcane(x) {
      const g = x.createRadialGradient(0, 0, 0, 0, 0, 31);
      g.addColorStop(0, "rgba(255,255,255,1)"); g.addColorStop(0.3, "rgba(208,184,255,0.9)"); g.addColorStop(1, "rgba(134,92,222,0)");
      x.fillStyle = g; x.fillRect(-32, -32, 64, 64);
      PAINT.star(x, "#ffffff");
    },
    hex(x) {
      const g = x.createRadialGradient(-4, -5, 0, 0, 0, 27);
      g.addColorStop(0, "#e3b3f5"); g.addColorStop(0.5, "#9a50c2"); g.addColorStop(0.85, "#5b2a7a"); g.addColorStop(1, "rgba(60,24,84,0)");
      x.fillStyle = g; x.beginPath(); x.arc(0, 0, 27, 0, TAU); x.fill();
    },
    spore(x) {
      stampInto(x, puff("#cdb673"));
      for (const [px, py, r] of [[-8, -6, 4], [7, -9, 3], [10, 6, 4], [-4, 9, 3], [0, -1, 3]]) {
        x.beginPath(); x.arc(px, py, r, 0, TAU); x.fillStyle = "rgba(255,246,206,0.9)"; x.fill();
      }
    },
    leaf(x, color = "#7fb84c") {
      x.beginPath(); x.moveTo(-27, 3); x.quadraticCurveTo(-8, -21, 27, 0); x.quadraticCurveTo(-6, 20, -27, 3); x.closePath();
      inked(x, color, 2.2);
      x.beginPath(); x.moveTo(-22, 2); x.quadraticCurveTo(0, -3, 21, 0);
      x.lineWidth = 2.4; x.strokeStyle = shade(color, 0.45); x.stroke();
    },
    feather(x) {
      x.beginPath(); x.moveTo(-28, 6); x.quadraticCurveTo(-10, -15, 27, -5); x.quadraticCurveTo(6, 13, -28, 6); x.closePath();
      inked(x, "#f7f8fa", 1.8);
      x.beginPath(); x.moveTo(-26, 6); x.quadraticCurveTo(0, -1, 24, -5);
      x.lineWidth = 2; x.strokeStyle = "#b9c0c8"; x.stroke();
    },
    star(x, color = "#ffffff") {
      const pts = [];
      for (let k = 0; k < 8; k++) { const r = k % 2 ? 6 : 27, a = k * TAU / 8; pts.push([Math.cos(a) * r, Math.sin(a) * r]); }
      polygon(x, pts); x.fillStyle = color; x.fill();
    },
    snow(x) {
      x.lineCap = "round";
      for (const [w, c] of [[8, "rgba(70,110,150,0.45)"], [4, "#ffffff"]]) {
        x.lineWidth = w; x.strokeStyle = c; x.beginPath();
        for (let k = 0; k < 3; k++) { const a = k * TAU / 6 + 0.3, ax = Math.cos(a) * 23, ay = Math.sin(a) * 23; x.moveTo(-ax, -ay); x.lineTo(ax, ay); }
        x.stroke();
      }
    },
    ember(x) {
      const g = x.createRadialGradient(0, 0, 0, 0, 0, 30);
      g.addColorStop(0, "#ffeeb0"); g.addColorStop(0.35, "#ffa83e"); g.addColorStop(1, "rgba(226,84,24,0)");
      x.fillStyle = g; x.fillRect(-32, -32, 64, 64);
    },
    ash(x, color = "#d8cdb8") { x.beginPath(); x.arc(0, 0, 24, 0, TAU); x.fillStyle = color; x.fill(); },
    drop(x, color = "#8fc43f") {
      x.beginPath(); x.moveTo(0, -27); x.quadraticCurveTo(22, 6, 0, 24); x.quadraticCurveTo(-22, 6, 0, -27); x.closePath();
      inked(x, color, 2.4);
    },
    confetti(x, color = "#e4574c") { x.fillStyle = color; x.fillRect(-26, -13, 52, 26); },
    gear(x) {
      const pts = [];
      for (let k = 0; k < 32; k++) { const r = k % 4 < 2 ? 27 : 19, a = k * TAU / 32; pts.push([Math.cos(a) * r, Math.sin(a) * r]); }
      polygon(x, pts); inked(x, "#c99a45", 2.2);
      x.beginPath(); x.arc(0, 0, 8, 0, TAU); x.fillStyle = "#6d4f20"; x.fill();
    },
    note(x, color = "#fff2cc") {
      x.beginPath(); x.ellipse(-8, 16, 11, 8, -0.4, 0, TAU);
      x.moveTo(2, 14); x.lineTo(2, -24); x.quadraticCurveTo(8, -12, 19, -8); x.lineTo(19, -1); x.quadraticCurveTo(10, -6, 6, -8); x.lineTo(6, 14); x.closePath();
      inked(x, color, 2.2);
    },
    chip(x, color = "#7f776a") {
      polygon(x, [[-22, 6], [-9, -19], [18, -13], [23, 9], [-2, 20]]);
      inked(x, color, 4);
      polygon(x, [[-17, 4], [-8, -13], [10, -10], [-4, -1]]);
      x.fillStyle = shade(color, 0.35); x.fill();
    },
    flame(x) {
      const tongue = (s, c) => {
        x.beginPath(); x.moveTo(0, 30 - 58 * s);
        x.bezierCurveTo(6 * s, 30 - 40 * s, 25 * s, 30 - 26 * s, 19 * s, 30 - 8 * s);
        x.quadraticCurveTo(12 * s, 30, 0, 30);
        x.quadraticCurveTo(-16 * s, 30, -20 * s, 30 - 12 * s);
        x.bezierCurveTo(-22 * s, 30 - 28 * s, -5 * s, 30 - 36 * s, 0, 30 - 58 * s);
        x.closePath(); x.fillStyle = c; x.fill();
      };
      tongue(1, "rgba(206,72,28,0.9)"); tongue(0.74, "#f28a2e"); tongue(0.46, "#ffd05e"); tongue(0.24, "#fff3c4");
    },
  };

  function stamp(name, color) {
    const key = color ? name + color : name;
    let c = stamps.get(key);
    if (c) return c;
    c = document.createElement("canvas");
    c.width = c.height = S;
    const x = c.getContext("2d");
    x.translate(S / 2, S / 2);
    PAINT[name](x, color);
    stamps.set(key, c);
    return c;
  }

  /** A billow of dust or smoke: soft blobs, lit from the upper left like the
   *  rest of the art, darker underneath. */
  function puff(color) {
    const key = "puff" + color;
    let c = stamps.get(key);
    if (c) return c;
    c = document.createElement("canvas");
    c.width = c.height = S;
    const x = c.getContext("2d");
    const [r, g, b] = channels(color);
    for (const [px, py, rad] of [[20, 36, 15], [42, 38, 16], [31, 26, 17], [22, 25, 11], [43, 26, 12], [32, 42, 14]]) {
      const grad = x.createRadialGradient(px, py, rad * 0.35, px, py, rad);
      grad.addColorStop(0, `rgba(${r},${g},${b},0.95)`);
      grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      x.fillStyle = grad; x.fillRect(0, 0, S, S);
    }
    x.globalCompositeOperation = "source-atop";
    const light = x.createLinearGradient(14, 8, 48, 58);
    light.addColorStop(0, "rgba(255,255,255,0.5)");
    light.addColorStop(0.45, "rgba(255,255,255,0)");
    light.addColorStop(1, "rgba(40,28,30,0.35)");
    x.fillStyle = light; x.fillRect(0, 0, S, S);
    stamps.set(key, c);
    return c;
  }

  function stampInto(x, c) { x.drawImage(c, -S / 2, -S / 2); }

  function put(ctx, c, x, y, size, angle, alpha) {
    if (alpha <= 0.01 || size <= 0) return;
    ctx.save();
    ctx.globalAlpha *= Math.min(1, alpha);
    ctx.translate(x, y);
    if (angle) ctx.rotate(angle);
    ctx.drawImage(c, -size / 2, -size / 2, size, size);
    ctx.restore();
  }

  // ---------------------------------------------------------------------
  // The brush stroke every swing, stab, claw mark and trail is made of
  // ---------------------------------------------------------------------

  /** Paints the part of path P (0-1 -> [x, y]) from u0 to u1 as one stroke:
   *  thin and see-through at the tail, full near the head, with ink around it
   *  and light along the middle. The ink is what keeps it readable on snow
   *  and sand. */
  function brush(ctx, P, u0, u1, width, look, alpha) {
    if (u1 - u0 < 0.02 || alpha <= 0.01) return;
    const N = 14, mid = [], nor = [], w = [];
    for (let i = 0; i <= N; i++) {
      const k = i / N, u = lerp(u0, u1, k);
      const a = P(u - 0.01), b = P(u + 0.01);
      const nx = a[1] - b[1], ny = b[0] - a[0], len = Math.hypot(nx, ny) || 1;
      mid.push(P(u)); nor.push([nx / len, ny / len]);
      w.push(width * 0.9 * k * Math.pow(1 - k, 0.45));
    }
    const trace = (s) => {
      ctx.beginPath();
      for (let i = 0; i <= N; i++) ctx.lineTo(mid[i][0] + nor[i][0] * w[i] * s, mid[i][1] + nor[i][1] * w[i] * s);
      for (let i = N; i >= 0; i--) ctx.lineTo(mid[i][0] - nor[i][0] * w[i] * s, mid[i][1] - nor[i][1] * w[i] * s);
      ctx.closePath();
    };
    const fade = (rgb, a) => {
      const g = ctx.createLinearGradient(mid[0][0], mid[0][1], mid[N][0], mid[N][1]);
      g.addColorStop(0, `rgba(${rgb},0)`);
      g.addColorStop(0.65, `rgba(${rgb},${a})`);
      g.addColorStop(1, `rgba(${rgb},${a})`);
      return g;
    };
    ctx.save();
    ctx.lineJoin = "round";
    ctx.globalAlpha *= alpha;
    trace(1);
    ctx.strokeStyle = fade("38,28,22", 0.5);
    ctx.lineWidth = Math.max(1, width * 0.14);
    ctx.stroke();
    ctx.fillStyle = fade(rgbOf(look.color), 0.85);
    ctx.fill();
    if (look.core) {
      trace(0.42);
      ctx.fillStyle = fade(rgbOf(look.core), 0.95);
      ctx.fill();
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------------
  // Impacts and spells
  // ---------------------------------------------------------------------

  /** Eased in once, eased out once -- the only envelope light may use here. */
  function softLight(ms, life) { return ms < 110 ? ms / 110 : Math.max(0, 1 - (ms - 110) / (life - 110)); }

  /**
   * Draws the parts listed in `spec` (see IMPACT_FX), `ms` after they began.
   * (x, y) is the middle of the target tile. `stretch` slows it down, for
   * spells that should linger.
   */
  function burst(ctx, spec, x, y, ts, ms, seed, stretch = 1) {
    if (ms < 0) return;
    const calm = reduced();
    const go = calm ? 0.2 : 1;
    const ground = y + ts * 0.2;
    ms /= stretch;

    if (spec.glow && !calm) {
      const a = softLight(ms, 560) * 0.34;
      if (a > 0.005) {
        const r = ts * 0.85, g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, `rgba(${spec.glow},${a.toFixed(3)})`);
        g.addColorStop(1, `rgba(${spec.glow},0)`);
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
    }
    if (spec.beam) {
      const a = softLight(ms, 640) * 0.42;
      if (a > 0.005) {
        const w = ts * 0.34, top = y - ts * 1.25;
        const g = ctx.createLinearGradient(0, top, 0, ground);
        g.addColorStop(0, `rgba(${spec.beam},0)`);
        g.addColorStop(1, `rgba(${spec.beam},${a.toFixed(3)})`);
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.moveTo(x - w * 0.7, top); ctx.lineTo(x + w * 0.7, top); ctx.lineTo(x + w, ground);
        ctx.ellipse(x, ground, w, w * 0.4, 0, 0, Math.PI);
        ctx.closePath();
        ctx.fill();
      }
    }
    if (spec.ring) {
      const k = clamp01(ms / 420);
      if (k < 1) {
        const r = ts * lerp(0.16, 0.62, easeOut(k));
        ctx.save();
        ctx.globalAlpha *= 0.6 * (1 - k);
        ctx.strokeStyle = spec.ring;
        ctx.lineWidth = Math.max(1, ts * 0.07 * (1 - k * 0.6));
        ctx.beginPath(); ctx.ellipse(x, ground, r, r * 0.5, 0, 0, TAU); ctx.stroke();
        ctx.restore();
      }
    }
    for (let i = 0; i < (spec.puffs || 0); i++) {
      const k = ms / (IMPACT_MS * (0.65 + 0.35 * rnd(seed, i)));
      if (k >= 1) continue;
      const ang = (i / spec.puffs + rnd(seed, i + 20) * 0.12) * TAU, out = easeOut(k);
      const dist = ts * lerp(0.1, 0.42, rnd(seed, i + 40)) * out * go;
      put(ctx, puff(spec.puffColor),
        x + Math.cos(ang) * dist, ground + Math.sin(ang) * dist * 0.5 - ts * (0.06 + 0.2 * out * go + (spec.puffLift || 0)),
        ts * lerp(0.3, 0.52, rnd(seed, i + 60)) * (0.45 + 0.65 * out), 0, Math.min(1, k * 7) * Math.pow(1 - k, 0.7) * 0.92);
    }
    for (let i = 0; i < (spec.flames || 0); i++) {
      const k = (ms - rnd(seed, i + 80) * 90) / (430 + 130 * rnd(seed, i + 90));
      if (k <= 0 || k >= 1) continue;
      const ang = (i / spec.flames) * TAU + 0.4, d = ts * 0.26 * (0.4 + 0.6 * rnd(seed, i + 100));
      const h = ts * lerp(0.36, 0.62, rnd(seed, i + 110)) * Math.pow(Math.sin(Math.PI * Math.pow(k, 0.6)), 0.8);
      put(ctx, stamp("flame"), x + Math.cos(ang) * d, ground + Math.sin(ang) * d * 0.5 - h * 0.42, h, 0, k > 0.7 ? (1 - k) / 0.3 : 0.95);
    }
    for (let i = 0; i < (spec.sparks || 0); i++) {
      const k = ms / (190 + 90 * rnd(seed, i + 120));
      if (k >= 1) continue;
      const ang = (i / spec.sparks + rnd(seed, i + 130) * 0.1) * TAU, reach = ts * lerp(0.32, 0.58, rnd(seed, i + 140));
      const r1 = reach * easeOut(Math.min(1, k * 1.3 + 0.15)), r0 = r1 * lerp(0.25, 0.8, k);
      const P = (u) => { const r = lerp(r0, r1, u); return [x + Math.cos(ang) * r, y + Math.sin(ang) * r * 0.85]; };
      brush(ctx, P, 0, 1, ts * 0.06, { color: spec.sparkColor, core: "#fffdf2" }, 1 - k * k);
    }
    for (let i = 0; !calm && i < (spec.chips || 0); i++) {
      const k = ms / (430 + 170 * rnd(seed, i + 160));
      if (k >= 1) continue;
      const dir = rnd(seed, i + 170) * 2 - 1, up = lerp(0.45, 0.95, rnd(seed, i + 180));
      put(ctx, stamp("chip", spec.chipColor),
        x + dir * ts * 0.55 * k, ground - ts * (up * 4 * k * (1 - k) * 0.55 + 0.06),
        ts * lerp(0.12, 0.21, rnd(seed, i + 190)), dir * k * 7, k > 0.7 ? (1 - k) / 0.3 : 1);
    }
    const m = spec.motes;
    for (let i = 0; m && i < m.n; i++) {
      const k = (ms - rnd(seed, i + 200) * 120) / (420 + 200 * rnd(seed, i + 210));
      if (k <= 0 || k >= 1) continue;
      const ang = (i / m.n + rnd(seed, i + 220) * 0.15) * TAU, d = ts * m.spread * (0.35 + 0.65 * rnd(seed, i + 230)) * lerp(0.35, 1, easeOut(k));
      const color = m.colors && m.colors[i % m.colors.length];
      put(ctx, stamp(m.sprite, color),
        x + Math.cos(ang) * d + (calm ? 0 : Math.sin(k * 5 + i * 2) * ts * (m.sway || 0)),
        y + ts * (m.from || 0.1) + Math.sin(ang) * d * 0.45 - ts * m.rise * k * go,
        ts * m.size * (0.75 + 0.5 * rnd(seed, i + 240)) * (k < 0.2 ? 0.4 + 3 * k : 1),
        m.spin && !calm ? (rnd(seed, i + 250) + k * m.spin * (i % 2 ? 1 : -1)) * TAU : 0,
        k > 0.55 ? (1 - k) / 0.45 : 1);
    }
    if (spec.orbit) {
      const k = clamp01(ms / 860), o = spec.orbit;
      for (let i = 0; i < o.n; i++) {
        const ang = (i / o.n + (calm ? 0 : k * 0.9)) * TAU;
        put(ctx, stamp(o.sprite, o.color), x + Math.cos(ang) * ts * 0.34, y - ts * 0.34 + Math.sin(ang) * ts * 0.12,
          ts * 0.2 * (1 + 0.2 * Math.sin(ang)), 0, Math.min(1, k * 6, (1 - k) * 3));
      }
    }
  }

  // ---------------------------------------------------------------------
  // Attacks
  // ---------------------------------------------------------------------

  const wallHit = new Set(["sparks", "splinters"]); // these chip stone instead

  /** Turns a combat event (combat.js) into something drawable: which style,
   *  when it lands and when it is over. Kept on the event object so
   *  overlays.js can time the target's flinch and death to `hitAt`. */
  function makeAttack(evt, now) {
    const G = D();
    const unit = G.UNITS[evt.fxTypeId || (evt.atkUnit && evt.atkUnit.typeId)] || {};
    const dist = Math.max(Math.abs(evt.dx - evt.ax), Math.abs(evt.dy - evt.ay));
    const names = evt.attackFx || unit.attackFx || G.DEFAULT_ATTACK_FX;
    let name = names[Math.floor(Math.random() * names.length)];
    let look = G.ATTACK_FX[name];
    const reaches = (l) => l && ["shoot", "bolt", "breath", "waves"].includes(l.move);
    if (dist > 1 && !reaches(look)) {
      name = unit.attackFxFar || G.FAR_ATTACK_FX[unit.raceOnly] || G.FAR_ATTACK_FX.default;
      look = G.ATTACK_FX[name];
    }
    if (!look) look = G.ATTACK_FX[G.DEFAULT_ATTACK_FX[0]];
    const start = now + (evt.delayMs || 0);
    const hitMs = look.move === "shoot" ? 110 + look.speed * Math.max(1, dist) + ((look.count || 1) - 1) * VOLLEY_MS : look.hitMs;
    const len = Math.hypot(evt.dx - evt.ax, evt.dy - evt.ay) || 1;
    return {
      ...evt, look, dist, start, isRanged: reaches(look),
      hitAt: start + hitMs, hitMs,
      endAt: start + hitMs + (evt.missed && look.stick ? STUCK_MS : IMPACT_MS),
      nx: (evt.dx - evt.ax) / len, ny: (evt.dy - evt.ay) / len,
      seed: Math.floor(Math.random() * 0x7fffffff),
      // Swings come down from above; a follow-up blow comes back the other way.
      flip: (evt.dx < evt.ax ? -1 : 1) * (evt.delayMs ? -1 : 1),
    };
  }

  /** Progress of a hand-to-hand stroke: [tail, head, alpha]. */
  function stroke(a, t, ease) {
    const head = ease(clamp01(t / a.hitMs));
    const after = clamp01((t - a.hitMs * 0.7) / (SWING_FADE_MS + a.hitMs * 0.3));
    return [after * 0.75, head, 1 - after];
  }

  const MOVES = {
    slash(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, size = L.size || 1, ang = Math.atan2(dy - ay, dx - ax);
      const px = lerp(ax, dx, 0.42), py = lerp(ay, dy, 0.42), r = ts * 0.62 * size, sweep = L.sweep || 2.5;
      const P = (u) => { const w = ang + a.flip * (u - 0.5) * sweep; return [px + Math.cos(w) * r, py + Math.sin(w) * r * 0.86]; };
      const [u0, u1, alpha] = stroke(a, t, easeOut);
      brush(ctx, P, u0, u1, ts * L.width, L, alpha);
    },
    thrust(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look;
      const P = (u) => [lerp(ax + a.nx * ts * 0.2, dx + a.nx * ts * 0.12, u), lerp(ay + a.ny * ts * 0.2, dy + a.ny * ts * 0.12, u)];
      const [u0, u1, alpha] = stroke(a, t, easeOut);
      brush(ctx, P, u0, u1, ts * L.width, L, alpha);
    },
    smash(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, size = L.size || 1;
      const x0 = ax - a.nx * ts * 0.1, y0 = ay - ts * 0.5 * size, y2 = dy + ts * 0.1;
      const cx = lerp(ax, dx, 0.62) + a.flip * ts * 0.12, cy = Math.min(ay, dy) - ts * 1.05 * size;
      const P = (u) => { const v = 1 - u; return [v * v * x0 + 2 * v * u * cx + u * u * dx, v * v * y0 + 2 * v * u * cy + u * u * y2]; };
      const [u0, u1, alpha] = stroke(a, t, (k) => Math.pow(k, 1.5));
      brush(ctx, P, u0, u1, ts * L.width, L, alpha);
      if (L.head) {
        const p = P(u1), q = P(u1 - 0.02);
        put(ctx, stamp(L.head), p[0], p[1], ts * 0.55, Math.atan2(p[1] - q[1], p[0] - q[0]) - 0.9, alpha);
      }
    },
    rake(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, n = L.marks;
      const ang = Math.atan2(dy - ay, dx - ax) + a.flip * 0.95, ux = Math.cos(ang), uy = Math.sin(ang);
      for (let i = 0; i < n; i++) {
        const off = (i - (n - 1) / 2) * ts * 0.19, len = ts * (0.4 - Math.abs(i - (n - 1) / 2) * 0.05);
        const P = (u) => { const s = (u - 0.5) * 2, bow = (1 - s * s) * ts * 0.09;
          return [dx + ux * s * len - uy * (off + bow), dy - ts * 0.03 + uy * s * len + ux * (off + bow)]; };
        const [u0, u1, alpha] = stroke(a, t - i * 18, easeOut);
        if (t > i * 18) brush(ctx, P, u0, u1, ts * 0.12, L, alpha);
      }
    },
    bite(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, size = L.size || 1, shut = easeIn(clamp01(t / a.hitMs));
      const alpha = Math.min(1, t / 60) * (1 - clamp01((t - a.hitMs - 60) / 200));
      if (alpha <= 0) return;
      const gap = ts * lerp(0.4, 0.05, shut) * size, half = ts * 0.33 * size, teeth = 5;
      ctx.save();
      ctx.globalAlpha *= alpha;
      ctx.lineJoin = "round";
      for (const side of [-1, 1]) {
        // The gum the teeth sit in, bowed like a jaw.
        const gumY = (f) => dy - ts * 0.05 + side * (gap + ts * 0.15 * size - f * f * ts * 0.1);
        ctx.beginPath();
        ctx.moveTo(dx - half * 1.05, gumY(1));
        ctx.quadraticCurveTo(dx, 2 * gumY(0) - gumY(1), dx + half * 1.05, gumY(1));
        ctx.lineCap = "round";
        for (const [w, c] of [[0.17, INK], [0.1, "#a8504a"]]) { ctx.lineWidth = ts * w * size; ctx.strokeStyle = c; ctx.stroke(); }
        ctx.beginPath();
        for (let i = 0; i < teeth; i++) {
          const f = (i + 0.5) / teeth * 2 - 1, w = half / teeth * 0.95;
          const long = ts * (i === 1 || i === 3 ? 0.21 : 0.13) * size;
          const bx = dx + f * half, by = dy - ts * 0.05 + side * (gap + long * 0.6 - f * f * ts * 0.1);
          ctx.moveTo(bx - w, by + side * long * 0.5); ctx.lineTo(bx + w, by + side * long * 0.5); ctx.lineTo(bx, by - side * long * 0.5); ctx.closePath();
        }
        ctx.lineWidth = Math.max(1.5, ts * 0.045); ctx.strokeStyle = INK; ctx.stroke();
        ctx.fillStyle = L.color; ctx.fill();
      }
      ctx.restore();
    },
    shoot(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, n = L.count || 1, calm = reduced();
      for (let i = 0; i < n; i++) {
        const spread = n > 1 ? ts * 0.2 : 0;
        const ox = (rnd(a.seed, i + 300) - 0.5) * 2 * spread, oy = (rnd(a.seed, i + 310) - 0.5) * 2 * spread;
        const end = landing(a, dx, dy, ts);
        const x0 = ax + a.nx * ts * 0.24 - oy * 0.6, y0 = ay + a.ny * ts * 0.2 - ts * 0.06 - ox * 0.9;
        const ex = end[0] + ox, ey = end[1] + oy, high = L.arc * Math.max(1, a.dist) * ts * (1 + (i % 3) * 0.25);
        const P = (u) => [lerp(x0, ex, u), lerp(y0, ey, u) - high * 4 * u * (1 - u)];
        const u = (t - i * VOLLEY_MS) / (a.hitMs - (n - 1) * VOLLEY_MS);
        if (u <= 0) continue;
        if (u >= 1) {
          if (a.missed && L.stick) {
            const rest = (t - a.hitMs) / STUCK_MS;
            put(ctx, stamp(L.sprite), ex, ey, ts * L.scale, Math.atan2(0.9, a.nx || 0.01), 1 - clamp01((rest - 0.45) / 0.55));
          }
          continue;
        }
        const [x, y] = P(u), q = P(u - 0.02);
        if (high > 0) {
          ctx.save();
          ctx.globalAlpha *= 0.26;
          ctx.fillStyle = "#1c1613";
          ctx.beginPath();
          ctx.ellipse(lerp(x0, ex, u), lerp(y0, ey, u) + ts * 0.24, ts * L.scale * 0.32, ts * L.scale * 0.14, 0, 0, TAU);
          ctx.fill();
          ctx.restore();
        }
        if (L.puffs) {
          for (let k = 1; k <= 8; k++) {
            const v = u - k * 0.045;
            if (v <= 0) break;
            const p = P(v);
            put(ctx, puff(L.puffs), p[0], p[1] - (calm ? 0 : ts * 0.015 * k), ts * L.scale * (0.6 + k * 0.07), 0, 0.55 * (1 - k / 9));
          }
        }
        if (L.trail) brush(ctx, P, Math.max(0, u - 0.34), u, ts * L.scale * 0.2, { color: L.trail }, 0.7);
        const angle = L.spin ? (calm ? 0 : (t / 1000) * L.spin * TAU * (a.nx < 0 ? -1 : 1) + i) : Math.atan2(y - q[1], x - q[0]);
        put(ctx, stamp(L.sprite), x, y, ts * L.scale, angle, 1);
      }
    },
    bolt(ctx, a, ax, ay, dx, dy, ts, t) {
      const reveal = clamp01(t / a.hitMs), fade = t < 150 ? 1 : Math.pow(1 - clamp01((t - 150) / 330), 1.6);
      if (fade <= 0) return;
      // One fixed crooked path for its whole life: redrawing a new one every
      // frame is what would make it flicker.
      const pts = [], n = 7, y0 = ay - ts * 0.3;
      for (let i = 0; i <= n; i++) {
        const f = i / n, off = i && i < n ? (rnd(a.seed, i + 330) - 0.5) * ts * 0.42 : 0;
        pts.push([lerp(ax, dx, f) - a.ny * off, lerp(y0, dy, f) + a.nx * off - Math.sin(Math.PI * f) * ts * 0.12]);
      }
      ctx.save();
      ctx.lineCap = ctx.lineJoin = "round";
      for (const [w, color, al] of [[0.17, "120,165,240", 0.3], [0.08, "190,214,255", 0.8], [0.032, "255,255,255", 0.95]]) {
        ctx.strokeStyle = `rgba(${color},${(al * fade * (reduced() ? 0.55 : 1)).toFixed(3)})`;
        ctx.lineWidth = Math.max(1, ts * w);
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        const lim = reveal * n;
        for (let i = 1; i <= n; i++) {
          const k = clamp01(lim - (i - 1));
          if (k <= 0) break;
          ctx.lineTo(lerp(pts[i - 1][0], pts[i][0], k), lerp(pts[i - 1][1], pts[i][1], k));
        }
        ctx.stroke();
      }
      ctx.restore();
    },
    breath(ctx, a, ax, ay, dx, dy, ts, t) {
      const n = 22;
      for (let i = 0; i < n; i++) {
        const k = (t - i * 11) / 330;
        if (k <= 0 || k >= 1) continue;
        const side = (rnd(a.seed, i + 350) - 0.5) * 2 * ts * 0.42 * k, u = easeOut(k) * (0.85 + 0.25 * rnd(a.seed, i + 370));
        const x = lerp(ax + a.nx * ts * 0.3, dx, u) - a.ny * side, y = lerp(ay + a.ny * ts * 0.2 - ts * 0.2, dy, u) + a.nx * side;
        const color = k < 0.3 ? "#ffd973" : k < 0.65 ? "#f08a34" : "#a8573a";
        put(ctx, puff(color), x, y, ts * lerp(0.22, 0.62, k), 0, Math.min(1, k * 8) * (1 - k * k) * 0.8);
      }
    },
    waves(ctx, a, ax, ay, dx, dy, ts, t) {
      const L = a.look, ang = Math.atan2(dy - ay, dx - ax), far = Math.hypot(dx - ax, dy - ay);
      for (let i = 0; i < 3; i++) {
        const k = (t - i * 70) / a.hitMs;
        if (k <= 0 || k >= 1) continue;
        const r = lerp(ts * 0.3, far, k), half = 0.62 - 0.22 * k;
        const alpha = Math.min(1, k * 5) * (1 - k * k);
        // Two strokes from the middle outward, so it tapers at both ends.
        for (const s of [-1, 1]) {
          brush(ctx, (u) => [ax + Math.cos(ang + s * half * (1 - u)) * r, ay + Math.sin(ang + s * half * (1 - u)) * r], 0, 0.99, ts * 0.11, L, alpha);
        }
        put(ctx, stamp("note", i % 2 ? L.color : L.core), ax + Math.cos(ang) * r, ay + Math.sin(ang) * r - ts * (0.22 + 0.08 * Math.sin(k * 6 + i)),
          ts * 0.3, 0, alpha);
      }
    },
  };

  /** Where a shot comes down: on the target, or past it when it missed. */
  function landing(a, dx, dy, ts) {
    if (!a.missed) return [dx, dy - ts * 0.02];
    const side = rnd(a.seed, 7) < 0.5 ? -1 : 1;
    return [dx + a.nx * ts * 0.3 - a.ny * side * ts * 0.34, dy + a.ny * ts * 0.25 + a.nx * side * ts * 0.3 + ts * 0.2];
  }

  function drawAttack(ctx, a, ax, ay, dx, dy, ts, now) {
    if (a.ticks) now = window.UI.unitanim.onTick(); // in step with the unit that struck
    const t = now - a.start;
    if (t < 0 || now > a.endAt) return;
    const L = a.look;
    if (a.ownWeapon) { /* the unit's own drawing shows the swing */ }
    else if (a.isRanged) MOVES[L.move](ctx, a, ax, ay, dx, dy, ts, t);
    else {
      // Swings belong beside the target, even while the attacker is still
      // walking up to it.
      const reach = ts * 1.1;
      MOVES[L.move](ctx, a, dx - a.nx * reach, dy - a.ny * reach, dx, dy, ts, t);
    }
    if (L.muzzle) {
      for (let i = 0; i < 6; i++) {
        const k = (t - i * 12) / (420 + 160 * rnd(a.seed, i + 400));
        if (k <= 0 || k >= 1) continue;
        const ang = Math.atan2(a.ny, a.nx) + (rnd(a.seed, i + 410) - 0.5) * 0.8;
        const d = ts * (0.28 + (reduced() ? 0.05 : 0.5) * rnd(a.seed, i + 420) * easeOut(k));
        put(ctx, puff("#d6d2ca"), ax + Math.cos(ang) * d, ay + Math.sin(ang) * d - ts * (0.1 + 0.12 * k),
          ts * lerp(0.2, 0.5, easeOut(k)), 0, Math.min(1, k * 7) * (1 - k) * 0.8);
      }
    }
    if (now < a.hitAt) return;
    if (a.missed) {
      if (L.move !== "shoot") return; // a swing at nothing just ends
      const p = landing(a, dx, dy, ts);
      burst(ctx, D().IMPACT_FX.miss, p[0], p[1] - ts * 0.12, ts * 0.7, now - a.hitAt, a.seed);
      return;
    }
    const name = !a.defUnit && wallHit.has(L.impact) ? "masonry" : L.impact;
    burst(ctx, D().IMPACT_FX[name], dx, dy, ts, now - a.hitAt, a.seed);
  }

  // ---------------------------------------------------------------------
  // Spells on a tile
  // ---------------------------------------------------------------------
  const spellFor = (kind) => D().SPELL_FX[kind] || D().SPELL_FX.default;
  const spellMs = (kind) => spellFor(kind).ms || 900;

  /** (minX, minY)-(maxX, maxY) is the effect's footprint on screen. */
  function drawSpell(ctx, a, minX, minY, maxX, maxY, ts, now) {
    const spec = spellFor(a.kind), ms = now - a.start, life = spellMs(a.kind);
    if (ms < 0 || ms > life) return;
    const x = (minX + maxX) / 2, y = (minY + maxY) / 2;
    if (spec.area && a.radius > 0) {
      const alpha = ms < 200 ? ms / 200 : 1 - (ms - 200) / (life - 200);
      const inset = ts * 0.06, r = ts * 0.4;
      ctx.save();
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(minX + inset, minY + inset, maxX - minX - inset * 2, maxY - minY - inset * 2, r);
      else ctx.rect(minX + inset, minY + inset, maxX - minX - inset * 2, maxY - minY - inset * 2);
      ctx.fillStyle = `rgba(${spec.area},${(alpha * 0.2).toFixed(3)})`;
      ctx.fill();
      ctx.strokeStyle = `rgba(${spec.area},${(alpha * 0.3).toFixed(3)})`;
      ctx.lineWidth = ts * 0.14; ctx.stroke();
      ctx.strokeStyle = `rgba(${spec.area},${(alpha * 0.9).toFixed(3)})`;
      ctx.lineWidth = Math.max(1, ts * 0.045); ctx.stroke();
      ctx.restore();
    }
    if (spec.sweep) {
      const k = clamp01(ms / 420), r = ts * (a.radius + 0.12);
      const head = easeOut(k) * 0.8, fade = 1 - clamp01((ms - 240) / 320);
      for (let i = 0; i < 3; i++) {
        const P = (u) => { const w = (u + i / 3) * TAU - 2; return [x + Math.cos(w) * r, y + Math.sin(w) * r * 0.86]; };
        brush(ctx, P, Math.max(0, head - 0.27), head, ts * 0.34, { color: spec.sweep, core: "#ffffff" }, fade);
      }
    }
    burst(ctx, spec, x, y, ts, ms, a.seed, life / 900);
  }

  // ---------------------------------------------------------------------
  // Deaths
  // ---------------------------------------------------------------------

  /** `attacks` are the ones still playing: the unit stays on its feet until
   *  the blow that killed it lands. */
  function makeDeath(evt, now, attacks) {
    const unit = evt.unit;
    const style = evt.drowned ? "sink" : D().UNITS[unit.typeId].deathFx || "fall";
    const look = D().DEATH_FX[style];
    let start = now, dir = Math.random() < 0.5 ? -1 : 1, struck = false;
    for (const a of attacks) {
      const near = Math.max(Math.abs(a.dx - evt.x), Math.abs(a.dy - evt.y)) <= 1;
      if (a.defUnit === unit || (!a.defUnit && near && a.start >= now)) {
        start = Math.max(start, a.hitAt);
        if (Math.abs(a.nx) > 0.2) { dir = Math.sign(a.nx); struck = true; } // falls away from the blow
      } else if (a.atkUnit === unit) {
        start = Math.max(start, a.hitAt + 90); // struck down by the answer to its own attack
        if (Math.abs(a.nx) > 0.2) { dir = -Math.sign(a.nx); struck = true; }
      }
    }
    const death = { ...evt, look, style, start, dir, endAt: start + look.ms,
      scale: window.UI.sprites.unitScale(unit), seed: Math.floor(Math.random() * 0x7fffffff) };
    // An animated unit has a fall of its own; it sets `own` and moves the times.
    window.UI.unitanim.planFall(death, struck ? -dir : 0);
    return death;
  }

  /** The coloured oval under a dying unit, fading from the moment it falls.
   *  Separate, because a renderer may have more to draw between it and the
   *  unit. (px, py) is the middle of the tile. */
  function drawDeathDisc(ctx, e, px, py, ts, now) {
    const left = 1 - clamp01((now - e.start) / Math.max(1, e.look.ms * 0.5));
    if (left <= 0) return;
    const race = e.raceId && window.GameData.RACES[e.raceId];
    ctx.save();
    ctx.globalAlpha *= 0.6 * left;
    ctx.fillStyle = (race && race.color) || "#444444";
    ctx.beginPath();
    ctx.ellipse(px, py + ts * 0.3, ts * 0.42 * e.scale, ts * 0.15 * e.scale, 0, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  /** How much of a unit with a fall of its own is still to be seen, 0-1. */
  function bodyLeft(e, now) {
    return 1 - clamp01((now - e.start - e.own.fades) / (e.own.gone - e.own.fades));
  }

  /** A death that has been drawn out (unitanim.js): the drawings do the
   *  falling, this adds the dust where the body meets the ground. */
  function drawOwnDeath(ctx, e, pic, px, py, ts, now) {
    const t = now - e.start, size = ts * 0.78 * e.scale, feetY = py + ts * 0.39, left = bodyLeft(e, now);
    if (left > 0) {
      ctx.save();
      ctx.globalAlpha *= left;
      window.UI.unitanim.paint(ctx, pic, px - size / 2, feetY - size, size);
      ctx.restore();
    }
    const way = e.own.goes * (pic.flip ? -1 : 1);
    e.own.lands.forEach(([at, much], i) => {
      const along = i === e.own.lands.length - 1 ? 0.28 : 0.08;
      burst(ctx, D().IMPACT_FX.dust, px + way * size * along, feetY - ts * 0.1, ts * Math.min(1.4, e.scale) * 0.8 * much, t - at, e.seed + i);
    });
    for (let i = 0; i < 12; i++) {
      const k = (t - e.own.fades - rnd(e.seed, i + 500) * 250) / 1000;
      if (k <= 0 || k >= 1) continue;
      put(ctx, stamp("ash", e.look.ash[i % e.look.ash.length]),
        px + way * (rnd(e.seed, i + 510) - 0.25) * size * 0.9 + Math.sin(k * 4 + i) * ts * 0.06,
        feetY - ts * 0.05 - rnd(e.seed, i + 520) * ts * 0.18 - 0.5 * ts * k,
        ts * lerp(0.04, 0.085, rnd(e.seed, i + 530)), 0, Math.min(1, k * 5) * (1 - k) * 0.95);
    }
  }

  /** (px, py) is the middle of the tile. */
  function drawDeath(ctx, e, px, py, ts, now) {
    if (now > e.endAt) return;
    const pic = window.UI.unitanim.pose(e.unit);
    if (e.own && pic) { drawOwnDeath(ctx, e, pic, px, py, ts, window.UI.unitanim.onTick()); return; }
    const t = now - e.start, L = e.look, calm = reduced();
    const sprite = window.UI.sprites.pickUnit(e.unit.typeId, e.raceId, e.unit);
    const size = ts * 0.78 * e.scale;
    const feetX = px, feetY = py + ts * 0.39;
    const land = L.land, end = L.ms;
    const down = land ? clamp01(t / land) : 0;
    let angle = 0, sx = 1, sy = 1, lift = 0, alpha = 1, clip = false;
    if (t > 0) {
      if (calm) alpha = 1 - clamp01(t / (end * 0.7));
      else if (e.style === "sink") {
        const k = clamp01(t / (end * 0.8));
        angle = e.dir * 0.5 * easeOut(clamp01(k * 1.6)); lift = -size * 0.85 * easeIn(k); clip = true; alpha = 1 - clamp01((k - 0.75) / 0.25);
      } else if (e.style === "fade") {
        const k = clamp01(t / (end * 0.8));
        lift = ts * 0.4 * easeOut(k); alpha = 1 - k; sy = 1 + 0.15 * k; sx = 1 - 0.1 * k;
      } else if (e.style === "crumble") {
        sy = lerp(1, 0.4, easeIn(down)); sx = lerp(1, 1.14, easeIn(down));
        alpha = 1 - clamp01((t - land) / 380);
      } else {
        const drop = easeIn(down);
        angle = e.dir * (e.style === "crash" ? 0.45 : 1.45) * drop;
        // A small settle once it hits the ground.
        if (t > land) angle -= e.dir * 0.1 * Math.sin(clamp01((t - land) / 160) * Math.PI);
        lift = e.style === "crash" ? ts * 0.12 * (1 - drop) : ts * 0.05 * Math.sin(Math.PI * down);
        alpha = 1 - clamp01((t - end * 0.5) / (end * 0.38));
      }
    }
    if (sprite && alpha > 0.01) {
      const f = window.UI.sprites.currentFrame(sprite.manifest, "idle", e.unit);
      ctx.save();
      ctx.globalAlpha *= alpha;
      if (clip) { ctx.beginPath(); ctx.rect(px - size * 1.5, feetY - size * 2, size * 3, size * 2); ctx.clip(); }
      ctx.translate(feetX, feetY - lift - (angle ? size * 0.12 : 0));
      ctx.rotate(angle);
      ctx.scale(sx, sy);
      if (pic) window.UI.unitanim.paint(ctx, pic, -size / 2, -size + (angle ? size * 0.12 : 0), size);
      else ctx.drawImage(sprite.image, f.sx, f.sy, f.sw, f.sh, -size / 2, -size + (angle ? size * 0.12 : 0), size, size);
      ctx.restore();
    }
    if (t < 0) return;
    if (e.style === "sink") {
      for (let i = 0; i < 3; i++) {
        const k = (t - i * 260) / 700;
        if (k <= 0 || k >= 1) continue;
        ctx.save();
        ctx.globalAlpha *= 0.7 * (1 - k);
        ctx.strokeStyle = "#eaf6fa"; ctx.lineWidth = Math.max(1, ts * 0.05 * (1 - k * 0.5));
        ctx.beginPath(); ctx.ellipse(px, feetY - ts * 0.04, size * lerp(0.3, 0.75, k), size * lerp(0.1, 0.27, k), 0, 0, TAU); ctx.stroke();
        ctx.restore();
      }
    }
    if (L.impact) burst(ctx, D().IMPACT_FX[L.impact], px + (angle ? e.dir * size * 0.28 : 0), feetY - ts * 0.24, ts * Math.min(1.4, e.scale), t - land, e.seed);
    // What is left drifts off as dust.
    const n = 12, from = end * 0.42;
    for (let i = 0; i < n; i++) {
      const k = (t - from - rnd(e.seed, i + 500) * end * 0.18) / (end * 0.4);
      if (k <= 0 || k >= 1) continue;
      const along = (rnd(e.seed, i + 510) - 0.25) * size * 0.9;
      put(ctx, stamp("ash", L.ash[i % L.ash.length]),
        px + (angle ? e.dir * along : along - size * 0.2) + (calm ? 0 : Math.sin(k * 4 + i) * ts * 0.06),
        feetY - ts * 0.12 - rnd(e.seed, i + 520) * ts * 0.18 - (calm ? 0.05 : 0.5) * ts * k,
        ts * lerp(0.04, 0.085, rnd(e.seed, i + 530)), 0, Math.min(1, k * 5) * (1 - k) * 0.95);
    }
  }

  window.UI.battlefx = { makeAttack, drawAttack, makeDeath, drawDeathDisc, drawDeath, bodyLeft, drawSpell, spellMs };
})();
