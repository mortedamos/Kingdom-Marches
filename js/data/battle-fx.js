/**
 * BATTLE EFFECTS -- what attacks, impacts, spells and deaths look like
 * (2026-12-22). Pure data, purely cosmetic; js/ui/battlefx.js does the drawing.
 *
 * HOW IT FITS TOGETHER
 *   A unit in units.js names its attack styles (`attackFx`, one picked at
 *   random per attack) and optionally how it dies (`deathFx`). A style below
 *   says how the attack moves and which IMPACT it ends in. Spells and other
 *   one-tile events (combat.js's spawnAreaEffect) look up SPELL_FX by kind.
 *
 * NO FLASHING, EVER. Every effect here fades in once and out once, stays local
 * to its tile, and nothing brightens the whole screen. Keep it that way:
 * don't add anything that blinks, strobes or repeats quickly.
 *
 * Sizes and distances are in tiles, times in milliseconds.
 */
window.GameData = window.GameData || {};

/**
 * `move` picks the drawing:
 *   slash   a curved swing across the target      thrust  a straight stab
 *   smash   an overhead blow onto the target      rake    parallel claw marks
 *   bite    jaws closing on the target            shoot   something that flies
 *   bolt    lightning from attacker to target     breath  a cone of fire
 *   waves   rings of sound travelling out
 *
 * Common:  color/core (the swing and its bright middle), size, hitMs (when the
 *          blow lands; shoot works it out from the distance), impact.
 * shoot:   sprite, arc (height per tile of distance), speed (ms per tile),
 *          scale, spin (turns per second; without it the sprite points where it
 *          flies), count (a volley), trail (colour of the streak behind it),
 *          puffs (colour of smoke left behind it), muzzle (smoke at the
 *          shooter), stick (a miss stays stuck in the ground for a moment).
 */
window.GameData.ATTACK_FX = {
  // --- Hand weapons ---
  blade:     { move: "slash", color: "#cfdae6", core: "#ffffff", width: 0.24, hitMs: 120, impact: "sparks" },
  holyblade: { move: "slash", color: "#f3cf74", core: "#fffbe6", width: 0.28, size: 1.1, hitMs: 130, impact: "sparks" },
  dagger:    { move: "slash", color: "#cfdae6", core: "#ffffff", width: 0.16, size: 0.72, sweep: 2, hitMs: 95, impact: "sparks" },
  axe:       { move: "slash", color: "#c9b9a4", core: "#fff4e2", width: 0.34, size: 1.05, sweep: 2.1, hitMs: 150, impact: "sparks" },
  thrust:    { move: "thrust", color: "#cfd6dd", core: "#ffffff", width: 0.17, hitMs: 120, impact: "sparks" },
  hammer:    { move: "smash", color: "#b8bcc4", core: "#fdfdff", width: 0.3, hitMs: 180, impact: "dust" },
  spoon:     { move: "smash", color: "#d9b98a", core: "#fff3dc", width: 0.2, hitMs: 170, impact: "dust", head: "spoon" },
  punch:     { move: "smash", color: "#d8c3a5", core: "#fff7ea", width: 0.22, size: 0.75, hitMs: 140, impact: "dust" },
  slam:      { move: "smash", color: "#a99f90", core: "#f5efe2", width: 0.46, hitMs: 200, impact: "rubble" },
  ram:       { move: "thrust", color: "#a98a62", core: "#f3e2c4", width: 0.36, hitMs: 160, impact: "rubble" },

  // --- Teeth, claws, branches ---
  claw:      { move: "rake", marks: 3, color: "#e9e2d2", core: "#ffffff", hitMs: 100, impact: "dust" },
  frostclaw: { move: "rake", marks: 3, color: "#bfe4f7", core: "#ffffff", hitMs: 100, impact: "frost" },
  gore:      { move: "rake", marks: 2, color: "#e8dcc0", core: "#ffffff", hitMs: 130, impact: "dust" },
  kick:      { move: "smash", color: "#8d86a8", core: "#e4ddff", width: 0.22, size: 0.8, hitMs: 140, impact: "dust" },
  bite:      { move: "bite", color: "#f4ecd8", hitMs: 140, impact: "dust" },
  venombite: { move: "bite", color: "#f4ecd8", size: 0.8, hitMs: 120, impact: "venom" },
  branch:    { move: "smash", color: "#7f6a45", core: "#d6c294", width: 0.4, hitMs: 200, impact: "leaves" },

  // --- Shot and thrown ---
  arrow:     { move: "shoot", sprite: "arrow", arc: 0.13, speed: 85, scale: 0.62, trail: "#fff6de", stick: true, impact: "splinters" },
  volley:    { move: "shoot", sprite: "arrow", arc: 0.3, speed: 150, scale: 0.5, count: 3, trail: "#fff6de", stick: true, impact: "splinters" },
  javelin:   { move: "shoot", sprite: "javelin", arc: 0.15, speed: 105, scale: 0.85, trail: "#f1e6cf", stick: true, impact: "splinters" },
  boomerang: { move: "shoot", sprite: "boomerang", arc: 0.1, speed: 125, scale: 0.42, spin: 3.2, trail: "#f0dcb2", impact: "dust" },
  pebble:    { move: "shoot", sprite: "stone", arc: 0.16, speed: 95, scale: 0.17, spin: 2, trail: "#eee4d2", impact: "dust" },
  stone:     { move: "shoot", sprite: "stone", arc: 0.42, speed: 165, scale: 0.42, spin: 1.1, impact: "rubble" },
  firestone: { move: "shoot", sprite: "firestone", arc: 0.42, speed: 165, scale: 0.46, spin: 1.1, puffs: "#e8803a", impact: "embers" },
  cannonball:{ move: "shoot", sprite: "cannonball", arc: 0.2, speed: 110, scale: 0.28, puffs: "#c9c5bd", muzzle: true, impact: "rubble" },
  bullet:    { move: "shoot", sprite: "bullet", arc: 0, speed: 55, scale: 0.16, trail: "#ffe6ae", muzzle: true, impact: "sparks" },
  barrel:    { move: "shoot", sprite: "barrel", arc: 0.55, speed: 210, scale: 0.42, spin: 1, impact: "embers" },
  bomb:      { move: "shoot", sprite: "bomb", arc: 0.5, speed: 190, scale: 0.36, spin: 1.2, puffs: "#8d8479", impact: "embers" },
  web:       { move: "shoot", sprite: "web", arc: 0.1, speed: 150, scale: 0.6, spin: 0.4, trail: "#f3f1e4", impact: "webbing" },
  coins:     { move: "shoot", sprite: "coin", arc: 0.35, speed: 170, scale: 0.24, spin: 2, count: 3, impact: "coins" },

  // --- Magic ---
  fire:      { move: "shoot", sprite: "fire", arc: 0.1, speed: 115, scale: 0.46, puffs: "#f0893c", impact: "embers" },
  ice:       { move: "shoot", sprite: "ice", arc: 0.06, speed: 100, scale: 0.55, trail: "#cdeefb", impact: "frost" },
  arcane:    { move: "shoot", sprite: "arcane", arc: 0.12, speed: 115, scale: 0.42, spin: 0.5, trail: "#cbb6ff", impact: "arcane" },
  hex:       { move: "shoot", sprite: "hex", arc: 0.2, speed: 170, scale: 0.42, puffs: "#8a55b0", impact: "hex" },
  leaves:    { move: "shoot", sprite: "leaf", arc: 0.16, speed: 125, scale: 0.36, spin: 1.2, count: 5, trail: "#bfe39a", impact: "leaves" },
  spores:    { move: "shoot", sprite: "spore", arc: 0.3, speed: 210, scale: 0.42, puffs: "#c9b06a", impact: "spores" },
  lightning: { move: "bolt", hitMs: 70, impact: "charge" },
  breath:    { move: "breath", hitMs: 230, impact: "embers" },
  music:     { move: "waves", color: "#e6b34d", core: "#fff2cc", hitMs: 260, impact: "notes" },
};

/** Styles for a unit that names none, and for a hand-to-hand style used from
 *  two or more tiles away (a tech can give any unit reach, e.g. Boomerang). A
 *  unit can name its own long-range style with `attackFxFar`. */
window.GameData.DEFAULT_ATTACK_FX = ["blade"];
window.GameData.FAR_ATTACK_FX = { default: "javelin", halfellow: "boomerang" };

/**
 * What happens where something lands. All parts are optional:
 *   puffs/puffColor   drifting clouds of dust or smoke (puffLift: how high up)
 *   chips/chipColor   bits flung out that fall back down
 *   sparks/sparkColor short bright streaks
 *   ring              colour of a ripple along the ground
 *   flames            tongues of fire
 *   glow              "r,g,b" of a soft light, always dim and always eased
 *   motes             { sprite, n, colors?, rise, spread, spin, size, sway }
 *                     floating things: leaves, embers, snow. rise > 0 goes up.
 *   beam              "r,g,b" of a soft pillar of light
 *   orbit             { sprite, n, color } circling the target's head
 */
window.GameData.IMPACT_FX = {
  sparks:    { sparks: 7, sparkColor: "#ffd98a", puffs: 2, puffColor: "#cfc3aa" },
  dust:      { puffs: 5, puffColor: "#c4b494", ring: "#a08d6b" },
  miss:      { puffs: 3, puffColor: "#c4b494" },
  masonry:   { puffs: 4, puffColor: "#bdb5a5", chips: 5, chipColor: "#958c7d" },
  rubble:    { puffs: 7, puffColor: "#bdb29b", chips: 8, chipColor: "#7f776a", ring: "#8f8370" },
  splinters: { puffs: 2, puffColor: "#cfc3aa", chips: 4, chipColor: "#9a7244" },
  embers:    { flames: 5, glow: "255,150,70", puffs: 4, puffColor: "#5d4e46",
               motes: { sprite: "ember", n: 9, rise: 0.75, spread: 0.5, size: 0.09, sway: 0.08 } },
  frost:     { glow: "170,220,255", puffs: 3, puffColor: "#d9f0fb", chips: 5, chipColor: "#bfe6f8",
               motes: { sprite: "snow", n: 6, rise: 0.2, spread: 0.5, size: 0.14, spin: 0.3, sway: 0.05 } },
  charge:    { glow: "190,215,255", sparks: 5, sparkColor: "#d7e6ff", puffs: 2, puffColor: "#aab2bd" },
  arcane:    { glow: "190,160,255", ring: "#b79bff",
               motes: { sprite: "star", colors: ["#e6d9ff", "#b79bff", "#ffffff"], n: 8, rise: 0.35, spread: 0.55, size: 0.15 } },
  hex:       { glow: "140,60,190", puffs: 5, puffColor: "#7d4a9c",
               motes: { sprite: "star", colors: ["#c78be6", "#8c3cbe"], n: 5, rise: 0.4, spread: 0.4, size: 0.12 } },
  venom:     { puffs: 3, puffColor: "#a9bd6b", motes: { sprite: "drop", colors: ["#8fc43f"], n: 5, rise: -0.15, spread: 0.35, size: 0.1 } },
  leaves:    { puffs: 2, puffColor: "#c4b494",
               motes: { sprite: "leaf", colors: ["#7fb84c", "#a9cf5e", "#4f8f3c"], n: 9, rise: 0.25, spread: 0.6, size: 0.2, spin: 0.6, sway: 0.12 } },
  spores:    { puffs: 6, puffColor: "#cdb673", motes: { sprite: "ash", colors: ["#f0dc9a", "#b58b4c"], n: 9, rise: 0.45, spread: 0.55, size: 0.07, sway: 0.12 } },
  webbing:   { puffs: 2, puffColor: "#efece0", motes: { sprite: "ash", colors: ["#ffffff"], n: 5, rise: 0.15, spread: 0.4, size: 0.06, sway: 0.1 } },
  coins:     { sparks: 4, sparkColor: "#ffe28a", motes: { sprite: "coin", n: 4, rise: 0.3, spread: 0.45, size: 0.15, spin: 0.8 } },
  notes:     { ring: "#e6b34d", motes: { sprite: "note", colors: ["#fff2cc", "#f1c257"], n: 4, rise: 0.6, spread: 0.45, size: 0.26, sway: 0.12 } },
};

/**
 * Spells and other events that happen ON a tile. Same parts as IMPACT_FX, plus
 *   ms        how long it lasts (default 900)
 *   area      "r,g,b": shows the exact tiles covered when the radius is above 0
 *   sweep     colour of the blades whirling around the caster
 * "lightning" is drawn by overlays.js's drawLightningStrike instead.
 */
window.GameData.SPELL_FX = {
  default:         { glow: "255,255,255", motes: { sprite: "star", colors: ["#ffffff"], n: 6, rise: 0.4, spread: 0.5, size: 0.13 } },
  fireball:        { ms: 1000, flames: 8, glow: "255,150,70", puffs: 6, puffColor: "#54463f", chips: 4, chipColor: "#5a4a3c", ring: "#e58a45",
                     motes: { sprite: "ember", n: 12, rise: 1, spread: 0.6, size: 0.1, sway: 0.1 } },
  blade_sweep:     { area: "214,200,255", sweep: "#d9cffb" },
  teleport:        { beam: "120,175,255", ring: "#7fb2ff",
                     motes: { sprite: "star", colors: ["#dcebff", "#8dbaff", "#ffffff"], n: 11, rise: 0.95, spread: 0.42, size: 0.15 } },
  roots_teleport:  { puffs: 4, puffColor: "#a08a62", ring: "#7d9350",
                     motes: { sprite: "leaf", colors: ["#8fae4e", "#b98a45", "#5f8a3d"], n: 12, rise: 0.8, spread: 0.5, size: 0.2, spin: 0.6, sway: 0.14 } },
  natures_grace:   { glow: "150,225,120", ring: "#9bd47a",
                     motes: { sprite: "leaf", colors: ["#a6d86c", "#74bb4b", "#d8efa0"], n: 11, rise: 0.9, spread: 0.45, size: 0.18, spin: 0.5, sway: 0.14 } },
  flight:          { puffs: 3, puffColor: "#eef2f6",
                     motes: { sprite: "feather", n: 9, rise: -0.45, spread: 0.6, size: 0.24, spin: 0.25, sway: 0.18, from: -0.55 } },
  resource_heist:  { puffs: 6, puffColor: "#9d8fae",
                     motes: { sprite: "coin", n: 6, rise: 0.8, spread: 0.4, size: 0.16, spin: 0.8 } },
  unlock_the_gate: { sparks: 6, sparkColor: "#ffdf9a", puffs: 3, puffColor: "#c9b48a",
                     motes: { sprite: "gear", n: 5, rise: 0.35, spread: 0.5, size: 0.2, spin: 0.7 } },
  summon:          { glow: "205,190,255", ring: "#cabdff", puffs: 5, puffColor: "#dcd6ee",
                     motes: { sprite: "star", colors: ["#ffffff", "#d6caff"], n: 9, rise: 0.6, spread: 0.55, size: 0.15 } },
  zombie_raise:    { puffs: 7, puffColor: "#7c6890", ring: "#8a6cab",
                     motes: { sprite: "ash", colors: ["#c5a8dd", "#9ad08c"], n: 10, rise: 0.85, spread: 0.45, size: 0.08, sway: 0.14 } },
  curse:           { glow: "140,60,190", puffs: 7, puffColor: "#74448f", ring: "#9a5cc4",
                     motes: { sprite: "star", colors: ["#c78be6", "#8c3cbe"], n: 7, rise: 0.5, spread: 0.42, size: 0.12, sway: 0.1 } },
  blind:           { puffs: 10, puffColor: "#6d6d7a", puffLift: 0.3 },
  befuddle:        { orbit: { sprite: "star", n: 4, color: "#ffd666" }, ms: 1200 },
  dire_bear_transform: { puffs: 8, puffColor: "#a18867",
                     motes: { sprite: "leaf", colors: ["#a9763c", "#7d5a35", "#c79a4e"], n: 9, rise: 0.4, spread: 0.65, size: 0.2, spin: 0.6, sway: 0.12 } },
  druid_revert:    { glow: "150,225,120", puffs: 4, puffColor: "#c9d7a8",
                     motes: { sprite: "leaf", colors: ["#a6d86c", "#74bb4b", "#d8efa0"], n: 10, rise: 0.55, spread: 0.6, size: 0.19, spin: 0.6, sway: 0.12 } },
  // Halfellow "Throw a Party": the big one shows who was covered and lingers
  // for that (2026-09-04, user-directed); the confetti goes off at the city.
  throw_a_party:   { ms: 6000, area: "255,205,86" },
  party_confetti:  { ms: 1300, motes: { sprite: "confetti", colors: ["#e4574c", "#f2c14b", "#5aa9e0", "#7cc05a", "#c77bd6"], n: 20, rise: 0.35, spread: 0.85, size: 0.1, spin: 1.1, sway: 0.1 } },
};

/**
 * How a unit leaves the field. The sprite itself is animated, so the death
 * belongs to the unit you were just looking at.
 *   fall     topples over, lies a moment, crumbles to dust (the default)
 *   crumble  machines and objects: collapses in a heap of bits
 *   sink     ships: heels over and goes under
 *   crash    airships: drops out of the sky in smoke
 *   fade     spirits: drifts up and dissolves
 */
window.GameData.DEATH_FX = {
  fall:    { ms: 1350, land: 330, impact: "dust", ash: ["#d8cdb8", "#9b8f7c"] },
  crumble: { ms: 1100, land: 240, impact: "rubble", ash: ["#c9bfae", "#8d8273"] },
  sink:    { ms: 1500, land: 200, ash: ["#e6f3f7", "#a9d3e2"] },
  crash:   { ms: 1350, land: 380, impact: "embers", ash: ["#6d625a", "#b9ab9b"] },
  fade:    { ms: 1100, land: 0, ash: ["#f3efff", "#b9a9e6"] },
};
