/**
 * RACE DATA
 * ---------
 * Pure data only -- no game logic here. Every race-specific number used
 * anywhere in the engine (combat.js, cities.js, ai.js, etc.) should be
 * read FROM this file, never hardcoded inline in logic files.
 *
 * Combat modifiers (defenseMult/forestCombatBonus/etc.) and
 * terrain/feature yield bonuses (tileBonuses/featureBonuses) are NOT
 * defined here -- they are unlocked entirely through the tech tree
 * (see tech_tree_design.md). Races start combat- and yield-neutral;
 * all engine call sites already fall back to neutral defaults (1.0
 * multiplier / no bonus) when a race has no such field set.
 *
 * Values are placeholders pending real playtesting, consistent with the
 * design docs -- see realms_of_influence_race_redesign_v2.md for full
 * rationale behind every number here.
 *
 * FIELD REFERENCE -- every field below is read via `race.xxx ?? <default>` at
 * each call site, so a race that omits a field silently gets that default,
 * never a crash or undefined behavior:
 *
 * THE FIVE "PERSONALITY" TRAITS (0.0-1.0 each) -- the real behavioral
 * core of a race. All five feed `racialWeights()` (ai.js, via a shared
 * `trait()` curve) AND `chooseStrategy()` (strategy.js), which together
 * pick and weight what an idle unit/city does this turn (settle vs. build
 * vs. hunt vs. explore vs. garrison). Default 0.5 wherever read directly.
 *   - militarism: NEVER read directly -- always through
 *     `effectiveMilitarism(civ)` (ai.js), which adds any civ-wide bonus
 *     earned so far (e.g. Halfellow's "every military tech completed"
 *     creep) on top of the race's base value. Drives: garrison-holding
 *     desire (blended with industriousness), the population-scaled army
 *     size cap/target, the wall-per-soldier build gate, offense/defense
 *     score weighting in chooseBuildAction, and the "hold vs. commit" bar
 *     in tactical combat decisions.
 *   - expansionism: Pioneer/Galley build-score weighting (how hard a civ
 *     chases new cities/coastal expansion) in chooseBuildAction and
 *     strategy.js's settle-focus scoring.
 *   - curiosity: research-focus weighting in strategy.js/racialWeights,
 *     PLUS several one-off "will this civ try something risky/new" rolls
 *     elsewhere (Dungeon Delve pursuit, Anti-Titan tactical learning) that
 *     reuse it as a general "how adaptable is this civ" knob rather than
 *     inventing a second trait.
 *   - industriousness: city-build-focus weighting, `raceUnitBuildRate`
 *     (how fast units complete), `advanceCityFill`'s per-turn tile
 *     fill-in rate, and `cities.js`'s influence-per-population multiplier
 *     (`industriousnessInfluenceMult` -- Halfellow's 1.0 ceiling reproduces
 *     the old flat 1.30 multiplier entirely through this one field now).
 *   - aggressiveness: read directly (not "effective") everywhere.
 *     `minAcceptableWinProbability(civ)` = 0.9 - aggressiveness*0.4 --
 *     the actual combat-odds bar a unit needs to clear before attacking.
 *     Also the flat per-turn probability an idle unit proactively hunts/
 *     raids instead of waiting for a fight to come to it.
 *
 * OTHER FIELDS:
 *   - startingTech: the one tech id every civ of this race starts the
 *     game with already completed (see main.js's civ-init, which both
 *     adds it to completedTechs and runs applyTechEffects on it).
 *   - avoidsCultureSpread (optional, default false): this race's AI would
 *     rather do nothing with a spare city-turn than spend it on Spread
 *     Culture (cities.js's applyCultureSpread -- the paid, one-turn
 *     influence boost), because it takes ground by force rather than by
 *     growing borders into it.
 *
 *     DECLARATION, NOT A SWITCH (2026-08-31): the flag says a race HAS this
 *     disposition; Game Difficulty decides whether it is actually honored
 *     (config.js's difficulty.levels[].enforceRaceCultureAversion). At Easy
 *     even a flagged race still spreads culture -- spending city-turns on
 *     influence instead of anything more useful is part of what makes Easy
 *     easy. Both conditions are required; see ai.js's trySpreadCulture.
 *
 *     Affects the AI ONLY -- a human player of that race keeps the action in
 *     their own ring menu at every difficulty, and nothing removes it from
 *     the game.
 *   - uniqueUnits / uniqueBuildings: NOT read by any engine or data code
 *     anywhere -- purely a human-readable roster list for this file's own
 *     documentation/cross-checking. Safe to edit freely; nothing breaks
 *     if it drifts out of sync with the actual tech tree (though it
 *     shouldn't).
 *   - borderColor: cosmetic, map borders only (ui/mapstyle.js). A brighter
 *     cousin of `color`, which is muted enough to vanish against the
 *     terrain that race favors. Falls back to `color` when omitted.
 *   - color / citySymbol / label / identity / id: cosmetic only --
 *     consumed by the UI layer (render.js/sidebar.js) for civ-colored
 *     sprites/borders and display text, never by engine logic.
 *
 * RACE-SPECIFIC ONE-OFFS (currently Undead and Halfellow only -- every
 * other race simply omits these, falling back to the "no bonus" default
 * noted at each call site):
 *   - noUpkeep (Undead): skips per-turn Coin/Harvest upkeep entirely
 *     (turns.js), and swaps in a much higher/steeper army-size cap curve
 *     in ai.js's computeMilitaryCap (since normal economic strain, the
 *     usual brake on army size, never applies to them).
 *   - noHealing / ruinHeal (Undead): combat.js's healUnit -- Undead never
 *     get the normal per-turn field/city heal tick, EXCEPT at full rate
 *     while standing on a Ruin tile.
 *   - healOnKillPct (Undead): ai.js -- on any kill, the attacker heals
 *     this % of its own max HP immediately (checked at every attack-
 *     resolution call site, not just one).
 *   - raiseDeadChance / raiseDeadPowerRatio (Undead): ai.js's
 *     maybeApplyZombie -- chance a defeated enemy unit is transferred to
 *     the Undead civ's control IN PLACE (same unit object, not a new one)
 *     under a persistent "zombie" condition: stats
 *     scaled to raiseDeadPowerRatio x the original (boosted further by the
 *     Necropolis building), 0% First Strike, level/XP reset and frozen at
 *     level 1 forever after. See combat.js's effectiveAttack/effectiveDefense/
 *     effectiveFirstStrikePct/grantXP for the actual effect implementation.
 *   - ownCityHealingMultiplier / influenceHealMult (Halfellow):
 *     combat.js's healUnit -- a flat multiplier on the heal roll while
 *     resting in this civ's OWN city (replaces the universal 4x default),
 *     further scaled by influenceHealMult while on any tile this civ owns
 *     at all (not just inside a city).
 *
 * DAY/NIGHT VISION PENALTY (Human, Orc, Dwarf, Halfellow, Elf -- not a
 * tech-gated combat/vision modifier despite this file's header note above;
 * this is an unconditional-from-turn-1 environmental trait, the same
 * category as avoidsCultureSpread/ownCityHealingMultiplier just above, not
 * something unlocked through the tech tree):
 *   - visionPenaltySlots (optional, default: never penalized): a list of
 *     0-11 day/night cycle slots (turns.js's phaseForTurn) during which
 *     this race's vision radius -- city and unit alike -- is reduced by 1,
 *     floored at MIN_VISION_RADIUS. See turns.js's dayNightVisionPenaltyFor
 *     and refreshVisibility. Every race here sees worse for exactly 4 of
 *     the cycle's 12 turns, each in a different window, so no kingdom holds
 *     a net sight advantage across a full cycle: Human/Halfellow across
 *     Dusk+Midnight (slots 6-9), Orc/Dwarf at Mid-Day, Elf split across
 *     Mid-Day and Mid-Night instead of one continuous block. Undead omits
 *     this field entirely (not yet a real playable race -- placeholder
 *     data only).
 *
 *     Recomputed (2026-09-12) for the day/night cycle's Day=6/Dusk=2/
 *     Midnight=2/Dawn=2 reproportion (was Day=4/Twilight=2/Night=4/Dawn=2).
 *     Human/Halfellow's window is numerically unchanged -- slots 6-9 were
 *     "all of Night" before and are now "all of Dusk+Midnight", the same 4
 *     slots either way. Orc/Dwarf's window shrank from "all of Day" (Day
 *     was only 4 slots) to the middle 4 of the new 6-slot Day, since
 *     covering all 6 would double their penalized-turn count relative to
 *     every other race and break the "exactly 4 of 12" balance. Elf's
 *     Mid-Night half (slots 7,8) is unchanged for the same reason
 *     Human/Halfellow's window is; only its Mid-Day half re-centers on the
 *     new 6-slot Day.
 */

window.GameData = window.GameData || {};

window.GameData.RACES = {
  human: {
    id: "human",
    label: "Human",
    identity: "The Arcane Crown",
    color: "#8e44ad",
    borderColor: "#c266f0",
    citySymbol: "⌂",

    // Aggressiveness: flat value (0.0 - 1.0), used by ai.js threshold formula.
    aggressiveness: 0.5,

    // Personality traits (0.0–1.0) — drive all AI scoring and behavior.
    // See ai.js racialWeights() for how each trait maps to decisions.
    militarism:      0.6, // balanced-leaning-defensive — builds armies when threatened, not as first instinct
    // Trimmed 0.8 -> 0.6, then back up to 0.7 (2026-09-13, user-directed).
    // 0.6 overcorrected: a follow-up 6-seed sweep of just Human's four
    // matchups showed it flipping from beating Elf/Dwarf 4-2 each (at 0.8)
    // to LOSING to both 2-4 each -- 0.7 splits the difference between
    // "clear outlier" and "underdog". (Orc was 5-0-1 against Human
    // regardless of this value at either 0.8 or 0.6 -- that specific
    // matchup's problem turned out to be a pioneer-safety gap, not a trait
    // number; see ai.js's maybeFoundCity IMMINENT_THREAT_RADIUS flee check.)
    expansionism:    0.7, // eager settlers; Humans expand aggressively by land and sea
    // Trimmed 0.9 -> 0.7 (2026-09-12, user-directed): Human was the only
    // race with no genuine dump stat (every other race trades off HARD
    // somewhere -- Orc's curiosity 0.2, Halfellow's militarism, Dwarf's
    // expansionism 0.2), which headless sim testing showed made it the
    // clear win-rate outlier (65% in 1v1) with nothing else touched. Was
    // still the highest curiosity of any race even at 0.7 (Halfellow's
    // 0.6 was next), so this trims the outright ceiling rather than
    // demoting Human's identity as the research-forward race.
    //
    // Tried 0.7 -> 0.6 (2026-09-13, user-directed, reverted same day): the
    // pioneer flee fix (ai.js) had pushed Human vs Dwarf from an even 3-3
    // to 5-0-1, and this was meant to claw it back. It didn't -- Dwarf
    // barely moved (still 5-1) -- while Human vs Elf flipped from 2-4 to
    // 5-1 and Human vs Orc from an even 3-3 to 5-1, BOTH already-working
    // matchups broken by a change meant to fix a third. A trait nerf
    // producing more wins across multiple matchups has no coherent causal
    // story; it's the simulation's chaotic sensitivity to small trait
    // changes outrunning what a 6-seed sample can reliably steer, not a
    // real signal. Reverted to 0.7. Human vs Dwarf (5-0-1) is left
    // unresolved pending either a much larger seed sample to confirm real
    // signal vs noise, or a fix targeted at the Dwarf side specifically
    // rather than another global Human trait.
    curiosity:       0.7, // strong research drive; adaptability through tech
    industriousness: 0.7, // solid city development; roads and markets before barracks

    // Starting tech id (must exist in techs.js)
    startingTech: "spears_raised",

    // Humans see worse from Dusk through Midnight -- see this file's header
    // note on visionPenaltySlots.
    visionPenaltySlots: [6, 7, 8, 9],

    uniqueUnits: ["spearguard", "cavalry", "knight", "archer", "longbowman", "catapult", "trebuchet", "wizard"],
    uniqueBuildings: ["bazaar", "guild_hall", "mage_college", "palace"],
  },

  elf: {
    id: "elf",
    label: "Elf",
    identity: "The Forest/Nature Specialist",
    color: "#3f8f5c",
    borderColor: "#52e6a4",
    citySymbol: "♣",

    // Forest is the elves' racial terrain (movement/harvest/lore/defense, plus
    // a permanent map-wide reveal at L4) -- see techs.js's elf_* civic/
    // military techs, mirroring how Dwarf's Mountain identity works.

    aggressiveness: 0.3,

    // Personality traits
    militarism:      0.7, // strong standing armies (2026-09-26, user-directed: reduced from 0.8)
    expansionism:    0.4,
    curiosity:       0.4,
    industriousness: 0.6, // deeply invested in city development and grove infrastructure

    startingTech: "elf_watching_hunting",

    // Elves see worse at Mid-Day (middle 2 of the 6-turn Day) and Mid-Night
    // (middle 2 of the 4-slot Dusk+Midnight stretch) -- see this file's
    // header note on visionPenaltySlots.
    visionPenaltySlots: [2, 3, 7, 8],

    uniqueUnits: ["ranger", "blade_dancer", "druid", "raptor", "shadowsteed", "awakened_oak"],
    uniqueBuildings: ["treetop_watch", "silverleaf_atelier", "altar_of_ages", "wellspring_grove"],
  },

  dwarf: {
    id: "dwarf",
    label: "Dwarf",
    identity: "The Underground/Highland Specialist",
    color: "#9a7b56",
    borderColor: "#f0924a",
    citySymbol: "◆",

    // Hills movement + mountain tunneling are unlocked via the
    // dwarf_stonecunning L1 civic tech -- see techs.js.

    aggressiveness: 0.4,

    // Personality traits
    militarism:      0.7, // strong standing armies; every hold must be defended
    expansionism:    0.2, // slow to expand; dwarves deepen what they hold rather than spreading thin
    curiosity:       0.4, // practical research — engineering and stonecraft over abstract lore
    industriousness: 0.9, // maximum city development; forges, walls, and deep roads first

    startingTech: "dwarf_foe_hammer",

    // Dwarves see worse at Mid-Day (the middle 4 of Day's 6 turns) -- see
    // this file's header note on visionPenaltySlots.
    visionPenaltySlots: [1, 2, 3, 4],

    uniqueUnits: ["foehammer", "troubadour", "musketeer", "runeforged_titan"],
    uniqueBuildings: ["deep_forge", "great_hall", "runewall", "deep_gate"],
  },

  orc: {
    id: "orc",
    label: "Orc",
    identity: "The Raider Economy",
    color: "#7a2e2e",
    borderColor: "#e5483d",
    citySymbol: "✖",

    aggressiveness: 0.9,

    // Personality traits
    militarism:      0.9, // maximum armies; orcs measure status in blades
    expansionism:    0.6, // expand aggressively but not strategically — raid first, settle later
    curiosity:       0.2, // minimal research; cold iron and sharp instinct over scholarship
    industriousness: 0.3, // low city investment; war camps over workshops

    startingTech: "orc_raiders",

    // Orcs see worse at Mid-Day (the middle 4 of Day's 6 turns) -- see this
    // file's header note on visionPenaltySlots.
    visionPenaltySlots: [1, 2, 3, 4],

    // Orcs take ground by holding it with blades, not by growing culture
    // into it -- see this file's header note on this field. Honored only at
    // Normal and above; at Easy an Orc AI still spreads culture.
    avoidsCultureSpread: true,

    uniqueUnits: ["raider", "impaler", "wolf_rider", "bog_witch", "battering_ram", "ogre", "dragon", "dire_wolf"],
    uniqueBuildings: ["war_camp", "butchery", "dragon_den", "ancestral_dolmen"],
  },

  undead: {
    id: "undead",
    label: "Undead",
    identity: "The Relentless Occupier",
    color: "#5b5470",
    borderColor: "#a79be0",
    citySymbol: "✝",

    noUpkeep: true,       // units never cost ongoing Coin/Harvest upkeep
    noHealing: true,      // never heals via normal field/city tick — only on ruin tiles or on kill
    ruinHeal: true,       // heals at field rate when standing on a ruin tile
    healOnKillPct: 30,    // restores 30% maxHp when this civ's unit kills an enemy

    // Raise Dead
    raiseDeadChance: 1.0,     // confirmed: always triggers
    raiseDeadPowerRatio: 0.5, // raised unit's stats = 0.5x the defeated unit's

    aggressiveness: 0.9,

    // Personality traits
    militarism:      0.8, // every claimed tile is held; undead do not give ground
    expansionism:    0.4, // slow deliberate expansion — consolidate fully before advancing
    curiosity:       0.1, // dark knowledge is static; undead rarely innovate
    industriousness: 0.2, // moderate city development; barrows and wards before markets

    startingTech: "undead_arms",

    uniqueUnits: ["skeleton"],
    uniqueBuildings: ["barrow", "bone_reliquary", "cursed_obelisk", "necropolis"],
  },

  halfellow: {
    id: "halfellow",
    label: "Halfellow",
    identity: "The Homesteader",
    color: "#c9a857",
    borderColor: "#ffdd66",
    citySymbol: "♥",

    // Influence-per-population is derived from industriousness alone --
    // see cities.js's industriousnessInfluenceMult.

    // Healing: bonus in own territory and cities
    ownCityHealingMultiplier: 6, // 6x(3d6)% instead of universal 4x(3d6)%
    influenceHealMult: 1.25,     // +25% heal rate when on any tile owned by this civ

    // Halfellows see worse from Dusk through Midnight -- see this file's
    // header note on visionPenaltySlots.
    visionPenaltySlots: [6, 7, 8, 9],

    aggressiveness: 0.1,

    // Personality traits
    // Raised 0.2 -> 0.3 (2026-09-12, user-directed): headless sim testing
    // found Halfellow still losing every 1v1 to Elf/Dwarf's standing
    // armies even after the trap/mushroom build-priority fix -- a small
    // bump here lets it hold a real garrison without abandoning "not a
    // soldier race" (still the lowest militarism of any race by a wide
    // margin: Orc's next-lowest combat-relevant race sits at 0.9).
    militarism:      0.3, // minimal standing armies; halfellows rely on community, not soldiers
    expansionism:    0.3, //
    curiosity:       0.6, // strong research; halfellows value hearth-wisdom and practical craft
    // Raised to the 1.0 ceiling (2026-09-12, was 0.8) to match what
    // cities.js's own comments already assumed ("a max-industriousness civ
    // (Halfellow, 1.0)", cities.js:158/1446) -- a real mismatch between
    // documented design intent and the shipped value. Also the direct lever
    // for Halfellow's win condition being influence/territory rather than
    // conquest (see cities.js's industriousnessInfluenceMult): at 0.8 it was
    // under-delivering on its own "maximum city investment" identity below.
    industriousness: 1.0, // maximum city investment; halls, hearths, and gardens before walls

    startingTech: "halfellow_arms",

    uniqueUnits: ["wanderer", "pony_patrol", "militia", "trouble_maker", "mycomancer"],
    uniqueBuildings: ["farmers_market", "neighborhood_pub", "historical_society", "armory"],
  },
};

window.GameData.RACE_LIST = Object.keys(window.GameData.RACES).filter((r) => r !== "undead");

// Wandering Monsters (see doc/world_encounters_design.md): a minimal race
// record for the "MONSTERS" pseudo-civ, deliberately NOT inside RACES above
// -- RACE_LIST (and anything building the new-game race-picker off it) must
// never see this as a pickable kingdom. Personality traits are present only
// as a defensive fallback for any shared code path that happens to call
// getRace on it (monster units are driven by their own dedicated AI in
// ai.js, never the generic per-race decision-making that actually reads
// these) -- neutral 0.5 default, matching every trait's own `?? 0.5`
// fallback convention elsewhere (e.g. tech.js/ai.js's `race.curiosity ?? 0.5`).
window.GameData.MONSTER_RACE = {
  id: "monster", label: "Wandering Monsters", identity: "Untamed Wildlife",
  color: "#5c5544", citySymbol: "",
  aggressiveness: 0.5, militarism: 0.5, expansionism: 0, curiosity: 0.5, industriousness: 0,
  startingTech: null, uniqueUnits: [], uniqueBuildings: [],
};

/** Helper: get race data by id, throws loudly if unknown (fail fast, not silently undefined) */
window.GameData.getRace = function (raceId) {
  if (raceId === window.GameData.MONSTER_RACE.id) return window.GameData.MONSTER_RACE;
  const race = window.GameData.RACES[raceId];
  if (!race) {
    throw new Error(`[GameData] Unknown race id: "${raceId}"`);
  }
  return race;
};

/** The unit id a race's own startingTech unlocks (Human -> "spearguard",
 *  Orc -> "raider", ...) -- i.e. that race's signature Layer-1 fighter,
 *  guaranteed buildable from turn 1 of every game (see main.js's
 *  createNewGame). null for a race with no startingTech (the Monster
 *  pseudo-race) or whose startingTech carries no unlock_unit effect.
 *  Depends on window.GameData.getTech, so callers must wait until techs.js
 *  has loaded -- fine for every real caller (sprites.js's preloadAll/
 *  sfx.js's init, both called well after all js/data/*.js scripts have run),
 *  never called during this file's own top-level evaluation. */
window.GameData.raceStartingUnitId = function (raceId) {
  const race = window.GameData.getRace(raceId);
  if (!race.startingTech) return null;
  const tech = window.GameData.getTech(race.startingTech);
  const effect = tech.effects.find((e) => e.type === "unlock_unit");
  return effect ? effect.unit : null;
};
