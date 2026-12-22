/**
 * WORLD GENERATION ENGINE
 * ------------------------
 * Implements: elevation noise -> terrain classification, climate (moisture +
 * temperature) -> land terrain typing, connectivity/min-landmass enforcement,
 * resource placement, simplified river generation, ruin placement.
 *
 * See realms_of_influence_terrain_generation.md and the ruins addendum for
 * full design rationale. This is a real implementation of that pipeline,
 * using a hand-rolled value-noise function (no external noise library
 * dependency, to keep this a zero-build-step vanilla JS project).
 */

window.GameEngine = window.GameEngine || {};

(function () {
  const TERRAIN = window.GameData.TERRAIN;
  const RESOURCES = window.GameData.RESOURCES;

  // --- Seeded PRNG (mulberry32) so maps are reproducible from a seed ---
  function makeRng(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // --- Simple 2D value noise (not true Simplex, but produces comparable
  //     smooth, multi-octave terrain without an external dependency) ---
  function makeValueNoise(rng) {
    const gridSize = 256;
    const grad = new Float32Array(gridSize * gridSize);
    // Centered gradients (-1..1, not 0..1) -- critical for multi-octave
    // summing to preserve variance rather than regressing toward the mean.
    // (Found via testing: 0..1 gradients made every map ~85-95% land with
    // only one giant connected landmass, which contradicted the intended
    // multi-continent world shape entirely.)
    for (let i = 0; i < grad.length; i++) grad[i] = rng() * 2 - 1;

    function sample(x, y) {
      const xi = Math.floor(x) & (gridSize - 1);
      const yi = Math.floor(y) & (gridSize - 1);
      const xf = x - Math.floor(x);
      const yf = y - Math.floor(y);
      const x1 = (xi + 1) & (gridSize - 1);
      const y1 = (yi + 1) & (gridSize - 1);

      const v00 = grad[yi * gridSize + xi];
      const v10 = grad[yi * gridSize + x1];
      const v01 = grad[y1 * gridSize + xi];
      const v11 = grad[y1 * gridSize + x1];

      const sx = xf * xf * (3 - 2 * xf); // smoothstep
      const sy = yf * yf * (3 - 2 * yf);

      const top = v00 + sx * (v10 - v00);
      const bottom = v01 + sx * (v11 - v01);
      return top + sy * (bottom - top);
    }

    // Multi-octave wrapper. persistence=0.55 (not the more common 0.5)
    // tested as giving slightly more high-frequency detail without losing
    // the large-scale landmass shapes that low frequency provides.
    return function octaveNoise(x, y, scale, octaves = 4, persistence = 0.55) {
      let value = 0, amplitude = 1, frequency = scale, maxAmp = 0;
      for (let o = 0; o < octaves; o++) {
        value += sample(x * frequency, y * frequency) * amplitude;
        maxAmp += amplitude;
        amplitude *= persistence;
        frequency *= 2;
      }
      return (value / maxAmp + 1) / 2; // remap from ~-1..1 back to 0..1
    };
  }

  /** Per-worldType tuning for the water-threshold/elevation-frequency logic
   *  just below (see WORLD_TYPES' own doc comment). "continent" is the
   *  original, unparametrized behavior (WATER_REDUCTION 0.3, elevation
   *  scale 0.07) -- every other entry is defined relative to it so a design
   *  tweak to continent's own numbers propagates sensibly rather than
   *  silently decoupling the four types. */
  //
  // riverTileShare: fraction of a landmass's tiles that generateRivers aims
  // to leave carrying a river. Per-type rather than one global number
  // because the four types historically ended up with quite different river
  // densities, and those values are what the game's yields and AI
  // settle-scoring were tuned against -- every one here is the measured
  // output of the pre-2026-09-09 generator on that world type (12 seeds
  // each), and both generators since have been held to them. islands' near-
  // zero value is not a design statement so much as a preserved artifact:
  // its landmasses are small enough that the old floor(tiles / 150) count
  // was almost always 0, and deliberately giving islands rivers is a design
  // question for another day, not something to change by accident here.
  const WORLD_TYPE_CONFIG = {
    // waterMode "reduce": same empirical-percentile technique as the
    // original code -- shrink THIS map's own old-cutoff water count by a
    // fraction, rather than targeting an absolute tile count, so it stays
    // robust to a given seed's actual noise distribution.
    continent: { elevationScale: 0.07, elevationOctaves: 4, waterMode: "reduce", waterReduction: 0.3, riverTileShare: 0.125 },
    // "+15% water tiles from current" (2026-08-19, user-directed): current
    // == continent's own resulting water count (oldWaterCount * 0.7), so
    // the equivalent single reduction fraction is 1 - 0.7*1.15.
    normal: { elevationScale: 0.07, elevationOctaves: 4, waterMode: "reduce", waterReduction: 1 - 0.7 * 1.15, riverTileShare: 0.111 },
    // Islands need BOTH more water AND smaller, more numerous landmasses --
    // reduce alone would just shrink the same few continents, not fragment
    // them. waterMode "fraction" targets an absolute share of the whole
    // map instead of a relative reduction (a single continent's worth of
    // land pushed that low would read as "one small landmass", not
    // "archipelago"). elevationScale more than triples the noise frequency
    // AND elevationOctaves drops from 4 to 2 -- fewer octaves means less of
    // the low-frequency "continent-shaped" component that otherwise still
    // dominates the overall land layout even at a higher base frequency
    // (found via testing: scale alone still produced an occasional
    // 200+-tile landmass every few seeds, because octaves 3-4 kept adding
    // back broad, low-frequency structure on top of the higher-frequency
    // detail). With just 2 octaves at this frequency, high ground breaks
    // into many separate small bumps instead of one connected shape --
    // enforceMinimumLandmassSize's existing 13-tile floor (one city plus a
    // spare open tile) then does the rest of the "1-2 cities each" sizing
    // for free.
    islands: { elevationScale: 0.30, elevationOctaves: 2, waterMode: "fraction", waterFraction: 0.72, riverTileShare: 0.002 },
    // waterMode "none": every tile skips the ocean/coast branch entirely
    // (see LAND_CUT/OCEAN_CUT below) and falls through to the ordinary
    // land classification, so this reuses the whole Tundra/Mountains/Hills/
    // climate pipeline as-is rather than needing a separate "convert water
    // to land" pass after the fact.
    noWater: { elevationScale: 0.07, elevationOctaves: 4, waterMode: "none", riverTileShare: 0.191 },
  };

  /**
   * Generates a full map. Returns { width, height, tiles, seed }.
   * tiles is a flat array of tile objects, index = y*width + x.
   * worldType selects one of WORLD_TYPE_CONFIG's keys (default "continent",
   * today's original behavior, unchanged) -- see main.js's Game Options
   * "World Type" slider.
   */
  function generateMap(width, height, seed, worldType, numCivs) {
    const typeConfig = WORLD_TYPE_CONFIG[worldType] || WORLD_TYPE_CONFIG.continent;
    const rng = makeRng(seed);
    const elevationNoise = makeValueNoise(rng);
    const moistureNoise = makeValueNoise(rng); // independent gradient set
    const tempNoise = makeValueNoise(rng);     // perturbation for polar boundary

    const tiles = new Array(width * height);

    // --- Pass 1: sample elevation/moisture/temperature for every tile ---
    const elevArr = new Float32Array(width * height);
    const moistArr = new Float32Array(width * height);
    const tempArr = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        elevArr[idx] = elevationNoise(x, y, typeConfig.elevationScale, typeConfig.elevationOctaves, 0.55);
        moistArr[idx] = moistureNoise(x, y, 0.06, 3, 0.55);
        // Base temperature from latitude, plus a low-frequency noise offset so
        // the tundra boundary is irregular rather than a straight horizontal line.
        const latTemp = 1.0 - Math.pow(Math.abs(y - height / 2) / (height / 2), 1.8);
        // Higher noise frequency (0.10 vs 0.04) gives ~10-tile feature widths instead of
        // ~25-tile widths, producing a visibly jagged polar border rather than a smooth line.
        // Larger magnitude (0.28 vs 0.18) creates deeper finger-like protrusions.
        const jitter = tempNoise(x, y, 0.10, 3, 0.55) * 0.28;
        tempArr[idx] = Math.max(0, Math.min(1, latTemp + jitter));
      }
    }

    // --- Water (Ocean+Coast) share, relative to the fixed cutoffs
    // (0.415/0.455) -- empirical-percentile technique, same as the rest of
    // this file: measure what this map's actual water count would be under
    // those fixed cutoffs, then find the elevation values that leave only
    // the worldType's own target fraction of that, preserving the existing
    // ocean:coast SPLIT. Per-map percentile target rather than a fixed
    // constant, same reasoning as why mountainThresh/hillThresh/etc. aren't
    // fixed constants either. See WORLD_TYPE_CONFIG for what each type
    // actually targets.
    const OLD_OCEAN_CUT = 0.415, OLD_LAND_CUT = 0.455;
    const allElevsAsc = Array.from(elevArr).sort((a, b) => a - b);
    const oldWaterRank = allElevsAsc.findIndex((e) => e >= OLD_LAND_CUT);
    const oldWaterCount = oldWaterRank === -1 ? allElevsAsc.length : oldWaterRank;
    const oldOceanRank = allElevsAsc.findIndex((e) => e >= OLD_OCEAN_CUT);
    const oldOceanCount = oldOceanRank === -1 ? oldWaterCount : oldOceanRank;
    const oceanShareOfWater = oldWaterCount > 0 ? oldOceanCount / oldWaterCount : 0.5;

    let LAND_CUT, OCEAN_CUT;
    if (typeConfig.waterMode === "none") {
      // Every real elevation value is >= 0 after the noise remap (see
      // makeValueNoise's octaveNoise) -- a cutoff below that never matches,
      // so every tile falls through to the ordinary land classification.
      LAND_CUT = -1;
      OCEAN_CUT = -1;
    } else {
      const newWaterCount = typeConfig.waterMode === "fraction"
        ? Math.round(allElevsAsc.length * typeConfig.waterFraction)
        : Math.round(oldWaterCount * (1 - typeConfig.waterReduction));
      const newOceanCount = Math.round(newWaterCount * oceanShareOfWater);
      LAND_CUT = allElevsAsc[newWaterCount] ?? OLD_LAND_CUT;
      OCEAN_CUT = allElevsAsc[newOceanCount] ?? OLD_OCEAN_CUT;
    }

    // --- TUNDRA stays a pure latitude/temperature rule, kept at the poles
    // rather than equalized like the other land types below. Checked FIRST
    // for land tiles, ahead of elevation -- a cold, high-elevation tile is
    // Tundra, not Mountains/Hills. This decouples Tundra's land-share into a
    // clean, independent quantity driven purely by the latitude noise, which
    // is what makes the six-way equalization below solvable at all: Tundra's
    // share isn't a target, it's just whatever the polar band naturally is,
    // and the other six types split whatever land is left.
    const TUNDRA_TEMP_CUT = 0.38;

    // --- Roughly-equal land distribution across the six non-Tundra types
    // (Mountains, Hills, Plains, Forest, Desert, Swamp) -- each targets
    // ~1/6 of the non-Tundra land pool, via the same empirical-percentile
    // technique this file uses elsewhere (a noise distribution's actual
    // shape rarely lines up with a hand-picked cutoff, so thresholds are
    // derived from THIS map's own tile population instead of a constant).
    // Elevation still picks Mountains/Hills first, THEN climate (temperature
    // band + moisture) splits the rest into Plains/Forest/Desert/Swamp.
    const equalizablePool = [];
    let totalLandCount = 0;
    for (let i = 0; i < elevArr.length; i++) {
      if (elevArr[i] < LAND_CUT) continue; // water
      totalLandCount++;
      if (tempArr[i] <= TUNDRA_TEMP_CUT) continue; // polar land -- always Tundra, excluded from equalization
      equalizablePool.push(i);
    }
    const NUM_EQUAL_TYPES = 6; // Mountains, Hills, Plains, Forest, Desert, Swamp
    const basePerType = equalizablePool.length / NUM_EQUAL_TYPES; // even 1/6-each baseline

    // Mountains deliberately undershoots that baseline -- impassable terrain
    // covering a full 1/6 of non-Tundra land feels like too much.
    // MOUNTAIN_SHARE_REDUCTION is a percentage-POINT cut against TOTAL land,
    // converted to a tile count and redistributed evenly across the other
    // five types so Hills/Plains/Forest/Desert/Swamp stay roughly even with
    // EACH OTHER, just each a little bigger to absorb what Mountains gave up.
    const MOUNTAIN_SHARE_REDUCTION = 0.06;
    const mountainReductionCount = MOUNTAIN_SHARE_REDUCTION * totalLandCount;
    const mountainTarget = Math.max(0, basePerType - mountainReductionCount);
    const otherTarget = basePerType + (basePerType - mountainTarget) / 5;

    const poolElevsDesc = equalizablePool.map((i) => elevArr[i]).sort((a, b) => b - a);
    const mountainThresh = poolElevsDesc[Math.floor(mountainTarget)] ?? 0.88;
    const hillThresh     = poolElevsDesc[Math.floor(mountainTarget + otherTarget)] ?? 0.78;

    // Flat (non-Mountains, non-Hills) pool tiles, split by the same hot/
    // temperate temperature band classifyClimate already keys off of.
    const hotMoist = [], temperateMoist = [];
    for (const i of equalizablePool) {
      if (elevArr[i] >= hillThresh) continue; // already Mountains/Hills
      if (tempArr[i] > 0.66) hotMoist.push(moistArr[i]);
      else temperateMoist.push(moistArr[i]); // temp > TUNDRA_TEMP_CUT guaranteed by pool membership
    }
    hotMoist.sort((a, b) => a - b);        // ascending: dry -> wet
    temperateMoist.sort((a, b) => a - b);

    // Hot band has 3 outcomes (Desert/Plains/Swamp): Desert takes the
    // driest slice, Swamp the wettest, Plains whatever's left in the
    // middle. Desert/Swamp each target otherTarget tiles out of the
    // WHOLE pool, not just this band (otherTarget, not basePerType --
    // see the Mountains reduction above, whose freed share these five
    // types absorb), so their in-band fraction is otherTarget/hotMoist.length
    // -- capped at 45% each so the two can never consume an entire
    // (possibly small) hot band and squeeze Plains out of it completely.
    let desertCut = 0.33, swampCut = 0.66;
    if (hotMoist.length > 0) {
      const edgeFrac = Math.min(0.45, otherTarget / hotMoist.length);
      const desertIdx = Math.max(0, Math.round(hotMoist.length * edgeFrac) - 1);
      const swampIdx = Math.min(hotMoist.length - 1, hotMoist.length - Math.round(hotMoist.length * edgeFrac));
      desertCut = hotMoist[desertIdx];
      swampCut = hotMoist[Math.max(desertIdx, swampIdx)];
    }

    // Temperate band has 2 outcomes (Plains/Forest): Forest takes the
    // wettest slice (same direction as the original design), Plains the
    // rest. Forest targets otherTarget out of the whole pool, capped at
    // 90% of the band so a tiny temperate band can't go 100% Forest.
    let forestCut = 0.66;
    if (temperateMoist.length > 0) {
      const forestFrac = Math.min(0.9, otherTarget / temperateMoist.length);
      const forestIdx = Math.max(0, temperateMoist.length - Math.round(temperateMoist.length * forestFrac));
      forestCut = temperateMoist[Math.min(temperateMoist.length - 1, forestIdx)];
    }

    // --- Pass 2: classify terrain using percentile-derived thresholds ---
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const elevation = elevArr[idx];
        const moisture  = moistArr[idx];
        const temperature = tempArr[idx];

        // Ocean/coast cutoffs are OCEAN_CUT/LAND_CUT, computed once above
        // per-map to target less total water than the fixed 0.415/0.455
        // baseline (see WATER_REDUCTION above).
        let terrainId;
        if (elevation < OCEAN_CUT) terrainId = "ocean";
        else if (elevation < LAND_CUT) terrainId = "coast";
        else if (temperature <= TUNDRA_TEMP_CUT) terrainId = "tundra";
        else if (elevation >= mountainThresh) terrainId = "mountains";
        else if (elevation >= hillThresh) terrainId = "hills";
        else {
          terrainId = classifyClimate(temperature, moisture, desertCut, swampCut, forestCut);
        }

        tiles[idx] = {
          x, y, terrain: terrainId,
          resource: null, hasRoad: false, hasRiver: { n: false, s: false, e: false, w: false },
          /** Downstream cardinal edge, set by generateRivers on river tiles
           *  only -- drives the 2D flow animation. Null on every dry tile,
           *  and absent entirely from saves made before 2026-09-09 (see
           *  rivers.js findLinks for how it is drawn without). */
          riverFlowTo: null,
          isRuin: false, landmassId: -1,
          isCave: false, caveLinkX: -1, caveLinkY: -1,
          ownerCivId: null, status: "neutral", contestedTurns: 0,
          tallMountainEligible: false,
        };
      }
    }

    // --- Step 4a: no tile fully walled in by Mountains ---
    // Before landmass sizing below: whether a demoted ring tile survives
    // enforceMinimumLandmassSize is irrelevant to it (Mountains and Hills are
    // both land for flood-fill purposes -- this never changes which tiles
    // ARE land, only which land tiles are Mountains), but running it first
    // keeps this as a pure extension of Pass 2's own classification, before
    // any other step starts reasoning about the terrain map's shape.
    breakMountainRings(tiles, width, height, elevArr);

    // --- Step 4b: mark interior tiles of large mountain ranges eligible for
    // the occasional tall/overhanging peak sprite. Purely geographic --
    // render.js still rolls the actual rarity per eligible tile at render
    // time; this pass only decides which tiles are ALLOWED to roll at all,
    // so a small mountain patch or the edge of a large range never gets the
    // dramatic overhang treatment, only tiles buried well inside a genuinely
    // large contiguous range. Run after breakMountainRings so it sees the
    // final mountain layout, not one that's about to lose edge tiles to the
    // ring fix.
    markTallMountainEligibility(tiles, width, height);

    // --- Step 5: connectivity + Step 5a: minimum landmass size enforcement ---
    // A landmass has to be able to hold at least one city plus a spare open
    // tile around it (see ai.js's landmassHasSpareOpenTile) for an invader to
    // ever have somewhere to land -- too small and the wall-saturation fix
    // there couldn't leave a gap even if it wanted to.
    let landmasses = findLandmasses(tiles, width, height);
    landmasses = enforceMinimumLandmassSize(tiles, landmasses, 13);

    // Stamp landmassId onto each tile so island/mainland logic (e.g. ai.js
    // restricting a pioneer's settle search to its own landmass) can tell
    // which tiles are reachable on foot from which.
    for (let lmIdx = 0; lmIdx < landmasses.length; lmIdx++) {
      for (const tileIdx of landmasses[lmIdx]) {
        tiles[tileIdx].landmassId = lmIdx;
      }
    }

    // --- Step 6: resource placement + fairness pass ---
    placeResources(tiles, width, height, rng, landmasses);

    // --- Step 7: rivers ---
    generateRivers(tiles, width, height, landmasses, elevArr, seed,
      typeConfig.riverTileShare ?? WORLD_TYPE_CONFIG.continent.riverTileShare);

    // --- Ruins (guaranteed minimum per landmass, land-only, never on water) ---
    placeRuins(tiles, width, height, rng, landmasses);

    // --- Caves (2-3 linked pairs per map, land-only, never on water; plus a
    //     guaranteed island-to-mainland link for every landmass a kingdom
    //     actually starts on) ---
    placeCaves(tiles, width, height, rng, landmasses, numCivs || 1);

    return { width, height, tiles, seed, landmasses };
  }

  /** Per terrain doc §3.3 lookup table -- desertCut/swampCut/forestCut are
   *  the percentile-derived Plains-band cutoffs computed per-map above
   *  (replacing the old fixed 0.33/0.66 literals) so Plains lands close to
   *  TARGET_PLAINS_FRACTION of land regardless of this seed's actual
   *  moisture distribution. */
  function classifyClimate(temperature, moisture, desertCut = 0.33, swampCut = 0.66, forestCut = 0.66) {
    if (temperature > 0.66) {
      if (moisture > swampCut) return "swamp";
      if (moisture > desertCut) return "plains";
      return "desert";
    }
    if (temperature > 0.38) {
      if (moisture > forestCut) return "forest";
      return "plains";
    }
    return "tundra";
  }

  function isLand(tile) {
    return !TERRAIN[tile.terrain].isWater;
  }

  /**
   * 8-directional (diagonal-inclusive) flood fill -- MUST match the
   * connectivity every actual movement/reachability check in ai.js uses
   * (canReachByLand's own BFS, and the Chebyshev distance used pervasively
   * throughout), not just cardinal neighbors. A 4-directional fill would
   * assign two land tiles touching only at a corner (a common "pinch point"
   * in procedurally generated coastlines) to different landmassId's even
   * though a unit can walk diagonally between them -- every landmassId-based
   * pre-filter in ai.js (Dire Wolf's hunt among many others) would then
   * wrongly discard a genuinely reachable target/tile before its own,
   * correctly-8-directional reachability check ever got a chance to confirm
   * it.
   */
  function findLandmasses(tiles, width, height) {
    const visited = new Uint8Array(width * height);
    const landmasses = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (visited[idx] || !isLand(tiles[idx])) continue;
        const stack = [idx];
        const group = [];
        visited[idx] = 1;
        while (stack.length) {
          const cur = stack.pop();
          group.push(cur);
          const cx = cur % width, cy = Math.floor(cur / width);
          const neighbors = [
            [cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1],
            [cx - 1, cy - 1], [cx + 1, cy - 1], [cx - 1, cy + 1], [cx + 1, cy + 1],
          ];
          for (const [nx, ny] of neighbors) {
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            const nIdx = ny * width + nx;
            if (visited[nIdx] || !isLand(tiles[nIdx])) continue;
            visited[nIdx] = 1;
            stack.push(nIdx);
          }
        }
        landmasses.push(group);
      }
    }
    return landmasses;
  }

  function enforceMinimumLandmassSize(tiles, landmasses, minSize) {
    // Removing sub-minimum landmasses (converting to ocean) cannot fragment
    // a *surviving* landmass into smaller pieces -- flood-fill groups are
    // already maximal connected components, and deleting one group entirely
    // doesn't touch the tiles of any other group. So a single pass is
    // provably sufficient; no re-check needed.
    const survivors = [];
    for (const group of landmasses) {
      if (group.length < minSize) {
        for (const idx of group) tiles[idx].terrain = "ocean";
      } else {
        survivors.push(group);
      }
    }
    return survivors;
  }

  /**
   * Ensures no non-Mountain, non-water tile is entirely walled in by
   * Mountains. Movement in this game is 8-directional (see ai.js's
   * canReachByLand/buildMoveRules -- diagonal steps are legal moves, not
   * just a rendering nicety), and Mountains are flatly IMPASSABLE for a land
   * unit (terrain.js) short of a specific mid-tree tech (mountain tunneling)
   * or flight -- so a tile whose every EXISTING neighbor (all 8 in the
   * interior; fewer at a map edge, where "off map" blocks a step just as
   * completely as Mountains would) is Mountains is a genuine, permanent
   * trap that could hand one race a founding site no other civ's army could
   * ever physically reach. Demotes the LOWEST-elevation (most Hills-like, so
   * the fix reads as natural terrain rather than an obviously patched tile)
   * surrounding Mountain to Hills for each ringed tile found -- the minimum
   * edit that opens a way through.
   *
   * Deliberately scoped to PURE Mountain rings, not "any impassable
   * terrain" (which would also pull in Ocean/Coast, and turn this into a
   * much larger general reachability audit).
   *
   * A single top-to-bottom pass is sufficient: demoting a Mountain to Hills
   * can only ever OPEN a path, never close one, so fixing tile A can't ring
   * in some other tile B that was fine before -- there's nothing for a
   * second pass to find that the first one wouldn't already have caught.
   */
  function breakMountainRings(tiles, width, height, elevArr) {
    const TERRAIN = window.GameData.TERRAIN;
    let fixedCount = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const tile = tiles[idx];
        if (tile.terrain === "mountains" || TERRAIN[tile.terrain].isWater) continue;

        let allMountains = true;
        let bestNeighborIdx = -1;
        let bestElev = Infinity;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue; // off-map: blocks a step, doesn't break the ring
            const nIdx = ny * width + nx;
            if (tiles[nIdx].terrain !== "mountains") { allMountains = false; continue; }
            if (elevArr[nIdx] < bestElev) { bestElev = elevArr[nIdx]; bestNeighborIdx = nIdx; }
          }
        }
        if (allMountains && bestNeighborIdx >= 0) {
          tiles[bestNeighborIdx].terrain = "hills";
          fixedCount++;
        }
      }
    }
    return fixedCount;
  }

  // Thresholds for markTallMountainEligibility below. RANGE size is the
  // count of tiles in the mountain's own 8-connected component (so a
  // range has to actually be sizeable, not just a couple of adjacent
  // peaks); NEIGHBORS is how many of a tile's 8 neighbors must themselves
  // be Mountains for that tile to count as "buried in the middle" rather
  // than sitting on the range's outer edge.
  const TALL_MOUNTAIN_MIN_RANGE_SIZE = 12;
  const TALL_MOUNTAIN_MIN_NEIGHBORS = 6;

  /** Flood-fills Mountain tiles into 8-connected ranges (same adjacency
   *  convention as breakMountainRings/findLandmasses) and flags each tile
   *  tallMountainEligible when its range is large AND it sits deep enough
   *  inside that range -- see the Step 4b call site for the full rationale.
   *  Purely structural; the actual tall-vs-flat sprite roll for an eligible
   *  tile happens later, at render time (see render.js). */
  function markTallMountainEligibility(tiles, width, height) {
    const n = width * height;
    const componentId = new Int32Array(n).fill(-1);
    const componentSizes = [];
    const stack = [];
    for (let start = 0; start < n; start++) {
      if (tiles[start].terrain !== "mountains" || componentId[start] !== -1) continue;
      const compIdx = componentSizes.length;
      let size = 0;
      stack.push(start);
      componentId[start] = compIdx;
      while (stack.length) {
        const idx = stack.pop();
        size++;
        const x = idx % width, y = Math.floor(idx / width);
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            const nIdx = ny * width + nx;
            if (tiles[nIdx].terrain === "mountains" && componentId[nIdx] === -1) {
              componentId[nIdx] = compIdx;
              stack.push(nIdx);
            }
          }
        }
      }
      componentSizes.push(size);
    }

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const tile = tiles[idx];
        if (tile.terrain !== "mountains") continue;
        if (componentSizes[componentId[idx]] < TALL_MOUNTAIN_MIN_RANGE_SIZE) continue;
        let mountainNeighbors = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            if (tiles[ny * width + nx].terrain === "mountains") mountainNeighbors++;
          }
        }
        tile.tallMountainEligible = mountainNeighbors >= TALL_MOUNTAIN_MIN_NEIGHBORS;
      }
    }
  }

  /** Uniform pick among `validResources`, then an independent per-resource
   *  `spawnRejectChance` roll (default 0, see terrain.js's RESOURCES --
   *  currently only Treasure Chest sets one above 0) that can discard the
   *  pick entirely, leaving the tile resource-less -- cuts that one
   *  resource's own placement rate by exactly its reject chance, without
   *  redistributing the discarded share onto whatever else is valid on
   *  that tile (which a competitive spawn-weight approach would do,
   *  unevenly, depending on how many other resources happen to be valid
   *  on that particular terrain). */
  function pickResourceWithRejection(validResources, rng) {
    const picked = validResources[Math.floor(rng() * validResources.length)];
    if (rng() < (RESOURCES[picked].spawnRejectChance || 0)) return null;
    return picked;
  }

  function placeResources(tiles, width, height, rng, landmasses) {
    const PLACEMENT_CHANCE = 0.045;
    for (const tile of tiles) {
      if (!isLand(tile) && tile.terrain !== "coast") continue;
      const validResources = window.GameData.RESOURCE_LIST.filter((rid) =>
        RESOURCES[rid].validTerrain.includes(tile.terrain)
      );
      if (validResources.length === 0) continue;
      if (rng() < PLACEMENT_CHANCE) {
        tile.resource = pickResourceWithRejection(validResources, rng);
      }
    }
    // Fairness pass: ensure every landmass with >= 8 tiles has at least one resource
    for (const group of landmasses) {
      if (group.length < 8) continue;
      const hasResource = group.some((idx) => tiles[idx].resource);
      if (!hasResource) {
        const candidates = group.filter((idx) => {
          const t = tiles[idx];
          return window.GameData.RESOURCE_LIST.some((rid) => RESOURCES[rid].validTerrain.includes(t.terrain));
        });
        if (candidates.length > 0) {
          const idx = candidates[Math.floor(rng() * candidates.length)];
          const t = tiles[idx];
          const validResources = window.GameData.RESOURCE_LIST.filter((rid) =>
            RESOURCES[rid].validTerrain.includes(t.terrain)
          );
          t.resource = pickResourceWithRejection(validResources, rng);
        }
      }
    }
  }

  /** The four cardinal steps a river may take, as
   *  [dx, dy, edgeOnThisTile, edgeOnTheNeighbor]. Rivers never flow
   *  diagonally -- `hasRiver` has no diagonal slots. (rivers.js draws a
   *  staircase of steps as the diagonal it stands for.) */
  const RIVER_DIRS = [
    [0, -1, "n", "s"], [0, 1, "s", "n"],
    [1, 0, "e", "w"], [-1, 0, "w", "e"],
  ];

  /**
   * RIVERS COME FROM THE HEIGHT MAP (2026-12-22, user-directed: "they dont
   * look like real rivers"). Every tile sheds rain, the rain runs downhill to
   * the sea, and a river is simply where enough of it has come together. That
   * one rule gives what the walks used before never could: streams join and
   * never split again, there are no loops, and a river only grows on its way
   * down.
   *
   * (Until then each river was a separate random walk that only leaned
   * downhill and took no notice of the others. Measured on 16 maps: 31% of
   * its steps climbed, and a map had 18-29 places where a river divided and
   * 9-15 closed loops.)
   *
   * Steps, all on the elevation the terrain itself was made from:
   *   1. drainLand     which neighbor each tile's water leaves by
   *   2. gatherRain    how much water passes through each tile
   *   3. joinNeighbors streams running side by side become one
   *   4. bendStraights long straight reaches get a bend
   *   5. pickRivers    the wettest tiles, until the map has its share
   * Draws nothing from the shared rng: everything follows from the heights.
   */
  function generateRivers(tiles, width, height, landmasses, elevArr, seed, tileShare) {
    const CFG = window.GameConfig.world.rivers;
    const land = { tiles, width, height, elev: elevArr, CFG, rough: makeRng((seed ^ 0x9e3779b9) >>> 0) };
    drainLand(land);
    gatherRain(land);
    // Target a SHARE OF LAND TILES, not a river count: river tiles pay
    // RIVER_YIELD_BONUS and AI settle-scoring rewards them, so how many there
    // are is a balance matter. See WORLD_TYPE_CONFIG's riverTileShare. What one
    // landmass is too small to use is carried to the next.
    let owed = 0;
    for (const group of landmasses) {
      owed += group.length * tileShare;
      if (Math.round(owed) < CFG.minLength) continue;
      let wet = pickRivers(land, group, Math.round(owed));
      for (let pass = 0; pass < 12 && joinNeighbors(land, wet); pass++) {
        gatherRain(land);
        wet = pickRivers(land, group, Math.round(owed));
      }
      if (bendStraights(land, wet)) {
        gatherRain(land);
        wet = pickRivers(land, group, Math.round(owed));
      }
      owed -= wet.size;
      stampRivers(land, wet);
    }
  }

  /** Calls visit(neighborIndex, direction) for a tile's neighbors on the map. */
  function eachRiverStep(land, i, visit) {
    const x = i % land.width, y = Math.floor(i / land.width);
    for (const dir of RIVER_DIRS) {
      const nx = x + dir[0], ny = y + dir[1];
      if (nx >= 0 && nx < land.width && ny >= 0 && ny < land.height) visit(ny * land.width + nx, dir);
    }
  }

  /** Where the water ends up: the sea. Small lakes don't count, they fill and
   *  spill onward, so a river can run into one and out the other side. A world
   *  with no sea at all drains to its lowest hollows instead. */
  function findSinks(land) {
    const { tiles, elev, CFG } = land;
    const isWater = (i) => TERRAIN[tiles[i].terrain].isWater;
    const seen = new Uint8Array(tiles.length), bodies = [];
    for (let i = 0; i < tiles.length; i++) {
      if (seen[i] || !isWater(i)) continue;
      const body = [i];
      seen[i] = 1;
      for (let k = 0; k < body.length; k++) {
        eachRiverStep(land, body[k], (n) => { if (!seen[n] && isWater(n)) { seen[n] = 1; body.push(n); } });
      }
      bodies.push(body);
    }
    if (bodies.length) {
      bodies.sort((a, b) => b.length - a.length);
      return bodies.filter((body, k) => k === 0 || body.length > CFG.lakeTiles).flat();
    }
    const lows = [];
    for (const i of Array.from(elev.keys()).sort((a, b) => elev[a] - elev[b])) {
      if (lows.length >= Math.max(1, Math.round(elev.length / CFG.basinTiles))) break;
      const x = i % land.width, y = Math.floor(i / land.width);
      const gap = Math.sqrt(CFG.basinTiles) * 0.7;
      if (lows.every((j) => Math.hypot(j % land.width - x, Math.floor(j / land.width) - y) >= gap)) lows.push(i);
    }
    return lows;
  }

  /** The heights as the water sees them: with a rim around the map, as a river
   *  running along the edge of the world looks like a mistake. */
  function riverGround(land) {
    const { elev, width, height } = land;
    return Float64Array.from(elev, (h, i) => {
      const x = i % width, y = Math.floor(i / width);
      return x === 0 || y === 0 || x === width - 1 || y === height - 1 ? h + 0.1 : h;
    });
  }

  /**
   * Fills `land.down` with the neighbor each tile's water runs to (-1 for a
   * sink). Works inland from the sinks, giving every tile the way to the sea
   * that climbs least (Dijkstra's algorithm).
   *
   * Some climbing is left because the heights are noise: they are full of
   * hollows with no way out, which real water would have filled with silt or
   * cut an outlet for long ago.
   */
  function drainLand(land) {
    const { elev, CFG, rough } = land;
    const n = elev.length;
    const ground = land.ground = riverGround(land);
    // Uneven going, now and then much worse than usual. Without it the cheapest
    // way over even ground is a ruler line.
    const toll = Float64Array.from(elev, () => CFG.stepToll + Math.pow(rough(), 4) * CFG.wander);
    const cost = new Float64Array(n).fill(Infinity), done = new Uint8Array(n);
    land.down = new Int32Array(n).fill(-1);
    const heap = []; // [cost, tile], smallest first
    const push = (item) => {
      let k = heap.push(item) - 1;
      while (k > 0) {
        const up = (k - 1) >> 1;
        if (heap[up][0] <= heap[k][0]) break;
        [heap[up], heap[k]] = [heap[k], heap[up]];
        k = up;
      }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        for (let k = 0; ;) {
          let kid = 2 * k + 1;
          if (kid >= heap.length) break;
          if (kid + 1 < heap.length && heap[kid + 1][0] < heap[kid][0]) kid++;
          if (heap[k][0] <= heap[kid][0]) break;
          [heap[k], heap[kid]] = [heap[kid], heap[k]];
          k = kid;
        }
      }
      return top;
    };
    for (const i of findSinks(land)) { cost[i] = 0; push([0, i]); }
    while (heap.length) {
      const [at, i] = pop();
      if (done[i]) continue;
      done[i] = 1;
      eachRiverStep(land, i, (j) => {
        const c = at + Math.max(0, ground[i] - ground[j]) + toll[j];
        if (done[j] || c >= cost[j]) return;
        cost[j] = c;
        land.down[j] = i;
        push([c, j]);
      });
    }
    // Any neighbor the sea is cheaper to reach from will do as the way down.
    // Always taking the best one would send water along the same axis for as
    // long as a slope leans that way at all, and then around a hard corner.
    // Choosing among them by how far each drops follows the slope's real
    // direction instead, as a staircase. On the shore there is no choice: a
    // river that has reached the sea ends there and doesn't run along it.
    for (let i = 0; i < n; i++) {
      if (land.down[i] < 0) continue;
      let ways = [], total = 0, shore = -1;
      eachRiverStep(land, i, (j) => {
        if (cost[j] === 0) shore = j;
        const drop = ground[i] - ground[j];
        if (cost[j] >= cost[i] || (drop <= 0 && j !== land.down[i])) return;
        const w = Math.pow(Math.max(drop, 0.0005), CFG.steepness);
        ways.push([j, w]);
        total += w;
      });
      if (shore >= 0) ways = [[shore, total]];
      let r = rough() * total;
      for (const [j, w] of ways) { land.down[i] = j; r -= w; if (r <= 0) break; }
    }
  }

  /** Fills `land.flow` with the rain that falls on a tile and everything
   *  uphill of it. */
  function gatherRain(land) {
    const { tiles, down, CFG } = land;
    land.flow = Float64Array.from(tiles, (t) => CFG.rain[t.terrain] ?? 1);
    const feeders = new Int32Array(tiles.length);
    for (const to of down) if (to >= 0) feeders[to]++;
    const ready = [];
    feeders.forEach((count, i) => { if (!count) ready.push(i); });
    for (let k = 0; k < ready.length; k++) {
      const to = down[ready[k]];
      if (to < 0) continue;
      land.flow[to] += land.flow[ready[k]];
      if (--feeders[to] === 0) ready.push(to);
    }
  }

  /** The tiles of a landmass that carry a river: those with the most water,
   *  as many as come closest to `target` once stubs are left out. */
  function pickRivers(land, group, target) {
    const byFlow = group.slice().sort((a, b) => land.flow[b] - land.flow[a]);
    let best = new Set(), miss = target;
    for (let count = target; count <= byFlow.length; count += Math.max(1, Math.round(target * 0.03))) {
      const wet = withoutStubs(land, new Set(byFlow.slice(0, count)));
      if (Math.abs(wet.size - target) < miss) { miss = Math.abs(wet.size - target); best = wet; }
      if (wet.size >= target) break;
    }
    return best;
  }

  /** Drops headwaters shorter than CFG.minLength, which read as a mistake
   *  rather than as a stream. Every river tile's way down is in `wet` too, or
   *  is water. */
  function withoutStubs(land, wet) {
    const { down, flow, CFG } = land;
    const feeders = new Map();
    for (const i of wet) if (wet.has(down[i])) feeders.set(down[i], [...(feeders.get(down[i]) || []), i]);
    // Up every river from its mouth, keeping to the bigger arm at each fork.
    // What is left over is an arm of its own.
    const keep = new Set();
    const climb = (mouth) => {
      const arm = [mouth], forks = [];
      for (let at = mouth; feeders.has(at);) {
        const [main, ...rest] = feeders.get(at).sort((a, b) => flow[b] - flow[a]);
        forks.push(...rest);
        arm.push(main);
        at = main;
      }
      if (arm.length < CFG.minLength) return;
      arm.forEach((i) => keep.add(i));
      forks.forEach(climb);
    };
    for (const i of wet) if (!wet.has(down[i])) climb(i);
    return keep;
  }

  /**
   * Two rivers on neighboring tiles would run side by side like a pair of
   * rails, and one that turns back on itself would touch its own course. Where
   * that happens the smaller one is sent straight across. Returns whether
   * anything changed.
   */
  function joinNeighbors(land, wet) {
    const { down, flow, ground, CFG } = land;
    let changed = false;
    for (const i of [...wet].sort((a, b) => flow[a] - flow[b])) {
      let to = -1;
      eachRiverStep(land, i, (j) => {
        if (!wet.has(j) || j === down[i] || down[j] === i || flow[j] <= flow[i]) return;
        if (ground[j] > ground[i] + CFG.joinRise) return; // no running up a slope
        if (to < 0 || flow[j] > flow[to]) to = j;
      });
      if (to < 0) continue;
      let at = to;
      while (at >= 0 && at !== i) at = down[at];
      if (at === i) continue; // would run in a circle
      down[i] = to;
      changed = true;
    }
    return changed;
  }

  /**
   * Gives every straight reach longer than CFG.longestReach a bend: a few of
   * its tiles move over by one, to whichever side lies lower, then to the other
   * side on the next bend. The heights come from noise on a square lattice, so
   * valleys do lie along straight lines for longer than any real one would.
   * Returns whether anything changed.
   */
  function bendStraights(land, wet) {
    const { tiles, down, flow, ground, width, CFG, rough } = land;
    const count = tiles.length;
    let changed = false;
    // Free to take: dry land with no river next to it but the one being bent.
    const isFree = (i, reach) => {
      if (i < 0 || i >= count || wet.has(i) || TERRAIN[tiles[i].terrain].isWater) return false;
      let free = true;
      eachRiverStep(land, i, (j) => { if (wet.has(j) && !reach.includes(j)) free = false; });
      return free;
    };
    for (const start of [...wet].sort((a, b) => flow[a] - flow[b])) {
      const step = down[start] - start;
      if (down[start] < 0 || !wet.has(start)) continue;
      const reach = [start];
      for (let at = down[start]; wet.has(at) && at - reach[reach.length - 1] === step; at = down[at]) reach.push(at);
      if (reach.length <= CFG.longestReach) continue;
      const across = Math.abs(step) === 1 ? width : 1;
      let from = 1 + Math.floor(rough() * 2), side = 0;
      while (from + 3 < reach.length) {
        const long = 2 + Math.floor(rough() * 2); // tiles that move over, besides the two that lead there and back
        const part = reach.slice(from, from + long);
        const height = (s) => part.reduce((sum, i) => sum + (ground[i + s * across] ?? Infinity), 0);
        const first = side ? -side : height(1) < height(-1) ? 1 : -1;
        const pick = [first, -first].find((s) => height(s) <= height(0) + CFG.joinRise * long && part.every((i) => {
          const j = i + s * across;
          // Not around the edge of the map, onto the next row.
          return isFree(j, reach) && (across !== 1 || Math.floor(j / width) === Math.floor(i / width));
        }));
        if (!pick) { from++; continue; }
        const moved = part.map((i) => i + pick * across);
        down[part[0]] = moved[0];
        moved.forEach((i, k) => {
          down[i] = k + 1 < moved.length ? moved[k + 1] : part[part.length - 1];
          wet.add(i);
        });
        part.slice(1, -1).forEach((i) => wet.delete(i));
        side = pick;
        changed = true;
        from += long + 1 + Math.floor(rough() * 2);
      }
    }
    return changed;
  }

  /** Writes the picked rivers onto the tiles. */
  function stampRivers(land, wet) {
    const { tiles, down } = land;
    for (const i of wet) {
      eachRiverStep(land, i, (j, [, , here, there]) => {
        const t = tiles[i], nt = tiles[j];
        if (down[i] === j) {
          t.hasRiver[here] = true;
          // Downstream heading, for the renderers. One field per tile is
          // enough: a tile has exactly one outflow, whatever drains into it.
          t.riverFlowTo = here;
          // Water tiles never carry a river: they are water already.
          if (wet.has(j)) nt.hasRiver[there] = true;
        } else if (down[j] === i && TERRAIN[nt.terrain].isWater) {
          t.hasRiver[here] = true; // out of a lake
        }
      });
    }
  }

  function placeRuins(tiles, width, height, rng, landmasses) {
    const RUIN_DENSITY = 150;
    for (const group of landmasses) {
      const targetCount = Math.max(1, Math.floor(group.length / RUIN_DENSITY));
      // Eligible: any land tile, confirmed never on water (group is land-only already)
      const eligible = [...group];
      let placed = 0;
      let attempts = 0;
      const placedTiles = [];
      while (placed < targetCount && attempts < group.length * 2) {
        attempts++;
        const idx = eligible[Math.floor(rng() * eligible.length)];
        const t = tiles[idx];
        if (t.isRuin) continue;
        // Minimum spacing: avoid placing within 2 tiles of another ruin
        const cx = idx % width, cy = Math.floor(idx / width);
        const tooClose = placedTiles.some((pIdx) => {
          const px = pIdx % width, py = Math.floor(pIdx / width);
          return Math.max(Math.abs(px - cx), Math.abs(py - cy)) <= 2;
        });
        if (tooClose) continue;
        t.isRuin = true;
        placedTiles.push(idx);
        placed++;
      }
    }
  }

  /** Caves (2026-08-19, user-directed; bumped 2026-08-31): 2-3 linked PAIRS
   *  per map (was 1-2), land-only (never on water, same constraint as
   *  Ruins), reusing the same min-spacing-via-rejection-sampling shape as
   *  placeRuins above. Unlike Ruins, a cave's two tiles are stamped as a
   *  linked PAIR spanning the whole map (not per-landmass) -- see
   *  js/engine/orders.js's performEnterCave, which reads tile.caveLinkX/
   *  caveLinkY to know where a unit standing on tile.isCave teleports to. A
   *  pair is deliberately required to land far apart (at least a quarter of
   *  the map's diagonal) so it reads as a real shortcut, not two adjacent
   *  tiles that happen to be linked.
   *
   *  `numCivs` (2026-08-31, user-directed) drives a SECOND, guaranteed pass
   *  after the random one above: every landmass a civ can actually start on
   *  EXCEPT the biggest one -- an "island kingdom" under this game's own
   *  round-robin start rule (js/main.js's createNewGame: landmasses sorted
   *  biggest-first, one civ per landmass until civs run out, wrapping if
   *  there are more civs than landmasses) -- gets its own cave pair to the
   *  biggest landmass, unless the random pass above already happened to
   *  land one there. Loosely mirrors main.js's own eligibility rule rather
   *  than importing it: worldgen has already erased every landmass under 13
   *  tiles (enforceMinimumLandmassSize above), so main.js's own >= 8 filter
   *  can never actually exclude anything by the time landmasses reaches
   *  here -- every survivor is eligible. */
  function placeCaves(tiles, width, height, rng, landmasses, numCivs) {
    const PAIR_COUNT = (rng() < 0.5 ? 1 : 2) + 1;
    const MIN_LINK_DIST = Math.floor(Math.hypot(width, height) / 4);
    const MIN_SPACING_FROM_OTHER_CAVES = 3;

    // Per-landmass eligible pools (land, not Mountains, no ruin/resource
    // already sitting there) -- built once, reused both by the random pass
    // below (which pools every landmass together) and the guarantee pass
    // (which needs one specific landmass's own pool at a time).
    const eligibleByLandmass = landmasses.map((group) => group.filter((idx) => {
      const t = tiles[idx];
      // Mountains is technically part of a landmass (findLandmasses
      // groups by "not water", not by "actually walkable" -- see its own
      // doc comment), but genuinely IMPASSABLE for ordinary land
      // movement. A cave linking there was still a legal placement, and
      // performEnterCave has no passability check of its own (a cave is
      // meant to bypass terrain rules) -- so a unit that used one
      // arrived somewhere it could never take a single step away from
      // again, since leaving Mountains costs the same IMPASSABLE value
      // that blocks ever entering it (2026-08-19 bugfix; see
      // ai.js's getMoveCost for the runtime safety net that also covers
      // any cave already placed on Mountains in an existing save).
      if (t.terrain === "mountains") return false;
      return !t.isRuin && !t.resource;
    }));
    const eligible = eligibleByLandmass.flat();

    const placedTiles = [];
    const tooCloseToPlaced = (cx, cy) => placedTiles.some((pIdx) => {
      const px = pIdx % width, py = Math.floor(pIdx / width);
      return Math.max(Math.abs(px - cx), Math.abs(py - cy)) <= MIN_SPACING_FROM_OTHER_CAVES;
    });
    function linkPair(idxA, idxB) {
      const ax = idxA % width, ay = Math.floor(idxA / width);
      const bx = idxB % width, by = Math.floor(idxB / width);
      tiles[idxA].isCave = true;
      tiles[idxA].caveLinkX = bx;
      tiles[idxA].caveLinkY = by;
      tiles[idxB].isCave = true;
      tiles[idxB].caveLinkX = ax;
      tiles[idxB].caveLinkY = ay;
      placedTiles.push(idxA, idxB);
    }

    let pairsPlaced = 0;
    let pairAttempts = 0;
    while (pairsPlaced < PAIR_COUNT && pairAttempts < 60) {
      pairAttempts++;
      const idxA = eligible[Math.floor(rng() * eligible.length)];
      const ax = idxA % width, ay = Math.floor(idxA / width);
      if (tiles[idxA].isCave || tooCloseToPlaced(ax, ay)) continue;
      let idxB = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        const candidate = eligible[Math.floor(rng() * eligible.length)];
        const bx = candidate % width, by = Math.floor(candidate / width);
        if (tiles[candidate].isCave || candidate === idxA || tooCloseToPlaced(bx, by)) continue;
        if (Math.max(Math.abs(bx - ax), Math.abs(by - ay)) < MIN_LINK_DIST) continue;
        idxB = candidate;
        break;
      }
      if (idxB === null) continue; // no far-enough partner found this attempt -- retry pair from scratch
      linkPair(idxA, idxB);
      pairsPlaced++;
    }

    // --- Guaranteed island -> mainland link -------------------------------
    // "Mainland" = the biggest landmass. Every OTHER landmass a civ can
    // actually start on (main.js's own round-robin, see this function's own
    // doc comment) gets checked for an existing cave whose partner already
    // sits on the mainland, and gets one forced in if it doesn't have one.
    if (landmasses.length > 1 && numCivs > 1) {
      const byOriginalIdx = landmasses
        .map((group, idx) => ({ idx, size: group.length }))
        .sort((a, b) => b.size - a.size);
      const mainlandIdx = byOriginalIdx[0].idx;
      const settledCount = Math.min(numCivs, byOriginalIdx.length);
      for (let i = 1; i < settledCount; i++) {
        const islandIdx = byOriginalIdx[i].idx;
        const alreadyLinked = landmasses[islandIdx].some((idx) => {
          const t = tiles[idx];
          if (!t.isCave) return false;
          return tiles[t.caveLinkY * width + t.caveLinkX].landmassId === mainlandIdx;
        });
        if (alreadyLinked) continue;
        const islandPool = eligibleByLandmass[islandIdx].filter((idx) => !tiles[idx].isCave);
        const mainlandPool = eligibleByLandmass[mainlandIdx].filter((idx) => !tiles[idx].isCave);
        if (islandPool.length === 0 || mainlandPool.length === 0) continue; // no legal tile left -- give up gracefully, same shape as the random pass's own attempt cap
        linkPair(
          islandPool[Math.floor(rng() * islandPool.length)],
          mainlandPool[Math.floor(rng() * mainlandPool.length)],
        );
      }
    }
  }

  window.GameEngine.worldgen = {
    generateMap,
    isLand,
    findLandmasses,
    classifyClimate, // exported for testing
    breakMountainRings, // exported for testing
  };
})();
