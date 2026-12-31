'use strict';

/**
 * Player against player outside the arena, where buffs, potions and enhancements count. No page code, so tests/arena/pvp.test.mjs can run it.
 * Buff texts: discord_modules/updated-buff-list.html. How they add up follows the notes in github.com/cristimirt/fallenswordtoolkit (MIT).
 * shortcut: the game publishes no fight formula, so these are estimates; correct them when real fights disagree: RATES, the ±5% on attack and damage only,
 * and chances "in combat" that are drawn once, as the fight starts.
 */
(function initPvpEngine(root) {
  const STATS = ['att', 'def', 'arm', 'dam', 'hp'];
  const ROUNDS = 50; // then the combat is unresolved
  // Combat enhancements (docs/Enhancements/enhancements.html), in the order of an item's `enh`. Hypnotize and Soulless are left out: nobody knows how often they work
  const ENHANCEMENTS = ['Piercing Strike', 'Critical Hit', 'Dodge', 'Nullify', 'Reinforced Armor', 'First Strike', 'Duelist'];
  // How often each works at 100%, from players' tests. Duelist always works: +10% attack and damage
  const RATES = [0.26, 0.02, 0.04, 0.05, 0.25, 0.11, 0.1];

  // [buff, % per level]: raises the 100% limit of the enhancement in the same place of ENHANCEMENTS
  const LIMITS = [['Sharpen', 0.1], ['Critical Strike', 0.1], ['Side Step', 0.2], ['Degrade', 0.2], null, null, ['Riposte', 0.2]];

  // [buff, % per level, stats]: more of the stats a player has without gear
  const BASE = [['Rage', 0.2, ['att']], ['Fury', 0.1, ['att', 'dam']], ['Berserk', 0.2, ['dam']], ['Evade', 0.1, ['def']], ['Fortify', 0.1, ['arm']], ['Rock Skin', 0.1, ['def', 'arm']],
    ['Aura of Protection', 0.1, ['def', 'arm', 'hp']], ['Great Vigor', 0.2, ['hp']], ['Stout Hearted', 0.5, ['hp']]];
  // [buff, % per level, slot]: more of one item's stats
  const PIECE = [['Enchant Weapon', 0.1, 'Weapon'], ['Enchant Helmet', 0.1, 'Helmet'], ['Enchanted Armor', 0.1, 'Armor'], ['Iron Fist', 0.1, 'Gloves'], ['Enchant Boots', 0.1, 'Boots'],
    ['Enchant Shield', 0.1, 'Shield'], ['Enchant Ring', 0.1, 'Ring'], ['Cursed Ring', 0.2, 'Ring'], ['Enchant Amulet', 0.1, 'Amulet'], ['Enchant Rune', 0.1, 'Rune'], ['Cursed Rune', 0.2, 'Rune']];
  // [buff, % per level, stats, when]: sets = for each complete set, allSet = every item belongs to a set, complete = and that set is complete,
  // close = item levels within 25, epic and common = for each such item
  const GEAR = [['Keen Edge', 0.1, ['att'], 'sets'], ['Shield Wall', 0.05, ['def'], 'sets'], ['Armor Boost', 0.05, ['arm'], 'sets'], ['Smashing Hammer', 0.05, ['dam'], 'sets'], ['Vitality', 0.1, ['hp'], 'sets'],
    ['Coordinated Attack', 0.05, ['att', 'dam'], 'allSet'], ['Coordinated Defense', 0.05, ['def', 'arm'], 'allSet'], ['Balanced Attack', 0.05, ['att', 'dam'], 'close'], ['Balanced Defense', 0.05, ['def', 'arm'], 'close'],
    ['Perfect Fit', 0.05, STATS, 'complete'], ['Invigorate', 0.01, STATS, 'epic'], ['Trendy', 0.01, STATS, 'common']];
  // [buff, % per level, from, to]
  const MOVES = [['Nightmare Visage', 0.25, ['att'], 'def'], ['Relentless', 0.15, ['dam'], 'att'], ['Aegis Shield', 0.15, ['def'], 'arm'], ['Barricade', 0.15, ['dam'], 'def'], ['Entrench', 0.25, ['dam'], 'arm'],
    ['Severe Condition', 0.25, ['att', 'def', 'dam', 'arm'], 'hp']];
  const FIGHT = ['Constitution', 'Sanctuary', 'Fortitude', 'Anchored', 'Chi Strike', 'Flinch', 'Terrorize', 'Dark Curse', 'Dispel Curse', 'Smite', 'Stumble', 'Deflect', 'Anti Deflect',
    'Ageless', 'Wither', 'Golden Shield', 'Overwhelm', 'Shatter Armor', 'Hardened', 'Force Shield', 'Absorb', 'Shockwave',
    'Bloodlust', 'Wear Down', 'Avenger', 'Stalwart Heart', 'Blood Thirst', 'Reflection', "Reaper's Lantern", 'Armor of Thorns', 'Healing Song', 'Healer', 'Block', 'Last Ditch', 'Undying Zone',
    'Ignite', 'Enkindle', 'Poison', "Serpent's Pact", 'Stun', 'High Guard', 'Savagery', 'Invert', 'Swift Strike', 'Fumble', 'Tough as Nails',
    'Sealed', 'Spell Breaker', 'Reckoning', 'Demoralize', 'Dirty Trick', 'Impenetrable Armor', 'Empower', ...LIMITS.filter(Boolean).map(([name]) => name)];
  // Buffs with a downside or a condition, besides MOVES
  const RISKY = ['Shield Strike', 'Gambler', 'Fist Fight', 'Heavy Weight'];
  // These work only for the player who starts the fight, or only for the one attacked
  const ATTACK_ONLY = ['Bloodlust', 'Wear Down', 'Reckoning', 'Demoralize', 'Anti Deflect'];
  const DEFEND_ONLY = ['Smite', 'Stumble', 'Fumble', 'Deflect', 'Dirty Trick', 'Impenetrable Armor', 'Swift Strike'];
  const names = (list) => list.map(([name]) => name);
  /** gear: raise the stats shown on a profile. fight: act in the fight. optional: have a downside or a condition, so presets leave them off. */
  const BUFFS = { gear: ['Epic Forge', 'Epic Craft', 'Attune', 'All For One', 'Defensive Aura', 'Layered Armor', ...names(PIECE), ...names(GEAR), ...names(BASE)], fight: FIGHT, optional: [...names(MOVES), ...RISKY] };

  const MAX_ENHANCEMENT = 150; // the most that counts, from all gear together (owner)
  const MAX_LEVEL = { Deflect: 175, Stumble: 175, Fumble: 175 };
  // docs/ComposingGuide/composing-skills.html
  const COMPOSED = { 'Keen Edge': 350, 'Coordinated Defense': 350, 'Coordinated Attack': 350, 'Shield Wall': 355, Sanctuary: 400, 'Anti Deflect': 350, 'Smashing Hammer': 480, Terrorize: 350, Flinch: 400,
    Constitution: 350, 'Armor Boost': 350, Ageless: 350, Anchored: 250, Healer: 350 };
  const PRESETS = { none: 'No buffs', regular: 'Regular buffs (175)', high: '209 buffs', composed: 'Composed potions, the rest 175', composedHigh: 'Composed potions, the rest 209', potions: 'Biggest potions in the game' };
  // Nobody can cast these. The stat buffs are from the owner; the last five are missing from a player with every buff they could cast
  const POTION_ONLY = ['Attune', 'Enchant Helmet', 'Enchant Boots', 'Enchant Ring', 'Enchant Amulet', 'Enchant Rune', 'Vitality', 'Trendy', 'Stout Hearted',
    'Block', "Reaper's Lantern", 'Undying Zone', 'Enkindle', "Serpent's Pact"];
  /** A buff's level in a preset. Buffs that only potions give are off, except in `potions`. `potions` is the highest level any potion gives: { buff: level }. Distil makes what a potion gives 15% stronger. */
  function presetLevel(preset, name, potions = {}, distil = false) {
    if (preset === 'none' || BUFFS.optional.includes(name)) return 0;
    const drunk = (level) => Math.floor((level * (distil ? 115 : 100)) / 100);
    const composed = COMPOSED[name] && drunk(COMPOSED[name]);
    const cast = (casterLevel) => (POTION_ONLY.includes(name) ? 0 : casterLevel);
    const level = { regular: cast(175), high: cast(209), composed: composed ?? cast(175), composedHigh: composed ?? cast(209), potions: Math.max(cast(209), composed ?? 0, drunk(potions[name] ?? 0)) }[preset];
    return Math.min(level, MAX_LEVEL[name] ?? Infinity);
  }

  // Guild structures: [name, points per level, % per level, stats]
  const STRUCTURES = [['Battle Totem', 2, 0, ['att']], ['Armory', 2, 0, ['def', 'arm']], ['Weaponsmith', 3, 0, ['dam']], ['Health Shrine', 5, 0, ['hp']],
    ['Sharpening Stone', 0, 0.1, ['att']], ['Guard Tower', 0, 0.1, ['def']], ['Artificer', 0, 0.1, ['arm']], ['War Shrine', 0, 0.1, ['dam']], ['Healing Tent', 0, 0.1, ['hp']]];
  // Guild achievements: +2% of one stat for every member
  const ACHIEVEMENTS = { att: 'Open Season', def: "Ain't Easy Being Green", arm: 'Rock Bottom', dam: 'Reign of Fire', hp: 'Gone Fishing' };
  /** What a guild adds to each stat: { flat, relics, structures, achievements }, the last three in %. relics: { stat: % }, structures: { name: level }, achieved: { stat: true }. */
  function guildBonus(relics, structures = {}, achieved = {}) {
    const of = (s, column) => STRUCTURES.reduce((sum, row) => sum + (row[3].includes(s) ? row[column] * (structures[row[0]] ?? 0) : 0), 0);
    const each = (value) => Object.fromEntries(STATS.map((s) => [s, value(s)]));
    return { flat: each((s) => of(s, 1)), relics: each((s) => relics[s] ?? 0), structures: each((s) => of(s, 2)), achievements: each((s) => (achieved[s] ? 2 : 0)) };
  }

  const START = { att: 1, def: 1, arm: 1, dam: 1, hp: 10 }; // a new character
  /** The most points a player of this level can have put into their own stats: two for every level gained. Some keep points unspent. */
  const levelPoints = (level) => 2 * Math.max(0, level - 1);
  /** A guess at a player's stats without gear: points spent as in `like`, someone's stats without gear at `likeLevel`, or without it all spent evenly. */
  function ownStats(level, like, likeLevel) {
    const spent = (s) => (like ? (Math.max(0, like[s] - START[s]) * levelPoints(level)) / Math.max(1, levelPoints(likeLevel)) : levelPoints(level) / STATS.length);
    return Object.fromEntries(STATS.map((s) => [s, START[s] + Math.round(spent(s))]));
  }
  /**
   * The same, with points only where they explain something: `wanted` is how many each stat could use, and `worth` how much of a
   * difference one makes there. What is left stays unspent.
   */
  function spendPoints(level, wanted, worth) {
    let left = levelPoints(level);
    const own = { ...START };
    for (const s of [...STATS].sort((a, b) => worth[b] - worth[a])) {
      const points = Math.min(left, Math.max(0, Math.round(wanted[s])));
      own[s] += points;
      left -= points;
    }
    return own;
  }

  const levelOf = (levels, name) => Math.min(levels[name] ?? 0, MAX_LEVEL[name] ?? Infinity);
  // The first rounding drops float noise: 1000 x 10% must not become 101
  const share = (value, pct) => Math.ceil(Number(((value * pct) / 100).toFixed(6)));

  const shareDown = (value, pct) => Math.floor(Number(((value * pct) / 100).toFixed(6)));

  /** One forged item with its owner's buffs. `item` is the same item before the Hell Forge. */
  function pieceStats(item, forged, levels) {
    const pct = PIECE.reduce((sum, [name, per, slot]) => sum + (slot === item.slot ? per * levelOf(levels, name) : 0), 0);
    return Object.fromEntries(STATS.map((s) => {
      if (forged[s] <= 0) return [s, forged[s]];
      // The Enchant and Cursed buffs also raise what Epic Craft adds (exact on a real profile), but not Epic Forge (fits best, not proven)
      const crafted = forged[s] + share(item.craft?.[s] ?? 0, 0.5 * levelOf(levels, 'Epic Craft'));
      return [s, crafted + share(crafted, pct) + share(forged[s] - item[s], 0.5 * levelOf(levels, 'Epic Forge'))];
    }));
  }

  /** The stats a profile shows. gear: { totals, bare, bonus, eliteBonus, sets, allSet, complete, close, epic, common }, where totals hold bonus (all set bonuses) and that holds eliteBonus (of Super Elite sets), and bare is the items alone, without Enchant or Cursed buffs; naked: the player's stats without gear or buffs; guild: from guildBonus(). The order and the rounding are exact on a dozen real profiles with a few buffs, and within 1% with 60; other buffs are assumed to work like those. */
  function profileStats(gear, naked, levels, guild = guildBonus({})) {
    const of = (name) => levelOf(levels, name);
    // What a buff adds goes through the guild's relics and structures on its own, apart from the stats it is taken from
    const inGuild = (value, s) => { const withRelics = value + share(value, guild.relics[s]); return withRelics + share(withRelics, guild.structures[s]); };
    const base = (s) => shareDown(naked[s], BASE.reduce((sum, [name, per, stats]) => sum + (stats.includes(s) ? per * of(name) : 0), 0));
    const bonus = (s) => share(Math.max(0, gear.bonus[s]), 0.05 * of('Attune')) + share(Math.max(0, gear.eliteBonus[s]), 0.1 * of('All For One'));
    const out = Object.fromEntries(STATS.map((s) => [s, inGuild(Math.max(0, gear.totals[s] + naked[s]) + guild.flat[s], s) + inGuild(bonus(s), s) + inGuild(base(s), s)]));
    for (const when of ['sets', 'allSet', 'complete', 'close', 'epic', 'common']) {
      for (const s of STATS) {
        const pct = GEAR.reduce((sum, [name, per, stats, rule]) => sum + (rule === when && stats.includes(s) ? per * levelOf(levels, name) * Number(gear[when]) : 0), 0);
        // The game rounds these two down
        out[s] += when === 'sets' || when === 'complete' ? shareDown(out[s], pct) : share(out[s], pct);
      }
    }
    // From the items without set bonuses, Enchant or Cursed buffs. Only the guild raises it (seen for Layered Armor)
    out.def += inGuild(share(Math.max(0, gear.bare.att), 0.05 * of('Defensive Aura')), 'def');
    out.arm += inGuild(share(Math.max(0, gear.bare.dam), 0.05 * of('Layered Armor')), 'arm');
    for (const s of STATS) out[s] += share(out[s], guild.achievements[s]);
    return out;
  }

  /** A fighter from profile stats, its enhancements (% each, as in ENHANCEMENTS) and its buffs. */
  function createFighter(profile, enh, levels) {
    const of = (name) => levelOf(levels, name);
    const s = { ...profile };
    s.def += share(s.def, 0.1 * of('Constitution'));
    s.arm += share(s.arm, 0.1 * of('Sanctuary'));
    const start = { ...s };
    for (const [name, per, from, to] of MOVES) {
      for (const stat of from) {
        const moved = Math.min(s[stat], share(start[stat], per * of(name)));
        s[stat] -= moved;
        s[to] += moved;
      }
    }
    s.hp += share(start.def, 0.1 * of('Fortitude')) + share(start.dam, 0.05 * of('Anchored')) + share(start.arm, 0.025 * of('Tough as Nails'));
    s.dam += share(s.hp, 0.1 * of('Chi Strike'));
    s.dam += share(s.dam, 0.025 * of('Heavy Weight'));
    const [pierce, critical, dodge, nullify, reinforced, first, duelist] = RATES.map((rate, i) => {
      const [limit, per] = LIMITS[i] ?? ['', 0];
      return (rate * Math.min(100 + per * of(limit), (enh?.[i] ?? 0) * (1 + 0.001 * of('Empower')))) / 100;
    });
    return { ...s, of, enh: { pierce, critical, dodge, nullify, reinforced, first, duelist }, source: [profile, enh, levels] };
  }

  /** The share of attacks that Deflect stops before the fight. */
  const deflected = (attacker, defender) => 0.0025 * defender.of('Deflect') * (1 - Math.min(1, 0.002 * attacker.of('Anti Deflect')));

  /**
   * How `attacker` does when it starts the fight. A fight nobody wins is a failed attack.
   * @param {object} attacker From createFighter(). @param {object} defender The same.
   * @returns {{win: number, none: number}} Shares of the fights; the rest is lost.
   */
  function odds(attacker, defender, trials) {
    const deflect = deflected(attacker, defender);
    const usual = facing(attacker, defender);
    const active = (levels) => [...FIGHT, ...BUFFS.optional].filter((name) => levels[name] > 0);
    const [attackerBuffs, defenderBuffs] = [active(attacker.source[2]), active(defender.source[2])];
    let [win, none] = [0, 0];
    for (let i = 0; i < trials; i++) {
      if (chance(deflect)) { none++; continue; }
      // Buffs that change other buffs: only then are both players worked out again
      const stripped = chance(0.001 * attacker.of('Fist Fight')) || chance(0.001 * defender.of('Fist Fight'));
      const mine = stripped ? {} : shaken(attacker, attackerBuffs, defender, true);
      const theirs = stripped ? {} : shaken(defender, defenderBuffs, attacker, false);
      const same = mine === attacker.source[2] && theirs === defender.source[2];
      const result = fight(same ? usual : facing(changed(attacker, mine), changed(defender, theirs)));
      if (result > 0) win++; else if (result === 0) none++;
    }
    return { win: win / trials, none: none / trials };
  }

  const chance = (p) => p > 0 && Math.random() < p;
  const roll = () => 0.95 + Math.random() * 0.1;
  const less = (value, part) => value * Math.max(0, 1 - part);
  const changed = (me, levels) => (levels === me.source[2] ? me : createFighter(me.source[0], me.source[1], levels));

  /**
   * My buff levels after Sealed (two gone), Spell Breaker (one gone) and Reckoning (one doubled).
   * shortcut: they pick among the buffs of the fight only; a real player also has others that can be hit, so their effect is a little too strong.
   */
  function shaken(me, buffs, foe, attacks) {
    const levels = me.source[2];
    const lost = (chance(0.002 * foe.of('Sealed')) ? 2 : 0) + (chance(0.001 * foe.of('Spell Breaker')) ? 1 : 0);
    const doubled = attacks && chance(0.002 * me.of('Reckoning'));
    if (buffs.length === 0 || (lost === 0 && !doubled)) return levels;
    const out = { ...levels };
    const any = () => buffs[Math.floor(Math.random() * buffs.length)];
    if (doubled) out[any()] *= 2;
    for (let i = 0; i < lost; i++) out[any()] = 0;
    return out;
  }

  /** Both players with the other's buffs on them: [attacker, defender]. */
  function facing(attacker, defender) {
    const side = (me, foe, attacks) => {
      const mine = (name, per) => per * me.of(name);
      const theirs = (name, per) => per * foe.of(name);
      return {
        enh: { ...me.enh, pierce: less(me.enh.pierce, attacks ? theirs('Impenetrable Armor', 0.0025) : 0), critical: less(me.enh.critical, attacks ? theirs('Impenetrable Armor', 0.0025) : 0) },
        att: less(me.att, theirs('Flinch', 0.001) + (attacks ? theirs('Fumble', 0.001) : 0)),
        dam: less(me.dam, theirs('Terrorize', 0.001) + (attacks ? theirs('Stumble', 0.001) : 0)),
        arm: less(me.arm, attacks ? theirs('Smite', 0.001) : 0),
        def: me.def, cursed: less(me.def, theirs('Dark Curse', 0.002)), hp: me.hp,
        // Chances drawn as the fight starts
        halved: attacks ? theirs('Dirty Trick', 0.0025) : theirs('Demoralize', 0.0025), dispel: mine('Dispel Curse', 0.001), golden: mine('Golden Shield', 0.0005), overwhelm: mine('Overwhelm', 0.0005),
        ageless: mine('Ageless', 0.002), wither: theirs('Wither', 0.002), shatter: less(theirs('Shatter Armor', 0.0005), mine('Hardened', 0.0005)), guard: mine('High Guard', 0.0005), savagery: mine('Savagery', 0.0005),
        shieldStrike: mine('Shield Strike', 0.001), gambler: mine('Gambler', 0.001), invert: theirs('Invert', 0.002), stun: theirs('Stun', 0.001), ditch: mine('Last Ditch', 0.002),
        undying: mine('Undying Zone', 0.001), swift: attacks ? 0 : mine('Swift Strike', 0.001),
        ignite: mine('Ignite', 0.001), burn: 0.1 * (1 + mine('Enkindle', 0.002)), poison: mine('Poison', 0.001), venom: 0.2 * (1 + mine("Serpent's Pact", 0.002)),
        // Every round, or every hit
        bloodlust: attacks ? mine('Bloodlust', 0.00025) : 0, worn: attacks ? 0 : theirs('Wear Down', 0.00025), avenger: mine('Avenger', 0.0003), stalwart: mine('Stalwart Heart', 0.0003),
        thirst: mine('Blood Thirst', 0.002), reflection: mine('Reflection', 0.002), lantern: mine("Reaper's Lantern", 0.0005), thorns: mine('Armor of Thorns', 0.0005), song: mine('Healing Song', 0.0005),
        healer: mine('Healer', 0.0001), block: mine('Block', 0.0001), force: mine('Force Shield', 0.001), absorb: mine('Absorb', 0.001), shock: mine('Shockwave', 0.001),
      };
    };
    return [side(attacker, defender, true), side(defender, attacker, false)];
  }

  /** A player as the fight starts, with every chance of that moment drawn. */
  function enter(side) {
    const half = chance(side.halved) ? 0.5 : 1;
    const enh = Object.fromEntries(Object.entries(side.enh).map(([name, rate]) => [name, rate * half]));
    let { att, dam, arm } = side;
    let def = chance(side.dispel) ? side.def : side.cursed;
    att *= 1 + enh.duelist;
    dam *= 1 + enh.duelist;
    const start = [att, def, arm, dam];
    if (chance(side.guard)) { def += start[0]; arm += start[3]; }
    if (chance(side.savagery)) { att += start[1]; dam += start[2]; }
    if (chance(side.golden)) { def *= 2; arm *= 2; }
    if (chance(side.overwhelm)) { att *= 1.5; dam *= 1.5; }
    if (chance(side.shatter)) arm /= 2;
    if (chance(side.shieldStrike)) { dam *= 2; def = 0; }
    let hp = side.hp * (chance(side.ageless) ? 2 : 1) * (chance(side.wither) ? 0.5 : 1);
    if (chance(side.gambler)) {
      const lucky = Math.floor(Math.random() * 5);
      [att, def, arm, dam, hp] = [att, def, arm, dam, hp].map((value, i) => value * (i === lucky ? 3 : 0.5));
    }
    if (chance(side.invert)) [def, arm] = [arm, def];
    hp = Math.max(1, hp);
    return { side, enh, att, def, arm, dam, hp, max: hp, skip: 0, hits: 0, lanterns: 0, stored: 0, stunned: chance(side.stun),
      extra: [chance(side.ignite) ? side.burn : 0, chance(side.poison) ? side.venom : 0], ditch: chance(side.ditch) };
  }

  /** One attack in a round. */
  function strike(from, to, round) {
    if (from.skip > 0) { from.skip--; return; }
    if (chance(from.side.thirst)) to.hp *= 0.95;
    if ((from.stunned && Math.random() < 0.5) || chance(to.enh.dodge)) return;
    const critical = chance(from.enh.critical); // it ignores attack and defense
    const att = from.att * (1 + from.side.avenger * Math.min(5, from.hits));
    if (!critical && att * roll() < less(to.def, to.side.worn * (round - 1)) && Math.random() >= 0.02) return; // attack at or above defense hits, below it 2% still do (owner)
    const armor = to.arm * (1 + to.side.stalwart * Math.min(5, to.hits)) * (chance(to.enh.reinforced) ? 1.25 : 1) * (chance(from.enh.pierce) ? 0.5 : 1);
    let damage = (from.dam * (1 + from.side.bloodlust * (round - 1)) * roll() + from.stored - armor) * (critical ? 2 : 1) * (1 + from.extra[0] * Math.random() + from.extra[1] * Math.random())
      * (chance(to.enh.nullify) ? 0.8 : 1) * (chance(to.side.absorb) ? 0.75 : 1);
    damage = chance(to.side.block) ? 0 : chance(to.side.force) ? 1 : Math.max(1, damage);
    from.stored = 0;
    to.stored = damage * to.side.reflection;
    to.hits++;
    to.hp -= damage;
    if (from.side.lantern > 0 && from.lanterns++ < 3) { to.max = less(to.max, from.side.lantern); to.hp = Math.min(to.hp, to.max); }
    from.hp = Math.min(from.max, from.hp + damage * from.side.song) - damage * to.side.thorns;
    if (chance(from.side.shock)) to.skip = Math.max(to.skip, 1);
  }

  /** One fight: 1 when the attacker wins, -1 when the defender does, 0 when it is unresolved. */
  function fight([a, d]) {
    const [x, y] = [enter(a), enter(d)];
    if (chance(y.enh.first)) x.skip = 1;
    const order = chance(d.swift) ? [y, x] : [x, y];
    const undying = chance(a.undying) || chance(d.undying);
    for (let round = 1; round <= ROUNDS; round++) {
      for (const [from, to] of [order, [order[1], order[0]]]) {
        strike(from, to, round);
        for (const player of [to, from]) {
          if (player.hp > 0) continue;
          if (undying && round <= 2) player.hp = 1;
          else if (player.ditch) { player.hp = 1; player.ditch = false; }
          else return player === y ? 1 : -1;
        }
      }
      for (const player of order) if (chance(player.side.healer)) player.hp = player.max;
    }
    return 0;
  }

  // --- Searches over [{ fighter, total }] ---
  /** Keeps the best by `score(candidate, trials)`, with more fights for fewer candidates each time. job.check() may throw to stop. */
  async function best(candidates, score, job, count = 8) {
    let list = candidates;
    for (const [trials, keep] of [[12, 300], [100, 40], [1000, count]]) {
      const scored = [];
      for (const candidate of list) {
        scored.push([score(candidate, trials), candidate]);
        await job.breathe();
      }
      list = scored.sort((a, b) => b[0] - a[0] || b[1].total - a[1].total).slice(0, keep).map(([, candidate]) => candidate);
    }
    return list;
  }

  /**
   * The defender whose best counter wins least. Each step adds the best counter to the last answer to the attackers a defender must survive.
   * shortcut: stops after `steps`, so a slightly harder build may exist; raise it if answers change much between runs.
   * @returns {Promise<{defender: object, counter: object, win: number}>}
   */
  async function hardestToBeat(attackers, defenders, job, steps = 8) {
    const known = [];
    let hardest = null;
    let [defender] = [...defenders].sort((a, b) => b.total - a.total);
    for (let step = 1; step <= steps; step++) {
      job.progress(`Looking for the hardest set to beat, step ${step} of ${steps}`);
      const [counter] = await best(attackers, (a, trials) => odds(a.fighter, defender.fighter, trials).win, job, 1);
      const { win } = odds(counter.fighter, defender.fighter, 4000);
      if (!hardest || win < hardest.win) hardest = { defender, counter, win };
      if (known.includes(counter)) break;
      known.push(counter);
      [defender] = await best(defenders, (d, trials) => -Math.max(...known.map((a) => odds(a.fighter, d.fighter, trials).win)), job, 1);
    }
    return hardest;
  }

  /**
   * The gear whose stats come closest to `target`: every way to fill the nine slots with sets and at most two single items.
   * @param {Array<{mask: number, totals: object, ref: object}>} pieces Sets, and single items (one slot in the mask).
   * shortcut: after `ms` it answers with the best so far, which may miss a closer one; move it to a worker if that happens often.
   * @returns {Promise<Array<{refs: object[], off: number}>>} Best first; off: how many points of stats do not fit.
   */
  async function matchGear(pieces, target, job, count = 12, ms = 8000) {
    // How far two sets of stats are apart is the largest of 16 sums of their differences, one for every choice of signs. With each sum
    // kept apart, the least and the most the free slots can add to it show early that a combination cannot come close.
    const signs = Array.from({ length: 16 }, (_, bits) => STATS.map((_stat, i) => (i > 0 && bits & (1 << (i - 1)) ? -1 : 1))); // [0] is the plain total
    const sums = (stats) => Float64Array.from(signs, (sign) => STATS.reduce((sum, s, i) => sum + sign[i] * stats[s], 0));
    const isSingle = ({ mask }) => (mask & (mask - 1)) === 0;
    const list = pieces.map(({ mask, totals, ref }) => ({ mask, ref, sums: sums(totals) }));
    const covering = Array.from({ length: 9 }, (_, slot) => list.filter((p) => !isSingle(p) && (p.mask & -p.mask) === 1 << slot));
    const singles = Array.from({ length: 9 }, (_, slot) => list.filter((p) => p.mask === 1 << slot).sort((a, b) => a.sums[0] - b.sums[0]));
    const slotOf = (free) => 31 - Math.clz32(free & -free);
    const reach = [{ low: new Float64Array(16), high: new Float64Array(16) }]; // for each group of free slots
    for (let free = 1; free < 512; free++) {
      const slot = slotOf(free);
      const [low, high] = [reach[free ^ (1 << slot)].low.slice(), reach[free ^ (1 << slot)].high.slice()]; // the slot may stay empty
      const add = (p) => {
        const rest = reach[free ^ p.mask];
        for (let k = 0; k < 16; k++) { low[k] = Math.min(low[k], rest.low[k] + p.sums[k]); high[k] = Math.max(high[k], rest.high[k] + p.sums[k]); }
      };
      singles[slot].forEach(add);
      for (const p of covering[slot]) if ((p.mask & free) === p.mask) add(p);
      reach[free] = { low, high };
    }

    let best = [];
    let limit = Infinity;
    const nothing = new Float64Array(16);
    /** How far off the result is at least, once `added` is worn and the `free` slots are filled as well as possible. */
    function least(left, added, free) {
      const { low, high } = reach[free];
      let off = 0;
      for (let k = 0; k < 16; k++) {
        const wanted = left[k] - added[k];
        if (low[k] - wanted > off) off = low[k] - wanted;
        if (wanted - high[k] > off) off = wanted - high[k];
      }
      return off;
    }
    /** How near the edge of what the `free` slots can reach the rest is: 0 in the middle, 1 at the edge. */
    function strain(left, added, free) {
      const { low, high } = reach[free];
      let most = 0;
      for (let k = 0; k < 16; k++) most = Math.max(most, Math.abs(2 * (left[k] - added[k]) - low[k] - high[k]) / (high[k] - low[k] + 1));
      return most;
    }
    const minus = (left, added) => left.map((value, k) => value - added[k]);

    /** Fills the slots left for single items. */
    function fill(left, open, refs) {
      if (open === 0) {
        best.push({ refs, off: least(left, nothing, 0) });
        best.sort((a, b) => a.off - b.off);
        if (best.length > count) best.pop();
        if (best.length === count) limit = Math.min(limit, best.at(-1).off);
        return;
      }
      const slot = slotOf(open);
      const rest = open ^ (1 << slot);
      const items = singles[slot];
      if (items.length === 0) { fill(left, rest, refs); return; }
      // Sorted by total: only totals within the limit can fit
      const [lowest, highest] = [left[0] - reach[rest].high[0] - limit, left[0] - reach[rest].low[0] + limit];
      let from = 0;
      let to = items.length;
      while (from < to) { const middle = (from + to) >> 1; if (items[middle].sums[0] < lowest) from = middle + 1; else to = middle; }
      for (let i = from; i < items.length && items[i].sums[0] <= highest; i++) {
        if (least(left, items[i].sums, rest) < limit) fill(minus(left, items[i].sums), rest, [...refs, items[i].ref]);
      }
    }
    /** Covers the lowest free slot with a set, or leaves it for a single item. Yields often, so the page stays usable. */
    function* cover(left, free, open, refs) {
      yield;
      if (free === 0) { fill(left, open, refs); return; }
      const slot = slotOf(free);
      const next = covering[slot].filter((p) => (p.mask & free) === p.mask && least(left, p.sums, (free | open) ^ p.mask) < limit);
      // Without a limit the first answers matter most, so what leaves the easiest rest goes first
      if (limit === Infinity) { const rest = new Map(next.map((p) => [p, strain(left, p.sums, (free | open) ^ p.mask)])); next.sort((a, b) => rest.get(a) - rest.get(b)); }
      for (const p of next) if (least(left, p.sums, (free | open) ^ p.mask) < limit) yield* cover(minus(left, p.sums), free ^ p.mask, open, [...refs, p.ref]);
      if ((open & (open - 1)) === 0) yield* cover(left, free ^ (1 << slot), open | (1 << slot), refs);
    }

    // Gear that fits well is found fast, because little else has to be tried; the limit widens only when too little fits
    const wanted = sums(target);
    const all = Math.max(1, STATS.reduce((sum, s) => sum + Math.abs(target[s]), 0));
    let end = Date.now() + ms;
    for (const part of [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.3, Infinity]) {
      const before = best;
      best = [];
      limit = all * part;
      for (const _ of cover(wanted, 511, 0, [])) {
        await job.breathe();
        if (Date.now() <= end) continue;
        if (best.length > 0 || before.length > 0 || part === Infinity) return best.length > 0 ? best : before;
        break; // nothing fits well: some of the time again for the best there is
      }
      if (Date.now() > end) {
        end = Date.now() + ms / 2;
        best = [];
        limit = Infinity;
        for (const _ of cover(wanted, 511, 0, [])) {
          await job.breathe();
          if (Date.now() > end) break;
        }
        return best;
      }
      if (best.length >= Math.min(count, 3)) break;
    }
    return best;
  }

  /**
   * matchGear() for players who wear epics: a single item in every slot, or up to two sets with single items in the rest. There are far too
   * many combinations to try, so it starts from random gear, swaps the best two items at a time until nothing helps, and starts over.
   * shortcut: after `ms` it answers with the best so far, usually well under 1% off; give it more time if that is too much.
   */
  async function matchSingles(pieces, target, job, count = 12, ms = 150) {
    const values = (stats) => STATS.map((s) => stats[s]);
    const list = pieces.map(({ mask, totals, ref }) => ({ mask, ref, stats: values(totals) }));
    const sets = list.filter(({ mask }) => mask & (mask - 1));
    const singles = Array.from({ length: 9 }, (_, slot) => list.filter(({ mask }) => mask === 1 << slot));
    const pick = (from) => from[Math.floor(Math.random() * from.length)];
    const found = new Map(); // what is worn -> { refs, off }
    const end = Date.now() + ms;
    for (let round = 0; Date.now() < end; round++) {
      const worn = [];
      let free = 511;
      for (let i = round % 3; i > 0 && sets.length > 0; i--) {
        const set = pick(sets);
        if ((set.mask & free) === set.mask) { worn.push(set); free ^= set.mask; }
      }
      const slots = singles.filter((items, slot) => free & (1 << slot) && items.length > 0);
      const chosen = slots.map(pick);
      const left = values(target).map((value, i) => value - [...worn, ...chosen].reduce((total, piece) => total + piece.stats[i], 0));
      let off = left.reduce((total, value) => total + Math.abs(value), 0);
      for (let better = true; better;) {
        better = false;
        for (let a = 0; a < slots.length; a++) {
          for (let b = a + 1; b < slots.length; b++) {
            const rest = left.map((value, i) => value + chosen[a].stats[i] + chosen[b].stats[i]);
            let swap = null;
            for (const x of slots[a]) {
              const [r0, r1, r2, r3, r4] = [rest[0] - x.stats[0], rest[1] - x.stats[1], rest[2] - x.stats[2], rest[3] - x.stats[3], rest[4] - x.stats[4]];
              for (const y of slots[b]) {
                const apart = Math.abs(r0 - y.stats[0]) + Math.abs(r1 - y.stats[1]) + Math.abs(r2 - y.stats[2]) + Math.abs(r3 - y.stats[3]) + Math.abs(r4 - y.stats[4]);
                if (apart < off) { off = apart; swap = [x, y]; }
              }
            }
            if (!swap) continue;
            [chosen[a], chosen[b]] = swap;
            rest.forEach((value, i) => { left[i] = value - swap[0].stats[i] - swap[1].stats[i]; });
            better = true;
          }
        }
      }
      const all = [...worn, ...chosen];
      if (all.length > 0) found.set(all.map((piece) => list.indexOf(piece)).sort().join(), { refs: all.map(({ ref }) => ref), off });
      await job.breathe();
    }
    return [...found.values()].sort((a, b) => a.off - b.off).slice(0, count);
  }

  /**
   * Every combination of sets, with at most two single items, on which the buffs of `who` ({ levels, guild, budget: their level points }) add the `red` numbers.
   * Without rounding, every piece adds its own share, which depends only on what else is worn: how many sets, whether single items are
   * among them, and whether all levels are close. So each share is worked out once, and combinations are just sums.
   * @param {Array<{mask: number, ref: object, single: boolean, inSet: boolean, epic: boolean, low: number, high: number, gear: object, plain: object}>} pieces
   *   low and high: item levels; gear: { totals, bare, bonus, eliteBonus } as for profileStats(); plain: its stats without the red numbers.
   * Best first; off: how much of the red numbers does not fit.
   */
  async function matchRed(pieces, red, { levels, guild, budget }, job, count = 200) {
    const zero = Object.fromEntries(STATS.map((s) => [s, 0]));
    const nothing = { totals: zero, bare: zero, bonus: zero, eliteBonus: zero };
    const wearing = (kind) => ({ sets: kind >> 5, complete: !(kind & 1), allSet: !(kind & 2), epic: (kind >> 2) & 3, close: Boolean(kind & 16), common: 0 });
    const kinds = new Map(); // how things are worn -> what is the same for every gear, and the share of each piece
    const kindOf = (key) => {
      if (kinds.has(key)) return kinds.get(key);
      const stats = (gear, naked) => profileStats({ ...gear, ...wearing(key) }, naked, levels, guild);
      const [none, bare, some] = [stats(nothing, zero), stats(nothing, START), stats(nothing, Object.fromEntries(STATS.map((s) => [s, START[s] + 1000])))];
      const worth = STATS.map((s) => (some[s] - bare[s]) / 1000 - 1); // red that one level point adds
      const kind = { wanted: STATS.map((s) => red[s] - bare[s] + START[s]), worth, order: [0, 1, 2, 3, 4].sort((x, y) => worth[y] - worth[x]), shares: new Map(),
        share(piece) {
          let share = this.shares.get(piece);
          if (!share) {
            const got = stats(piece.gear, zero);
            share = Float64Array.from(STATS, (s) => got[s] - none[s] - piece.plain[s]);
            this.shares.set(piece, share);
          }
          return share;
        } };
      kinds.set(key, kind);
      return kind;
    };
    let best = [];
    let limit = Infinity;
    /** How much of the red numbers stays unexplained, once level points fill the gaps where they add the most. */
    function offOf(kind, left, one, two) {
      let off = 0;
      let points = budget;
      for (const i of kind.order) {
        let gap = left[i] - (one ? one[i] : 0) - (two ? two[i] : 0);
        if (gap > 0 && kind.worth[i] > 0) { const spent = Math.min(points, gap / kind.worth[i]); points -= spent; gap -= spent * kind.worth[i]; }
        off += Math.abs(gap);
        if (off >= limit) return Infinity;
      }
      return off;
    }
    function keep(off, refs) {
      best.push({ off, refs });
      if (best.length < 2 * count) return;
      best = best.sort((x, y) => x.off - y.off).slice(0, count);
      limit = best.at(-1).off;
    }
    const sets = Array.from({ length: 9 }, (_, slot) => pieces.filter((p) => !p.single && (p.mask & -p.mask) === 1 << slot));
    const singles = Array.from({ length: 9 }, (_, slot) => pieces.filter((p) => p.single && p.mask === 1 << slot));
    /** Fills the open slots, at most two, with every single item. */
    function finish(worn, open, low, high) {
      const refs = worn.map((p) => p.ref);
      const lefts = new Map(); // how things are worn -> { kind, left: what the sets leave of the red numbers }
      const leftOf = (key) => {
        if (!lefts.has(key)) {
          const kind = kindOf(key);
          lefts.set(key, { kind, left: worn.reduce((left, p) => { const share = kind.share(p); return left.map((value, i) => value - share[i]); }, Float64Array.from(kind.wanted)) });
        }
        return lefts.get(key);
      };
      const attempt = (one, two) => {
        const [from, to] = [Math.min(low, one?.low ?? low, two?.low ?? low), Math.max(high, one?.high ?? high, two?.high ?? high)];
        const { kind, left } = leftOf((worn.length << 5) | (to - from <= 25 ? 16 : 0) | ((Number(one?.epic ?? 0) + Number(two?.epic ?? 0)) << 2) | ((one && !one.inSet) || (two && !two.inSet) ? 2 : 0) | (one ? 1 : 0));
        const off = offOf(kind, left, one && kind.share(one), two && kind.share(two));
        if (off < limit) keep(off, [...refs, ...[one, two].filter(Boolean).map((p) => p.ref)]);
      };
      if (!open) { attempt(); return; }
      const other = open & (open - 1);
      for (const one of singles[31 - Math.clz32(open)]) {
        if (!other) attempt(one);
        else for (const two of singles[31 - Math.clz32(open & -open)]) attempt(one, two);
      }
    }
    function* cover(worn, free, open, low, high) {
      if (free === 0) { finish(worn, open, low, high); return; }
      yield;
      const bit = free & -free;
      for (const p of sets[31 - Math.clz32(bit)]) if ((p.mask & free) === p.mask) yield* cover([...worn, p], free ^ p.mask, open, Math.min(low, p.low), Math.max(high, p.high));
      if ((open & (open - 1)) === 0) yield* cover(worn, free ^ bit, open | bit, low, high);
    }
    for (const _ of cover([], 511, 0, Infinity, -Infinity)) await job.breathe();
    return best.sort((x, y) => x.off - y.off).slice(0, count);
  }

  root.PvpEngine = { RATES, matchGear, matchSingles, matchRed, BUFFS, ATTACK_ONLY, DEFEND_ONLY, ENHANCEMENTS, MAX_ENHANCEMENT, PRESETS, POTION_ONLY, presetLevel, STRUCTURES, ACHIEVEMENTS, guildBonus, levelPoints, ownStats, spendPoints, pieceStats, profileStats, createFighter, deflected, odds, best, hardestToBeat };
})(typeof window === 'undefined' ? globalThis : window);
