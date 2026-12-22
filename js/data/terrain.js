/**
 * TERRAIN DATA
 * ------------
 * Pure data: terrain types, base yields, movement costs, color. No logic.
 * See realms_of_influence_terrain_generation.md and
 * realms_of_influence_yield_system.md for full rationale.
 *
 * Resources tracked: harvest (food/growth), coin (production + gold, merged),
 * lore (research). "Toil" was merged into coin.
 */

window.GameData = window.GameData || {};

// Movement cost values. "impassable" is a sentinel, not a number.
window.GameData.IMPASSABLE = Infinity;

// blendPriority (2026-08-18, render.js's drawTerrainBlend/drawTerrainAO):
// the general land/land (and water/water) neighbor-fringe blending pass.
// The COLOR fringe itself is symmetric -- any two differing, phase-
// matched neighbors fade toward each other regardless of priority (an
// earlier one-directional-by-priority design left the higher tile's own
// edge perfectly crisp, which read as a hard border no matter how well
// the color matched -- fixed by dropping priority from that part
// entirely). Priority now only gates the AO/cast-shadow depth cue,
// which SHOULD stay directional (a taller neighbor shadows a shorter
// one, not the reverse): a STRICTLY higher-priority neighbor casts a
// (faint) shadow, and one in the "tall" tier (Forest/Hills/Mountains,
// see TALL_TIER_MIN_PRIORITY) casts a stronger one. Water<->land pairs
// are excluded from this mechanism entirely -- that boundary is already
// fully handled by the dedicated shoreline overlay (see
// doc/art_style_guide.md SS9's shoreline addendum), and layering this
// generic fringe on top of that specific one would just muddy it.
// Ordering follows SS9's Ocean -> Coast -> Plains -> Hills -> Mountains
// palette chain, with Forest/Swamp branching off Plains and Desert/
// Tundra deliberately tied at the same tier (SS9: "exempt from the
// chain") -- this tie only matters for the shadow now, not the color
// blend, since desert and tundra still color-blend against each other
// like any other differing pair.
window.GameData.TERRAIN = {
  ocean: {
    id: "ocean", label: "Ocean", color: "#1c3f5e",
    // waterColor: the sea's real surface color, what render.js's procedural
    // waves are drawn over (drawWaterTile) and what the coast/ocean blend
    // fringe fades toward. Sampled from the retired ocean sprite's average,
    // so the water kept its hue when the art went away -- `color` above is
    // only the seam-hiding backing swatch and reads noticeably darker.
    waterColor: "#235675",
    isWater: true, isDeepWater: true, blendPriority: 0,
    yield: { harvest: 1, coin: 0, lore: 0 },
    moveCostLand: window.GameData.IMPASSABLE,
    moveCostNaval: 1,
  },
  coast: {
    id: "coast", label: "Shallow Water / Coast", color: "#3a6f8f",
    waterColor: "#3486a3", // see ocean's waterColor
    isWater: true, isDeepWater: false, blendPriority: 1,
    yield: { harvest: 2, coin: 0, lore: 0 },
    moveCostLand: window.GameData.IMPASSABLE,
    moveCostNaval: 1,
  },
  plains: {
    id: "plains", label: "Plains", color: "#9bb35b",
    isWater: false, blendPriority: 3,
    yield: { harvest: 2, coin: 0, lore: 0 },
    moveCostLand: 1,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  forest: {
    id: "forest", label: "Forest", color: "#3f6b3f",
    isWater: false, blendPriority: 5,
    yield: { harvest: 1, coin: 1, lore: 0 },
    moveCostLand: 2,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  hills: {
    id: "hills", label: "Hills", color: "#a08b5f",
    isWater: false, blendPriority: 6,
    yield: { harvest: 1, coin: 1, lore: 0 },
    moveCostLand: 2,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  mountains: {
    id: "mountains", label: "Mountains", color: "#8c8368",
    isWater: false, blendPriority: 7,
    yield: { harvest: 0, coin: 2, lore: 0 },
    moveCostLand: window.GameData.IMPASSABLE,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  desert: {
    id: "desert", label: "Desert", color: "#cbb878",
    isWater: false, blendPriority: 2,
    yield: { harvest: 0, coin: 1, lore: 0 },
    moveCostLand: 2,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  swamp: {
    id: "swamp", label: "Swamp/Marsh", color: "#536b4d",
    isWater: false, blendPriority: 4,
    yield: { harvest: 1, coin: 0, lore: 0 },
    moveCostLand: 2,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
  tundra: {
    id: "tundra", label: "Tundra", color: "#c4cdd1",
    isWater: false, blendPriority: 2,
    yield: { harvest: 0, coin: 0, lore: 0 },
    moveCostLand: 2,
    moveCostNaval: window.GameData.IMPASSABLE,
  },
};

window.GameData.TERRAIN_LIST = Object.keys(window.GameData.TERRAIN);

/**
 * Where the individual objects are inside the terrain tile art, so that
 * js/ui/landscape.js can lift them out and scatter them (2026-12-22). All
 * positions are pixels in a 64x64 frame, whatever size the PNG really is.
 * REDRAWING A TILE LISTED HERE MEANS RE-CHECKING ITS ENTRY.
 */
window.GameData.TERRAIN_DECALS = {
  // Flat ground each terrain is painted on, sampled from the art. Forest is
  // the exception: its art stands on plains-green, darkened here to a forest
  // floor so a wood still reads as one where the trees thin out.
  ground: {
    desert: "#d3b069", tundra: "#e9eaea", plains: "#70a94c", swamp: "#59663a",
    forest: "#5b9445", hills: "#9da65a", mountains: "#8c8366",
  },
  // Terrains whose own surface detail (tufts, dunes, drifts) is kept. weights:
  // share of tiles showing variant _1, _2, _3; any remainder is left bare. The
  // variants with a cactus or a boulder in the middle are landmarks, so rare.
  // drift: how far, in tiles, the detail may shift off its tile. Only for art
  // whose marks don't run to the frame edge.
  textured: {
    desert: { weights: [0.84, 0.08, 0.08] },
    tundra: { weights: [0.8, 0.1, 0.1] },
    plains: { weights: [0.22, 0.28, 0.25], drift: 0.45 },
  },
  // Single trees: crown center and radius, and the foot of the trunk. Only
  // trees at the front of their clump, which nothing overlaps.
  trees: [
    { variant: 1, cx: 14.6, cy: 41, r: 9.2, foot: 53 },
    { variant: 1, cx: 47.8, cy: 41, r: 9.4, foot: 53 },
    { variant: 2, cx: 23.6, cy: 40.4, r: 8, foot: 52 },
    { variant: 3, cx: 50.8, cy: 27, r: 9, foot: 38 },
  ],
  treeTints: [null, "rgba(196,204,70,0.15)", "rgba(8,46,52,0.2)"],
  // Pools in a swamp, painted by landscape.js rather than lifted from art:
  // mud rim, water, then a sheen in the deeper middle, as [colour, opacity].
  bog: [["#434a2b", 0.8], ["#47604a", 1], ["#7f9a72", 0.38]],
  // How a river looks on each terrain, painted by landscape.js: the ground
  // around it (and how strongly), its banks, the water, the same in shadow, and
  // the light on it. Water takes some of its color from the land it crosses.
  // Then what grows or lies along the banks: `stones` is the share of stones,
  // the rest are reeds or scrub.
  river: {
    plains: { ground: "#4f8d3d", groundAlpha: 0.6, bank: "#5f7038", water: "#45889a", shade: "#2c6070", light: "#8dbfc6",
      stones: 0.15, stone: "#8d8d7c", stoneTop: "#b3b2a0", reed: "#3f6f2c", reedLight: "#86ae4c" },
    forest: { ground: "#3f6f35", groundAlpha: 0.6, bank: "#3f4d29", water: "#397680", shade: "#1f4c56", light: "#74a9a8",
      stones: 0.25, stone: "#737867", stoneTop: "#969b86", reed: "#2f5a28", reedLight: "#6b9640" },
    hills: { ground: "#7c933f", groundAlpha: 0.6, bank: "#6d6e3c", water: "#4a8693", shade: "#305f6c", light: "#90bcc0",
      stones: 0.55, stone: "#8f8c70", stoneTop: "#b8b495", reed: "#5f7430", reedLight: "#a3ad58" },
    mountains: { ground: "#706b54", groundAlpha: 0.6, bank: "#585444", water: "#528a9b", shade: "#345f70", light: "#aacdd3",
      stones: 0.95, stone: "#8b8371", stoneTop: "#b9b1a0", reed: "#6f6f48", reedLight: "#8f8e60" },
    desert: { ground: "#949a4b", groundAlpha: 0.65, bank: "#8d7643", water: "#4c8f96", shade: "#336a70", light: "#a0cbc6",
      stones: 0.2, stone: "#a98f5f", stoneTop: "#cdb37c", reed: "#6d7f34", reedLight: "#a4ad50" },
    tundra: { ground: "#c0d2da", groundAlpha: 0.75, bank: "#a0b5c0", water: "#5f9cb2", shade: "#41788e", light: "#cbe3eb",
      stones: 0.6, stone: "#98a3a8", stoneTop: "#dde5e8", reed: "#8a9a8a", reedLight: "#b4bfae" },
    swamp: { ground: "#464f2c", groundAlpha: 0.6, bank: "#3a4027", water: "#4a6f60", shade: "#304d42", light: "#8aa585",
      stones: 0.05, stone: "#5f6449", stoneTop: "#7c8262", reed: "#38491f", reedLight: "#7d8a45" },
  },
  // Whole objects. foot is the point that stands on the ground.
  objects: {
    swampTree: [
      { terrain: "swamp", variant: 2, foot: [31, 49] },
      { terrain: "swamp", variant: 3, foot: [33, 47] },
    ],
    mound: [
      { terrain: "hills", variant: 1, foot: [32, 40] },
      { terrain: "hills", variant: 2, foot: [30, 40] },
      { terrain: "hills", variant: 3, foot: [34, 40] },
    ],
    peak: [
      { terrain: "mountains", variant: 1, foot: [30, 43] },
      { terrain: "mountains", variant: 2, foot: [32, 44] },
      { terrain: "mountains", variant: 3, foot: [31, 42] },
    ],
  },
};

// Resource layer: flat bonus yield on top of base terrain, restricted to terrain types.
// iconScale: presentation-only multiplier applied to the tile-icon sprite at
// render time (see render.js) -- sprite art itself is a fixed unit-size
// (128x128) canvas per doc/art_style_guide.md, so relative sizing between
// resource types (e.g. a small fish shoal vs a bigger ruin) is purely a
// render-time scale knob, not baked into separate art resolutions.

// Ruin size defined in render.js as RUIN_ICON_SCALE
window.GameData.RESOURCES = {
  iron:    { id: "iron",    label: "Iron Deposit",  validTerrain: ["hills", "mountains"],          bonus: { coin: 1 },     iconScale: 0.5 },
  game:    { id: "game",    label: "Game",           validTerrain: ["forest", "plains"],            bonus: { harvest: 1 }, iconScale: 0.6 },
  gold:    { id: "gold",    label: "Gold Vein",      validTerrain: ["hills", "mountains", "desert"],bonus: { coin: 1 },     iconScale: 0.5 },
  fertile: { id: "fertile", label: "Fertile Soil",   validTerrain: ["plains", "swamp"],             bonus: { harvest: 1 }, iconScale: 0.75 },
  fish:    { id: "fish",    label: "Fish Shoal",     validTerrain: ["coast"],                       bonus: { harvest: 1 }, iconScale: 1.0 },
  // Treasure Chest (see doc/world_encounters_design.md): unlike every
  // resource above, `bonus: {}` is deliberate, not an oversight -- a chest
  // isn't a worked tile yielding a passive per-turn amount, it's a one-shot
  // "Open Chest" ring-menu action (see ai.js's openTreasureChest) that
  // consumes itself and reschedules elsewhere the instant it's opened.
  // cities.js's computeWorkedTileYield reads `bonus` generically for every
  // tile.resource, so an empty object there is what keeps a placed-but-
  // unopened chest from silently generating yield just by sitting owned
  // inside a city's radius. validTerrain covers every non-water terrain,
  // deliberately -- "any non-water terrain" was the explicit design call.
  // spawnRejectChance (default 0 for every other resource, see worldgen.js's
  // placeResources): once a tile's resource-type lottery already landed on
  // "chest" (same uniform pick as every other resource -- unaffected), an
  // independent 10% chance discards it and leaves the tile resource-less
  // instead. This cuts Treasure Chest's own placement rate by exactly 10%
  // (2026-08-20, user-directed: "reduce number of treasure chests by 10%")
  // WITHOUT shifting any other resource's rate upward to compensate --
  // unlike a competitive weight, which would only approximate 20% (and
  // unevenly per terrain, since it depends how many other resources
  // happen to be valid on that same tile).
  //
  // 2026-09-21, user-directed: "reduce the number of treasure chests that
  // naturally spawn by 25%" -- measured against the current rate, so the
  // initial-placement reject chance goes from 0.1 (keep 90%) to 0.325 (keep
  // 90% x 75% = 67.5%). Respawns (turns.js's processResourceRespawns, which
  // replaces an opened chest) had no reject chance at all, so they get
  // respawnRejectChance 0.25 (keep 100% x 75%): a dropped respawn is simply
  // not retried. Chests that drop from defeated units (ai.js's
  // maybeSpawnDeathChest) and from a struck Treasure Trow (dropTrowChest) set
  // tile.resource directly and never pass through either roll, so they are
  // deliberately unchanged.
  chest:   { id: "chest",   label: "Treasure Chest", validTerrain: ["plains", "forest", "hills", "desert", "swamp", "tundra"], bonus: {}, iconScale: 0.55, spawnRejectChance: 0.325, respawnRejectChance: 0.25 },
};
window.GameData.RESOURCE_LIST = Object.keys(window.GameData.RESOURCES);

// River adjacency: +1 harvest AND +1 coin on any tile with a river edge
window.GameData.RIVER_YIELD_BONUS = { harvest: 1, coin: 1 };

// Ruins are a tile FEATURE (tile.isRuin), not a RESOURCES entry -- they're
// placed by worldgen independently of the resource layer, can coexist with a
// resource, and are consumed by Dungeon Delve rather than by resource
// exhaustion. Their yield bonus lives here anyway, in the same shape as the
// entries above, so cities.js's computeWorkedTileYield and sidebar.js's tile
// panel can read one shared number instead of each hardcoding its own copy.
window.GameData.RUIN_YIELD_BONUS = { lore: 2 };
window.GameData.RUIN_LABEL = "Ancient Ruin";

// Caves (2026-08-19, user-directed): also a tile FEATURE (tile.isCave), not
// a RESOURCES entry, same reasoning as Ruin above -- placed by worldgen
// (placeCaves), always in linked pairs (tile.caveLinkX/caveLinkY point at
// the partner tile). No yield bonus of its own; the whole point is the
// "Enter Cave" full-turn relocate action (see orders.js's performEnterCave),
// not a passive worked-tile bonus.
window.GameData.CAVE_LABEL = "Cave";
