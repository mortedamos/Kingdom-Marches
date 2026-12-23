/**
 * MAP RENDERER
 * ------------
 * Canvas-based rendering of the tile grid, units, cities, and the
 * toggleable influence overlay. See map_ui_design.md for the visual spec
 * this implements (flat 2D tiles, civ-colored units/cities, hatched
 * pattern for contested tiles, clean default view).
 */

window.UI = window.UI || {};

(function () {
  // Base tile size in px; actual rendered size = TILE_SIZE * zoomLevel.
  // Values live in js/data/config.js's VIEW section. The default view is
  // meant to read as 100% zoom, so the intended default is baked into
  // TILE_SIZE itself rather than shipped as a zoomLevel > 1 default.
  const TILE_SIZE = window.GameConfig.view.tileSize;
  // Unit types whose art has been requested lazily (see the unit draw loop) -- once each.
  const requestedUnitArt = new Set();
  const MIN_ZOOM = window.GameConfig.view.minZoom;
  const MAX_ZOOM = window.GameConfig.view.maxZoom;
  const RUIN_ICON_SCALE = .75; // ruins read as a little bigger than a tile-fill resource icon (see per-resource iconScale in terrain.js)
  const CAVE_ICON_SCALE = .75; // same treatment as Ruin -- caves reuse Ruin's old art 1:1 (see doc/art_style_guide.md's Ruin entry)
  const MOVE_ANIM_MS = window.GameConfig.view.moveAnimMs; // purely visual glide duration for a ONE-tile hop
  // Multi-tile routes (see getVisualPos) use a shorter per-step time and a
  // ceiling on the whole walk, so a long march reads as a march rather than
  // a slideshow. MOVE_STEP_MIN_MS is the floor that ceiling may compress to
  // -- below roughly this, consecutive steps blur into the straight-line
  // glide this whole mechanism exists to replace.
  const MOVE_STEP_MS = window.GameConfig.view.moveStepAnimMs;
  const MOVE_ANIM_MAX_MS = window.GameConfig.view.moveAnimMaxMs;
  const MOVE_STEP_MIN_MS = 60;
  // Very slight footstep bounce while a unit glides between tiles
  // (2026-08-18, user-requested) -- see getVisualPos's `bounce` field and
  // the unit draw loop below for where this gets applied. CYCLES is how
  // many little hops happen over one tile-to-tile glide; AMOUNT is the
  // hop height as a fraction of a tile, kept small on purpose ("very
  // slight" -- this simulates footsteps, not a cartoon bounce).
  const WALK_BOUNCE_CYCLES = 2;
  const WALK_BOUNCE_AMOUNT = 0.05;

  // Combat anims, area effects, quips, floating text, condition badges/tints,
  // and the aura/hatch/tile-score color helpers all now live in overlays.js
  // (window.UI.overlays), shared with render3d.js -- see that file's header
  // comment for why this moved (in short: render3d.js's render() never called
  // this file's own update*/drain* functions, so with 3D as the default view
  // those event queues grew unbounded and nothing animated in 3D at all).
  const overlays = window.UI.overlays;
  // Territory borders, fog and land light -- the whole-map layers.
  const mapstyle = window.UI.mapstyle;
  // Land terrain as one continuous picture. When it can't draw, the per-tile
  // terrain sprites below take over.
  const landscape = window.UI.landscape;
  // The rivers in it -- see rivers.js.
  const rivers = window.UI.rivers;
  // What everything standing on the map casts on the ground.
  const shadows = window.UI.shadows;

  /**
   * Units move instantly in game logic (a whole turn resolves in one call),
   * but the map re-renders every animation frame regardless of turn timing.
   * This tracks each unit's on-screen ("visual") position separately from
   * its logical grid position and animates visual->logical whenever the
   * logical position changes -- so a unit travels to its destination instead
   * of popping there instantly. Purely cosmetic state, stored on the unit
   * object itself (mirrors the pattern used for other transient per-unit
   * tracking fields like _lastRitualX).
   *
   * WALKING THE ROUTE, NOT CUTTING ACROSS IT (2026-08-26, user-requested)
   * A move used to be animated as a single straight-line glide from the old
   * tile to the new one. For any move longer than one tile that line is a
   * lie: the unit's real route detours around mountains, bays and walls, so
   * the glide slid it straight over terrain it never actually crossed. So
   * ai.js's spendMovement -- the one funnel every move (player and AI alike)
   * goes through -- now records the tiles it actually stepped on as
   * unit._walkPath, and this walks that list one leg at a time.
   *
   * _walkSeq (bumped by spendMovement per move) is what identifies a NEW
   * route: a position change alone can't, since a route may legitimately end
   * on the tile a previous one did. Moves with no recorded path -- a
   * teleport, a Deep Gate jump, a spawn, a unit yanked to a tile by ai.js
   * writing unit.x/unit.y directly -- still fall back to the original
   * straight-line glide, which is the right look for them anyway.
   */

  /** Per-leg duration for a route of `steps` legs -- the slower, more
   *  deliberate MOVE_ANIM_MS for a single hop, and a compressed
   *  MOVE_STEP_MS for a real march, itself squeezed further (never below
   *  MOVE_STEP_MIN_MS) so the whole walk fits inside MOVE_ANIM_MAX_MS. */
  function stepDurationFor(steps) {
    if (steps <= 1) return MOVE_ANIM_MS;
    return Math.max(MOVE_STEP_MIN_MS, Math.min(MOVE_STEP_MS, MOVE_ANIM_MAX_MS / steps));
  }

  /** Starts a fresh animation for `unit` along `path` (a list of {x,y}
   *  tiles, origin first). The first leg starts from wherever the unit is
   *  currently DRAWN rather than from path[0], so interrupting a walk in
   *  progress re-aims from the visible position instead of snapping back.
   *
   *  The route is only guaranteed to end where the unit ACTUALLY is if
   *  nothing relocated it after spendMovement returned -- a sprung trap, a
   *  landing-spot nudge (ai.js writes unit.x/unit.y directly in a few
   *  places) or a cave/gate jump all can. A final leg to the unit's real
   *  tile is appended whenever they disagree, so the animation can never
   *  park the sprite somewhere the unit isn't. */
  function beginWalk(unit, path, now) {
    const end = path[path.length - 1];
    const legs = (end.x === unit.x && end.y === unit.y)
      ? path
      : path.concat([{ x: unit.x, y: unit.y }]);
    // Units with real walking drawings walk by them -- see unitanim.js.
    if (window.UI.unitanim.walk(unit, [{ x: unit._renderX, y: unit._renderY }].concat(legs.slice(1)), path[0])) {
      unit._animStart = 0;
      unit._walkLegs = null;
      return;
    }
    unit._walkLegs = legs;
    unit._walkLegIndex = 0;
    unit._walkStepMs = stepDurationFor(legs.length - 1);
    unit._animFromX = unit._renderX;
    unit._animFromY = unit._renderY;
    unit._animToX = legs[1].x;
    unit._animToY = legs[1].y;
    unit._animStart = now;
  }

  function getVisualPos(unit) {
    const now = performance.now();
    if (unit._lastLogicalX === undefined) {
      // First time this unit has been rendered -- no glide, just place it.
      unit._lastLogicalX = unit.x;
      unit._lastLogicalY = unit.y;
      unit._renderX = unit.x;
      unit._renderY = unit.y;
      unit._animStart = 0;
      unit._walkLegs = null;
      unit._lastWalkSeq = unit._walkSeq || 0;
    } else if ((unit._walkSeq || 0) !== unit._lastWalkSeq
        && unit._walkPath && unit._walkPath.length > 1) {
      // A recorded route this renderer hasn't animated yet -- walk it.
      unit._lastWalkSeq = unit._walkSeq || 0;
      unit._lastLogicalX = unit.x;
      unit._lastLogicalY = unit.y;
      beginWalk(unit, unit._walkPath, now);
    } else if (unit.x !== unit._lastLogicalX || unit.y !== unit._lastLogicalY) {
      // Position changed with no route behind it (teleport, gate jump, a
      // direct unit.x/unit.y write) -- glide from wherever it's currently
      // drawn (in case a prior animation was interrupted) to the new spot.
      const from = { x: unit._lastLogicalX, y: unit._lastLogicalY };
      unit._lastLogicalX = unit.x;
      unit._lastLogicalY = unit.y;
      if (Math.max(Math.abs(unit.x - from.x), Math.abs(unit.y - from.y)) === 1) {
        beginWalk(unit, [from, { x: unit.x, y: unit.y }], now);
      } else {
        unit._walkLegs = null;
        unit._animFromX = unit._renderX;
        unit._animFromY = unit._renderY;
        unit._animToX = unit.x;
        unit._animToY = unit.y;
        unit._animStart = now;
        unit._walkStepMs = MOVE_ANIM_MS;
      }
    }
    const walking = window.UI.unitanim.position(unit);
    if (walking) return walking;
    let bounce = 0;
    // Not on its way anywhere, so it stands on its tile. Matters for a game
    // saved in the middle of a move: where the unit was drawn is saved with it,
    // and so is a start time that means nothing in a new session.
    if (!unit._animStart || unit._animStart > now) {
      unit._animStart = 0;
      unit._renderX = unit.x;
      unit._renderY = unit.y;
    } else {
      const legMs = unit._walkStepMs || MOVE_ANIM_MS;
      let t = Math.min(1, (now - unit._animStart) / legMs);
      // Advance through however many legs elapsed since the last frame --
      // a loop, not a single step, so a dropped frame (or a background tab
      // resuming) skips ahead along the route instead of stalling on one
      // leg and stretching the walk out by the time it was away.
      while (t >= 1 && unit._walkLegs && unit._walkLegIndex + 2 < unit._walkLegs.length) {
        unit._walkLegIndex++;
        unit._animStart += legMs;
        unit._animFromX = unit._walkLegs[unit._walkLegIndex].x;
        unit._animFromY = unit._walkLegs[unit._walkLegIndex].y;
        unit._animToX = unit._walkLegs[unit._walkLegIndex + 1].x;
        unit._animToY = unit._walkLegs[unit._walkLegIndex + 1].y;
        t = Math.min(1, (now - unit._animStart) / legMs);
      }
      unit._renderX = unit._animFromX + (unit._animToX - unit._animFromX) * t;
      unit._renderY = unit._animFromY + (unit._animToY - unit._animFromY) * t;
      // Footstep bounce (see WALK_BOUNCE_CYCLES/AMOUNT above) -- abs(sin(...))
      // rather than plain sin() so it touches down to 0 at the start/end of
      // each little hop instead of dipping negative, i.e. a series of small
      // hops rather than a wobble that goes both above and below the glide
      // line. Skipped under reduced motion, same guard getUnitShakeOffset
      // uses for its own screen-shake-style motion.
      if (!(window.UI.motion && window.UI.motion.isReduced())) {
        bounce = Math.abs(Math.sin(t * Math.PI * WALK_BOUNCE_CYCLES)) * WALK_BOUNCE_AMOUNT;
      }
      if (t >= 1) {
        unit._animStart = 0;
        unit._walkLegs = null;
      }
    }
    return { x: unit._renderX, y: unit._renderY, bounce };
  }

  // Stable pseudo-random horizontal slot (0=left, 1=center, 2=right) for a
  // tile enhancement icon (resource/ruin), seeded by tile coordinates so
  // it's identical for a live tile and its remembered/fog-of-war snapshot,
  // and never jitters frame to frame. If a river runs through that spot, the
  // driest of the three instead: an ore heap doesn't stand in the water.
  function tileIconSlot(x, y) {
    const h = ((x * 374761393) ^ (y * 668265263)) >>> 0;
    const dry = (slot) => rivers.clearance(x + ICON_SLOT_X[slot], y + 0.72);
    if (dry(h % 3) > 0.16) return h % 3;
    return [0, 1, 2].reduce((best, slot) => (dry(slot) > dry(best) ? slot : best), h % 3);
  }
  /** Where across the tile each slot is. */
  const ICON_SLOT_X = [0.3, 0.5, 0.7];

  // Deterministic hash of (x, y, mapSeed) for the civ-influence ambient
  // overlay's variant pick (see below) -- folds in the map seed so a tile's
  // chosen variant is reproducible across reloads of the SAME map, unlike
  // sprites.js's pick(), which re-rolls randomly once per session (see that
  // function's own doc comment). A murmur3-style finalizer, not
  // cryptographic -- just needs to scatter well enough that adjacent tiles
  // don't visibly cluster on the same variant.
  function tileInfluenceVariantHash(x, y, mapSeed) {
    let h = ((x * 374761393) ^ (y * 668265263) ^ ((mapSeed >>> 0) * 2246822519)) >>> 0;
    h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
  }

  // A terrain sprite variant is "tall" (e.g. the dramatic overhanging
  // mountain_peak art) if its aspect ratio departs meaningfully from square
  // -- flat terrain sprites are exactly ts:ts square, while tall variants
  // are cropped-to-content portraits. 10% tolerance keeps this robust to
  // minor crop-bbox noise without misclassifying a genuinely square sprite.
  //
  // Checked against the manifest's per-FRAME dimensions, not the raw
  // image's naturalWidth/naturalHeight -- animated terrain (plains, hills,
  // forest, swamp; see sprite-manifests.js) ships as a wide
  // horizontal strip of 2-4 square frames, so the raw sheet itself is far
  // from square and would otherwise get wrongly flagged "tall," sending the
  // whole strip through the bottom-anchored overhang path and squeezing it
  // into half a tile's height. Single-frame art (mountains, both flat and
  // tall peak) has frameWidth/frameHeight equal to the image's own
  // dimensions (see sprites.js's resolveManifest), so this is unaffected
  // for them.
  function isTallTerrainSprite(manifest) {
    return Math.abs(manifest.frameHeight / manifest.frameWidth - 1) > 0.1;
  }

  // Of mountain tiles ELIGIBLE for the dramatic tall/overhanging peak art
  // (interior of a large range -- see worldgen.js's
  // markTallMountainEligibility), only this fraction actually roll it, so
  // a big range reads as "one or two standout peaks," not "every interior
  // tile is a spire." Deterministic (map-seed-based, like
  // tileInfluenceVariantHash above) rather than sprites.js's session-random
  // pick(), so which tiles are the tall ones stays put across reloads of
  // the same map instead of re-rolling into different (or zero) tall tiles
  // each session. A distinct XOR salt from the civ-influence overlay's own
  // use of the same hash function keeps the two rolls independent.
  const TALL_MOUNTAIN_CHANCE = 0.2;
  const TALL_MOUNTAIN_HASH_SALT = 0x2545f491;
  // Same idea for which owned tiles carry a flavor prop, and in which corner:
  // independent of the hash that picks WHICH prop.
  const PROP_HASH_SALT = 0x6b43a9b5;

  // Sprite pool key for a tile's own terrain -- every terrain type just
  // uses its own pool unchanged, except Mountains, which is split across
  // two pools (see sprites.js's preloadAll): terrain/mountains (flat,
  // tile-filling) and terrain/mountains_tall (the overhang art), gated by
  // eligibility + the rarity roll above rather than a single pool sprites.js
  // would pick from uniformly at random.
  function terrainSpriteKey(tile, x, y, mapSeed) {
    // Never on a river: it would cover the tile's whole stretch of it.
    const river = tile.hasRiver && (tile.hasRiver.n || tile.hasRiver.s || tile.hasRiver.e || tile.hasRiver.w);
    if (tile.terrain !== "mountains" || !tile.tallMountainEligible || river) return `terrain/${tile.terrain}`;
    const roll = tileInfluenceVariantHash(x, y, (mapSeed ^ TALL_MOUNTAIN_HASH_SALT) >>> 0) % 100;
    return roll < TALL_MOUNTAIN_CHANCE * 100 ? "terrain/mountains_tall" : "terrain/mountains";
  }

  // Draws a "tall" terrain sprite bottom-anchored to its tile, scaled to the
  // tile's width with height following the image's own aspect ratio -- same
  // bottom-anchored/aspect-driven approach as the city-tier portrait art
  // (see the Cities pass below), so a sufficiently tall peak overhangs
  // upward into the tile north of it instead of being squashed into ts:ts.
  function drawTallTerrainSprite(ctx, img, screenX, screenY, ts) {
    const drawHeight = ts * (img.naturalHeight / img.naturalWidth);
    const drawY = screenY + ts - drawHeight;
    ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, screenX, drawY, ts, drawHeight);
  }

  /** A whole image as a sprite frame, for art that isn't a frame strip. */
  const wholeFrame = (img) => ({ sx: 0, sy: 0, sw: img.naturalWidth, sh: img.naturalHeight });

  function castTallTerrainShadow(img, screenX, screenY, ts) {
    const h = ts * (img.naturalHeight / img.naturalWidth);
    // From a little inside its base, which is painted as seen from above.
    shadows.upright(img, wholeFrame(img), screenX, screenY + ts - h, ts, h, { patch: 0.08 });
  }

  // Jump-to-tile flash -- see goToTile in main.js for where this gets armed.
  // Pure fade-out, no pulsing/looping: a single clear "you are here" beat,
  // not an ongoing distraction.
  const TILE_FLASH_ANIM_MS = 800;
  /** The picture of the tall peak standing on a tile, or null if none does. */
  function tallPeakImage(tile, x, y, mapSeed) {
    if (window.GameData.TERRAIN[tile.terrain].isWater) return null;
    const key = terrainSpriteKey(tile, x, y, mapSeed);
    const sprite = key === "terrain/mountains_tall" && window.UI.sprites.pick(key, tile);
    return sprite && isTallTerrainSprite(sprite.manifest) ? sprite.image : null;
  }

  /**
   * One tile of ground the old way, a picture per tile: for when landscape.js
   * is switched off or its art hasn't loaded. `tile` is the live tile or the
   * remembered snapshot, and `lookAt(tx, ty)` answers from the same source, so
   * fogged ground never shows more than was last seen. Tall peaks are drawn
   * later, with the icons (see tallPeakImage).
   */
  function drawPlainGround(ctx, screenX, screenY, ts, tile, x, y, lookAt, waterFx, mapSeed) {
    const T = window.GameData.TERRAIN;
    if (T[tile.terrain].isWater) {
      drawWaterTile(ctx, screenX, screenY, ts, tile.terrain, x, y, waterFx);
      // Computed from neighbor terrain, not a stored flag: terrain never
      // changes mid-game, so there's nothing to invalidate. A neighbor the
      // player hasn't seen counts as not-land, or it would give away what is
      // there.
      drawShoreOverlay(ctx, screenX, screenY, ts,
        shoreConnections((tx, ty) => { const n = lookAt(tx, ty); return !!n && !T[n.terrain].isWater; }, x, y));
    } else {
      // Sprite over a flat color-matched backing fill, not sprite-only: some
      // terrain art still carries a leftover chroma-key resize seam
      // (translucent edge pixels -- see doc/art_style_guide.md's
      // SeamlessEdges section) that would otherwise blend with whatever's
      // behind the canvas and show as a faint line at every tile edge.
      ctx.fillStyle = T[tile.terrain].color;
      ctx.fillRect(screenX, screenY, ts, ts);
      const sprite = window.UI.sprites.pick(terrainSpriteKey(tile, x, y, mapSeed), tile);
      if (sprite && !isTallTerrainSprite(sprite.manifest)) {
        const f = window.UI.sprites.currentFrame(sprite.manifest, "idle", tile);
        ctx.drawImage(sprite.image, f.sx, f.sy, f.sw, f.sh, screenX, screenY, ts, ts);
      }
    }
    drawTerrainBlend(ctx, terrainBlendCandidates(lookAt, tile, x, y), screenX, screenY, ts, tile);
  }

  /** Draws the fading highlight for `tileFlash` ({x,y,start}) if it's still
   *  within its animation window. Returns `tileFlash` while still active, or
   *  null once it's expired -- the caller nulls out viewState.tileFlash on a
   *  null return so this is a one-shot effect, not a permanent per-frame
   *  no-op check. */
  function drawTileFlash(ctx, tileFlash, offsetX, offsetY, ts, now) {
    const age = now - tileFlash.start;
    if (age > TILE_FLASH_ANIM_MS) return null;
    const alpha = 1 - age / TILE_FLASH_ANIM_MS;
    const screenX = tileFlash.x * ts + offsetX, screenY = tileFlash.y * ts + offsetY;
    ctx.save();
    ctx.globalAlpha = alpha * 0.5;
    ctx.fillStyle = "#ffe08a";
    ctx.fillRect(screenX, screenY, ts, ts);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = "#ffe08a";
    ctx.lineWidth = 3;
    ctx.strokeRect(screenX + 1.5, screenY + 1.5, ts - 3, ts - 3);
    ctx.restore();
    return tileFlash;
  }

  const RESOURCE_ICON_MARGIN_FRAC = 0.08; // space kept between the tile edge and the icon

  // Bottom-anchored box position for a tile enhancement icon of size `sz`,
  // in one of 3 horizontal slots (tileIconSlot) with margin from the tile
  // edges -- icons sit low-left/low-center/low-right, never dead-center,
  // with breathing room from the edge. Mirrors units' bottom-anchored
  // biggerPct growth (see the unit draw loop below) rather than growing from
  // a fixed center point, so `sz` is as freely adjustable per resource/ruin
  // as biggerPct is per unit.
  /**
   * Ground items (2026-09-21): gear left behind when its holder died (ai.js's
   * dropItemAt puts ids in tile.groundItems), drawn as small static sprites
   * (assets/enhancements/item_<id>_1.png) along the tile's lower-left, each
   * with the SAME occasional glint a Treasure Chest gets (overlays.js's
   * drawChestSparkle). Live tiles use the "just landed" drop offset shared with
   * chests; a remembered tile (`remembered`) draws them dimmed with no glint,
   * the way remembered chests are. The seed object is the tile (or the memory
   * snapshot) so each sprite/glint keeps stable per-tile variation. Falls back
   * to the item's emoji if the art hasn't loaded.
   */
  function drawGroundItems(ctx, ids, seed, screenX, screenY, ts, x, y, deferredIcons, remembered) {
    const defs = window.GameData.ITEMS;
    const sz = ts * 0.5;
    const margin = ts * RESOURCE_ICON_MARGIN_FRAC;
    ids.forEach((id, k) => {
      const boxX = screenX + margin + k * sz * 0.65;
      const boxY = screenY + ts - margin - sz;
      const sprite = window.UI.sprites.pick(`enhancement/item_${id}`, seed);
      deferredIcons.push(() => {
        const now = performance.now();
        const drop = remembered ? null : overlays.chestDropOffsetFor(x, y, now);
        const prevAlpha = ctx.globalAlpha;
        if (remembered) ctx.globalAlpha = prevAlpha * 0.6;
        if (sprite) {
          const f = window.UI.sprites.currentFrame(sprite.manifest, "idle", seed);
          if (drop) {
            const w = sz * drop.scaleX, h = sz * drop.scaleY;
            ctx.drawImage(sprite.image, f.sx, f.sy, f.sw, f.sh, boxX - (w - sz) / 2, boxY + drop.yOffsetFrac * sz + (sz - h), w, h);
          } else {
            ctx.drawImage(sprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz);
          }
        } else if (defs[id]) {
          ctx.font = `${Math.round(sz * 0.8)}px sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(defs[id].icon, boxX + sz / 2, boxY + sz / 2);
        }
        ctx.globalAlpha = prevAlpha;
        if (!remembered) overlays.drawChestSparkle(ctx, seed, boxX, boxY, sz, now);
      });
    });
  }

  function tileIconBox(screenX, screenY, ts, sz, x, y) {
    const margin = ts * RESOURCE_ICON_MARGIN_FRAC;
    const slot = tileIconSlot(x, y);
    const boxX = slot === 0 ? screenX + margin
      : slot === 2 ? screenX + ts - margin - sz
      : screenX + (ts - sz) / 2;
    const boxY = screenY + ts - margin - sz;
    return { boxX, boxY };
  }

  /** The map canvas's size in CSS pixels.
   *
   *  canvas.width is NOT this: as of 2026-08-25 the backing store is scaled
   *  by devicePixelRatio (see main.js's resizeMapCanvas) so the map is sharp
   *  on high-density screens, and the 2D context is pre-scaled to match. That
   *  means every drawing call in this module still works in CSS pixels -- but
   *  so must every SCREEN-SPACE calculation: scroll clamping, off-screen
   *  culling, centring, hit testing. Reading canvas.width in those places
   *  would silently double them on a 2x display.
   *
   *  Falls back to the raw buffer size when __cssW is absent, which is the
   *  case for the sprite/fringe scratch canvases further down this file --
   *  those are never DPR-scaled and their width IS their coordinate space. */
  function cssW(c) { return c.__cssW || c.width; }
  function cssH(c) { return c.__cssH || c.height; }

  function clampOffset(offsetX, offsetY, canvas, map, ts) {
    const maxX = Math.max(0, map.width  * ts - cssW(canvas));
    const maxY = Math.max(0, map.height * ts - cssH(canvas));
    return {
      x: Math.max(0, Math.min(offsetX, maxX)),
      y: Math.max(0, Math.min(offsetY, maxY)),
    };
  }

  function render(canvas, gameState, viewState) {
    const ctx = canvas.getContext("2d");
    const { map, civs } = gameState;
    const { showInfluence, showGrid, selectedUnit, selectedCity, selectedStructure, humanCivId } = viewState;
    // Rounded to a whole pixel count -- with a fractional ts (e.g. zoomLevel
    // 1.37 * TILE_SIZE 34), per-tile screenX/screenY below would land on
    // sub-pixel positions, and default canvas image smoothing then blends a
    // sliver of each tile's edge into its neighbor, showing up as a faint
    // seam at every tile boundary even with the grid-line stroke (showGrid)
    // toggled off entirely -- a separate rendering artifact from that
    // intentional stroke, not fixed by gating it. Every screenX/screenY in
    // this function derives from this same ts + a rounded offset below, so
    // rounding it once here keeps the whole frame's tile grid pixel-aligned.
    const ts = Math.round(TILE_SIZE * (viewState.zoomLevel || 1));
    const now = performance.now();
    const waterFx = waterFrame(now); // once per frame -- see drawWaterTile
    window.UI.unitanim.begin(now);
    overlays.tick(now);
    // Advance the eased day/night sky and clear last frame's light list
    // before any pass can push into it. Must run before the Cities pass,
    // which is the first thing to add a light.
    window.UI.daynight.tick(now, gameState.turnNumber || 0);
    window.UI.daynight.beginFrame();

    // Clamp scroll so we never go out of bounds
    const clamped = clampOffset(viewState.scrollX || 0, viewState.scrollY || 0, canvas, map, ts);
    viewState.scrollX = clamped.x; // kept at full precision so smooth dragging keeps accumulating cleanly
    viewState.scrollY = clamped.y;
    // ...but the offset actually used for drawing is rounded too, for the
    // same pixel-alignment reason as ts above.
    const offsetX = -Math.round(clamped.x);
    const offsetY = -Math.round(clamped.y);

    ctx.clearRect(0, 0, cssW(canvas), cssH(canvas));

    const visible = humanCivId
      ? (gameState.visibility[humanCivId] || new Set())
      : spectatorVisibilitySet(gameState, viewState);
    // Explored: every tile ever seen (persists once discovered, see turns.js's
    // refreshVisibility). Memory: each explored tile's terrain/road/river/
    // resource/ruin/city/structure as of the LAST time it was actually
    // visible -- deliberately stale otherwise, and never includes units.
    const explored = humanCivId
      ? (gameState.explored?.[humanCivId] || new Set())
      : spectatorExploredSet(gameState, viewState);
    const memory = humanCivId
      ? (gameState.tileMemory?.[humanCivId] || {})
      : spectatorMemory(gameState, viewState);
    // Tile City Score overlay (Interface menu) -- independent of the current
    // viewer's own fog above; this is always the SELECTED race's own
    // tileMemory, read directly, so it shows exactly what that civ has
    // discovered regardless of who's actually looking at the screen.
    const tileScoreMemory = viewState.tileScoreCivId
      ? (gameState.tileMemory?.[viewState.tileScoreCivId] || {})
      : null;

    // Resource/ruin icons can render larger than one tile (iconScale/
    // RUIN_ICON_SCALE > 1.0, e.g. a big Ruin or Fish Shoal) and are now
    // bottom-anchored in one of 3 horizontal slots, so an oversized icon can
    // legitimately overhang into a neighboring tile's screen area. Drawing
    // them inline in the per-tile loop below meant that overhang got
    // silently painted over the moment the next tile in raster order (to
    // the right, or on the row below) drew its own opaque terrain fill on
    // top of it. Fix: collect their draws here and flush them in one pass
    // AFTER the whole terrain/river/road grid is painted (but still before
    // cities/units, which already get their own later pass for the same
    // reason) so overhang always lands on top of terrain, never under it.
    const deferredIcons = [];
    // [screenX, screenY, score] per tile, drawn after the fog layer so its
    // dimming can't make the Tile City Score numbers hard to read.
    const tileScores = [];

    // City-center tile lookup for the civ-influence ambient overlay below --
    // a city's own tile has no dedicated `tile.city` pointer (unlike
    // `tile.structure`, which buildings/walls DO stamp directly, see below),
    // so this is the one place that needs to scan every civ's `cities` list
    // itself. Built once per frame rather than re-scanned per tile.
    const cityTileKeys = new Set();
    for (const c of Object.values(civs)) {
      for (const city of c.cities) cityTileKeys.add(`${city.x},${city.y}`);
    }

    // Construction placeholders: every queued building/wall already has its
    // final tile locked in at queue time
    // (city.buildQueue.placeAt -- see orders.js's queueBuild), even though
    // the actual structure record doesn't exist until completion. Built
    // once per frame so the tile loop below is a plain lookup instead of
    // scanning every civ's cities per tile. See overlays.js's
    // drawConstructionSite for the actual draw.
    const constructionSites = new Map();
    for (const civ of Object.values(civs)) {
      for (const city of civ.cities) {
        const bq = city.buildQueue;
        if (bq && bq.kind === "building" && bq.placeAt) {
          constructionSites.set(`${bq.placeAt.x},${bq.placeAt.y}`, bq);
        }
      }
      // In-progress bridge segments (2026-08-19, user-directed): same
      // construction overlay as a queued building, just sourced from a
      // Pioneer's own build state instead of city.buildQueue -- the
      // player's single-tile gotoTarget (orders.js's startBridgeOrder) or
      // the AI's per-turn-derived segX/segY (ai.js's
      // advancePioneerBridgeBuild). turnsRemaining is null before the
      // segment's Coin has actually been paid (drawConstructionSite treats
      // that as "no countdown yet", same as it would for any other item).
      for (const unit of civ.units) {
        if (unit.gotoTarget && unit.gotoTarget.buildBridge) {
          constructionSites.set(`${unit.gotoTarget.x},${unit.gotoTarget.y}`,
            { turnsRemaining: unit.gotoTarget.bridgeTurnsLeft });
        } else if (unit._bridgeBuild && unit._bridgeBuild.segX != null) {
          constructionSites.set(`${unit._bridgeBuild.segX},${unit._bridgeBuild.segY}`,
            { turnsRemaining: unit._bridgeBuild.turnsLeft });
        }
      }
    }

    // Land and sea, all of it, before anything else -- see landscape.js. The
    // tile loop below then only adds what stands on them.
    rivers.forMap(map); // what rivers.clearance answers for from here on
    const landDrawn = landscape.draw(ctx, gameState, {
      offsetX, offsetY, ts, width: cssW(canvas), height: cssH(canvas),
      pixelRatio: canvas.width / cssW(canvas),
      lookAt: (i) => (visible.has(i) ? map.tiles[i] : explored.has(i) ? memory[i] || null : null),
      isSite: (i, look) => !!look.structure
        || (visible.has(i) ? cityTileKeys.has(`${i % map.width},${Math.floor(i / map.width)}`) : !!look.city),
      iconX: (tx, ty) => tx + ICON_SLOT_X[tileIconSlot(tx, ty)],
      isTallPeak: (tx, ty) =>
        terrainSpriteKey(map.tiles[ty * map.width + tx], tx, ty, gameState.seed) === "terrain/mountains_tall",
      drawWater: (tx, ty) => fillWater(ctx, tx * ts + offsetX, ty * ts + offsetY, ts, "coast"),
      // Frozen on remembered tiles, same live-only motion rule as below.
      drawWaves: (tiles) => {
        for (let k = 0; k < tiles.length; k += 2) {
          const tx = tiles[k], ty = tiles[k + 1], i = ty * map.width + tx;
          addWaves(tx * ts + offsetX, ty * ts + offsetY, ts, map.tiles[i].terrain, tx, ty, visible.has(i) ? waterFx : null);
        }
        flushWaves(ctx, ts);
      },
    });

    // Shadows are cast as each thing is come across (the land here, tile icons
    // in the loop below, the rest in castBuildingShadows) and laid down
    // together once the ground is finished.
    shadows.begin(cssW(canvas), cssH(canvas), ts);
    if (landDrawn) landscape.castShadows(shadows, { offsetX, offsetY, ts });

    // The ground goes down in layers over the whole view, not tile by tile, so
    // that everything alike can be drawn together: with thousands of tiles in
    // view, the number of separate strokes is what a frame costs.
    const onScreen = (visit) => {
      const x0 = Math.max(0, Math.ceil(-offsetX / ts) - 1), x1 = Math.min(map.width - 1, Math.floor((cssW(canvas) - offsetX) / ts));
      const y0 = Math.max(0, Math.ceil(-offsetY / ts) - 1), y1 = Math.min(map.height - 1, Math.floor((cssH(canvas) - offsetY) / ts));
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) visit(x, y, y * map.width + x, x * ts + offsetX, y * ts + offsetY);
      }
    };
    if (!landDrawn) {
      const liveTile = (tx, ty) => tx >= 0 && tx < map.width && ty >= 0 && ty < map.height && map.tiles[ty * map.width + tx];
      const rememberedTile = (tx, ty) => tx >= 0 && tx < map.width && ty >= 0 && ty < map.height && memory[ty * map.width + tx];
      onScreen((x, y, idx, screenX, screenY) => {
        const live = visible.has(idx);
        const tile = live ? map.tiles[idx] : explored.has(idx) && memory[idx];
        if (tile) drawPlainGround(ctx, screenX, screenY, ts, tile, x, y, live ? liveTile : rememberedTile, live ? waterFx : null, gameState.seed);
      });
    }

    // Ground clutter — small ambient details riding directly on the ground
    // layer, live tiles only (see overlays.js's own doc comment for why
    // remembered/fogged tiles skip this, same as chest sparkle).
    onScreen((x, y, idx, screenX, screenY) => {
      if (!visible.has(idx)) return;
      const tile = map.tiles[idx];
      if (tile.terrain === "plains") {
        overlays.drawGrassClutter(ctx, tile, x, y, screenX, screenY, ts, now);
      } else if (tile.terrain === "desert" || tile.terrain === "tundra") {
        overlays.drawWindWisp(ctx, tile, screenX, screenY, ts, now);
      } else if (tile.terrain === "swamp") {
        overlays.drawSwampSnake(ctx, tile, screenX, screenY, ts, now);
      } else if (tile.terrain === "forest") {
        overlays.drawForestBird(ctx, tile, screenX, screenY, ts, now);
      }
      // Fireflies layer on TOP of the above rather than replacing it (a
      // plains tile can show both grass clutter and fireflies at once) --
      // see drawFireflies' own doc comment for the plains/swamp/forest +
      // late-twilight/early-night gating.
      if (tile.terrain === "plains" || tile.terrain === "swamp" || tile.terrain === "forest") {
        overlays.drawFireflies(ctx, tile, screenX, screenY, ts, now);
      }

      // Lightning ground scorch -- see turns.js's applyLightningScorch/
      // overlays.js's drawLightningScorch. Fades linearly over its own
      // remaining lifetime rather than popping off at 0, using the same
      // scorchTurns the engine stamped it with as the fade's full span.
      // 2026-09-25, user-directed ("scorch marks should fade over time"):
      // the turn-based fade alone held a mark at full strength for as
      // long as the player lingered on one turn, so it's now also faded
      // smoothly in real time from the moment of the strike
      // (tile.scorchAtMs): full strength for scorchHoldSeconds, then
      // easing out over scorchFadeSeconds. Whichever fade is further
      // along wins. The animation loop redraws every frame, so it's a
      // slow, continuous fade, never a flicker.
      if (tile.scorchExpiresAtTurn > (gameState.turnNumber || 0)) {
        const lightningCfg = window.GameConfig.view.weather.lightning || {};
        const scorchTurns = lightningCfg.scorchTurns || 3;
        const turnsLeft = tile.scorchExpiresAtTurn - (gameState.turnNumber || 0);
        let alpha = Math.min(1, turnsLeft / scorchTurns);
        if (tile.scorchAtMs) {
          const holdMs = (lightningCfg.scorchHoldSeconds ?? 15) * 1000;
          const fadeMs = (lightningCfg.scorchFadeSeconds ?? 90) * 1000;
          const t = Math.max(0, Date.now() - tile.scorchAtMs - holdMs) / fadeMs;
          const timeAlpha = t >= 1 ? 0 : 1 - t * t * (3 - 2 * t); // smoothstep ease-out
          alpha = Math.min(alpha, timeAlpha);
        }
        overlays.drawLightningScorch(ctx, tile, screenX, screenY, ts, alpha);
      }
    });

    // The rivers themselves are part of the ground (see landscape.js). Only
    // the glints of moving water are added here, on live tiles, the same rule
    // the ground clutter follows; roads come after, so one that crosses a
    // river reads as on top of it.
    const riverView = {
      offsetX, offsetY, ts, now, visible, width: cssW(canvas), height: cssH(canvas), inFront: landDrawn,
      isKnown: (i) => visible.has(i) || (explored.has(i) && !!memory[i]),
    };
    if (!landDrawn) rivers.drawPlain(ctx, map, riverView);
    rivers.drawFlow(ctx, map, riverView);

    for (let y = 0; y < map.height; y++) {
      for (let x = 0; x < map.width; x++) {
        const idx = y * map.width + x;
        const screenX = x * ts + offsetX;
        const screenY = y * ts + offsetY;
        if (screenX < -ts || screenX > cssW(canvas) || screenY < -ts || screenY > cssH(canvas)) continue;

        const tile = map.tiles[idx];
        const isVisible = visible.has(idx);

        if (!isVisible) {
          if (explored.has(idx)) {
            // Road connections for a remembered tile read from the snapshot
            // memory, not live tiles, so the fogged view stays consistent
            // with what was last observed.
            const roadConn = memory[idx]?.hasRoad
              ? roadConnections(
                  (tx, ty) => tx >= 0 && tx < map.width && ty >= 0 && ty < map.height &&
                              memory[ty * map.width + tx]?.hasRoad,
                  x, y
                )
              : null;
            drawRememberedTile(ctx, screenX, screenY, ts, memory[idx], roadConn, x, y, showGrid, deferredIcons, gameState.seed);
            if (tileScoreMemory) tileScores.push([screenX, screenY, tileScoreMemory[idx]?.cityScore]);
          } else {
            // Backing only -- mapstyle.drawFog paints the real cover on top.
            ctx.fillStyle = window.GameConfig.view.mapStyle.fog.color;
            ctx.fillRect(screenX, screenY, ts, ts);
          }
          continue; // fog of war: nothing live (units, current buildings/roads) renders for unseen tiles
        }

        // Peaks that reach into the tile above. Deferred for the same clipping
        // reason as resource/ruin icons below -- an overhang must not be able
        // to get painted over by that tile's own deferred icons, which flush
        // after the whole grid.
        const peak = tallPeakImage(tile, x, y, gameState.seed);
        if (peak) {
          castTallTerrainShadow(peak, screenX, screenY, ts);
          deferredIcons.push(() => drawTallTerrainSprite(ctx, peak, screenX, screenY, ts));
        }

        // Moonlight on water. Reflected, not emitted -- see config's
        // moonlight block. Collected here in the live per-tile loop, which
        // only runs for tiles the viewer can see, so fog is respected at the
        // source; a wash never reaches past its own tile, so unlike a lamp it
        // needs no second fog pass. Ocean and coast are separate strengths
        // (open water is a broader flat mirror than broken shallows), and a
        // river is lit along its own ribbon only. A water tile can't also
        // carry a river, so these are exclusive rather than stacked.
        const moonTerrain = window.GameData.TERRAIN[tile.terrain];
        if (moonTerrain.isWater) {
          window.UI.daynight.addMoonlitSurface(
            screenX, screenY, ts, moonTerrain.isDeepWater ? "ocean" : "coast");
        } else if (tile.hasRiver
            && (tile.hasRiver.n || tile.hasRiver.s || tile.hasRiver.e || tile.hasRiver.w)) {
          window.UI.daynight.addMoonlitSurface(screenX, screenY, ts, "river",
            (path, px, py, size) => rivers.traceTile(path, map, x, y, px, py, size, landDrawn));
        }

        // ...and on the things that catch it. Ore and a chest's fittings
        // take a cold light best, wet ruin stone less, a cave mouth least.
        // A tile is never both isRuin and isCave (worldgen skips ruins when
        // placing caves), and neither carries a resource, so at most one of
        // these fires per tile.
        const moonFeature = tile.isRuin ? "ruin"
          : tile.isCave ? "cave"
            : (tile.resource === "chest" || tile.resource === "iron" || tile.resource === "gold")
              ? tile.resource : null;
        if (moonFeature) {
          window.UI.daynight.addMoonlitFeature(x, y, screenX, screenY, ts, moonFeature);
        }

        // Road — composited stub overlay drawn on top of rivers, before enhancements
        if (tile.hasRoad) {
          const conn = roadConnections(
            (tx, ty) => tx >= 0 && tx < map.width && ty >= 0 && ty < map.height &&
                        map.tiles[ty * map.width + tx].hasRoad,
            x, y
          );
          drawRoadOverlay(ctx, screenX, screenY, ts, conn);
        }

        // Resource — sprite if available, otherwise gold dot. Drawn bottom-
        // anchored in one of 3 stable-random horizontal slots (see
        // tileIconBox), not dead-center, at the resource's own iconScale
        // (terrain.js) times ts -- relative sizing between resource types
        // (a small fish shoal vs. a bigger ruin) is a render-time scale
        // knob, not baked into the source art. The sprite's own transparent
        // padding is what lets terrain/road/river show through around it.
        // Actual draw is deferred (see deferredIcons above) so any overhang
        // past this tile's bounds isn't clipped by a later tile's terrain.
        if (tile.resource) {
          const resSprite = window.UI.sprites.pick(`enhancement/resource_${tile.resource}`, tile);
          if (resSprite) {
            const f = window.UI.sprites.currentFrame(resSprite.manifest, "idle", tile);
            const resDef = window.GameData.RESOURCES[tile.resource];
            const iconScale = (resDef && resDef.iconScale) || 1.0;
            const sz = ts * iconScale;
            const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
            const isChest = tile.resource === "chest";
            if (!window.GameData.TERRAIN[tile.terrain].isWater) shadows.upright(resSprite.image, f, boxX, boxY, sz, sz);
            deferredIcons.push(() => {
              // Treasure Chest: a brief "just fell to the ground" drop
              // animation right after it spawns -- see overlays.js's
              // chestDropOffsetFor. Returns null once settled, so a chest
              // at rest draws exactly as before.
              const drop = isChest ? overlays.chestDropOffsetFor(x, y, performance.now()) : null;
              if (!drop) {
                ctx.drawImage(resSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz);
                return;
              }
              const w = sz * drop.scaleX, h = sz * drop.scaleY;
              const dx = boxX - (w - sz) / 2;
              const dy = boxY + drop.yOffsetFrac * sz + (sz - h);
              ctx.drawImage(resSprite.image, f.sx, f.sy, f.sw, f.sh, dx, dy, w, h);
            });
            // Treasure Chest: an occasional glint on top of the icon --
            // see overlays.js's drawChestSparkle.
            if (isChest) {
              deferredIcons.push(() => overlays.drawChestSparkle(ctx, tile, boxX, boxY, sz, performance.now()));
            }
            // Iron/Gold: same occasional-glint treatment, recolored per
            // metal -- see overlays.js's drawResourceGlint.
            if (tile.resource === "iron" || tile.resource === "gold") {
              deferredIcons.push(() => overlays.drawResourceGlint(ctx, tile, boxX, boxY, sz, performance.now(), tile.resource));
            }
          } else {
            deferredIcons.push(() => {
              ctx.fillStyle = "#f0d060";
              ctx.beginPath();
              ctx.arc(screenX + ts * 0.75, screenY + ts * 0.25, Math.max(1.5, ts * 0.09), 0, Math.PI * 2);
              ctx.fill();
            });
          }
        }

        // Ground items: dropped gear -- see drawGroundItems.
        if (tile.groundItems && tile.groundItems.length) {
          drawGroundItems(ctx, tile.groundItems, tile, screenX, screenY, ts, x, y, deferredIcons, false);
        }

        // Ruin — sprite if available, otherwise "?" text. Same bottom-
        // anchored slot placement as resources, a little bigger
        // (RUIN_ICON_SCALE). Also deferred, same reasoning as Resource above.
        if (tile.isRuin) {
          const ruinSprite = window.UI.sprites.pick("enhancement/ruin", tile);
          if (ruinSprite) {
            const f = window.UI.sprites.currentFrame(ruinSprite.manifest, "idle", tile);
            const sz = ts * RUIN_ICON_SCALE;
            const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
            shadows.upright(ruinSprite.image, f, boxX, boxY, sz, sz);
            deferredIcons.push(() => ctx.drawImage(ruinSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz));
          } else {
            deferredIcons.push(() => {
              ctx.fillStyle = "#b08060";
              ctx.font = `${Math.max(8, ts * 0.36)}px monospace`;
              ctx.fillText("?", screenX + ts / 2 - ts * 0.11, screenY + ts / 2 + ts * 0.11);
            });
          }
        }

        // Cave — same slot/sprite treatment as Ruin just above (reuses
        // Ruin's old archway/portal art 1:1, see doc/art_style_guide.md).
        // A tile is never both isRuin and isCave (worldgen's placeCaves
        // skips isRuin tiles when picking eligible spots), so this can
        // never double up with the block above.
        if (tile.isCave) {
          const caveSprite = window.UI.sprites.pick("enhancement/cave", tile);
          if (caveSprite) {
            const f = window.UI.sprites.currentFrame(caveSprite.manifest, "idle", tile);
            const sz = ts * CAVE_ICON_SCALE;
            const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
            shadows.upright(caveSprite.image, f, boxX, boxY, sz, sz);
            deferredIcons.push(() => ctx.drawImage(caveSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz));
          } else {
            deferredIcons.push(() => {
              ctx.fillStyle = "#8080b0";
              ctx.font = `${Math.max(8, ts * 0.36)}px monospace`;
              ctx.fillText("?", screenX + ts / 2 - ts * 0.11, screenY + ts / 2 + ts * 0.11);
            });
          }
        }

        // Civ-influence ambient overlay: small non-animated per-race flavor
        // sprites (assets/enhancements/influence_{raceId}_{1..5}.png) drawn
        // on owned tiles so occupied land reads as "occupied and worked,"
        // independent of the `showInfluence` border toggle below (always-on
        // ambient detail, not a debug overlay). Skips tiles with a
        // building/wall (`tile.structure`), a city center (`cityTileKeys`),
        // or a river (`tile.hasRiver`); every other owned tile can show it,
        // including resource/ruin tiles and tiles with a road (drawn on top
        // of them, same as resource/ruin icons). Gated on
        // `tile.status === "owned"` only, not "contested" -- meant to read
        // as settled ground. Picked deterministically
        // (tileInfluenceVariantHash) rather than through sprites.js's
        // pick(), so the same tile always shows the same variant across
        // reloads of the same map.
        //
        // Coast/ocean tiles route to a SEPARATE sprite pool
        // (`enhancement/influence-water/${raceId}`, one non-animated variant
        // per race) instead of the land pool above -- land-themed art has no
        // business sitting on open water, and ocean/coast tiles are a legal
        // fill/claim target (see cities.js's isOffsetFilled). Falls through
        // to drawing nothing if a race's water variant hasn't been generated
        // yet.
        //
        // Only a share of eligible tiles carry one, and on open ground each is
        // moved to one of the tile's four corners (2026-12-21): with a prop on
        // every tile in the same spot, a kingdom's land and water read as a
        // printed pattern. A tile with a resource, ruin, cave or road
        // keeps the authored corner, which was picked to clear those.
        const propCfg = window.GameConfig.view.mapStyle.props;
        const propHash = tileInfluenceVariantHash(x, y, (gameState.seed ^ PROP_HASH_SALT) >>> 0);
        const propChance = window.GameData.TERRAIN[tile.terrain].isWater ? propCfg.waterChance : propCfg.landChance;
        if (tile.status === "owned" && tile.ownerCivId && !tile.structure
            && (propHash % 1000) < propChance * 1000
            && !cityTileKeys.has(`${x},${y}`) && !(tile.hasRiver && (tile.hasRiver.n || tile.hasRiver.s || tile.hasRiver.e || tile.hasRiver.w))) {
          const ownerCiv = civs[tile.ownerCivId];
          if (ownerCiv) {
            const influenceKey = window.GameData.TERRAIN[tile.terrain].isWater
              ? `enhancement/influence-water/${ownerCiv.raceId}`
              : `enhancement/influence/${ownerCiv.raceId}`;
            const influenceSprite = window.UI.sprites.pickDeterministic(
              influenceKey, tileInfluenceVariantHash(x, y, gameState.seed)
            );
            if (influenceSprite) {
              const f = window.UI.sprites.currentFrame(influenceSprite.manifest, "idle", tile);
              const busy = tile.resource || tile.isRuin || tile.isCave || tile.hasRoad;
              const off = busy ? null : mapstyle.propOffset(influenceSprite.image, f, propHash >>> 10);
              const propX = screenX + (off ? Math.round(off.dx * ts) : 0);
              const propY = screenY + (off ? Math.round(off.dy * ts) : 0);
              deferredIcons.push(() => ctx.drawImage(influenceSprite.image, f.sx, f.sy, f.sw, f.sh, propX, propY, ts, ts));
              // A lit window in the farmstead / a candle on the grave slab.
              // Keyed by race AND variant because that's how the art varies:
              // a lamp authored on Human's cottage would sit in mid-air on
              // Human's haystack. Water variants are a separate one-per-race
              // pool and key separately. Only the variants with an authored
              // entry light at all -- see daynight.js's addStructureLight,
              // which does not give this kind the synthetic fallback glow.
              const vn = influenceSprite.variantNumber;
              const lightKey = window.GameData.TERRAIN[tile.terrain].isWater
                ? `influence-water/${ownerCiv.raceId}`
                : `influence/${ownerCiv.raceId}/${vn == null ? 1 : vn}`;
              window.UI.daynight.addStructureLight(
                ownerCiv, { x, y }, propX, propY, ts, ts, ts,
                { kind: "influence", spriteKey: lightKey }
              );
            }
          }
        }

        // Construction placeholder -- see constructionSites above.
        const construction = constructionSites.get(`${x},${y}`);
        if (construction) overlays.drawConstructionSite(ctx, screenX, screenY, ts, construction);

        // Influence overlay: contested tiles are hatched here; owned ones get
        // their glow and border as one layer after this loop (mapstyle.js).
        if (showInfluence && tile.status === "contested" && tile.ownerCivId) {
          const civ = civs[tile.ownerCivId];
          overlays.drawHatch(ctx, screenX, screenY, ts, civ ? mapstyle.borderColorFor(civ.raceId) : "#888888");
        }

        // Grid line — toggleable via the Interface menu
        if (showGrid) {
          ctx.strokeStyle = "rgba(0,0,0,0.15)";
          ctx.lineWidth = 1;
          ctx.strokeRect(screenX, screenY, ts, ts);
        }

        if (tileScoreMemory) tileScores.push([screenX, screenY, tileScoreMemory[idx]?.cityScore]);
      }
    }

    // Whole-map style layers, over the finished ground and under everything
    // that stands on it -- see mapstyle.js. Fog goes on before the deferred
    // icons so a resource or peak beside unexplored land stays crisp.
    mapstyle.sync(gameState, visible, explored, showInfluence);
    mapstyle.drawLandLight(ctx, offsetX, offsetY, ts);
    const unitsToDraw = layoutUnits(civs, map, visible, humanCivId, offsetX, offsetY, ts, now);
    // Fights are only drawn where the player can see them. A player's own
    // units always count: a lone scout's death also takes its sight away.
    const fxShown = (x, y, unit) => visible.has(y * map.width + x)
      || (humanCivId != null && !!unit && unit.civId === humanCivId);
    castBuildingShadows(civs, map, visible, offsetX, offsetY, ts);
    shadows.finish(ctx, true);
    if (showInfluence) mapstyle.drawTerritory(ctx, offsetX, offsetY, ts);
    mapstyle.drawFog(ctx, offsetX, offsetY, ts);
    for (const [sx, sy, score] of tileScores) overlays.drawTileScoreOverlay(ctx, sx, sy, ts, score);

    // Flush deferred resource/ruin icon draws now that every tile's terrain
    // is painted (see deferredIcons comment above) -- still ahead of
    // cities/units below, preserving the normal stacking order.
    for (const draw of deferredIcons) draw();

    // Order overlay sits above terrain but BELOW cities/units, so it tints
    // the ground a unit could move onto without washing out whatever is
    // standing there. The path preview is drawn later, on top of everything.
    drawReachableOverlay(ctx, gameState, viewState, offsetX, offsetY, ts);
    drawPlacementOverlay(ctx, viewState, offsetX, offsetY, ts);

    // Jump-to-tile flash: a brief highlight on whichever tile a coordinate
    // link (sidebar mission text, a dialog's "Go to", ...) just centered the
    // view on -- same layer as the reachable/
    // placement overlays just above (over terrain, under cities/units), so
    // it's still visible under whatever's standing there without hiding it.
    if (viewState.tileFlash) {
      if (!drawTileFlash(ctx, viewState.tileFlash, offsetX, offsetY, ts, now)) viewState.tileFlash = null;
    }

    // Cities
    // Fed to villagers.js's tick/draw below -- the cities currently visible
    // on screen, so ambient figures never spawn (or keep animating)
    // somewhere the player can't actually see.
    const villagerCities = [];
    for (const civ of Object.values(civs)) {
      const race = window.GameData.getRace(civ.raceId);
      const citySymbol = race.citySymbol || "★";
      for (const city of civ.cities) {
        const idx = city.y * map.width + city.x;
        if (!visible.has(idx)) continue;
        villagerCities.push({ civ, city });
        const screenX = city.x * ts + offsetX;
        const screenY = city.y * ts + offsetY;
        const cx = screenX + ts / 2, cy = screenY + ts / 2;

        const pop = Math.floor(city.population);
        // Prefer separate per-tier images (assets/cities/${raceId}_city_{1..6}.png)
        // if this race has any; otherwise fall back to the older shared-sheet
        // "tier1"/"tier2"/... animation convention.
        const tieredSprite = window.UI.sprites.pickCityTier(civ.raceId, pop);
        const citySprite = tieredSprite || window.UI.sprites.pick(`city/${civ.raceId}`, city);
        if (citySprite) {
          if (tieredSprite) {
            // Draw height follows the image's own aspect ratio, anchored to
            // the BOTTOM of the city's tile -- a square image draws at
            // drawHeight = ts, while a portrait image (e.g. Elf's taller
            // tiers, see art style guide §12) bleeds upward into the tile
            // north of the city instead of being squashed into one tile. No
            // per-race format flag needed; the renderer just follows the art.
            const img = tieredSprite.image;
            const drawHeight = ts * (img.naturalHeight / img.naturalWidth);
            const drawY = screenY + ts - drawHeight;
            ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, screenX, drawY, ts, drawHeight);
            // Lamplight, from the rect we just drew into rather than from a
            // second copy of this bottom-anchor formula -- see daynight.js's
            // note on why light collection lives at the draw sites.
            window.UI.daynight.addCityLight(civ, city, screenX, drawY, ts, drawHeight, ts, pop);
          } else {
            // Sprite frame = population tier (frame 0 = pop 1, frame 1 = pop 2, etc.)
            const tierAnim = citySprite.manifest.animations[`tier${pop}`] || citySprite.manifest.animations.idle;
            const f = window.UI.sprites.currentFrame(citySprite.manifest, tierAnim ? `tier${pop}` : "idle", city);
            ctx.drawImage(citySprite.image, f.sx, f.sy, f.sw, f.sh, screenX, screenY, ts, ts);
          }
          // Always draw population number on top of sprite
          ctx.fillStyle = "#fff";
          ctx.font = `bold ${Math.max(6, ts * 0.25)}px monospace`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.strokeStyle = "#000";
          ctx.lineWidth = 2;
          ctx.strokeText(String(pop), cx, screenY + ts * 0.85);
          ctx.fillText(String(pop), cx, screenY + ts * 0.85);
        } else {
          // Fallback: colored circle with race symbol
          const radius = Math.min(ts * 0.45, ts * 0.3 + pop * ts / 56);
          ctx.fillStyle = race.color;
          ctx.beginPath();
          ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = city.isPort ? "#7fd4f7" : "#fff";
          ctx.lineWidth = city.isPort ? 2 : 1.5;
          ctx.stroke();
          ctx.fillStyle = "#fff";
          ctx.font = `bold ${Math.max(7, ts * 0.32)}px serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(citySymbol, cx, cy - ts * 0.07);
          ctx.font = `bold ${Math.max(6, ts * 0.25)}px monospace`;
          ctx.fillText(String(pop), cx, cy + ts * 0.18);
        }

        // Idle badge -- human-civ-only (no visibility into a foreign civ's
        // build queue, and no agency over it anyway; see cities.js's
        // isCityIdle, shared with the sidebar's per-city tag and the End
        // Turn nag).
        if (humanCivId && civ.id === humanCivId && window.GameEngine.cities.isCityIdle(civ, city, gameState)) {
          overlays.drawIdleCityBadge(ctx, screenX, screenY, ts);
        }
      }
    }

    // Influence radius of the SELECTED city: the square its influence can
    // reach, which is not the same thing as the land it owns (that's the
    // border mapstyle.js draws). Used to be drawn for every city at once,
    // which filled the map with boxes that looked like borders and weren't.
    if (showInfluence && selectedCity && visible.has(selectedCity.y * map.width + selectedCity.x)) {
      const owner = Object.values(civs).find((civ) => civ.cities.includes(selectedCity));
      if (owner) {
        const radius = selectedCity.influenceRadius;
        const size = (radius * 2 + 1) * ts;
        ctx.save();
        ctx.strokeStyle = mapstyle.borderColorFor(owner.raceId);
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 6]);
        ctx.strokeRect((selectedCity.x - radius) * ts + offsetX, (selectedCity.y - radius) * ts + offsetY, size, size);
        ctx.restore();
      }
    }

    // Deferred-pass queues, populated by the Structures loop below (burning
    // walls/buildings) as well as the Units loop -- floating text should
    // never be occluded by a unit sprite drawn later in the position-sorted
    // pass.
    const quipBubbleQueue = [];
    const floatingTextQueue = [];
    // Name label for whatever the player currently has selected, drawn at the
    // very end of the frame. Deferred for the same reason as the queues
    // above: the city/structure/unit passes run early and are painted over by
    // villagers, planned paths, the order preview and the overlay passes, so
    // drawing the label inline at each selection outline would let any of
    // those bury it. Resolved here in ONE place rather than pushed from the
    // three loops -- resolveSelection (input.js) guarantees at most one
    // selected* is set, and the city loop runs before these queues exist
    // anyway (same constraint the city floating-text pass below works
    // around).
    //
    // `text` is a unit/structure's TYPE (e.g. "Scout"), rendered in the
    // existing monospace HUD pill; `name` (2026-08-31, user-directed) is a
    // PROPER name -- a unit's own personal first name (combat.js's
    // initUnitHP stamps a full "First Epithet" onto unit.name; only the
    // first word is shown here, the same trim sidebar.js's own name display
    // does not need since it has more room) drawn in a distinct pill ABOVE
    // the type pill (see drawSelectionLabel), or a city's own proper name,
    // which has no separate "type" line to sit above -- a city IS its name,
    // so `text` stays null and only the name pill renders.
    //
    // The first-word trim only makes sense for that "First Epithet" shape
    // (e.g. "Aldric the Bold" -> "Aldric") -- a `nameSpecial: true` unit
    // (units.js) skips the person-name system entirely and gets a single
    // indivisible proper noun instead (unit-names.js's
    // UNIT_TYPE_PROPER_NAMES, several of which are multi-word: "The Fairy
    // Ring", "Old Spore", "The Ring-Keeper"), so trimming those the same
    // way left a Mushroom's label reading "The" or "Old" instead of its
    // whole name (2026-09-12, user-reported). Shown in full for those types
    // instead, same "has more room" reasoning sidebar.js's own untrimmed
    // display already leans on.
    let selectionLabel = null;
    if (selectedUnit) {
      const selectedBaseUnit = window.GameData.getUnit(selectedUnit.typeId);
      selectionLabel = {
        x: selectedUnit.x, y: selectedUnit.y,
        text: selectedBaseUnit.label,
        name: selectedUnit.name
          ? (selectedBaseUnit.nameSpecial ? selectedUnit.name : selectedUnit.name.split(" ")[0])
          : null,
      };
    } else if (selectedCity) {
      selectionLabel = { x: selectedCity.x, y: selectedCity.y, text: null, name: selectedCity.name };
    } else if (selectedStructure && selectedStructure.record) {
      // findStructureAt returns { civ, city, record, building } -- the label
      // is already resolved on it, no second getBuilding lookup needed.
      selectionLabel = {
        x: selectedStructure.record.x, y: selectedStructure.record.y,
        text: selectedStructure.building.label, name: null,
      };
    }
    if (selectionLabel && !visible.has(selectionLabel.y * map.width + selectionLabel.x)) selectionLabel = null;

    // Cities can raise floating text too ("Resource Production" -- see
    // cities.js's applyResourceProduction), matched by object identity
    // exactly like a unit or a structure record. Its own pass rather than a
    // push inside the city loop above, which runs before these queues exist.
    for (const civ of Object.values(civs)) {
      for (const city of civ.cities) {
        if (!visible.has(city.y * map.width + city.x)) continue;
        if (!overlays.hasActiveFloatingText(city)) continue;
        floatingTextQueue.push({ unit: city, screenX: city.x * ts + offsetX, screenY: city.y * ts + offsetY });
      }
    }

    // Structures (buildings placed on any tile adjacent to their city)
    for (const civ of Object.values(civs)) {
      const race = window.GameData.getRace(civ.raceId);
      for (const city of civ.cities) {
        for (const s of city.structures) {
          const idx = s.y * map.width + s.x;
          if (!visible.has(idx)) continue;
          const building = window.GameData.getBuilding(s.id);
          const screenX = s.x * ts + offsetX;
          const screenY = s.y * ts + offsetY;
          // Prefer real art (assets/buildings/{id}.png) if shipped; same
          // aspect-ratio/bottom-anchor formula as city tiers (see art style
          // guide §13) so a taller building (e.g. a watchtower) bleeds
          // upward instead of being squashed into one tile -- capped by the
          // art itself to stay shorter than any city tier, not by code here.
          // Walls additionally vary by orientation (see wallOrientation()
          // above) so a run of segments connects visually.
          // A wall's light data is keyed by race AND orientation, because
          // that's how its art varies -- a lamp authored on a vertical run
          // would sit wrong on a corner node. Resolved once here and shared
          // by both the sprite pick and the light below.
          const wallOrient = building.isWall ? wallOrientation(map, civ.id, s.x, s.y) : null;
          const lightOpts = building.isWall
            ? { kind: "wall", spriteKey: `wall/${civ.raceId}/${wallOrient}` }
            : { kind: "building" };
          const sprite = building.isWall
            ? window.UI.sprites.pickWallSegment(s.id, civ.raceId, wallOrient, s)
            : window.UI.sprites.pickBuilding(s.id, civ.raceId, s);
          if (sprite) {
            const img = sprite.image;
            const drawHeight = ts * (img.naturalHeight / img.naturalWidth);
            const drawY = screenY + ts - drawHeight;
            ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, screenX, drawY, ts, drawHeight);
            // Lamplight. Bridges are lit by their own pass below (their art
            // is rotated, so their lamps need the transform along with it).
            if (!building.isBridge) {
              window.UI.daynight.addStructureLight(civ, s, screenX, drawY, ts, drawHeight, ts, lightOpts);
            }
          } else {
            const pad = ts * 0.2;
            // Body: civ-colored rounded square
            ctx.fillStyle = overlays.hexToRgba(race.color, 0.85);
            ctx.fillRect(screenX + pad, screenY + pad, ts - pad * 2, ts - pad * 2);
            ctx.strokeStyle = "rgba(0,0,0,0.5)";
            ctx.lineWidth = 1;
            ctx.strokeRect(screenX + pad, screenY + pad, ts - pad * 2, ts - pad * 2);
            // Symbol
            ctx.fillStyle = "#fff";
            ctx.font = `bold ${Math.max(7, ts * 0.32)}px serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(building.symbol || "▪", screenX + ts / 2, screenY + ts / 2 - ts * 0.03);
            // The four Undead buildings (and an Undead wall segment, which
            // also has no shipped art) land here. They still get their glow
            // (witchlight green, from the race lamp colours) -- there's
            // just no sprite to hang individual windows on, which is
            // exactly the fallback daynight.js's specFor is built for.
            if (!building.isBridge) {
              window.UI.daynight.addStructureLight(civ, s, screenX + pad, screenY + pad, ts - pad * 2, ts - pad * 2, ts, lightOpts);
            }
          }
          // Burning (2026-08-19, user-requested): same flame-tongue effect
          // as burning units (see overlays.js's drawFlameEffect) -- s.burning
          // is a plain field, not a .conditions container (structures have
          // no such container of their own, see ai.js's applyBurning).
          if (s.burning) overlays.drawFlameEffect(ctx, s, screenX, screenY, ts, now);

          // Halfellow "Unlock the Gate" (2026-08-28): this specific wall
          // segment is currently crossable by enemy movement -- see ai.js's
          // performUnlockTheGate. Lazy expiry, same shape as
          // isCityWallDefenseSuppressed/isEnemyStructureBlockingTile use.
          if (building.isWall && s.wallCrossableUntilTurn != null && (gameState.turnNumber || 0) < s.wallCrossableUntilTurn) {
            overlays.drawWallCrossableBadge(ctx, screenX, screenY, ts);
          }

          // HP bar (only when damaged) -- always tile-relative, independent
          // of whether a sprite or the placeholder was drawn above.
          if (s.hp < s.maxHp) {
            const barPad = ts * 0.1;
            const bw = ts - barPad * 2, bh = Math.max(2, ts * 0.08);
            const bx = screenX + barPad, by = screenY + ts - barPad - bh;
            ctx.fillStyle = "rgba(0,0,0,0.6)";
            ctx.fillRect(bx, by, bw, bh);
            ctx.fillStyle = "#5fbf5f";
            ctx.fillRect(bx, by, bw * Math.max(0, s.hp) / s.maxHp, bh);
          }
          // Floating text anchored to a STRUCTURE record rather than a unit
          // (burning walls/buildings) -- matched by object identity against
          // activeFloatingTexts, same convention as the per-unit queue
          // below, just populated from this loop instead since a structure
          // record never appears in civ.units.
          if (overlays.hasActiveFloatingText(s)) {
            floatingTextQueue.push({ unit: s, screenX, screenY });
          }
        }
      }
    }

    // Bridges -- same draw shape as the Structures pass just above, but
    // reading civ.bridges instead of city.structures, since a bridge span
    // doesn't belong to any one city (see cities.js's placeBridgeSegment).
    // Kept as its own pass rather than folded into the loop above because
    // that one iterates city.structures per city; a bridge has no such city
    // to iterate from.
    for (const civ of Object.values(civs)) {
      const race = window.GameData.getRace(civ.raceId);
      for (const s of civ.bridges || []) {
        const idx = s.y * map.width + s.x;
        if (!visible.has(idx)) continue;
        const building = window.GameData.getBuilding(s.id);
        const screenX = s.x * ts + offsetX;
        const screenY = s.y * ts + offsetY;
        const orientation = bridgeOrientation(map, civ.id, s.x, s.y);
        const sprite = window.UI.sprites.pickWallSegment(s.id, civ.raceId, bridgeSpriteKey(orientation), s);
        if (sprite) {
          const img = sprite.image;
          const drawHeight = ts * (img.naturalHeight / img.naturalWidth);
          const drawY = screenY + ts - drawHeight;
          if (orientation.startsWith("diagonal")) {
            // Diagonal tiles only ever touch a diagonally-adjacent tile at
            // a single grid CORNER POINT, never a full edge the way
            // horizontal/vertical neighbors do -- so no matter how
            // precisely the art's own band reaches its corners, two
            // separately-generated tiles can only ever kiss at one pixel,
            // which reads as disconnected (confirmed across several art
            // iterations trying to fix this purely by redesigning the
            // asset -- see this feature's doc history). Fix used here
            // instead (2026-08-19, user-directed): draw the sprite SCALED
            // UP from the tile's own center, well past the tile's own
            // ts×ts bounds -- same "content can extend past a structure's
            // own footprint" allowance a tall building already gets (art
            // style guide §13's north-tile-overlap note), just applied
            // uniformly in every direction instead of only upward. Two
            // diagonally-adjacent bridge tiles each bleed into the
            // other's space this way, so their oversized corners overlap
            // and connect by simple coverage rather than needing
            // pixel-perfect corner geometry from either one. Only
            // diagonal segments need this -- horizontal/vertical already
            // connect exactly at the shared edge with no scaling.
            //
            // A uniform bleed scale couples reach and thickness together
            // (more overlap always meant a fatter band too, user-flagged
            // 2026-08-19 as still not quite connecting AND already a bit
            // thick). Scaling ANISOTROPICALLY along the band's own 45°
            // axis decouples them: stretch length (more overlap into the
            // neighbor tile, for guaranteed connection) independently
            // from width (kept near 1:1 since the asset's native ~60px
            // band is already close to vertical's ~64px). Done via the
            // standard rotate/scale/rotate-back composition -- rotate the
            // band's own axis onto local x, apply the two independent
            // scale factors, rotate back -- rather than needing a
            // pre-rotated asset.
            // 1.32x left a real (if narrow, ~1.5px) gap in practice --
            // the band's tapered TIP reaches less far into the neighbor
            // tile than its wider mid-span cross-section, so measuring
            // edge coverage alone overstated the actual overlap. Pushed
            // further to 1.75x (2026-08-19) for real margin closing the
            // gap against the octagonal node specifically (a same-civ
            // diagonal run alone already read as fully seamless well
            // before this point); width correspondingly trimmed to 0.85x
            // so the extra length reach doesn't also read as a thicker
            // band.
            const DIAGONAL_LENGTH_SCALE = 1.75; // along the band's own diagonal axis
            const DIAGONAL_WIDTH_SCALE = 0.85; // perpendicular to it
            ctx.save();
            ctx.translate(screenX + ts / 2, drawY + drawHeight / 2);
            if (orientation === "diagonal_nesw") ctx.scale(-1, 1); // mirror for the NE-SW direction, see bridgeOrientation's doc comment
            ctx.rotate(Math.PI / 4);
            ctx.scale(DIAGONAL_LENGTH_SCALE, DIAGONAL_WIDTH_SCALE);
            ctx.rotate(-Math.PI / 4);
            ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, -ts / 2, -drawHeight / 2, ts, drawHeight);
            addBridgeLight(civ, s, screenX, screenY, ts, drawHeight, orientation, ctx.getTransform());
            ctx.restore();
          } else if (orientation === "horizontal") {
            // Rotate the single authored vertical (north-south) asset 90°
            // to get the east-west band -- see bridgeSpriteKey's doc
            // comment. Bridges are always square (1:1), so a 90° rotation
            // about the tile's own center maps it back onto itself exactly,
            // no distortion.
            ctx.save();
            ctx.translate(screenX + ts / 2, drawY + drawHeight / 2);
            ctx.rotate(Math.PI / 2);
            ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, -ts / 2, -drawHeight / 2, ts, drawHeight);
            addBridgeLight(civ, s, screenX, screenY, ts, drawHeight, orientation, ctx.getTransform());
            ctx.restore();
          } else {
            ctx.drawImage(img, 0, 0, img.naturalWidth, img.naturalHeight, screenX, drawY, ts, drawHeight);
            // Drawn straight, so no transform to carry -- the lamps can sit
            // in plain screen space like a building's do.
            addBridgeLight(civ, s, screenX, screenY, ts, drawHeight, orientation, null, drawY);
          }
        } else {
          const pad = ts * 0.15;
          ctx.fillStyle = overlays.hexToRgba(race.color, 0.85);
          ctx.fillRect(screenX + pad, screenY + ts * 0.35, ts - pad * 2, ts * 0.3);
          ctx.strokeStyle = "rgba(0,0,0,0.5)";
          ctx.lineWidth = 1;
          ctx.strokeRect(screenX + pad, screenY + ts * 0.35, ts - pad * 2, ts * 0.3);
          ctx.fillStyle = "#fff";
          ctx.font = `bold ${Math.max(7, ts * 0.32)}px serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(building.symbol || "▪", screenX + ts / 2, screenY + ts / 2 - ts * 0.03);
        }
        if (s.hp < s.maxHp) {
          const barPad = ts * 0.1;
          const bw = ts - barPad * 2, bh = Math.max(2, ts * 0.08);
          const bx = screenX + barPad, by = screenY + ts - barPad - bh;
          ctx.fillStyle = "rgba(0,0,0,0.6)";
          ctx.fillRect(bx, by, bw, bh);
          ctx.fillStyle = "#5fbf5f";
          ctx.fillRect(bx, by, bw * Math.max(0, s.hp) / s.maxHp, bh);
        }
        if (overlays.hasActiveFloatingText(s)) {
          floatingTextQueue.push({ unit: s, screenX, screenY });
        }
      }
    }

    // Aura radius overlay (Human "Crusade" Paladin / Dwarf "Heavy Metal"/
    // "Power Metal" Troubadour) -- see auraInfoForUnit. Drawn under the unit
    // sprites (before the Units pass below) so units/terrain stay legible on
    // top of the tint. Per-tile fill plus a single perimeter outline, same
    // convention as the city influence-radius border above.
    for (const civ of Object.values(civs)) {
      for (const unit of civ.units) {
        const aura = overlays.auraInfoForUnit(unit, civ);
        if (!aura) continue;
        const idx = unit.y * map.width + unit.x;
        if (!visible.has(idx)) continue;
        const { radius, color } = aura;
        for (let dy = -radius; dy <= radius; dy++) {
          for (let dx = -radius; dx <= radius; dx++) {
            const tx = unit.x + dx, ty = unit.y + dy;
            if (tx < 0 || tx >= map.width || ty < 0 || ty >= map.height) continue;
            if (!visible.has(ty * map.width + tx)) continue;
            ctx.fillStyle = overlays.hexToRgba(color, 0.16);
            ctx.fillRect(tx * ts + offsetX, ty * ts + offsetY, ts, ts);
          }
        }
        ctx.save();
        ctx.strokeStyle = overlays.hexToRgba(color, 0.85);
        ctx.lineWidth = 1.5;
        ctx.strokeRect(
          (unit.x - radius) * ts + offsetX, (unit.y - radius) * ts + offsetY,
          (radius * 2 + 1) * ts, (radius * 2 + 1) * ts,
        );
        ctx.restore();
      }
    }

    // What lies on the ground under the units goes down first: their coloured
    // discs, then their shadows on top of those, so a shadow starts at the feet.
    const dying = overlays.getActiveDeathEffects().filter((e) => fxShown(e.x, e.y, e.unit)).map((e) => {
      const pos = getVisualPos(e.unit), pic = window.UI.unitanim.pose(e.unit);
      return { e, pic, x: (pos.x + 0.5 + (pic ? pic.dx : 0)) * ts + offsetX, y: (pos.y + 0.5 + (pic ? pic.dy : 0)) * ts + offsetY };
    });
    // A body on the ground lies under whoever is still standing.
    const fallen = ({ e }) => e.own && now - e.start > e.own.down;
    for (const { unit, race, scale, alpha, screenX, screenY } of unitsToDraw) {
      ctx.globalAlpha = alpha;
      drawUnitShadow(ctx, screenX, screenY, ts, race.color, scale, window.GameEngine.items.hasUniqueItem(unit));
    }
    ctx.globalAlpha = 1;
    for (const { e, x, y } of dying) window.UI.battlefx.drawDeathDisc(ctx, e, x, y, ts, now);
    castUnitShadows(unitsToDraw, dying, ts, now);
    shadows.finish(ctx);
    for (const d of dying) if (fallen(d)) overlays.drawDeathEffectAt(ctx, d.e, d.x, d.y, ts, now);

    // Units, in the order and at the places layoutUnits settled on.
    for (const { civ, unit, race, baseUnit, unitSprite, frame: f, pic, scale, alpha: spriteAlpha, screenX, screenY, boxX, boxY, boxSize } of unitsToDraw) {
      const initial = (baseUnit.label || "?").charAt(0).toUpperCase();

      overlays.drawLevelUpGlowBehind(ctx, unit, boxX, boxY, boxSize, now);
      overlays.drawItemAuraGlowBehind(ctx, unit, boxX, boxY, boxSize, now);
      ctx.save();
      ctx.globalAlpha = spriteAlpha;
      // Which frame of the idle cycle the sprite actually drew, captured here
      // and handed to addUnitLight below so a torch/staff lamp lands on the
      // flame in THIS frame. Null when the unit fell back to the symbol
      // renderer.
      let unitFrameIndex = null;
      if (unitSprite) {
        unitFrameIndex = unitSprite.manifest.layout === "vertical"
          ? Math.round(f.sy / f.sh)
          : Math.round(f.sx / f.sw);
        if (pic) window.UI.unitanim.paint(ctx, pic, boxX, boxY, boxSize);
        else ctx.drawImage(unitSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, boxSize, boxSize);
      } else {
        // Fallback: a letter on the race-colored disc, outlined for contrast
        // now that there's no solid tile behind it to guarantee that.
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${Math.max(7, ts * 0.32 * scale)}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.strokeStyle = "rgba(0,0,0,0.6)";
        ctx.lineWidth = Math.max(1, ts * 0.05 * scale);
        ctx.strokeText(initial, boxX + boxSize / 2, boxY + boxSize / 2);
        ctx.fillText(initial, boxX + boxSize / 2, boxY + boxSize / 2);
      }
      ctx.restore();
      overlays.drawConditionVisualEffects(ctx, unit, unitSprite, boxX, boxY, boxSize, now, pic);
      // Shield of Xorthalos (items flags.flames): the bearer wears the flames too -- cosmetic,
      // no Burning condition and no damage.
      if (unit.conditions?.burning || window.GameEngine.items.itemFlag(unit, "flames")) overlays.drawFlameEffect(ctx, unit, boxX, boxY, boxSize, now);
      overlays.drawAmbientUnitEffects(ctx, unit, boxX, boxY, boxSize, now);
      overlays.drawItemAuraEffects(ctx, unit, boxX, boxY, boxSize, now);
      // Torch-, staff- and fire-bearers light their own patch of night.
      // Anchored to the sprite BOX rather than the tile so the light walks
      // with the unit's interpolated position mid-move.
      //
      // The sprite key carries whichever art actually resolved -- the shared
      // "unit/wizard" or a race-qualified "unit/scout/human" -- plus the
      // variant number, since the three Militia sheets are three different
      // group scenes with the torch in three different places. Together with
      // the frame index that's enough for daynight.js to find the authored
      // lamp point for exactly the image on screen.
      window.UI.daynight.addUnitLight(unit, boxX, boxY, boxSize, ts, unitSprite && {
        spriteKey: `${unitSprite.key}/${unitSprite.variantNumber == null ? 1 : unitSprite.variantNumber}`,
        frameIndex: unitFrameIndex,
        lamp: pic && window.UI.unitanim.lampOf(pic),
      });
      drawHpBar(ctx, unit, boxX, boxY, boxSize, now);
      overlays.drawConditionBadges(ctx, unit, boxX, boxY, boxSize, ts);
      overlays.drawChannelStashLabel(ctx, unit, screenX, screenY, ts);
      overlays.drawLevelUpSparkles(ctx, unit, boxX, boxY, boxSize, now);

      if (overlays.hasActiveQuip(unit)) {
        quipBubbleQueue.push({ unit, screenX, screenY });
      }
      if (overlays.hasActiveFloatingText(unit)) {
        floatingTextQueue.push({ unit, screenX, screenY });
      }
    }

    drawTrowGhosts(ctx, gameState, visible, offsetX, offsetY, ts, now);
    // Dying units, still part of the world: under the night, over the living.
    for (const d of dying) {
      if (fallen(d)) continue;
      overlays.drawDeathEffectAt(ctx, d.e, d.x, d.y, ts, now);
      if (d.pic && now < d.e.start) {
        const size = ts * 0.78 * d.e.scale;
        drawHpBar(ctx, d.e.unit, d.x - size / 2, d.y + ts * 0.39 - size, size, now);
      }
    }
    drawTrowSight(ctx, gameState, visible, humanCivId, offsetX, offsetY, ts);

    // Ambient villager figures -- drawn after Cities/Structures/Units so
    // they're never hidden behind a building or wall they're walking past.
    // See villagers.js's own doc comment.
    // Spawn rate falls off through twilight and reaches zero at night, so
    // the streets visibly drain as it gets dark instead of snapping empty --
    // figures already out finish their route and fade on their own.
    window.UI.villagers.tick(villagerCities, map, window.UI.daynight.villagerActivity());
    window.UI.villagers.draw(ctx, offsetX, offsetY, ts, villagerCities);

    // NIGHTFALL. Everything above this line is the world and gets darkened;
    // everything below it is player-facing feedback (routes, reticles,
    // combat effects, floating text, the selection marker) and stays at full
    // brightness. Dimming feedback would cost information the player needs
    // regardless of the hour -- the same line motion.js draws when it
    // declines to gate combat effects on reduced motion.
    window.UI.daynight.drawWorldLighting(
      ctx, canvas, gameState, viewState, offsetX, offsetY, ts, visible, now);

    // Where the player's self-directing units are headed -- above units,
    // below the hover preview, same reasoning as the path preview: a route
    // is only useful if it reads THROUGH whatever it passes over.
    drawPlannedPaths(ctx, gameState, viewState, offsetX, offsetY, ts, now);

    // "Next Unit" flash: drawn above cities/units so it reads clearly
    // regardless of what's standing on the tile.
    drawFlashTile(ctx, viewState, offsetX, offsetY, ts, now);

    // Enemy-in-range reticles: a persistent small target over every enemy
    // unit the CURRENTLY SELECTED unit could actually attack right now, so
    // the player doesn't have to hover each enemy one at a time to find out
    // which ones are in range. Drawn before
    // the hover-driven order preview just below, so that preview's own
    // fuller attack reticle still reads clearly on top for whichever tile
    // is actually being considered.
    drawEnemyTargets(ctx, gameState, viewState, offsetX, offsetY, ts);

    // Path preview last-but-one: it must read clearly over units and terrain
    // alike, since the whole point is showing a route THROUGH them.
    drawOrderPreview(ctx, gameState, viewState, offsetX, offsetY, ts);

    overlays.drawAreaEffects(ctx, offsetX, offsetY, ts, now, fxShown);
    overlays.drawCombatSlashes(ctx, offsetX, offsetY, ts, now, fxShown, getVisualPos);
    for (const { unit, screenX, screenY } of quipBubbleQueue) {
      overlays.drawQuipBubble(ctx, unit, screenX, screenY, ts, now);
    }
    // Drawn last (on top of quip bubbles too) -- floating text is the most
    // immediate, momentary feedback and shouldn't be occluded by anything.
    for (const { unit, screenX, screenY } of floatingTextQueue) {
      overlays.drawFloatingTexts(ctx, unit, screenX, screenY, ts, now);
    }
    // The selected TILE itself, always -- see drawSelectedTileMarker.
    drawSelectedTileMarker(ctx, viewState, offsetX, offsetY, ts);
    if (selectionLabel) {
      const tileTop = selectionLabel.y * ts + offsetY;
      drawSelectionLabel(ctx, selectionLabel.text, selectionLabel.name,
        selectionLabel.x * ts + offsetX + ts / 2, tileTop, tileTop + ts);
    }
  }

  /**
   * Dashed outline on the tile the player currently has selected
   * (2026-08-26, user-reported: "sometimes I can see it is selected in the
   * side bar but not on the map").
   *
   * Every other selection cue in this file is drawn from INSIDE the loop
   * that draws the selected thing -- the yellow box around a selected unit
   * comes from the unit pass, the one around a city from the city pass. So
   * any selection whose subject isn't drawn this frame silently loses its
   * cue while the sidebar happily keeps showing it. That happens for real,
   * in several ordinary ways: a passenger aboard a carrier (skipped by the
   * unit pass entirely, `unit.carriedBy`), anything on a tile that isn't
   * currently visible (all three passes skip fogged tiles, but input.js's
   * buildTileTabs doesn't), a selected STRUCTURE (which had no outline
   * anywhere at all until this change -- see the structure pass), and in 3D
   * any billboard whose texture hasn't finished loading.
   *
   * Rather than chase each of those, this draws off viewState.selection --
   * the one piece of state that is true whenever the sidebar shows
   * anything at all -- so the map can never disagree with the sidebar about
   * WHERE the selection is, whatever is or isn't standing there. Dashed and
   * inset so it reads as secondary to the solid box on the specific subject
   * rather than competing with it, and deliberately NOT fog-gated: it marks
   * where the player clicked, which is worth showing even on a tile they
   * can't currently see into.
   */
  function drawSelectedTileMarker(ctx, viewState, offsetX, offsetY, ts) {
    const sel = viewState.selection;
    if (!sel) return;
    ctx.save();
    ctx.strokeStyle = "rgba(255, 235, 59, 0.75)";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(sel.x * ts + offsetX + 1, sel.y * ts + offsetY + 1, ts - 2, ts - 2);
    ctx.restore();
  }

  /** Persistent name label above the selected unit/city/structure. Wraps
   *  drawPreviewLabel with the two things that helper's transient
   *  order-preview callers handle externally and a permanent label can't do
   *  without: its own save/restore (drawPreviewLabel sets font/align/baseline
   *  and never restores them), and clamping so a selection on the top map row
   *  draws its pill just below the tile instead of off-screen. */
  /** `name` (2026-08-31, user-directed) is a PROPER name -- a unit's own
   *  first name, or a city's own name -- drawn in drawNameLabel's distinct
   *  italic serif pill, stacked with `text`'s existing monospace type pill
   *  when both are given (a unit), or alone in `text`'s usual slot when
   *  `text` is null (a city, which has no separate "type" line -- see this
   *  function's own caller for why). `text`, when present, is always the
   *  pill CLOSER to the tile; `name` sits one pill-height further out. */
  function drawSelectionLabel(ctx, text, name, cx, tileTopY, tileBottomY) {
    const PILL_H = 14;
    const NAME_PILL_H = 17;
    const stackH = (text ? PILL_H : 0) + (name ? NAME_PILL_H : 0);
    ctx.save();
    // Below the tile normally (2026-09-01, user-reported: sitting above the
    // unit made it occlude floating text -- resource/XP gain popups, which
    // drift UPWARD from this same tile, see overlays.js's
    // drawFloatingTexts -- so a permanent label up there was fighting a
    // transient one for the exact same space). Flipped back above the
    // tile's own top edge only when there isn't room below (a selection on
    // the map's bottom row), so the label never leaves the canvas.
    if (cssH(ctx.canvas) - tileBottomY >= stackH) {
      let bottomY = tileBottomY + (text ? PILL_H : NAME_PILL_H);
      if (text) drawPreviewLabel(ctx, text, cx, bottomY, "#ffeb3b"); // matches the selection outline
      if (name) drawNameLabel(ctx, name, cx, text ? bottomY + NAME_PILL_H : bottomY, "#ffe9a8");
    } else {
      const bottomY = tileTopY - 2 >= PILL_H ? tileTopY - 2 : tileTopY + PILL_H + 2;
      if (text) drawPreviewLabel(ctx, text, cx, bottomY, "#ffeb3b");
      if (name) drawNameLabel(ctx, name, cx, text ? bottomY - PILL_H : bottomY, "#ffe9a8");
    }
    ctx.restore();
  }

  /** Personal/proper-name pill -- same shape as drawPreviewLabel (measure,
   *  dark backing rect, centered text) but in a visually distinct italic
   *  serif face at a slightly larger size, so a name reads as flavor text
   *  rather than another system-HUD label. Used for a unit's own first name
   *  (stacked above its type pill) and a city's own name (see
   *  drawSelectionLabel). */
  function drawNameLabel(ctx, text, cx, bottomY, color) {
    ctx.font = "italic bold 13px serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    const PILL_H = 17;
    const w = ctx.measureText(text).width + 10;
    ctx.fillStyle = "rgba(0,0,0,0.75)";
    ctx.fillRect(cx - w / 2, bottomY - PILL_H, w, PILL_H);
    ctx.fillStyle = color;
    ctx.fillText(text, cx, bottomY - 3);
  }

  // --- Player order overlays ----------------------------------------------
  // Only ever drawn for a unit the HUMAN player can actually command -- an AI
  // civ's units and a spectator game get none of this, since there's no order
  // to give. See js/engine/orders.js for the rules these visualize; this file
  // only paints what that module reports, so the overlay can never promise a
  // move the engine would then refuse.

  /** Tints every tile the selected unit could end its move on, brighter for
   *  cheaper tiles so the movement gradient is legible at a glance. */
  function drawReachableOverlay(ctx, gameState, viewState, offsetX, offsetY, ts) {
    const orders = window.GameEngine.orders;
    const unit = viewState.selectedUnit;
    if (!orders || !orders.canCommand(unit, gameState, viewState.humanCivId)) return;
    const reach = orders.reachableTiles(unit, gameState);
    if (!reach.size) return;

    const budget = unit.movesRemaining != null ? unit.movesRemaining : 1;
    for (const { x, y, cost } of reach.values()) {
      const screenX = x * ts + offsetX;
      const screenY = y * ts + offsetY;
      if (screenX < -ts || screenX > cssW(ctx.canvas) || screenY < -ts || screenY > cssH(ctx.canvas)) continue;
      // Cheap tiles read as "comfortably in reach", expensive ones as "this
      // uses your whole turn" -- same information the cost number carries,
      // but available without hovering every tile.
      const spentFrac = budget > 0 ? Math.min(1, cost / budget) : 1;
      ctx.fillStyle = `rgba(120, 190, 255, ${0.28 - 0.14 * spentFrac})`;
      ctx.fillRect(screenX, screenY, ts, ts);
    }

    // Outline the reachable region's edge so its extent is unmistakable even
    // where the fill is faintest: a tile is on the border if a neighbour is
    // outside the set.
    ctx.strokeStyle = "rgba(150, 205, 255, 0.75)";
    ctx.lineWidth = 1.5;
    for (const { x, y } of reach.values()) {
      const screenX = x * ts + offsetX;
      const screenY = y * ts + offsetY;
      if (screenX < -ts || screenX > cssW(ctx.canvas) || screenY < -ts || screenY > cssH(ctx.canvas)) continue;
      ctx.beginPath();
      if (!reach.has(`${x},${y - 1}`)) { ctx.moveTo(screenX, screenY); ctx.lineTo(screenX + ts, screenY); }
      if (!reach.has(`${x},${y + 1}`)) { ctx.moveTo(screenX, screenY + ts); ctx.lineTo(screenX + ts, screenY + ts); }
      if (!reach.has(`${x - 1},${y}`)) { ctx.moveTo(screenX, screenY); ctx.lineTo(screenX, screenY + ts); }
      if (!reach.has(`${x + 1},${y}`)) { ctx.moveTo(screenX + ts, screenY); ctx.lineTo(screenX + ts, screenY + ts); }
      ctx.stroke();
    }
  }

  /**
   * Structure-placement mode: highlights every tile the queued building could
   * legally stand on, so the player picks a real slot rather than guessing.
   * Active only while viewState.placement is set (see main.js's
   * handleOpenBuildPicker flow); the slot list comes from
   * cities.js's validStructureSlots, the same rules placeStructure enforces.
   *
   * Unit-summon placements (Orc Wisp, Halfellow Frost/Fire Trap -- see
   * main.js's startWispSummonPlacement/startTrapPlacement) additionally set
   * placement.previewUnitId/previewRaceId: every valid slot still gets the
   * plain gold wash below so the candidate set reads at a glance, but the
   * tile currently under the cursor (the one that would actually be picked)
   * additionally gets a real, half-transparent render of the unit that would
   * appear there (drawPlacementPreviewUnit).
   */
  function drawPlacementOverlay(ctx, viewState, offsetX, offsetY, ts) {
    const placement = viewState.placement;
    if (!placement || !placement.slots || !placement.slots.length) return;
    const hover = viewState.hoverTile;

    const pulse = 0.5 + 0.25 * Math.sin(performance.now() / 300);
    for (const slot of placement.slots) {
      const screenX = slot.x * ts + offsetX;
      const screenY = slot.y * ts + offsetY;
      if (screenX < -ts || screenX > cssW(ctx.canvas) || screenY < -ts || screenY > cssH(ctx.canvas)) continue;
      const isHovered = hover && hover.x === slot.x && hover.y === slot.y;
      if (placement.targeting) {
        drawTargetReticle(ctx, screenX, screenY, ts, isHovered, pulse);
        continue;
      }
      // Multi-turn destinations (2026-08-27, user-directed: differentiate
      // one-turn-reachable tiles from ones that will take longer -- see
      // main.js's startMoveToPlacement) get a dimmer, cooler wash instead
      // of the usual gold. Only when a slot actually carries oneTurn info:
      // every OTHER placement flow (Follow, Teleport, Set Trap, ...) never
      // sets it, so slot.oneTurn stays undefined there and this always
      // falls through to the original gold treatment, unchanged.
      const multiTurn = slot.oneTurn === false;
      if (multiTurn) {
        ctx.fillStyle = isHovered ? "rgba(150, 165, 190, 0.30)" : `rgba(150, 165, 190, ${0.14 * pulse + 0.07})`;
        ctx.strokeStyle = isHovered ? "#96a5be" : "rgba(150, 165, 190, 0.55)";
      } else {
        ctx.fillStyle = isHovered ? "rgba(255, 215, 90, 0.35)" : `rgba(255, 215, 90, ${0.22 * pulse + 0.12})`;
        ctx.strokeStyle = isHovered ? "#ffd75a" : "rgba(255, 215, 90, 0.8)";
      }
      ctx.fillRect(screenX, screenY, ts, ts);
      ctx.lineWidth = isHovered ? 3 : 1.5;
      ctx.strokeRect(screenX + 1, screenY + 1, ts - 2, ts - 2);
      if (isHovered && placement.previewUnitId) {
        drawPlacementPreviewUnit(ctx, placement.previewUnitId, placement.previewRaceId, screenX, screenY, ts);
      }
    }

    // AoE blast preview (Fireball/Bombardment -- see main.js's
    // startFireballPlacement/startBombardmentPlacement): while hovering a
    // legal target tile, also wash every OTHER tile the blast would
    // actually hit (placement.aoeOffsets, relative to the hovered tile),
    // not just the single anchor tile the gold highlight above already
    // shows -- a distinct orange "blast" tint so it doesn't read as just
    // more legal-target tiles. Skipped entirely for a placement with no
    // aoeOffsets (every other placement flow -- structures, summons,
    // teleport, traps -- is unaffected).
    if (placement.aoeOffsets && hover && placement.slots.some((s) => s.x === hover.x && s.y === hover.y)) {
      // Fireball/Bombardment/Dragonfire's offsets all depend on which side
      // of the caster the hovered tile is on (see combat.js's
      // bombardBlastOffsets, 2026-09-23: Fireball's blast now matches
      // Bombardment's shape) -- so aoeOffsets is a function of the hovered
      // tile for those. A placement with a genuinely fixed blast (e.g.
      // Barrel Bomb's single tile) can still pass a plain array instead.
      const offsets = typeof placement.aoeOffsets === "function"
        ? placement.aoeOffsets(hover) : placement.aoeOffsets;
      for (const off of offsets) {
        const x = hover.x + off.dx, y = hover.y + off.dy;
        const screenX = x * ts + offsetX;
        const screenY = y * ts + offsetY;
        if (screenX < -ts || screenX > cssW(ctx.canvas) || screenY < -ts || screenY > cssH(ctx.canvas)) continue;
        ctx.fillStyle = "rgba(255, 90, 40, 0.32)";
        ctx.fillRect(screenX, screenY, ts, ts);
        ctx.strokeStyle = "rgba(255, 130, 60, 0.9)";
        ctx.lineWidth = 2;
        ctx.strokeRect(screenX + 1, screenY + 1, ts - 2, ts - 2);
      }
    }
  }

  /** Target-selection mode's per-candidate marker (see main.js's
   *  startTargetSelection): a cyan corner-bracket reticle around the unit
   *  rather than the gold full-tile wash a build slot gets -- the player is
   *  picking an existing unit here, not empty ground, and a solid wash would
   *  sit on top of the very sprite they're trying to identify. Deliberately
   *  leaves the tile centre clear for the same reason; only the hovered
   *  candidate gets a faint fill, as confirmation of what a click would hit. */
  function drawTargetReticle(ctx, screenX, screenY, ts, isHovered, pulse) {
    const inset = ts * 0.07;
    const arm = ts * 0.26;
    const x0 = screenX + inset, y0 = screenY + inset;
    const x1 = screenX + ts - inset, y1 = screenY + ts - inset;
    ctx.save();
    if (isHovered) {
      ctx.fillStyle = "rgba(90, 230, 230, 0.20)";
      ctx.fillRect(screenX, screenY, ts, ts);
    }
    ctx.strokeStyle = isHovered ? "#7bf5f5" : `rgba(90, 220, 220, ${0.55 * pulse + 0.35})`;
    ctx.lineWidth = Math.max(1.5, ts * (isHovered ? 0.055 : 0.04));
    ctx.lineCap = "round";
    ctx.beginPath();
    // Four corner brackets.
    ctx.moveTo(x0, y0 + arm); ctx.lineTo(x0, y0); ctx.lineTo(x0 + arm, y0);
    ctx.moveTo(x1 - arm, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + arm);
    ctx.moveTo(x0, y1 - arm); ctx.lineTo(x0, y1); ctx.lineTo(x0 + arm, y1);
    ctx.moveTo(x1 - arm, y1); ctx.lineTo(x1, y1); ctx.lineTo(x1, y1 - arm);
    ctx.stroke();
    ctx.restore();
  }

  /** Half-transparent preview of the unit a summon placement would actually
   *  create, drawn on the hovered tile (see drawPlacementOverlay above).
   *  Reuses the exact same sprite lookup the real Units draw pass uses
   *  (pickUnit + currentFrame) rather than any bespoke placeholder art --
   *  seed is null since every summon-placeable unit (Wisp, the two traps)
   *  ships exactly one art variant and a single-frame idle animation, so
   *  there's nothing for a stable per-instance seed to disambiguate here. */
  function drawPlacementPreviewUnit(ctx, unitId, raceId, screenX, screenY, ts) {
    const unitSprite = window.UI.sprites.pickUnit(unitId, raceId, null);
    if (!unitSprite) return;
    const f = window.UI.sprites.currentFrame(unitSprite.manifest, "idle", null);
    const pad = ts * 0.11;
    const boxSize = ts - pad * 2;
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.drawImage(unitSprite.image, f.sx, f.sy, f.sw, f.sh, screenX + pad, screenY + pad, boxSize, boxSize);
    ctx.restore();
  }

  const FLASH_TILE_MS = 900;

  /** "Next Unit" flash: a brief, brightening-then-fading ring drawn on
   *  whichever tile main.js's handleNextUnit just jumped to, so a click that
   *  recenters the map onto a unit the player wasn't already looking at
   *  actually draws the eye there instead of landing silently.
   *  viewState.flashTile = { x, y, startTime } is set once per jump and
   *  self-clears here once FLASH_TILE_MS has elapsed -- no separate timer in
   *  main.js needed, same "just stop drawing it" approach
   *  drawPlacementOverlay's own pulse uses for its animation. */
  function drawFlashTile(ctx, viewState, offsetX, offsetY, ts, now) {
    const flash = viewState.flashTile;
    if (!flash) return;
    const elapsed = now - flash.startTime;
    if (elapsed >= FLASH_TILE_MS) { viewState.flashTile = null; return; }

    const t = elapsed / FLASH_TILE_MS; // 0 (just jumped) -> 1 (about to clear)
    const screenX = flash.x * ts + offsetX;
    const screenY = flash.y * ts + offsetY;
    // Two quick pulses rather than one slow fade -- more eye-catching for
    // something meant to be noticed in under a second.
    const pulse = 0.5 + 0.5 * Math.sin(t * Math.PI * 4);
    const alpha = (1 - t) * pulse;

    ctx.save();
    ctx.strokeStyle = `rgba(255, 235, 90, ${0.35 + 0.65 * alpha})`;
    ctx.lineWidth = 3 + 3 * alpha;
    ctx.strokeRect(screenX + 2, screenY + 2, ts - 4, ts - 4);
    ctx.restore();
  }

  // Route colors by what's driving the unit -- a player-issued goto reuses
  // the move preview's own blue (same thing, just already committed), a
  // build-road order the roads' earthy tone, and an automated unit a distinct
  // green so "I told it to go there" never reads the same as "it decided to
  // go there on its own".
  const PLANNED_PATH_COLORS = { goto: "#7fd4f7", buildRoad: "#e0b26a", auto: "#9ad97f" };
  const PATH_DASH_MS_PER_CYCLE = 700; // one dash+gap of travel; lower = faster crawl

  /**
   * Every self-directing unit's route, drawn on the map: a dashed line
   * crawling from the unit along the exact path it will take, with an X on
   * the tile it's headed for. Covers units mid
   * multi-turn goto order and units running on Automate Actions -- see
   * orders.js's plannedPath, which decides what (if anything) each unit is
   * aiming at and does the pathfinding.
   *
   * Drawn for ALL of the player's own such units at once, not just the
   * selected one, so a dozen automated units read as a set of plans at a
   * glance -- the unselected ones at reduced alpha so the selected unit's own
   * route still stands out from the crowd. Never drawn for another civ's
   * units: their intentions aren't the player's to see.
   */
  function drawPlannedPaths(ctx, gameState, viewState, offsetX, offsetY, ts, now) {
    const orders = window.GameEngine.orders;
    const civ = viewState.humanCivId ? gameState.civs[viewState.humanCivId] : null;
    if (!orders || !orders.plannedPath || !civ) return;

    // Marching dashes: the offset runs negative so the pattern travels
    // FORWARD along the stroke, i.e. toward the destination.
    const dashCycle = 14;
    const dashOffset = -((now % PATH_DASH_MS_PER_CYCLE) / PATH_DASH_MS_PER_CYCLE) * dashCycle;

    for (const unit of civ.units) {
      // Only the selected unit's route is drawn -- showing every unit's
      // planned path at once clutters a busy map with lines for units the
      // player isn't even looking at right now.
      if (unit !== viewState.selectedUnit) continue;
      const plan = orders.plannedPath(unit, gameState);
      if (!plan) continue;

      const visual = getVisualPos(unit);
      const points = [{ x: (visual.x + 0.5) * ts + offsetX, y: (visual.y + 0.5) * ts + offsetY }];
      for (const step of plan.path) {
        points.push({ x: (step.x + 0.5) * ts + offsetX, y: (step.y + 0.5) * ts + offsetY });
      }
      const targetX = (plan.target.x + 0.5) * ts + offsetX;
      const targetY = (plan.target.y + 0.5) * ts + offsetY;

      // Whole-route cull: nothing to draw if the line and its X both sit well
      // off-canvas (a long cross-map order is common, and stroking one costs
      // more than the bounds check).
      const xs = points.map((p) => p.x).concat(targetX);
      const ys = points.map((p) => p.y).concat(targetY);
      if (Math.max(...xs) < -ts || Math.min(...xs) > cssW(ctx.canvas) + ts
        || Math.max(...ys) < -ts || Math.min(...ys) > cssH(ctx.canvas) + ts) continue;

      const color = PLANNED_PATH_COLORS[plan.kind] || PLANNED_PATH_COLORS.goto;

      ctx.save();
      ctx.globalAlpha = 1;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      // Solid dark backing first, so the dashes stay legible over bright
      // terrain (sand, snow) as well as dark (deep water, forest).
      ctx.strokeStyle = "rgba(0, 0, 0, 0.45)";
      ctx.lineWidth = Math.max(3, ts * 0.09);
      ctx.stroke();
      ctx.setLineDash([7, 7]);
      ctx.lineDashOffset = dashOffset;
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1.5, ts * 0.05);
      ctx.stroke();
      ctx.setLineDash([]);

      // Destination X. Anchored to the ORDER's target, which is not always
      // the end of the drawn route -- an unreachable target gets a path that
      // stops at the closest approach (see plannedPath), and marking where
      // the unit is actually TRYING to get to is the more useful of the two.
      const arm = ts * 0.22;
      ctx.beginPath();
      ctx.moveTo(targetX - arm, targetY - arm);
      ctx.lineTo(targetX + arm, targetY + arm);
      ctx.moveTo(targetX + arm, targetY - arm);
      ctx.lineTo(targetX - arm, targetY + arm);
      ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
      ctx.lineWidth = Math.max(4, ts * 0.11);
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(2, ts * 0.06);
      ctx.stroke();
      ctx.restore();
    }
  }

  /** Draws the reticle itself, centered at (cx, cy) -- shared by every kind
   *  of enemy-in-range target (unit, city, structure) below so all three
   *  read as the exact same "in range" mark rather than three different
   *  conventions (2026-09-02, user-directed: painting a target on units
   *  in range but not structures/cities read as inconsistent). */
  function drawTargetTickReticle(ctx, cx, cy, ts) {
    ctx.save();
    ctx.strokeStyle = "rgba(255,60,60,0.85)";
    ctx.lineWidth = Math.max(1, ts * 0.03);
    ctx.beginPath();
    ctx.arc(cx, cy, ts * 0.24, 0, Math.PI * 2);
    ctx.stroke();
    // Crosshair ticks, gapped around the ring rather than crossing all the
    // way through the center -- reads as a "target" mark, not just a
    // circle-with-a-plus.
    ctx.beginPath();
    ctx.moveTo(cx - ts * 0.32, cy); ctx.lineTo(cx - ts * 0.17, cy);
    ctx.moveTo(cx + ts * 0.17, cy); ctx.lineTo(cx + ts * 0.32, cy);
    ctx.moveTo(cx, cy - ts * 0.32); ctx.lineTo(cx, cy - ts * 0.17);
    ctx.moveTo(cx, cy + 0.17 * ts); ctx.lineTo(cx, cy + ts * 0.32);
    ctx.stroke();
    ctx.fillStyle = "rgba(255,60,60,0.85)";
    ctx.beginPath();
    ctx.arc(cx, cy, ts * 0.05, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * Small red target reticle over every enemy unit, city, or structure
   * (wall, building, bridge) currently in range of the selected unit.
   * Units reuse ai.js's canAttackUnitNow (the same range/visibility/line-
   * of-sight/reachability check considerAttackOrGarrison itself consults)
   * rather than re-deriving range logic here, so this can never promise a
   * target that clicking wouldn't actually let the player attack.
   *
   * Cities and structures (2026-09-02, user-directed: brought in line with
   * units, which is all this used to scan) use the same distance/visibility
   * gate orders.js's previewOrder itself uses for these two kinds --
   * line-of-sight is deliberately NOT re-checked here, matching that same
   * function's own "let the engine have the final say" simplification, so
   * this ambient scan never disagrees with what hovering the exact tile
   * would show.
   *
   * Deliberately simpler than drawOrderPreview's own attack reticle (no
   * odds label, no tile-square outline) -- this is an at-a-glance "these
   * are in range" scan across the whole visible board, not a considered
   * look at one tile.
   */
  function drawEnemyTargets(ctx, gameState, viewState, offsetX, offsetY, ts) {
    const orders = window.GameEngine.orders;
    const ai = window.GameEngine.ai;
    const unit = viewState.selectedUnit;
    if (!orders || !ai || !orders.canCommand(unit, gameState, viewState.humanCivId)) return;
    const civ = gameState.civs[unit.civId];
    if (!civ) return;
    // canAttackUnitNow only checks range/visibility/line-of-sight, not
    // whether the caster can attack AT ALL -- traps and the Great Bonfire
    // (attack: 0, see units.js) still pass it because effectiveRange
    // defaults an unset range to 1, so without this guard they'd show a
    // "targets in range" reticle they can never actually act on.
    const baseUnit = window.GameData.getUnit(unit.typeId);
    if (!baseUnit || !(baseUnit.attack > 0)) return;

    const { map } = gameState;
    const visible = gameState.visibility[civ.id] || new Set();
    const range = window.GameEngine.combat.effectiveRange(unit, civ);

    const paintAt = (x, y) => {
      const screenX = x * ts + offsetX, screenY = y * ts + offsetY;
      if (screenX < -ts || screenX > cssW(ctx.canvas) || screenY < -ts || screenY > cssH(ctx.canvas)) return;
      drawTargetTickReticle(ctx, screenX + ts / 2, screenY + ts / 2, ts);
    };

    for (const otherCiv of Object.values(gameState.civs)) {
      if (otherCiv.id === civ.id) continue;

      for (const enemy of otherCiv.units) {
        if (enemy.carriedBy) continue; // not a real, targetable board presence
        if (!ai.canAttackUnitNow(civ, unit, enemy, gameState)) continue;
        paintAt(enemy.x, enemy.y);
      }

      for (const city of otherCiv.cities) {
        if (!visible.has(city.y * map.width + city.x)) continue;
        if (window.GameEngine.influence.chebyshev(unit.x, unit.y, city.x, city.y) > range) continue;
        paintAt(city.x, city.y);
      }

      // Structures: every city's own wall/building roster, plus this civ's
      // bridges (a separate flat list, not attached to any one city -- see
      // cities.js's placeBridgeSegment) -- the same two sources
      // findStructureAt draws from when resolving a single tile.
      const structures = otherCiv.cities.flatMap((c) => c.structures).concat(otherCiv.bridges || []);
      for (const structure of structures) {
        if (structure.hp <= 0) continue;
        if (!visible.has(structure.y * map.width + structure.x)) continue;
        if (window.GameEngine.influence.chebyshev(unit.x, unit.y, structure.x, structure.y) > range) continue;
        paintAt(structure.x, structure.y);
      }
    }
  }

  /** The hovered tile's order preview: an attack reticle with odds, a move
   *  cost pip, or a struck-through marker when the order isn't legal. */
  function drawOrderPreview(ctx, gameState, viewState, offsetX, offsetY, ts) {
    const orders = window.GameEngine.orders;
    const unit = viewState.selectedUnit;
    const hover = viewState.hoverTile;
    if (!orders || !hover) return;
    if (!orders.canCommand(unit, gameState, viewState.humanCivId)) return;
    if (hover.x === unit.x && hover.y === unit.y) return;

    const preview = orders.previewOrder(unit, gameState, hover.x, hover.y, viewState.humanCivId);
    const screenX = hover.x * ts + offsetX;
    const screenY = hover.y * ts + offsetY;
    const cx = screenX + ts / 2, cy = screenY + ts / 2;

    const COLORS = { attack: "#ff5c5c", move: "#7fd4f7", blocked: "#888" };
    const color = COLORS[preview.kind] || COLORS.blocked;

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.strokeRect(screenX + 1, screenY + 1, ts - 2, ts - 2);

    if (preview.kind === "attack") {
      // Reticle + odds. The odds come from the same estimator the AI consults
      // before committing (estimateWinProbability / cityAttackWinProbability),
      // so the player is reading the engine's real assessment, not a guess.
      ctx.beginPath();
      ctx.arc(cx, cy, ts * 0.30, 0, Math.PI * 2);
      ctx.stroke();
      if (preview.odds != null) {
        // Ranged shots also show their miss chance ("62% · 20% miss"); the
        // win odds already include it, this just says why they're lower.
        const missTag = preview.missChance > 0 ? ` · ${Math.round(preview.missChance * 100)}% miss` : "";
        drawPreviewLabel(ctx, `${Math.round(preview.odds * 100)}%${missTag}`, cx, screenY - 2, color);
      }
    } else if (preview.kind === "move") {
      // Spelled out rather than abbreviated ("mp") since it floats on the
      // map with nothing nearby to decode it from, unlike H/C/L which the
      // sidebar spells out elsewhere first.
      //
      // Rounded to the nearest tenth (2026-09-01, user-directed): cost is a
      // BFS-accumulated sum of per-tile costs, which since the terrain-speed
      // tech rework can include repeating fractions (2/3, etc.) -- without
      // this a multi-tile path could show something like
      // "1.9999999999999998 movement points" instead of "2".
      const roundedCost = Math.round(preview.cost * 10) / 10;
      drawPreviewLabel(ctx, `${roundedCost} movement point${roundedCost === 1 ? "" : "s"}`, cx, screenY - 2, color);
    } else {
      // Blocked: a slash through the tile, plus why.
      ctx.beginPath();
      ctx.moveTo(screenX + 4, screenY + 4);
      ctx.lineTo(screenX + ts - 4, screenY + ts - 4);
      ctx.stroke();
      if (preview.reason) drawPreviewLabel(ctx, preview.reason, cx, screenY - 2, color);
    }
    ctx.restore();
  }

  /** Small pill label above a tile, used by the order preview. */
  function drawPreviewLabel(ctx, text, cx, bottomY, color) {
    ctx.font = "bold 11px monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    const w = ctx.measureText(text).width + 8;
    ctx.fillStyle = "rgba(0,0,0,0.75)";
    ctx.fillRect(cx - w / 2, bottomY - 14, w, 14);
    ctx.fillStyle = color;
    ctx.fillText(text, cx, bottomY - 2);
  }

  /**
   * Which units are on show this frame, and exactly where. Worked out before
   * anything is drawn because it is needed twice: for the shadows, which go
   * under the cities, and for the units themselves, which go over them.
   *
   * Sorted by position (top-to-bottom, then left-to-right) across all civs
   * together, rather than grouped by civ -- this is what makes a "bigger"
   * unit's overflow draw UNDER whatever is below/right of it and OVER whatever
   * is above/left of it, matching how overlapping sprites should stack.
   * Ordinary tile-sized units never overlap a neighbor, so for them it is a
   * no-op.
   */
  function layoutUnits(civs, map, visible, humanCivId, offsetX, offsetY, ts, now) {
    const out = [];
    // A struck Treasure Trow is drawn as a "ghost" (drawTrowGhosts, right
    // after the unit pass) for the length of its reaction sequence, so the
    // live unit -- already relocated -- must not also show up (only matters in
    // spectator mode, which draws Hidden units).
    const trowSequences = overlays.getActiveTrowSequences();
    for (const civ of Object.values(civs)) {
      const race = window.GameData.getRace(civ.raceId);
      for (const unit of civ.units) {
        if (unit.carriedBy) continue; // aboard a carrier -- not drawn at its stale tile
        if (trowSequences.length && trowSequences.some((s) => s.trow === unit)) continue;
        if (!visible.has(unit.y * map.width + unit.x)) continue;
        // An enemy unit's Hidden condition actually hides it from the human
        // player -- own units stay visible regardless (see the unit pass's
        // isOwnHidden), and spectator mode (humanCivId null) shows everyone.
        if (unit.conditions?.hidden && humanCivId != null && unit.civId !== humanCivId) continue;

        const unitSprite = window.UI.sprites.pickUnit(unit.typeId, race.id, unit);
        // Animated units (unitanim.js): `pic` is the drawing to show instead
        // of the sprite's frame. Position first, the drawing depends on it.
        window.UI.unitanim.meet(unit, unitSprite);
        const visualPos = getVisualPos(unit);
        const pic = window.UI.unitanim.pose(unit);
        const shake = overlays.getUnitShakeOffset(unit, ts, now);
        const screenX = visualPos.x * ts + offsetX + shake.x + (pic ? pic.dx * ts : 0);
        const screenY = visualPos.y * ts + offsetY + shake.y + (pic ? pic.dy * ts : 0);
        const pad = ts * 0.11;
        // A unit wearing another creature's body (an item shapeshift, e.g. a Human turned
        // Dire Wolf) can be a type whose art was never preloaded for this game's races --
        // load it on first sight; the next frames pick it up instead of the letter tile.
        if (!unitSprite && window.UI.sprites.ensureUnitLoaded && !requestedUnitArt.has(unit.typeId)) {
          requestedUnitArt.add(unit.typeId);
          window.UI.sprites.ensureUnitLoaded(unit.typeId, race.id);
        }
        // "bigger" scales the drawn box up around its bottom-center anchor --
        // the tile's normal bottom-inset stays fixed, extra size grows upward
        // and sideways (see units.js's biggerPct doc comment).
        const scale = window.UI.sprites.unitScale(unit);
        const normalSize = ts - pad * 2;
        const boxSize = normalSize * scale;
        out.push({
          civ, unit, race, visualPos, unitSprite, pic, scale, screenX, screenY, boxSize,
          // Slight alpha reduction on OWN hidden units only (own units are
          // always fully visible to their own civ regardless of Hidden -- this
          // is a "notice at a glance which of my units are hidden" affordance,
          // not a fog-of-war effect; an opponent's hidden unit was skipped
          // above). Applies uniformly in spectator mode (humanCivId null),
          // where every civ's units are equally "own" to the viewer.
          alpha: unit.conditions?.hidden ? 0.55 : 1,
          baseUnit: window.GameData.getUnit(unit.typeId),
          // Asked for once a frame, here: currentFrame advances a per-unit
          // animation state machine.
          frame: unitSprite && window.UI.sprites.currentFrame(unitSprite.manifest, "idle", unit),
          boxX: screenX + ts / 2 - boxSize / 2,
          // visualPos.bounce (see getVisualPos) lifts only the sprite's own
          // box, not screenY itself: the colored disc under the unit and its
          // shadow stay on the ground while the sprite hops above them, like
          // footsteps rather than the whole unit bobbing as one rigid block.
          boxY: screenY + pad + normalSize - boxSize - visualPos.bounce * ts,
        });
      }
    }
    return out.sort((a, b) => a.visualPos.y - b.visualPos.y || a.visualPos.x - b.visualPos.x);
  }

  /** Shadows of cities and structures. */
  function castBuildingShadows(civs, map, visible, offsetX, offsetY, ts) {
    const { wallHeight } = window.GameConfig.view.shadows;
    // City and building art stands on a patch of ground it brings along; the
    // walls meet that patch about this far up, in tiles. No contact shade:
    // around the patch it would lift the whole patch off the map.
    const PATCH = 0.17;
    const standing = (img, x, y) => {
      const h = ts * (img.naturalHeight / img.naturalWidth);
      shadows.upright(img, wholeFrame(img), x * ts + offsetX, (y + 1) * ts + offsetY - h, ts, h, { patch: PATCH * ts / h, contact: false });
    };
    for (const civ of Object.values(civs)) {
      for (const city of civ.cities) {
        if (visible.has(city.y * map.width + city.x)) {
          const sprite = window.UI.sprites.pickCityTier(civ.raceId, Math.floor(city.population));
          if (sprite) standing(sprite.image, city.x, city.y);
        }
        for (const s of city.structures) {
          if (!visible.has(s.y * map.width + s.x)) continue;
          if (!window.GameData.getBuilding(s.id).isWall) {
            const sprite = window.UI.sprites.pickBuilding(s.id, civ.raceId, s);
            if (sprite) standing(sprite.image, s.x, s.y);
            continue;
          }
          const wall = window.UI.sprites.pickWallSegment(s.id, civ.raceId, wallOrientation(map, civ.id, s.x, s.y), s);
          if (wall) shadows.flat(wall.image, wholeFrame(wall.image), s.x * ts + offsetX, s.y * ts + offsetY, ts, ts, wallHeight);
        }
      }
    }
  }

  /** Shadows of units, including the dying ones for as long as they stand. */
  function castUnitShadows(unitsToDraw, dying, ts, now) {
    // cx: middle of the tile, ground: middle of the coloured disc
    const cast = (baseUnit, sprite, frame, x, y, size, cx, ground, alpha) => {
      if (!sprite || baseUnit.castsShadow === false) return;
      if (baseUnit.flying && shadows.isAloft(sprite.image, frame)) shadows.hover(sprite.image, frame, cx, ground, size, size, alpha);
      else shadows.upright(sprite.image, frame, x, y, size, size, { alpha });
    };
    for (const u of unitsToDraw) {
      if (u.pic) { window.UI.unitanim.castShadow(u.pic, u.boxX, u.boxY, u.boxSize, u.alpha); continue; }
      cast(u.baseUnit, u.unitSprite, u.frame, u.boxX, u.boxY + u.visualPos.bounce * ts, u.boxSize,
        u.screenX + ts / 2, u.screenY + ts * 0.8, u.alpha);
    }
    for (const { e, pic, x, y } of dying) {
      const sprite = window.UI.sprites.pickUnit(e.unit.typeId, e.raceId, e.unit);
      if (!sprite) continue;
      const size = ts * 0.78 * e.scale;
      if (pic && e.own) {
        // The shadow of a body goes when the body does.
        window.UI.unitanim.castShadow(pic, x - size / 2, y + ts * 0.39 - size, size, window.UI.battlefx.bodyLeft(e, now));
        continue;
      }
      cast(window.GameData.getUnit(e.unit.typeId), sprite, window.UI.sprites.currentFrame(sprite.manifest, "idle", e.unit),
        x - size / 2, y + ts * 0.39 - size, size, x, y + ts * 0.3, 1 - Math.max(0, Math.min(1, (now - e.start) / 260)));
    }
  }

  /** A thin bar at a unit's feet once it has been hurt. */
  function drawHpBar(ctx, unit, boxX, boxY, boxSize, now) {
    if (unit.hp == null || !unit.maxHp) return;
    const hp = window.UI.unitanim.shownHp(unit, now);
    if (hp >= unit.maxHp) return;
    const barW = boxSize - 4, barX = boxX + 2, barY = boxY + boxSize - 3;
    ctx.fillStyle = "#400";
    ctx.fillRect(barX, barY, barW, 2);
    ctx.fillStyle = "#4caf50";
    ctx.fillRect(barX, barY, barW * Math.max(0, hp / unit.maxHp), 2);
  }

  /**
   * Race-colored "shadow" beneath a unit -- a squashed, slightly-oversized
   * oval sitting toward the bottom of the tile, as if cast by whatever's
   * standing there, rather than a solid tint filling the whole tile. Keeps
   * the civ identifiable at a glance without obscuring the terrain or the
   * sprite drawn on top of it.
   */
  function drawUnitShadow(ctx, screenX, screenY, ts, color, scale = 1, legendary = false) {
    const cx = screenX + ts / 2;
    const cy = screenY + ts * 0.80;
    const radiusX = ts * 0.42 * scale;
    const radiusY = ts * 0.15 * scale;
    ctx.fillStyle = overlays.hexToRgba(color, 0.6);
    ctx.beginPath();
    ctx.ellipse(cx, cy, radiusX, radiusY, 0, 0, Math.PI * 2);
    ctx.fill();
    // Legendary (unique-item) carriers: a thin gilded rim around the base disc -- static, steady.
    if (legendary) {
      ctx.strokeStyle = "rgba(232,196,96,0.95)";
      ctx.lineWidth = Math.max(1.5, ts * 0.035);
      ctx.beginPath();
      ctx.ellipse(cx, cy, radiusX, radiusY, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  /**
   * Treasure Trow reaction sequence, drawn: the ghost of a struck Trow. Game
   * state already moved it and hid it, so nothing live shows it -- this draws
   * the sprite where overlays.js's trowPoseAt says it currently is (see that
   * function and deathfx.js's TROW_TIMELINE for the beats), reusing the live
   * unit draw's box/shadow maths so it matches the sprite the player saw
   * beforehand. Also gives overlays.advanceTrowSequences its per-frame
   * chance to fire the beat-boundary effects (teleport sparkles, the prank).
   * A tile the human can't see draws nothing, so a Trow running into fog
   * doesn't leak where it went.
   */
  function drawTrowGhosts(ctx, gameState, visible, offsetX, offsetY, ts, now) {
    const sequences = overlays.getActiveTrowSequences();
    if (!sequences.length) return;
    const mapW = gameState.map.width;
    const isTileVisible = (x, y) => visible.has(y * mapW + x);
    overlays.advanceTrowSequences(now, isTileVisible);
    for (const seq of sequences) {
      const pose = overlays.trowPoseAt(seq, now);
      if (!pose || pose.alpha <= 0) continue;
      if (!isTileVisible(Math.round(pose.x), Math.round(pose.y))) continue;
      const trow = seq.trow;
      const race = window.GameData.getRace(gameState.civs[trow.civId].raceId);
      const baseUnit = window.GameData.getUnit(trow.typeId);
      const unitSprite = window.UI.sprites.pickUnit(trow.typeId, race.id, trow);
      const pad = ts * 0.11;
      const boxSize = ts - pad * 2;
      const screenX = pose.x * ts + offsetX;
      const screenY = pose.y * ts + offsetY;
      const boxX = screenX + ts / 2 - boxSize / 2;
      const boxY = screenY + pad - pose.lift * ts;
      ctx.save();
      ctx.globalAlpha = pose.alpha;
      drawUnitShadow(ctx, screenX, screenY, ts, race.color, 1);
      // Squash/stretch about the sprite's bottom-centre, so hops read as
      // feet landing and lifting rather than the whole box breathing.
      const pivotX = boxX + boxSize / 2, pivotY = boxY + boxSize;
      ctx.translate(pivotX, pivotY);
      ctx.scale(pose.scaleX, pose.scaleY);
      ctx.translate(-pivotX, -pivotY);
      if (unitSprite) {
        // The panic beat is the only place the reserved "panic" frame is ever
        // requested (a missing animation falls back to idle). Its single frame
        // needs no per-instance state, so it takes no seed.
        const f = pose.anim === "panic"
          ? window.UI.sprites.currentFrame(unitSprite.manifest, "panic", null)
          : window.UI.sprites.currentFrame(unitSprite.manifest, "idle", trow);
        ctx.drawImage(unitSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, boxSize, boxSize);
      } else {
        const initial = (baseUnit.label || "?").charAt(0).toUpperCase();
        ctx.fillStyle = "#fff";
        ctx.font = `bold ${Math.max(7, ts * 0.32)}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.strokeStyle = "rgba(0,0,0,0.6)";
        ctx.lineWidth = Math.max(1, ts * 0.05);
        ctx.strokeText(initial, boxX + boxSize / 2, boxY + boxSize / 2);
        ctx.fillText(initial, boxX + boxSize / 2, boxY + boxSize / 2);
      }
      ctx.restore();
    }
  }

  /**
   * Trow's Fiddle (a Treasure Chest treasure -- see ai.js's TREASURE_TABLE): for
   * a few turns the human can see where EVERY Treasure Trow is, fog and
   * Hidden or not. Each gets a steady gold ring (static, deliberately not
   * pulsing -- no flashing effects), plus a translucent copy of its sprite when
   * the live unit isn't already being drawn there (out of sight, or Hidden).
   * Location only: a Hidden Trow still can't be attacked until it's revealed.
   */
  function drawTrowSight(ctx, gameState, visible, humanCivId, offsetX, offsetY, ts) {
    const civ = humanCivId && gameState.civs[humanCivId];
    if (!civ || !(civ.trowSightUntil > (gameState.turnNumber || 0))) return;
    const monsters = gameState.civs[window.GameConfig.worldEncounters.monsters.civId];
    if (!monsters) return;
    const mapW = gameState.map.width;
    for (const trow of monsters.units) {
      if (trow.typeId !== window.GameData.TROW_UNIT_ID || trow.hp <= 0) continue;
      const screenX = trow.x * ts + offsetX, screenY = trow.y * ts + offsetY;
      const idx = trow.y * mapW + trow.x;
      const alreadyDrawn = visible.has(idx) && !trow.conditions?.hidden;
      if (!alreadyDrawn) {
        const race = window.GameData.getRace(monsters.raceId);
        const unitSprite = window.UI.sprites.pickUnit(trow.typeId, race.id, trow);
        const pad = ts * 0.11, boxSize = ts - pad * 2;
        if (unitSprite) {
          const f = window.UI.sprites.currentFrame(unitSprite.manifest, "idle", trow);
          ctx.save();
          ctx.globalAlpha = 0.6;
          ctx.drawImage(unitSprite.image, f.sx, f.sy, f.sw, f.sh, screenX + pad, screenY + pad, boxSize, boxSize);
          ctx.restore();
        }
      }
      ctx.save();
      ctx.strokeStyle = "rgba(240, 200, 90, 0.9)";
      ctx.lineWidth = Math.max(2, ts * 0.05);
      ctx.beginPath();
      ctx.arc(screenX + ts / 2, screenY + ts / 2, ts * 0.46, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  // --- Road overlay: draw-time compositing of rotatable stubs -------------
  // A road connects to any of the 8 neighbours that also have a road. Rather
  // than storing one baked image per connection combination (256 of them),
  // we layer three mostly-transparent stubs (assets/roads/*, see
  // tools/make-road-stubs.ps1) rotated to face each connected neighbour:
  //   road/cardinal -- centre -> edge midpoint, authored pointing EAST
  //   road/diagonal -- centre -> corner,        authored pointing NE
  //   road/hub      -- small rimless patch at centre; fills the join, and
  //                    stands alone as the "road to nowhere" when isolated
  // The stubs are rimless single-tone tan, so overlapping/adjacent pieces
  // merge seamlessly with no border seams. Rotations are only ever multiples
  // of 90 deg (a purpose-drawn diagonal art avoids any 45-deg resampling).
  const ROAD_CARDINAL_ANGLE = { e: 0, s: 90, w: 180, n: 270 };
  const ROAD_DIAGONAL_ANGLE = { ne: 0, se: 90, sw: 180, nw: 270 };
  const ROAD_DIRS = ["n", "e", "s", "w", "ne", "se", "sw", "nw"];

  // Shared by both the road and river overlays below -- rotates an
  // (already tile-sized) stub image around the tile's center by angleDeg.
  function drawOverlayStub(ctx, image, screenX, screenY, ts, angleDeg) {
    ctx.save();
    ctx.translate(screenX + ts / 2, screenY + ts / 2);
    ctx.rotate((angleDeg * Math.PI) / 180);
    ctx.drawImage(image, -ts / 2, -ts / 2, ts, ts);
    ctx.restore();
  }

  /** The road on one tile as a single picture, by which neighbors it runs to:
   *  a late game has hundreds of road tiles in view, up to nine pieces each. */
  const roadPictures = new Map();

  /**
   * Draws the composited road overlay for one tile. `conn` has boolean
   * n/s/e/w/ne/se/sw/nw flags for which neighbours have a road. Falls back
   * to a plain brown cross if the road art hasn't loaded yet.
   */
  function drawRoadOverlay(ctx, screenX, screenY, ts, conn) {
    const cardinal = window.UI.sprites.pick("road/cardinal");
    const diagonal = window.UI.sprites.pick("road/diagonal");
    const hub = window.UI.sprites.pick("road/hub");
    if (!cardinal || !diagonal || !hub) {
      const roadW = Math.max(2, ts * 0.18);
      ctx.fillStyle = "#8b6520";
      ctx.fillRect(screenX, screenY + (ts - roadW) / 2, ts, roadW);
      ctx.fillRect(screenX + (ts - roadW) / 2, screenY, roadW, ts);
      return;
    }
    const key = ROAD_DIRS.map((d) => (conn[d] ? d : "")).join();
    let picture = roadPictures.get(key);
    if (!picture) {
      const size = cardinal.image.naturalWidth;
      picture = document.createElement("canvas");
      picture.width = picture.height = size;
      const pen = picture.getContext("2d");
      // hub first: fills the centre join (and is the whole graphic when isolated)
      drawOverlayStub(pen, hub.image, 0, 0, size, 0);
      for (const d of ["e", "s", "w", "n"])
        if (conn[d]) drawOverlayStub(pen, cardinal.image, 0, 0, size, ROAD_CARDINAL_ANGLE[d]);
      for (const d of ["ne", "se", "sw", "nw"])
        if (conn[d]) drawOverlayStub(pen, diagonal.image, 0, 0, size, ROAD_DIAGONAL_ANGLE[d]);
      roadPictures.set(key, picture);
    }
    ctx.drawImage(picture, screenX, screenY, ts, ts);
  }

  /** 8-neighbour road-connection flags for tile (x,y). `hasRoadAt(tx,ty)`
   *  must bounds-check and read whichever source (live tiles vs. remembered
   *  snapshots) the caller is rendering from. */
  function roadConnections(hasRoadAt, x, y) {
    return {
      n: hasRoadAt(x, y - 1), s: hasRoadAt(x, y + 1),
      e: hasRoadAt(x + 1, y), w: hasRoadAt(x - 1, y),
      ne: hasRoadAt(x + 1, y - 1), se: hasRoadAt(x + 1, y + 1),
      sw: hasRoadAt(x - 1, y + 1), nw: hasRoadAt(x - 1, y - 1),
    };
  }

  /** Classifies a wall_section tile's ORIENTATION from its same-civ cardinal
   *  wall neighbors (map.tiles[...].structure), so wall art can connect
   *  visually with adjacent segments instead of every tile showing the same
   *  fixed diorama regardless of layout (see art style guide §13). Unlike
   *  the road/river overlays above, walls can't just rotate one stub at draw
   *  time -- a wall's art has an upright tree growing through the
   *  stonework, and rotating the whole image 90°
   *  would tip that tree onto its side. So this picks between a small set of
   *  purpose-authored full-tile variants instead of compositing rotated
   *  pieces:
   *  - "horizontal": a same-civ wall neighbor to the east and/or west only.
   *  - "vertical": a same-civ wall neighbor to the north and/or south only.
   *  - "node": neighbors on BOTH axes (a corner or junction) OR no wall
   *    neighbor at all (isolated) -- both read naturally as a reinforced
   *    strongpoint/watchtower rather than a plain straight run, so they
   *    deliberately share one variant instead of needing four more (true
   *    NE/NW/SE/SW corners) or a separate lone-segment asset. */
  function wallOrientation(map, civId, x, y) {
    const isSameCivWall = (nx, ny) => {
      if (nx < 0 || nx >= map.width || ny < 0 || ny >= map.height) return false;
      const s = map.tiles[ny * map.width + nx].structure;
      return !!s && s.id === "wall_section" && s.civId === civId;
    };
    const horiz = isSameCivWall(x + 1, y) || isSameCivWall(x - 1, y);
    const vert = isSameCivWall(x, y - 1) || isSameCivWall(x, y + 1);
    if (horiz && !vert) return "horizontal";
    if (vert && !horiz) return "vertical";
    return "node";
  }

  /** Same idea as wallOrientation above, for a bridge_section tile -- but a
   *  bridge span (unlike a wall run) can also cross diagonally, since each
   *  segment is built toward its target one 8-directional step at a time
   *  (see ai.js's advancePioneerBridgeBuild).
   *  Only ONE diagonal art asset is authored (a NW-SE run, top-left to
   *  bottom-right) -- an NE-SW run reuses it MIRRORED at draw time (see
   *  the Bridges draw pass's `flip` check below) rather than needing a
   *  second asset, so this still returns one of only 5 distinct strings
   *  even though there are 2 diagonal directions: "diagonal_nwse" draws
   *  the asset as-is, "diagonal_nesw" draws it flipped. bridgeSpriteKey()
   *  collapses both back to the single "diagonal" lookup key for the
   *  sprite registry. "node" here means: touching land (always -- see the
   *  explicit check at the top of this function), a genuine junction
   *  (both diagonals present), or an isolated segment with no bridge
   *  neighbor at all -- same "reads fine as a single generic variant
   *  either way" reasoning wallOrientation's own doc comment gives for
   *  its own non-land cases. */
  function bridgeOrientation(map, civId, x, y) {
    // Land-adjacent segments (2026-08-19, user-directed) always render as
    // the node piece, regardless of how many bridge neighbors this tile
    // has -- checked FIRST, ahead of the neighbor-count logic below. A
    // straight/diagonal band reads as though the span just keeps going
    // past the tile it actually ends on; node's octagonal shape reads as
    // a proper terminus meeting the shore instead. This can't fall out of
    // the neighbor-count logic alone: an end segment with exactly one
    // bridge neighbor and NO adjacent land (the far end of a multi-tile
    // span still mid-water, one Pioneer action short of reaching shore)
    // still correctly wants a straight orientation, so the rule has to be
    // specifically "touches land", not just "has only one neighbor".
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= map.width || ny < 0 || ny >= map.height) continue;
        if (!window.GameData.TERRAIN[map.tiles[ny * map.width + nx].terrain].isWater) return "node";
      }
    }
    const isSameCivBridge = (nx, ny) => {
      if (nx < 0 || nx >= map.width || ny < 0 || ny >= map.height) return false;
      const s = map.tiles[ny * map.width + nx].structure;
      return !!s && s.isBridge && s.civId === civId;
    };
    const horiz = isSameCivBridge(x + 1, y) || isSameCivBridge(x - 1, y);
    const vert = isSameCivBridge(x, y - 1) || isSameCivBridge(x, y + 1);
    const nwse = isSameCivBridge(x - 1, y - 1) || isSameCivBridge(x + 1, y + 1);
    const nesw = isSameCivBridge(x + 1, y - 1) || isSameCivBridge(x - 1, y + 1);
    const diag = nwse || nesw;
    if (horiz && !vert && !diag) return "horizontal";
    if (vert && !horiz && !diag) return "vertical";
    // Both diagonals present at once (a real junction where the span bends
    // -- e.g. one neighbor NE, another SE, same "V" shape a Pioneer's
    // greedy one-tile-at-a-time stepping easily produces, see
    // advancePioneerBridgeBuild) must fall through to "node": nwse/nesw
    // each only need ONE matching neighbor, so without the other's
    // exclusion here a genuine bend picked whichever axis happened to be
    // checked first and rendered as a plain straight diagonal instead of
    // the octagonal junction piece (2026-08-19 bugfix -- confirmed against
    // a save with exactly this bend at one tile).
    if (nwse && !nesw && !horiz && !vert) return "diagonal_nwse";
    if (nesw && !nwse && !horiz && !vert) return "diagonal_nesw";
    return "node";
  }

  /**
   * Registers a bridge span's lamps with the day/night system.
   *
   * Bridges are the one structure whose art is drawn under a canvas
   * TRANSFORM -- an east-west span is the vertical asset rotated 90°, and a
   * diagonal is rotated, sometimes mirrored, and stretched along its own
   * axis (see the Bridges draw pass for why). Their lamps have to ride that
   * same transform or they'd float beside the band instead of sitting on
   * it, so the live matrix is captured at the draw site and handed over
   * rather than reconstructed here -- there's no way for the two to drift
   * apart that way. `drawY` is only needed for the untransformed case,
   * where the lamps sit in plain screen space.
   *
   * The light data is keyed by race and by the ASSET orientation
   * (bridgeSpriteKey's 3, not bridgeOrientation's 5), because that's the
   * granularity the art actually has -- both diagonals share one image, so
   * they share one set of authored lamp positions too, and the mirror in
   * the transform takes care of the rest.
   */
  function addBridgeLight(civ, s, screenX, screenY, ts, drawHeight, orientation, matrix, drawY) {
    const spriteKey = `bridge/${civ.raceId}/${bridgeSpriteKey(orientation)}`;
    const rect = matrix
      ? { x: -ts / 2, y: -drawHeight / 2, w: ts, h: drawHeight }
      : { x: screenX, y: drawY, w: ts, h: drawHeight };
    window.UI.daynight.addStructureLight(
      civ, s, screenX, screenY, ts, ts, ts,
      { kind: "bridge", spriteKey, matrix, rect }
    );
  }

  /** Collapses bridgeOrientation's 5 possible strings down to the 3 actual
   *  sprite-lookup keys: "diagonal_nwse"/"diagonal_nesw" both resolve to
   *  the single authored "diagonal" asset (see bridgeOrientation's doc
   *  comment for why only one diagonal image exists), and "horizontal"
   *  resolves to "vertical" -- there's no separate horizontal asset at
   *  all, an east-west run just draws the vertical (north-south) asset
   *  ROTATED 90° at draw time (see the Bridges draw pass below). Same
   *  band, same thickness, by construction -- eliminates the
   *  horizontal/vertical width-mismatch a separately-authored horizontal
   *  asset kept drifting into (2026-08-18, user-directed). */
  function bridgeSpriteKey(orientation) {
    if (orientation === "horizontal") return "vertical";
    return orientation.startsWith("diagonal") ? "diagonal" : orientation;
  }

  // --- Procedural ocean / coast waves ---------------------------------
  // Water used to be a 64px sprite strip (2-4 frames at 2-4fps), which read
  // as choppy and artificial: a handful of pre-drawn squiggles hopping from
  // frame to frame, repeating identically on every tile. Now a flat base
  // fill (TERRAIN[...].waterColor, sampled from that sprite's average so the
  // water kept the hue it always had) with drifting wave lines drawn over
  // it. The sprites themselves have been deleted.
  //
  // Every wave line is a pure function of WORLD position and time, never of
  // the tile it happens to be drawn in -- so a crest running off one tile's
  // edge picks up exactly where its neighbor's begins, and a whole sea reads
  // as one surface instead of a grid of stamps. Each tile draws N horizontal
  // lines (global line index R = y*N + k). A line's height is two summed sine
  // swells; how much of it is visible at any point along its length is a
  // separate, slower envelope, so a line shows as drifting crest streaks that
  // swell and fade rather than as an unbroken stripe. Each line gets its own
  // hashed phase and speed, so no two rows move in lockstep.
  //
  // Lines stay inside their own tile's vertical extent (spacing 1/N, with the
  // total sine amplitude below half of that), so there is no clipping and no
  // cross-tile draw-order to worry about.
  //
  // No-flashing rule (photosensitivity): nothing here ever switches on. Every
  // brightness change is a sin() envelope with a period of ~10s or more
  // (well under 0.1Hz), phases are hashed per line, and the peak alpha is
  // low -- there is no synchronized or rapid luminance change anywhere.
  //
  // Each wave layer is N*SEGMENTS short segments whose alpha is quantized to
  // WAVE_LEVELS steps. All tiles in view are gathered first and then drawn
  // level by level (addWaves/flushWaves), each segment as a thin rectangle
  // slanted to follow the line. Not as stroked paths: the graphics card takes
  // thousands of rectangles in one go, while paths are slow both ways --
  // a few per tile add up, and one across the whole sea costs a mask the size
  // of the screen (2026-12-22, measured).
  const TAU = Math.PI * 2;
  /** Integer hash -> 0..1, for what sets one wave line apart from the next. */
  function lineHash(line, salt) {
    let h = (line * 374761393 + salt * 2246822519) | 0;
    h = (h ^ (h >>> 13)) * 1274126177 | 0;
    h = h ^ (h >>> 16);
    return ((h >>> 0) % 100000) / 100000;
  }
  /** [tile size below which, segments per line]: the smaller the tile, the
   *  fewer do, as the line then bends by less than a pixel in between. */
  const WATER_WAVE_SEGMENTS = [[20, 2], [40, 4], [Infinity, 8]];
  const WATER_WAVE_MAX_SEGMENTS = 8;
  /** Wave lines that would change the water by less than this many of the 255
   *  steps of a color are left out. Nobody can see them. */
  const WATER_WAVE_MIN_STEPS = 1.5;
  const WATER_WAVE_LEVELS = 8;
  /** Below this tile size a wave line is sub-pixel thin and only shimmers;
   *  the flat base fill alone reads better, and it is also where the most
   *  water tiles are on screen at once. */
  const WATER_WAVE_MIN_TS = 10;
  const WATER_MAX_LINES = 5;
  const WATER_CREST_TARGET = [224, 241, 250];
  const WATER_SHADE_TARGET = [3, 14, 30];
  const WATER_STYLES = {
    // Open sea: long, low swells. Broad slow crests.
    ocean: {
      lines: 3,
      // Gentle, long swell -- big amplitude over a short wavelength is what
      // made the lines read as writhing snakes.
      ampA: 0.028, freqA: 0.55, speedA: 0.085,
      ampB: 0.007, freqB: 1.40, speedB: 0.120,
      envFreq: 0.42, envSpeed: 0.070, envThreshold: 0.60,
      crestMix: 0.42, crestAlpha: 0.34, crestWidth: 0.018,
      shadeMix: 0.50, shadeAlpha: 0.16, shadeWidth: 0.030, shadeDrop: 0.028,
      // The occasional breaking crest: only where a streak peaks.
      whiteMix: 0.85, whiteAlpha: 0.55, whiteWidth: 0.030, whiteThreshold: 0.72,
    },
    // Shallows: shorter, tighter, lower ripples, a touch brighter.
    coast: {
      lines: 4,
      ampA: 0.020, freqA: 0.80, speedA: 0.100,
      ampB: 0.005, freqB: 1.90, speedB: 0.140,
      envFreq: 0.55, envSpeed: 0.080, envThreshold: 0.58,
      crestMix: 0.55, crestAlpha: 0.32, crestWidth: 0.016,
      shadeMix: 0.40, shadeAlpha: 0.12, shadeWidth: 0.026, shadeDrop: 0.024,
      whiteMix: 0.90, whiteAlpha: 0.50, whiteWidth: 0.026, whiteThreshold: 0.75,
    },
  };

  // Scratch buffers, reused across tiles -- water is the most common tile
  // on most maps, so this is hot enough to be worth not allocating per call.
  const waterYs = new Float32Array(WATER_MAX_LINES * (WATER_WAVE_MAX_SEGMENTS + 1));
  const waterLevels = new Uint8Array(WATER_MAX_LINES * WATER_WAVE_MAX_SEGMENTS);
  const waterWhiteLevels = new Uint8Array(WATER_MAX_LINES * WATER_WAVE_MAX_SEGMENTS);
  const waterPaletteCache = new Map();

  function mixRgb(a, b, k) {
    return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`;
  }

  /** Base / crest / shade colors for a water terrain, derived from
   *  TERRAIN[...].waterColor (terrain.js) -- the sea's real surface color,
   *  which is the hue the old sprite art had. Cached: terrain data never
   *  changes mid-game. */
  function waterPalette(terrainId) {
    const cached = waterPaletteCache.get(terrainId);
    if (cached) return cached;
    const style = WATER_STYLES[terrainId] || WATER_STYLES.coast;
    const hex = window.GameData.TERRAIN[terrainId].waterColor;
    const rgb = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
    const contrast = (target, mix) => mix * Math.max(...rgb.map((v, i) => Math.abs(target[i] - v)));
    const palette = {
      base: `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`,
      crest: mixRgb(rgb, WATER_CREST_TARGET, style.crestMix),
      shade: mixRgb(rgb, WATER_SHADE_TARGET, style.shadeMix),
      white: mixRgb(rgb, WATER_CREST_TARGET, style.whiteMix),
      crestContrast: contrast(WATER_CREST_TARGET, style.crestMix),
      shadeContrast: contrast(WATER_SHADE_TARGET, style.shadeMix),
      whiteContrast: contrast(WATER_CREST_TARGET, style.whiteMix),
    };
    waterPaletteCache.set(terrainId, palette);
    return palette;
  }

  /** Adds the wave lines just sampled into waterYs to `runs`, one flat list of
   *  [x, y, slope, x, y, slope, ...] per alpha level, going by the per-segment
   *  `levels`. */
  function traceWaves(runs, levels, lines, S, screenX, screenY, ts) {
    for (let k = 0; k < lines; k++) {
      for (let i = 0; i < S; i++) {
        const level = levels[k * S + i];
        if (!level) continue;
        const y0 = waterYs[k * (S + 1) + i], y1 = waterYs[k * (S + 1) + i + 1];
        (runs[level] || (runs[level] = [])).push(screenX + (i / S) * ts, screenY + y0 * ts, (y1 - y0) * S);
      }
    }
  }

  /** Draws one layer of gathered wave lines, `dropY` px lower than gathered.
   *  `contrast` is how many color steps `color` is away from the water's. */
  function drawWaveRuns(ctx, m, runs, length, dropY, color, contrast, width, alphaMax) {
    ctx.fillStyle = color;
    runs.forEach((run, level) => {
      const alpha = alphaMax * (level / WATER_WAVE_LEVELS);
      if (alpha * contrast < WATER_WAVE_MIN_STEPS) return;
      ctx.globalAlpha = alpha;
      for (let i = 0; i < run.length; i += 3) {
        // Slanted, not turned: the ends stay upright, so one segment meets the
        // next without a gap.
        ctx.setTransform(m.a, m.d * run[i + 2], 0, m.d, m.a * run[i] + m.e, m.d * (run[i + 1] + dropY) + m.f);
        ctx.fillRect(0, -width / 2, length, width);
      }
    });
  }

  // --- Weather's push on the sea ---------------------------------------
  // Rain, and above all a storm, lean on the water: taller, choppier swell,
  // more of every line showing, many more breaking crests, and everything
  // moving faster. `wind` (0-1) is derived from weather.js's already-eased
  // rain/storm values, so a squall builds and dies away over the same couple
  // of seconds the rain itself does -- never a switch.
  //
  // Speed is applied to a wave clock that is INTEGRATED frame by frame
  // (waterClock += dt * speedFactor), not to wall time. Scaling absolute
  // time by a changing factor would shift every wave's phase by the whole
  // elapsed session the instant the factor moved, i.e. every line on the
  // map would jump at once as the weather changed. Integrating the rate
  // keeps positions continuous: only the speed changes.
  //
  // Same no-flashing reasoning as the calm waves: every effect of wind is a
  // continuous function of an eased 0-1 value, and the fastest things in the
  // scene (the crest streaks, at full storm) still cross a tile in a second
  // or more, with per-line phases so nothing brightens in unison.
  /** Rain's share of wind; a storm supplies the rest. A drizzle stirs the
   *  sea a little, a thunderstorm whips it. */
  const WATER_WIND_FROM_RAIN = 0.35;
  /** Extra wave-clock speed at full wind (1 + this). */
  const WATER_WIND_SPEED_GAIN = 1.0;
  let waterClock = 0;
  let waterLastMs = null;

  /** Once per frame: advances the wave clock and reads the wind. Returns
   *  the `{ t, wind }` drawWaterTile takes, or a calm frozen frame under
   *  reduced motion. */
  function waterFrame(now) {
    if (window.UI.motion && window.UI.motion.isReduced()) {
      waterLastMs = null; // don't bank the paused time as one big step on resume
      return { t: 0, wind: 0 };
    }
    const dt = waterLastMs === null ? 0 : Math.min(0.1, Math.max(0, (now - waterLastMs) / 1000));
    waterLastMs = now;
    const wx = window.UI.weather ? window.UI.weather.current() : null;
    const wind = wx
      ? Math.min(1, WATER_WIND_FROM_RAIN * (wx.rain || 0) + (1 - WATER_WIND_FROM_RAIN) * (wx.storm || 0))
      : 0;
    waterClock += dt * (1 + WATER_WIND_SPEED_GAIN * wind);
    return { t: waterClock, wind };
  }

  function fillWater(ctx, screenX, screenY, ts, terrainId) {
    ctx.fillStyle = waterPalette(terrainId).base;
    // One px of overscan right/bottom. Water has no sprite over its fill to
    // hide the antialiased edge a fractional device-pixel tile boundary
    // (devicePixelRatio 1.25 etc.) leaves, which otherwise shows as a
    // hairline between every water tile. Tiles draw left-to-right,
    // top-to-bottom, so the neighbor's own fill covers the overscan.
    ctx.fillRect(screenX, screenY, ts + 1, ts + 1);
  }

  /** Paints one ocean/coast tile: base fill plus wave lines. `fx` as for
   *  addWaves. */
  function drawWaterTile(ctx, screenX, screenY, ts, terrainId, x, y, fx) {
    fillWater(ctx, screenX, screenY, ts, terrainId);
    addWaves(screenX, screenY, ts, terrainId, x, y, fx);
    flushWaves(ctx, ts);
  }

  /** What addWaves has gathered, per kind of water, moving and frozen apart:
   *  { st, palette, wind, streaks, whites }, the last two as in traceWaves. */
  const waveSets = new Map();

  function waveSegments(ts) { return WATER_WAVE_SEGMENTS.find(([below]) => ts < below)[1]; }

  /** Gathers one ocean/coast tile's wave lines for flushWaves. `fx` is the
   *  frame's `{ t, wind }` from waterFrame, or null for a remembered (fogged)
   *  tile, which shows the waves frozen and calm. */
  function addWaves(screenX, screenY, ts, terrainId, x, y, fx) {
    if (ts < WATER_WAVE_MIN_TS) return;
    const st = WATER_STYLES[terrainId] || WATER_STYLES.coast;
    const N = st.lines, S = waveSegments(ts), L = WATER_WAVE_LEVELS;
    const t = fx ? fx.t : 0;
    const wind = fx ? fx.wind : 0;
    const setKey = fx ? terrainId : `${terrainId} frozen`;
    let set = waveSets.get(setKey);
    if (!set) waveSets.set(setKey, set = { st, palette: waterPalette(terrainId), wind, streaks: [], whites: [] });
    // What wind does to each knob. Swell height is kept well inside half a
    // line spacing (see the block comment above), so even the roughest sea
    // never leaves its tile or crosses a neighboring line.
    const ampA = st.ampA * (1 + 1.6 * wind);
    const ampB = st.ampB * (1 + 3.5 * wind); // the fast short chop grows most
    const envThreshold = st.envThreshold - 0.24 * wind; // more of each line shows
    const whiteThreshold = st.whiteThreshold - 0.34 * wind; // far more breaking crests

    for (let k = 0; k < N; k++) {
      const R = y * N + k; // global line index -- what makes phases world-space
      const pA = lineHash(R, 101) * TAU;
      const pB = lineHash(R, 102) * TAU;
      const pE = lineHash(R, 103) * TAU;
      const pE2 = lineHash(R, 105) * TAU;
      const rate = 0.75 + lineHash(R, 104) * 0.5; // per-line speed, so rows never move in lockstep
      const yBase = (k + 0.5) / N;
      for (let i = 0; i <= S; i++) {
        const wx = x + i / S;
        waterYs[k * (S + 1) + i] = yBase
          + ampA * Math.sin(TAU * (wx * st.freqA - t * st.speedA * rate) + pA)
          + ampB * Math.sin(TAU * (wx * st.freqB + t * st.speedB * rate) + pB);
      }
      for (let i = 0; i < S; i++) {
        const wxm = x + (i + 0.5) / S;
        const env = 0.5 + 0.5 * (
          0.72 * Math.sin(TAU * (wxm * st.envFreq - t * st.envSpeed * rate) + pE)
          + 0.28 * Math.sin(TAU * (wxm * st.envFreq * 2.3 + t * st.envSpeed * 0.7) + pE2));
        const e = (env - envThreshold) / (1 - envThreshold);
        waterLevels[k * S + i] = e <= 0 ? 0 : Math.min(L, Math.ceil(e * L));
        // Breaking crest: only the peak of a streak, so in calm water it is
        // a rare, short, brighter dash -- not a property of every line.
        const cr = (e - whiteThreshold) / (1 - whiteThreshold);
        waterWhiteLevels[k * S + i] = cr <= 0 ? 0 : Math.min(L, Math.ceil(cr * L));
      }
    }

    traceWaves(set.streaks, waterLevels, N, S, screenX, screenY, ts);
    traceWaves(set.whites, waterWhiteLevels, N, S, screenX, screenY, ts);
  }

  /** Draws the wave lines gathered since the last call. */
  function flushWaves(ctx, ts) {
    ctx.save();
    const base = ctx.globalAlpha, m = ctx.getTransform(), length = ts / waveSegments(ts);
    for (const { st, palette, wind, streaks, whites } of waveSets.values()) {
      const widthMul = 1 + 0.7 * wind, alphaMul = base * (1 + 0.5 * wind);
      // The shade is the crest line again, darker and just under it.
      drawWaveRuns(ctx, m, streaks, length, st.shadeDrop * ts, palette.shade, palette.shadeContrast, Math.max(1, ts * st.shadeWidth * widthMul), st.shadeAlpha * alphaMul);
      drawWaveRuns(ctx, m, streaks, length, 0, palette.crest, palette.crestContrast, Math.max(0.75, ts * st.crestWidth * widthMul), st.crestAlpha * alphaMul);
      drawWaveRuns(ctx, m, whites, length, 0, palette.white, palette.whiteContrast, Math.max(1, ts * st.whiteWidth * widthMul), Math.min(0.85, st.whiteAlpha * (1 + 0.4 * wind)) * base);
    }
    waveSets.clear();
    ctx.restore();
  }

  // --- Shoreline overlay: same layer/rotate-at-draw-time technique as
  // roads/rivers, but decorating a WATER tile toward each LAND neighbor
  // rather than connecting same-feature tiles to each other (see
  // tools/make-shore-stubs.ps1 for the asset generation, and
  // doc/art_style_guide.md SS10 for the shared technique). Two stubs:
  //   shore/cardinal -- a sand+foam band hugging one full tile edge,
  //                     authored pointing NORTH, rotated per
  //                     SHORE_CARDINAL_ANGLE for each land-adjacent
  //                     cardinal neighbor. No hub: unlike roads/rivers
  //                     converging on a single center point, two adjacent
  //                     cardinal bands (e.g. land to both N and E) each
  //                     already cover their own full edge and naturally
  //                     overlap in the shared corner -- no separate join
  //                     piece needed.
  //   shore/diagonal -- a smaller corner wedge, authored in the NE corner,
  //                     rotated per SHORE_DIAGONAL_ANGLE -- only drawn for
  //                     a land neighbor that touches PURELY diagonally
  //                     (no land on either adjacent cardinal side), since
  //                     that's the one case the cardinal bands' natural
  //                     overlap doesn't already cover.
  const SHORE_CARDINAL_ANGLE = { n: 0, e: 90, s: 180, w: 270 };
  const SHORE_DIAGONAL_ANGLE = { ne: 0, se: 90, sw: 180, nw: 270 };

  /** 8-neighbour LAND flags for water tile (x,y). `hasLandAt(tx,ty)` must
   *  bounds-check and return true for a land (non-water) neighbor -- out-
   *  of-bounds counts as not-land, same convention roadConnections uses
   *  for out-of-bounds not-a-road. */
  function shoreConnections(hasLandAt, x, y) {
    return {
      n: hasLandAt(x, y - 1), s: hasLandAt(x, y + 1),
      e: hasLandAt(x + 1, y), w: hasLandAt(x - 1, y),
      ne: hasLandAt(x + 1, y - 1), se: hasLandAt(x + 1, y + 1),
      sw: hasLandAt(x - 1, y + 1), nw: hasLandAt(x - 1, y - 1),
    };
  }

  /** Draws the composited shoreline for one WATER tile. `conn` has boolean
   *  n/s/e/w/ne/se/sw/nw flags for which neighbors are LAND (see
   *  shoreConnections). Silently draws nothing if the stub art hasn't
   *  loaded yet -- unlike roads/rivers this has no plain-shape fallback,
   *  since a missing shoreline is far less jarring than a missing road/
   *  river (the water/land color boundary itself still reads fine on its
   *  own, it just doesn't get the soft sand fringe). */
  function drawShoreOverlay(ctx, screenX, screenY, ts, conn) {
    const cardinal = window.UI.sprites.pick("shore/cardinal");
    const diagonal = window.UI.sprites.pick("shore/diagonal");
    if (!cardinal) return;
    for (const d of ["n", "e", "s", "w"])
      if (conn[d]) drawOverlayStub(ctx, cardinal.image, screenX, screenY, ts, SHORE_CARDINAL_ANGLE[d]);
    if (!diagonal) return;
    // Corner wedge only for a PURELY diagonal touch -- if either adjacent
    // cardinal side is also land, that corner is already covered by the
    // two cardinal bands' own overlap (see the doc comment above).
    const corners = { ne: ["n", "e"], se: ["s", "e"], sw: ["s", "w"], nw: ["n", "w"] };
    for (const [d, [a, b]] of Object.entries(corners)) {
      if (conn[d] && !conn[a] && !conn[b]) {
        drawOverlayStub(ctx, diagonal.image, screenX, screenY, ts, SHORE_DIAGONAL_ANGLE[d]);
      }
    }
  }

  // --- General terrain-to-terrain edge blending -----------------------
  // doc/graphics_ux_improvement_plan.md Phase 2b / doc/art_style_guide.md
  // SS9's shoreline addendum. Where the shoreline overlay above solves
  // specifically water/land edges, this solves every OTHER terrain pair
  // (plains/hills, forest/plains, hills/mountains, etc.): every pair of
  // differing, phase-matched neighbors fades a soft wash of EACH OTHER's
  // average sprite color onto their shared edge -- see
  // TERRAIN_BLEND_PEAK_ALPHA below for why this is symmetric (both
  // sides fade toward each other) rather than one tile bleeding onto
  // the other, and getTerrainAverageColor for why the color itself is a
  // sampled sprite average, not TERRAIN[...].color. Water<->land pairs
  // are explicitly excluded (see isBlendEligiblePair) so this never
  // overlaps the shoreline's own territory.
  //
  // Iteration history, all from live user review of the actual render:
  // originally sampled actual pixels from the neighbor's SPRITE (first
  // the whole frame stretched across the fringe, then a cropped slice
  // near the shared edge) -- both reproduced recognizable art features
  // (a hill's mound silhouette, a mountain's peak outline) smeared into
  // the neighboring tile, an "echo" of the neighbor's shape showing up
  // where it doesn't belong. Replaced with a flat color wash (no
  // features to echo), initially TERRAIN[...].color -- but that's a
  // seam-hiding BACKING swatch, chosen to stay invisible under the
  // sprite, not representative of the tile's actual look (worst on
  // mountains: backing #8c8368 vs. its own much lighter rock/snow).
  // Replaced again with getTerrainAverageColor's real sprite-pixel
  // average. Finally, the blend was one-directional (only the higher-
  // blendPriority neighbor bled onto the lower tile) -- which left the
  // HIGHER tile's own edge perfectly crisp, so a hard border remained
  // on literally every pair tested (hills/plains, forest/plains,
  // forest/desert, swamp/plains, coast/ocean) no matter how well the
  // lower side's color matched. Made symmetric as the final fix. Only
  // the fringe cache's simplicity claim survived all of this unchanged:
  // (neighbor terrain id + direction) is still the whole key, since an
  // average color needs no sprite lookup, no animation frame, and no
  // per-variant distinction once computed -- at most 9 x 8 = 72 entries
  // ever.
  //
  // Deliberately built at a FIXED resolution (FRINGE_SIZE), not at the
  // current `ts` -- ts changes on nearly every wheel-zoom tick (see
  // input.js), and keying the cache on it would mean a full cache rebuild
  // (hundreds of canvases) on almost every scroll tick during a zoom
  // gesture, measured at ~14ms for a cold zoom level on this map size vs.
  // ~5ms warm -- a dropped-frame stutter on exactly the interaction where
  // it'd be most visible. FRINGE_SIZE matches terrain art's native 64x64
  // resolution (doc/art_style_guide.md SS3), and drawTerrainBlend scales
  // it to `ts` at draw time via drawImage, same as every terrain sprite
  // draw elsewhere in this file already does -- so cached fringes are
  // reused across every zoom level for the life of the session, not
  // rebuilt per zoom.
  const FRINGE_SIZE = 64;
  // SIMPLIFIED (2026-08-18, user-directed): after several rounds of
  // trying to make a wide (42%-of-tile) atmospheric wash read as soft
  // rather than as its own competing band, the user asked for a much
  // simpler model instead -- a thin blend right at the seam, nothing
  // more. 0.10 (10% of the tile) is that seam, not a wash.
  const TERRAIN_BLEND_FADE_FRACTION = 0.10;
  const TERRAIN_FRINGE_CACHE_CAP = 600; // generous; see doc comment above on why this stays small in practice
  let directionalMasks = null;
  const terrainFringeCache = new Map();

  /** Builds the 8 direction masks (opaque at the named edge/corner, fading
   *  to transparent over TERRAIN_BLEND_FADE_FRACTION of FRINGE_SIZE) once
   *  ever per session -- see the FRINGE_SIZE doc comment above for why
   *  this no longer varies per zoom level. */
  function buildDirectionalMasks() {
    const ts = FRINGE_SIZE;
    const fade = ts * TERRAIN_BLEND_FADE_FRACTION;
    function cardinalMask(edge) {
      const canvas = document.createElement("canvas");
      canvas.width = ts; canvas.height = ts;
      const c = canvas.getContext("2d");
      const grad = edge === "n" ? c.createLinearGradient(0, 0, 0, fade)
        : edge === "s" ? c.createLinearGradient(0, ts, 0, ts - fade)
        : edge === "e" ? c.createLinearGradient(ts, 0, ts - fade, 0)
        : c.createLinearGradient(0, 0, fade, 0); // w
      grad.addColorStop(0, "rgba(255,255,255,1)");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      c.fillStyle = grad;
      c.fillRect(0, 0, ts, ts);
      return canvas;
    }
    function cornerMask(corner) {
      const canvas = document.createElement("canvas");
      canvas.width = ts; canvas.height = ts;
      const c = canvas.getContext("2d");
      const cx = corner.includes("e") ? ts : 0;
      const cy = corner.includes("s") ? ts : 0;
      // Same reach as the cardinal fade (not larger) -- a radial gradient
      // of radius `fade` centered on the corner point reaches exactly
      // `fade` inward along EITHER adjacent edge, matching the cardinal
      // fringes flanking it there. A larger radius was tried first (to
      // avoid the corner reading as "stingier" than its cardinal
      // neighbors) but overshot: it made the corner patch visibly wider/
      // deeper than the cardinal fringes it sits between, on both the
      // land/land blend and the shoreline's water/land case.
      const grad = c.createRadialGradient(cx, cy, 0, cx, cy, fade);
      grad.addColorStop(0, "rgba(255,255,255,1)");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      c.fillStyle = grad;
      c.fillRect(0, 0, ts, ts);
      return canvas;
    }
    return {
      n: cardinalMask("n"), e: cardinalMask("e"), s: cardinalMask("s"), w: cardinalMask("w"),
      ne: cornerMask("ne"), se: cornerMask("se"), sw: cornerMask("sw"), nw: cornerMask("nw"),
    };
  }

  function getDirectionalMasks() {
    if (!directionalMasks) directionalMasks = buildDirectionalMasks();
    return directionalMasks;
  }

  // --- Depth cue: ambient occlusion / cast shadow at terrain steps -----
  // doc/graphics_ux_improvement_plan.md Phase 2c. Rides the exact same
  // per-tile neighbor scan as the color-blend fringe above (same
  // eligibility, same cardinal-always/corner-only-if-pure-diagonal
  // gating) -- see drawTerrainBlend, which now draws this alongside the
  // color fringe for each qualifying direction rather than as a separate
  // pass. One shape (a black gradient, same geometry as the white
  // gradients above, just recolored), two strengths: any higher neighbor
  // gets a faint AO_ALPHA_NORMAL darkening (the plan's "ambient occlusion
  // at steps" bullet); a neighbor in the TALL tier specifically (Forest/
  // Hills/Mountains -- blendPriority >= TALL_TIER_MIN_PRIORITY) gets the
  // stronger AO_ALPHA_TALL instead, reading as a proper cast shadow (the
  // plan's separate "terrain drop shadows" bullet). Folding both into one
  // mechanism -- rather than a second, direction-restricted (S/SE-only)
  // pass specifically for tall terrain -- avoids double-darkening the
  // common case where a tall neighbor already triggers ordinary AO too,
  // and keeps this section a single thing to reason about. Both alphas
  // are tuned to stay weaker than drawUnitShadow so units still read as
  // sitting ABOVE the ground, not level with it (doc/art_style_guide.md
  // SS9's "terrain recedes, units pop" rule).
  //
  // CORRECTED (2026-08-18, user-reported): this used to share
  // TERRAIN_BLEND_FADE_FRACTION (0.42) with the color fringe AND peak at
  // full alpha exactly at the tile edge -- precisely where the fringe
  // itself is ALSO strongest (closest to the neighbor's true, undarkened
  // color). Stacking a 16-30% black overlay right there made the
  // transition zone measurably darker than the neighbor tile it was
  // blending toward (verified: sampling across a hills->mountains edge
  // showed the hills-side pixel immediately before the boundary at ~100
  // brightness, jumping to ~138 one pixel past it into plain mountain --
  // a dark-dip-then-bright-step that reads as a MORE visible seam, not a
  // softened one, exactly the "accented line" reported). Fixed by giving
  // AO its own much shorter reach (AO_FADE_FRACTION, well under the color
  // fringe's 0.42) and much lower peak alphas, so it reads as a faint
  // crease rather than a wash competing with the color blend for the
  // same pixels.
  const AO_FADE_FRACTION = 0.10;
  // DISABLED (2026-08-18, user-directed): the user asked to replace the
  // whole wide-wash blend model with a much simpler thin-seam-only
  // design (see TERRAIN_BLEND_FADE_FRACTION above). AO was a separate
  // depth-cue layer riding the same mechanism and had already been the
  // repeated source of "darker than the tile it's blending into"
  // regressions across three rounds of tuning -- rather than carry that
  // risk into the simplified design too, it's switched off at the root
  // (alpha 0 on both) instead of removed outright, so the whole
  // mechanism (masks, cache, tall-tier logic) stays in place to turn
  // back on/retune later if depth cues are wanted again.
  const AO_ALPHA_NORMAL = 0.0;
  const AO_ALPHA_TALL = 0.0;
  const TALL_TIER_MIN_PRIORITY = 5; // Forest -- see terrain.js's blendPriority comment for the full ordering
  let shadowStamps = null;

  /** Same geometry as buildDirectionalMasks, recolored black, but its own
   *  (shorter) reach -- see the CORRECTED doc comment above for why this
   *  can no longer share TERRAIN_BLEND_FADE_FRACTION with the color
   *  fringe. Separate cache (not a recolor-at-draw-time trick) because
   *  the color fringe cache above already proved out "build once, scale
   *  at draw time" as the right pattern here. */
  function buildShadowStamps() {
    const ts = FRINGE_SIZE;
    const fade = ts * AO_FADE_FRACTION;
    function cardinal(edge) {
      const canvas = document.createElement("canvas");
      canvas.width = ts; canvas.height = ts;
      const c = canvas.getContext("2d");
      const grad = edge === "n" ? c.createLinearGradient(0, 0, 0, fade)
        : edge === "s" ? c.createLinearGradient(0, ts, 0, ts - fade)
        : edge === "e" ? c.createLinearGradient(ts, 0, ts - fade, 0)
        : c.createLinearGradient(0, 0, fade, 0); // w
      grad.addColorStop(0, "rgba(0,0,0,1)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = grad;
      c.fillRect(0, 0, ts, ts);
      return canvas;
    }
    function corner(cnr) {
      const canvas = document.createElement("canvas");
      canvas.width = ts; canvas.height = ts;
      const c = canvas.getContext("2d");
      const cx = cnr.includes("e") ? ts : 0;
      const cy = cnr.includes("s") ? ts : 0;
      // Same reach as the cardinal fade, same reasoning as
      // buildDirectionalMasks' cornerMask above.
      const grad = c.createRadialGradient(cx, cy, 0, cx, cy, fade);
      grad.addColorStop(0, "rgba(0,0,0,1)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      c.fillStyle = grad;
      c.fillRect(0, 0, ts, ts);
      return canvas;
    }
    return {
      n: cardinal("n"), e: cardinal("e"), s: cardinal("s"), w: cardinal("w"),
      ne: corner("ne"), se: corner("se"), sw: corner("sw"), nw: corner("nw"),
    };
  }

  function getShadowStamps() {
    if (!shadowStamps) shadowStamps = buildShadowStamps();
    return shadowStamps;
  }

  /** Draws one direction's AO/shadow stamp, strength chosen by whether
   *  `neighborTile` is in the tall tier (see doc comment above). The
   *  stamp's own gradient already fades 1 -> 0 across its reach;
   *  `ctx.globalAlpha` just scales that peak down to whichever strength
   *  applies, so the SHAPE of the falloff never needs two separate stamp
   *  sets. */
  function drawTerrainAO(ctx, neighborTile, direction, screenX, screenY, ts) {
    const stamp = getShadowStamps()[direction];
    const alpha = window.GameData.TERRAIN[neighborTile.terrain].blendPriority >= TALL_TIER_MIN_PRIORITY
      ? AO_ALPHA_TALL : AO_ALPHA_NORMAL;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.drawImage(stamp, 0, 0, FRINGE_SIZE, FRINGE_SIZE, screenX, screenY, ts, ts);
    ctx.restore();
  }

  /** A neighbor terrain is eligible to blend against this tile's terrain
   *  only if they're on the same "phase" (both water, or both land) --
   *  water<->land is the shoreline overlay's exclusive territory (see the
   *  doc comment above this section). */
  function isBlendEligiblePair(myTerrainId, neighborTerrainId) {
    return window.GameData.TERRAIN[myTerrainId].isWater === window.GameData.TERRAIN[neighborTerrainId].isWater;
  }

  const terrainAverageColorCache = new Map(); // terrainId -> "rgb(r,g,b)", only ever set once resolved -- see doc comment

  /** CORRECTED (2026-08-18, user-reported): the flat-color fix above still
   *  used TERRAIN[id].color for the fringe fill -- but that value is a
   *  seam-hiding BACKING swatch (drawn behind the sprite specifically so
   *  a chroma-key resize seam or a transparent sprite edge doesn't show
   *  the canvas through it, see the live render loop's own "Terrain"
   *  comment), never meant to represent what the tile actually looks
   *  like on screen. For a sprite that's mostly light rock/snow drawn
   *  over a duller gray-tan backing (mountains: color "#8c8368" vs. the
   *  actual art), using the backing swatch as "the tile's color" makes
   *  the fringe visibly mismatch the real tile it's blending toward --
   *  exactly the "still picking up the border color, not the main color"
   *  the user reported.
   *
   *  Fixed by averaging the REAL sprite pixels instead: draws the
   *  terrain's own frame 0 sprite to a scratch canvas, reads every pixel
   *  via getImageData, and means the RGB channels (skipping near-
   *  transparent pixels, which would otherwise pull the average toward
   *  black/gray from empty canvas corners around a non-square silhouette
   *  like a mountain peak). One average per TERRAIN ID, not per variant
   *  -- terrain variants are the same content with cosmetic differences
   *  (per doc/art_style_guide.md, variants exist for repeat-tiling
   *  variety, not different subject matter), so their averages should be
   *  close enough that picking whichever variant happens to be loaded
   *  first isn't worth the complexity of averaging across all of them.
   *  Computed once ever per terrain id (not per direction, unlike the
   *  fringe cache above it feeds) since the color doesn't depend on
   *  which edge it's being applied to. */
  // How much of the sprite frame (centered) gets averaged -- NOT the
  // full frame. Verified empirically (2026-08-18, user-prompted): mountains'
  // full-frame average came out (143,133,106) vs. a 30%-centered-crop
  // average of (157,143,124) -- a real ~12-18 point-per-channel vignette
  // (a darkened rim baked into the art itself, same thing the user
  // separately flagged about terrain art edges in general), pulling the
  // full-frame average toward the rim instead of the tile's actual
  // dominant/main appearance. Plains showed no such gap (near-uniform
  // art); forest's center came out DARKER than its full frame (dense
  // canopy shadow in the middle, lighter gaps nearer the edges) -- but a
  // forest tile's densely-shadowed canopy is exactly what a forest tile
  // is supposed to read as, so a center-weighted sample is the more
  // representative choice there too, not just a mountains-specific fix.
  const TERRAIN_AVERAGE_COLOR_CROP_FRACTION = 0.5;

  function getTerrainAverageColor(terrainId) {
    // Water has no sprite any more (see drawWaterTile) -- its surface color
    // is data, and is exactly what the old sprite average was sampled to.
    const waterHex = window.GameData.TERRAIN[terrainId] && window.GameData.TERRAIN[terrainId].waterColor;
    if (waterHex) {
      return `rgb(${parseInt(waterHex.slice(1, 3), 16)}, ${parseInt(waterHex.slice(3, 5), 16)}, ${parseInt(waterHex.slice(5, 7), 16)})`;
    }
    if (terrainAverageColorCache.has(terrainId)) return terrainAverageColorCache.get(terrainId);
    // No seed argument (not `null` -- pick()'s seed check is `typeof seed
    // === "object"`, which is true for null too, and would then try to
    // use null as a WeakMap key and throw). Omitting it takes pick()'s
    // no-seed path, which just returns variants[0] -- fine here, since
    // every variant of a terrain is the same subject matter with only
    // cosmetic differences (see this function's own doc comment).
    const sprite = window.UI.sprites.pick(`terrain/${terrainId}`);
    if (!sprite) return null; // not loaded yet -- retry next call, see getTerrainFringe's caching guard
    const frame = { sx: 0, sy: 0, sw: sprite.manifest.frameWidth, sh: sprite.manifest.frameHeight };
    const canvas = document.createElement("canvas");
    canvas.width = frame.sw; canvas.height = frame.sh;
    const c = canvas.getContext("2d");
    c.drawImage(sprite.image, frame.sx, frame.sy, frame.sw, frame.sh, 0, 0, frame.sw, frame.sh);
    const cropW = Math.round(frame.sw * TERRAIN_AVERAGE_COLOR_CROP_FRACTION);
    const cropH = Math.round(frame.sh * TERRAIN_AVERAGE_COLOR_CROP_FRACTION);
    const cropX = Math.floor((frame.sw - cropW) / 2);
    const cropY = Math.floor((frame.sh - cropH) / 2);
    const data = c.getImageData(cropX, cropY, cropW, cropH).data;
    let r = 0, g = 0, b = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 10) continue; // skip near-transparent pixels -- e.g. the empty corners around a non-square silhouette
      r += data[i]; g += data[i + 1]; b += data[i + 2]; count++;
    }
    if (count === 0) return null;
    const avg = `rgb(${Math.round(r / count)}, ${Math.round(g / count)}, ${Math.round(b / count)})`;
    terrainAverageColorCache.set(terrainId, avg);
    return avg;
  }

  /** Returns the cached (building it if needed) masked fringe canvas, at
   *  FRINGE_SIZE resolution, for `neighborTerrainId`'s average sprite
   *  color (see getTerrainAverageColor) in the given direction. Takes the
   *  terrain id directly (not a tile object) -- the average color is
   *  computed once per terrain id, not per-tile. Special case (2026-08-18,
   *  user-requested): forest always blends using plains color instead of
   *  its own, for a consistent look across forest edges. */
  function getTerrainFringe(neighborTerrainId, direction) {
    const key = `${neighborTerrainId}|${direction}`;
    const cached = terrainFringeCache.get(key);
    if (cached) return cached;

    // Only cache once a real average color is available -- see
    // getTerrainAverageColor's doc comment. Falling back to the backing
    // color AND caching that fallback would lock the fringe into the
    // wrong color forever once the sprite does load; returning an
    // uncached one-off instead means the next call (next frame) just
    // retries cheaply until the sprite's ready, which given terrain
    // sprites load in preloadAll's `critical` tier is normally just the
    // very first frame or two.
    // Forest uses plains color for blending (user-requested).
    const colorSourceTerrainId = neighborTerrainId === "forest" ? "plains" : neighborTerrainId;
    const avgColor = getTerrainAverageColor(colorSourceTerrainId);
    const mask = getDirectionalMasks()[direction];
    const canvas = document.createElement("canvas");
    canvas.width = FRINGE_SIZE; canvas.height = FRINGE_SIZE;
    const c = canvas.getContext("2d");
    c.fillStyle = avgColor || window.GameData.TERRAIN[colorSourceTerrainId].color;
    c.fillRect(0, 0, FRINGE_SIZE, FRINGE_SIZE);
    c.globalCompositeOperation = "destination-in";
    c.drawImage(mask, 0, 0);
    if (avgColor) {
      terrainFringeCache.set(key, canvas);
      if (terrainFringeCache.size > TERRAIN_FRINGE_CACHE_CAP) {
        terrainFringeCache.delete(terrainFringeCache.keys().next().value); // FIFO eviction -- see the doc comment above this section on why this cap is now moot in practice (at most 72 entries ever) but kept as a safety net
      }
    }
    return canvas;
  }

  // How strongly the color fringe shows at the very tile edge.
  // SIMPLIFIED (2026-08-18, user-directed): changed from symmetric
  // (both sides fade toward each other) to unidirectional (darker
  // color blends into lighter color). Darker terrain shows the blend
  // fringe; lighter terrain remains unblended. This creates a cleaner
  // directional transition.
  const TERRAIN_BLEND_PEAK_ALPHA = 1.0; // Full neighbor color (unidirectional, only darker side blends)

  /** Calculate perceived brightness/luminance of an RGB color string.
   *  Used to determine blending direction: darker colors blend into
   *  lighter colors. */
  function getColorLuminance(rgbString) {
    if (!rgbString || typeof rgbString !== "string") return 0;
    const match = rgbString.match(/\d+/g);
    if (!match || match.length < 3) return 0;
    const [r, g, b] = match.slice(0, 3).map(Number);
    // Standard luminance formula: 0.299*R + 0.587*G + 0.114*B
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  /** 8-neighbour blend candidates for tile (x,y): for each direction,
   *  either `{tile, higherPriority}` for a differing, phase-eligible
   *  neighbor, or null. The color fringe now draws for ANY differing
   *  neighbor (see TERRAIN_BLEND_PEAK_ALPHA above) -- `higherPriority`
   *  is kept only to gate the AO/shadow depth cue below, which SHOULD
   *  stay directional (a taller neighbor casts a shadow on a shorter
   *  one, not the other way around) even though the color blend no
   *  longer is. `getNeighborTile(tx, ty)` must bounds-check and return a
   *  tile-like object ({terrain: ...}) or null/undefined for out-of-
   *  bounds/unknown -- same convention shoreConnections' hasLandAt
   *  uses, generalized to carry the tile object plus this one extra
   *  flag instead of a plain yes/no. */
  function terrainBlendCandidates(getNeighborTile, tile, x, y) {
    const myDef = window.GameData.TERRAIN[tile.terrain];
    const dirs = { n: [0, -1], e: [1, 0], s: [0, 1], w: [-1, 0], ne: [1, -1], se: [1, 1], sw: [-1, 1], nw: [-1, -1] };
    const result = {};
    for (const [d, [dx, dy]] of Object.entries(dirs)) {
      const nb = getNeighborTile(x + dx, y + dy);
      if (!nb) { result[d] = null; continue; }
      const nbDef = window.GameData.TERRAIN[nb.terrain];
      const eligible = nb.terrain !== tile.terrain && isBlendEligiblePair(tile.terrain, nb.terrain);
      result[d] = eligible ? { tile: nb, higherPriority: nbDef.blendPriority > myDef.blendPriority } : null;
    }
    return result;
  }

  /** Draws both the color fringe (SS2b, now unidirectional -- darker
   *  into lighter, see TERRAIN_BLEND_PEAK_ALPHA) and the AO/shadow stamp
   *  (SS2c, still directional) for one qualifying direction -- shadow
   *  drawn AFTER the fringe so it reads as falling ACROSS the blended
   *  transition, not underneath it. Only draws the fringe if the neighbor
   *  is lighter (higher luminance) than the current tile. */
  function drawTerrainBlendAndAO(ctx, candidate, direction, screenX, screenY, ts, currentTile) {
    // Unidirectional blending: only blend if neighbor is lighter than current tile
    const neighborColor = getTerrainAverageColor(candidate.tile.terrain);
    const currentColor = getTerrainAverageColor(currentTile.terrain);
    const neighborLuminance = getColorLuminance(neighborColor || window.GameData.TERRAIN[candidate.tile.terrain].color);
    const currentLuminance = getColorLuminance(currentColor || window.GameData.TERRAIN[currentTile.terrain].color);

    // Only draw fringe if neighbor is lighter (darker tile blends into lighter)
    if (neighborLuminance > currentLuminance) {
      const fringe = getTerrainFringe(candidate.tile.terrain, direction);
      if (fringe) {
        ctx.save();
        ctx.globalAlpha = TERRAIN_BLEND_PEAK_ALPHA;
        ctx.drawImage(fringe, 0, 0, FRINGE_SIZE, FRINGE_SIZE, screenX, screenY, ts, ts);
        ctx.restore();
      }
    }
    if (candidate.higherPriority) drawTerrainAO(ctx, candidate.tile, direction, screenX, screenY, ts);
  }

  /** Draws every qualifying fringe for one tile from precomputed
   *  `candidates` (see terrainBlendCandidates) -- all 4 cardinals
   *  unconditionally, and a corner ONLY when it's a PURELY diagonal
   *  touch (neither adjacent cardinal is ALSO a differing neighbor),
   *  same "avoid muddying two different textures overlapping" reasoning
   *  drawShoreOverlay's corner handling uses. Now unidirectional: darker
   *  terrain blends into lighter terrain. */
  function drawTerrainBlend(ctx, candidates, screenX, screenY, ts, currentTile) {
    for (const d of ["n", "e", "s", "w"]) {
      const c = candidates[d];
      if (!c) continue;
      drawTerrainBlendAndAO(ctx, c, d, screenX, screenY, ts, currentTile);
    }
    const corners = { ne: ["n", "e"], se: ["s", "e"], sw: ["s", "w"], nw: ["n", "w"] };
    for (const [d, [a, b]] of Object.entries(corners)) {
      if (candidates[d] && !candidates[a] && !candidates[b]) {
        drawTerrainBlendAndAO(ctx, candidates[d], d, screenX, screenY, ts, currentTile);
      }
    }
  }

  function fullVisibilitySet(map) {
    const s = new Set();
    for (let i = 0; i < map.tiles.length; i++) s.add(i);
    return s;
  }

  /**
   * Spectator-mode visibility: no single civ's vision to render, so it's
   * driven by the Fog of War panel (Interface menu, spectator games only --
   * see main.js's setupFogControls). "off" is the traditional spectator
   * god's-eye view (whole map); "all"/"selected" instead union together the
   * real per-civ visibility sets (gameState.visibility, same data ai.js
   * itself is limited to) for every civ, or just the checked ones, so a
   * spectator can audit what a given set of civs would actually see.
   */
  function spectatorVisibilitySet(gameState, viewState) {
    const mode = viewState.fogMode || "off";
    if (mode === "off") return fullVisibilitySet(gameState.map);
    const civIds = mode === "selected"
      ? [...(viewState.fogCivIds || [])]
      : Object.keys(gameState.civs);
    const union = new Set();
    for (const civId of civIds) {
      const vis = gameState.visibility[civId];
      if (vis) for (const idx of vis) union.add(idx);
    }
    return union;
  }

  /** Spectator equivalent of gameState.explored[humanCivId] -- union of every
   *  selected civ's persistent explored set. Unused (never consulted) when
   *  fogMode is "off" since spectatorVisibilitySet already marks every tile
   *  visible in that mode. */
  function spectatorExploredSet(gameState, viewState) {
    const mode = viewState.fogMode || "off";
    if (mode === "off") return new Set();
    const civIds = mode === "selected"
      ? [...(viewState.fogCivIds || [])]
      : Object.keys(gameState.civs);
    const union = new Set();
    for (const civId of civIds) {
      const exp = gameState.explored?.[civId];
      if (exp) for (const idx of exp) union.add(idx);
    }
    return union;
  }

  /** Spectator equivalent of gameState.tileMemory[humanCivId] -- merges every
   *  selected civ's remembered-tile snapshots. Where two civs remember the
   *  same tile differently, the more recently-updated snapshot (higher
   *  turnNumber) wins, so the view always reflects the freshest information
   *  any of the selected civs actually has. */
  function spectatorMemory(gameState, viewState) {
    const mode = viewState.fogMode || "off";
    if (mode === "off") return {};
    const civIds = mode === "selected"
      ? [...(viewState.fogCivIds || [])]
      : Object.keys(gameState.civs);
    const merged = {};
    for (const civId of civIds) {
      const mem = gameState.tileMemory?.[civId];
      if (!mem) continue;
      for (const idxKey of Object.keys(mem)) {
        const entry = mem[idxKey];
        const existing = merged[idxKey];
        if (!existing || (entry.turnNumber || 0) >= (existing.turnNumber || 0)) merged[idxKey] = entry;
      }
    }
    return merged;
  }

  /**
   * Draws an explored-but-not-currently-visible tile from its remembered
   * snapshot (see turns.js's refreshVisibility) instead of live tile data --
   * terrain/road/river/resource/ruin plus a dimmed city/structure marker if
   * one was there when last observed. Never draws units (those are never
   * snapshotted -- unit positions/movement only ever render when currently
   * visible). mapstyle.js's fog layer then dims it, so it reads as visibly
   * "remembered, possibly stale" rather than currently seen.
   */
  function drawRememberedTile(ctx, screenX, screenY, ts, snapshot, roadConn, x, y, showGrid, deferredIcons, mapSeed) {
    if (!snapshot) {
      // Explored should always have a matching memory entry, but fall back
      // to plain fog rather than throw if the two ever disagree.
      ctx.fillStyle = window.GameConfig.view.mapStyle.fog.color;
      ctx.fillRect(screenX, screenY, ts, ts);
      return;
    }

    // Deferred + dimmed inline, same reasoning as the resource/ruin icons just
    // below: deferring avoids the clipping problem, but skips the fog layer's
    // dimming, so the "stale memory" dim is applied by hand inside the closure
    // instead.
    const peak = tallPeakImage(snapshot, x, y, mapSeed);
    if (peak) {
      castTallTerrainShadow(peak, screenX, screenY, ts);
      deferredIcons.push(() => {
        const prevAlpha = ctx.globalAlpha;
        ctx.globalAlpha = prevAlpha * 0.6;
        drawTallTerrainSprite(ctx, peak, screenX, screenY, ts);
        ctx.globalAlpha = prevAlpha;
      });
    }

    if (snapshot.hasRoad) {
      drawRoadOverlay(ctx, screenX, screenY, ts, roadConn || {});
    }

    // Resource/ruin draws are deferred to the same post-grid flush pass as
    // the live tile loop (see render()'s deferredIcons), for the same
    // clipping reason -- an oversized icon here would otherwise get painted
    // over by the next tile's terrain fill. That pass runs after the fog
    // layer that dims remembered ground, so the icon would come out at full
    // strength -- dim it directly via globalAlpha instead, to keep the same
    // "this is a stale memory, not live" look.
    if (snapshot.resource) {
      const resSprite = window.UI.sprites.pick(`enhancement/resource_${snapshot.resource}`, snapshot);
      if (resSprite) {
        const f = window.UI.sprites.currentFrame(resSprite.manifest, "idle", snapshot);
        const resDef = window.GameData.RESOURCES[snapshot.resource];
        const iconScale = (resDef && resDef.iconScale) || 1.0;
        const sz = ts * iconScale;
        const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
        deferredIcons.push(() => {
          const prevAlpha = ctx.globalAlpha;
          ctx.globalAlpha = prevAlpha * 0.6;
          ctx.drawImage(resSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz);
          ctx.globalAlpha = prevAlpha;
        });
      } else {
        deferredIcons.push(() => {
          ctx.fillStyle = "#f0d060";
          ctx.beginPath();
          ctx.arc(screenX + ts * 0.75, screenY + ts * 0.25, Math.max(1.5, ts * 0.09), 0, Math.PI * 2);
          ctx.fill();
        });
      }
    }

    if (snapshot.items && snapshot.items.length) {
      drawGroundItems(ctx, snapshot.items, snapshot, screenX, screenY, ts, x, y, deferredIcons, true);
    }

    if (snapshot.isRuin) {
      const ruinSprite = window.UI.sprites.pick("enhancement/ruin", snapshot);
      if (ruinSprite) {
        const f = window.UI.sprites.currentFrame(ruinSprite.manifest, "idle", snapshot);
        const sz = ts * RUIN_ICON_SCALE;
        const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
        deferredIcons.push(() => {
          const prevAlpha = ctx.globalAlpha;
          ctx.globalAlpha = prevAlpha * 0.6;
          ctx.drawImage(ruinSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz);
          ctx.globalAlpha = prevAlpha;
        });
      } else {
        deferredIcons.push(() => {
          ctx.fillStyle = "#b08060";
          ctx.font = `${Math.max(8, ts * 0.36)}px monospace`;
          ctx.fillText("?", screenX + ts / 2 - ts * 0.11, screenY + ts / 2 + ts * 0.11);
        });
      }
    }

    if (snapshot.isCave) {
      const caveSprite = window.UI.sprites.pick("enhancement/cave", snapshot);
      if (caveSprite) {
        const f = window.UI.sprites.currentFrame(caveSprite.manifest, "idle", snapshot);
        const sz = ts * CAVE_ICON_SCALE;
        const { boxX, boxY } = tileIconBox(screenX, screenY, ts, sz, x, y);
        deferredIcons.push(() => {
          const prevAlpha = ctx.globalAlpha;
          ctx.globalAlpha = prevAlpha * 0.6;
          ctx.drawImage(caveSprite.image, f.sx, f.sy, f.sw, f.sh, boxX, boxY, sz, sz);
          ctx.globalAlpha = prevAlpha;
        });
      } else {
        deferredIcons.push(() => {
          ctx.fillStyle = "#8080b0";
          ctx.font = `${Math.max(8, ts * 0.36)}px monospace`;
          ctx.fillText("?", screenX + ts / 2 - ts * 0.11, screenY + ts / 2 + ts * 0.11);
        });
      }
    }

    // Last-known city/structure occupant -- a simplified dimmed marker, not
    // the live sprite/HP-bar treatment, since this may well be stale.
    if (snapshot.city) {
      const race = window.GameData.getRace(snapshot.city.raceId);
      const cx = screenX + ts / 2, cy = screenY + ts / 2;
      ctx.fillStyle = overlays.hexToRgba(race.color, 0.4);
      ctx.beginPath();
      ctx.arc(cx, cy, ts * 0.32, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.65)";
      ctx.font = `bold ${Math.max(6, ts * 0.22)}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(snapshot.city.population), cx, cy);
    } else if (snapshot.structure) {
      const race = window.GameData.getRace(snapshot.structure.raceId);
      const pad = ts * 0.22;
      ctx.fillStyle = overlays.hexToRgba(race.color, 0.35);
      ctx.fillRect(screenX + pad, screenY + pad, ts - pad * 2, ts - pad * 2);
    }

    // The dimming that marks this tile as remembered rather than in view is
    // part of mapstyle.js's fog layer, drawn over the whole grid afterwards
    // so it can fade across the edge of sight instead of stopping at a square.
    // Grid line is toggleable via the Interface menu, same as the live one.
    if (showGrid) {
      ctx.strokeStyle = "rgba(0,0,0,0.3)";
      ctx.lineWidth = 1;
      ctx.strokeRect(screenX, screenY, ts, ts);
    }
  }

  /** Converts a screen pixel coordinate to tile (x,y), or null if out of bounds */
  function screenToTile(px, py, viewState, map) {
    const ts = TILE_SIZE * (viewState.zoomLevel || 1);
    const x = Math.floor((px + (viewState.scrollX || 0)) / ts);
    const y = Math.floor((py + (viewState.scrollY || 0)) / ts);
    if (x < 0 || x >= map.width || y < 0 || y >= map.height) return null;
    return { x, y };
  }

  /** Whether tile (x,y) currently falls within the camera viewport -- the
   *  exact same on-screen test the main draw loop (above) uses to skip
   *  rendering off-screen tiles, factored out so other systems can ask "is
   *  this actually visible right now" without duplicating the scroll/zoom/
   *  clamp math (e.g. main.js's sfx visibility gating, which skips playing a
   *  unit's sound if it's off-screen). A pure query -- unlike render(), it
   *  does NOT clamp/mutate viewState.scrollX/Y. */
  function isTileOnScreen(x, y, canvas, gameState, viewState) {
    const { map } = gameState;
    const ts = Math.round(TILE_SIZE * (viewState.zoomLevel || 1));
    const clamped = clampOffset(viewState.scrollX || 0, viewState.scrollY || 0, canvas, map, ts);
    const offsetX = -Math.round(clamped.x);
    const offsetY = -Math.round(clamped.y);
    const screenX = x * ts + offsetX;
    const screenY = y * ts + offsetY;
    return !(screenX < -ts || screenX > cssW(canvas) || screenY < -ts || screenY > cssH(canvas));
  }

  /**
   * The CENTER of tile (x,y) in pixels relative to the map canvas's own top-
   * left -- the anchor a DOM overlay positioned inside .map-area needs (see
   * js/ui/ringmenu.js). Pure, like isTileOnScreen above: it does NOT clamp or
   * mutate viewState.scrollX/Y the way render() does.
   *
   * Deliberately duplicates render()'s ts/offset derivation rather than
   * inverting screenToTile, which looks like the obvious way to do this and
   * is wrong: screenToTile uses the UNROUNDED
   * tile size, while everything actually drawn uses Math.round(ts) and a
   * rounded offset (see render()'s own comment on why). At zoom 1.37 that's
   * 71.24 vs 71 px per tile -- a drift that accumulates across the map, so a
   * ring anchored from the inverse would sit visibly off the sprite it
   * belongs to. Anchor from what's drawn, not from what's hit-tested.
   *
   * Returns { x, y, ts } -- ts comes along because callers sizing themselves
   * against the tile (a ring radius, a highlight circle) all need it and
   * would otherwise recompute the same rounding a third time.
   */
  function tileCenterOnMap(x, y, canvas, gameState, viewState) {
    const ts = Math.round(TILE_SIZE * (viewState.zoomLevel || 1));
    const clamped = clampOffset(viewState.scrollX || 0, viewState.scrollY || 0, canvas, gameState.map, ts);
    return {
      x: (x + 0.5) * ts - Math.round(clamped.x),
      y: (y + 0.5) * ts - Math.round(clamped.y),
      ts,
    };
  }

  window.UI.render = {
    render, screenToTile, isTileOnScreen, tileCenterOnMap, fullVisibilitySet, getVisualPos,
    drawWaterTile,
    get TILE_SIZE() { return TILE_SIZE; },
    MIN_ZOOM, MAX_ZOOM,
  };
})();
