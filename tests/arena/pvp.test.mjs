// tests/arena/pvp.test.mjs - player against player with buffs (arena/public/pvp.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../arena/public/pvp.js';

const { presetLevel, pieceStats, profileStats, createFighter, odds, hardestToBeat, matchGear } = globalThis.PvpEngine;
const stats = (att, def, arm, dam, hp) => ({ att, def, arm, dam, hp });
const fighter = (profile, levels = {}, enh = []) => createFighter(profile, enh, levels);
const pick = ({ att, def, arm, dam, hp }) => [att, def, arm, dam, hp];

test('presets: composed and potion levels, capped buffs, and trades left off', () => {
  assert.deepEqual(['regular', 'high', 'composed', 'potions'].map((p) => presetLevel(p, 'Flinch', { Flinch: 500 })), [175, 209, 400, 500]);
  assert.deepEqual([presetLevel('composed', 'Dark Curse'), presetLevel('high', 'Deflect'), presetLevel('potions', 'Entrench')], [175, 175, 0]);
  assert.deepEqual(['regular', 'high', 'composedHigh', 'potions'].map((p) => presetLevel(p, 'Vitality', { Vitality: 300 })), [0, 0, 0, 300], 'only potions give it');
  assert.deepEqual(['Balanced Attack', 'Balanced Defense', 'Invigorate', 'Invert'].map((name) => presetLevel('high', name)), [209, 209, 209, 209], 'these can be cast');
});

test('Distil makes only potions stronger, and composed potions can go with 209 for the rest', () => {
  const both = (preset, name, potions) => [presetLevel(preset, name, potions), presetLevel(preset, name, potions, true)];
  assert.deepEqual(both('composedHigh', 'Sanctuary'), [400, 460]);
  assert.deepEqual(both('composedHigh', 'Rage'), [209, 209]);
  assert.deepEqual(both('potions', 'Rage', { Rage: 300 }), [300, 345]);
  assert.deepEqual(both('potions', 'Deflect', { Deflect: 300 }), [175, 175], 'the highest level this buff can have');
});

test('guild relics add their share of each stat without buffs', () => {
  const none = stats(0, 0, 0, 0, 0);
  const gear = { totals: stats(900, 1000, 0, 0, 0), bare: stats(500, 1000, 0, 0, 0), bonus: none, eliteBonus: none, epic: 0, common: 0, complete: false, sets: 0, allSet: false, close: false };
  assert.deepEqual(profileStats(gear, stats(100, 0, 0, 0, 10), { Rage: 100 }, globalThis.PvpEngine.guildBonus({ att: 10, hp: 10 })), stats(1122, 1000, 0, 0, 11));
});

test('matchGear finds the same gear as trying everything', async () => {
  let seed = 5;
  const random = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  const piece = (mask, size) => ({ mask, totals: stats(...Array.from({ length: 5 }, () => (random(4) === 0 ? -random(9) : random(size)))) });
  const pieces = [0b111, 0b111, 0b111000, 0b111000, 0b1010000, 0b111000000, 0b110000000, 0b1100, 0b1111000000 & 511, 0b11].map((mask) => piece(mask, 300));
  for (let slot = 0; slot < 9; slot++) for (let i = 0; i < 4; i++) pieces.push(piece(1 << slot, 100));
  pieces.forEach((p, id) => { p.ref = id; });
  const single = (mask) => (mask & (mask - 1)) === 0;
  const total = (refs, s) => refs.reduce((sum, id) => sum + pieces[id].totals[s], 0);
  const every = [];
  (function add(free, refs, singles) {
    if (free === 0) { every.push(refs); return; }
    for (const p of pieces) if ((p.mask & free & -free) && (p.mask & free) === p.mask && singles + single(p.mask) <= 2) add(free ^ p.mask, [...refs, p.ref], singles + single(p.mask));
  }(511, [], 0));
  assert.ok(every.length > 50);
  for (let round = 0; round < 20; round++) {
    const target = stats(...Array.from({ length: 5 }, () => random(900)));
    const off = (refs) => Object.keys(target).reduce((sum, s) => sum + Math.abs(total(refs, s) - target[s]), 0);
    const found = await matchGear(pieces, target, { breathe() {} }, 5);
    assert.ok(found.length >= 3);
    assert.deepEqual(found.map((f) => f.off), every.map(off).sort((a, b) => a - b).slice(0, found.length));
    assert.deepEqual(found.map((f) => off(f.refs)), found.map((f) => f.off));
  }
});

test('buffs add up: item, sets worn, then the fight', () => {
  const item = { slot: 'Weapon', ...stats(1000, -5, 0, 0, 0) };
  assert.deepEqual(pieceStats(item, stats(1100, -5, 0, 0, 0), { 'Epic Forge': 200, 'Enchant Weapon': 100, 'Iron Fist': 100 }), stats(1310, -5, 0, 0, 0));
  assert.deepEqual(pieceStats({ ...item, craft: stats(120, 0, 0, 0, 0) }, stats(1100, -5, 0, 0, 0), { 'Epic Craft': 175 }), stats(1205, -5, 0, 0, 0));
  const none = stats(0, 0, 0, 0, 0);
  const gear = { totals: stats(900, 1000, 0, 0, 0), bare: stats(500, 1000, 0, 0, 0), bonus: none, eliteBonus: none, epic: 0, common: 0, complete: true, sets: 2, allSet: true, close: false };
  assert.deepEqual(profileStats(gear, stats(100, 0, 0, 0, 10), { 'Keen Edge': 100, 'Coordinated Attack': 200, 'Balanced Attack': 200 }), stats(1320, 1000, 0, 0, 10));
  const elite = { ...gear, sets: 0, allSet: false, complete: false, epic: 3, bonus: stats(400, 0, 0, 0, 0), eliteBonus: stats(200, 0, 0, 0, 0) };
  assert.deepEqual(profileStats(elite, stats(100, 0, 0, 0, 10), { Attune: 200, 'All For One': 100, 'Defensive Aura': 200, Rage: 100 }), stats(1080, 1050, 0, 0, 10));
  assert.deepEqual(profileStats(elite, none, { Invigorate: 100 }), stats(927, 1030, 0, 0, 0));
  assert.deepEqual(pick(fighter(stats(1000, 1000, 0, 1000, 0), { Constitution: 100, 'Nightmare Visage': 100, Fortitude: 100, 'Chi Strike': 100 })), [750, 1350, 0, 1011, 110]);
});

test('odds: the stronger side wins, an unbreakable defender is a failed attack, and buffs change the result', () => {
  const [strong, weak] = [fighter(stats(2000, 2000, 2000, 5000, 100)), fighter(stats(100, 100, 100, 100, 100))];
  assert.deepEqual(odds(strong, weak, 200), { win: 1, none: 0 });
  assert.deepEqual(odds(weak, strong, 200), { win: 0, none: 0 });
  const wall = fighter(stats(1, 9000, 9000, 1, 9000));
  assert.deepEqual(odds(strong, wall, 200), { win: 0, none: 1 });
  const evenly = stats(1000, 1050, 100, 5000, 100);
  assert.equal(odds(fighter(evenly, { 'Dark Curse': 175 }), fighter(evenly, { Flinch: 0 }), 200).win, 1);
  const deflected = odds(strong, fighter(stats(100, 100, 100, 100, 100), { Deflect: 175 }), 4000);
  assert.ok(Math.abs(deflected.none - 0.4375) < 0.05);
});

test('enhancements work as often as players measured, and a critical hit ignores defense', () => {
  const foe = fighter(stats(1, 9000, 0, 1, 900)); // only a critical hit or the 2% that always hits gets through, and one kills
  const { win } = odds(fighter(stats(100, 100, 0, 1000, 100), {}, [0, 100]), foe, 20000);
  assert.ok(Math.abs(win - (1 - 0.98 ** 100)) < 0.02, String(win));
  const lucky = odds(fighter(stats(100, 100, 0, 1000, 100)), foe, 20000).win;
  assert.ok(Math.abs(lucky - (1 - 0.98 ** 50)) < 0.02, String(lucky));
  assert.equal(Math.round(fighter(stats(1000, 0, 0, 0, 0), {}, [0, 0, 0, 0, 0, 0, 50]).enh.duelist * 1000), 50);
  assert.equal(fighter(stats(1, 1, 1, 1, 1), { 'Side Step': 100 }, [0, 0, 150]).enh.dodge.toFixed(3), '0.048');
});

test('buffs that build up during the fight only help the player who starts it', () => {
  const [low, armored] = [stats(3000, 9000, 9000, 1000, 100), stats(1, 1, 2000, 1, 900)]; // armor eats every hit
  assert.deepEqual(odds(fighter(low), fighter(armored), 100), { win: 0, none: 1 });
  assert.equal(odds(fighter(low, { Bloodlust: 175 }), fighter(armored), 100).win, 1);
  const guarded = stats(1, 6000, 1, 1, 9000); // defense stops all but 2% of the hits, too few to win
  assert.deepEqual(odds(fighter(low), fighter(guarded), 100), { win: 0, none: 1 });
  assert.equal(odds(fighter(low, { 'Wear Down': 175 }), fighter(guarded), 100).win, 1);
  assert.equal(odds(fighter(armored), fighter(low, { Bloodlust: 175, 'Wear Down': 175 }), 100).none, odds(fighter(armored), fighter(low), 100).none);
});

test('buffs of the fight: thorns, a second life, and buffs that take buffs away', () => {
  const [hitter, target] = [stats(3000, 9000, 0, 1000, 100), stats(1, 1, 0, 1, 3000)];
  assert.equal(odds(fighter(hitter), fighter(target), 100).win, 1);
  assert.deepEqual(odds(fighter(hitter), fighter(target, { 'Armor of Thorns': 500 }), 100), { win: 0, none: 0 });
  const [glass, mirror] = [stats(3000, 1, 0, 1000, 100), stats(3000, 1, 0, 1000, 900)]; // whoever lands the first hit wins
  assert.equal(odds(fighter(glass), fighter(mirror), 100).win, 1);
  assert.equal(odds(fighter(glass), fighter(mirror, { 'Last Ditch': 500 }), 100).win, 0);
  assert.equal(odds(fighter(glass), fighter(mirror, { 'Last Ditch': 500, 'Fist Fight': 1000 }), 100).win, 1);
  assert.equal(odds(fighter(glass), fighter(mirror, { 'Swift Strike': 1000 }), 100).win, 0);
});

test('hardest to beat: the defender whose best counter wins least', async () => {
  const side = (profile) => ({ fighter: fighter(profile), total: pick(profile).reduce((a, b) => a + b) });
  const attackers = [side(stats(1500, 500, 100, 900, 100)), side(stats(500, 100, 100, 3000, 100))];
  const wall = side(stats(10, 3000, 9000, 10, 100));
  const { defender, win } = await hardestToBeat(attackers, [side(stats(5000, 100, 100, 5000, 100)), wall], { progress() {}, async breathe() {} });
  assert.deepEqual([defender, win], [wall, 0]);
});

test('level points: at most two for every level gained, spent where they explain the most', () => {
  const { ownStats, spendPoints } = globalThis.PvpEngine;
  assert.deepEqual(ownStats(1), stats(1, 1, 1, 1, 10));
  assert.deepEqual(ownStats(51), stats(21, 21, 21, 21, 30));
  assert.deepEqual(ownStats(26, stats(1, 1, 1, 21, 40), 51), stats(1, 1, 1, 11, 25)); // half the level, half the points, the rest unspent
  assert.deepEqual(spendPoints(49, stats(0, 0, 0, 50, 60), stats(0.1, 0.3, 0.3, 0.5, 0.6)), stats(1, 1, 1, 37, 70));
  assert.deepEqual(spendPoints(6, stats(0, 0, 0, 0, 4), stats(0.1, 0.1, 0.3, 0.5, 0.6)), stats(1, 1, 1, 1, 14)); // six stay unspent
});

test('guild structures add points or 0.1% per level, on top of the relics', () => {
  const none = stats(0, 0, 0, 0, 0);
  const bonus = globalThis.PvpEngine.guildBonus({ att: 10 }, { 'Battle Totem': 20, 'Sharpening Stone': 25, Armory: 3, Weaponsmith: 4, 'Health Shrine': 19 });
  assert.deepEqual(bonus, { flat: stats(40, 6, 6, 12, 95), relics: stats(10, 0, 0, 0, 0), structures: stats(2.5, 0, 0, 0, 0), achievements: none });
  const gear = { totals: stats(900, 0, 0, 0, 0), bare: none, bonus: none, eliteBonus: none, epic: 0, common: 0, complete: false, sets: 0, allSet: false, close: false };
  assert.deepEqual(profileStats(gear, stats(100, 1, 1, 1, 10), {}, bonus), stats(1173, 7, 7, 13, 105));
  // Two real players of one guild in nine epics, without buffs that raise stats there
  const guild = globalThis.PvpEngine.guildBonus(stats(10, 10, 10, 10, 10), { 'Battle Totem': 40, Armory: 40, Weaponsmith: 30, 'Health Shrine': 40, 'Sharpening Stone': 20, 'Guard Tower': 20, Artificer: 20, 'War Shrine': 20, 'Healing Tent': 10 }, stats(true, true, false, true, true));
  assert.deepEqual(profileStats({ ...gear, totals: stats(39587, 47248, 21886, 101749, 2846) }, none, {}, guild), stats(45398, 54166, 24647, 116550, 3453));
  assert.deepEqual(profileStats({ ...gear, totals: stats(39107, 81474, 12530, 74897, 2830) }, none, {}, guild), stats(44849, 93336, 14149, 85819, 3435));
});

test('matchSingles finds nine single items, and a set with single items', async (t) => {
  const { matchSingles } = globalThis.PvpEngine;
  let seed = 9;
  const random = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
  // Its time limit counts search rounds here and its luck is fixed, so a slow computer finds the same gear
  let rounds = 0;
  t.mock.method(Date, 'now', () => rounds);
  t.mock.method(Math, 'random', () => random(2 ** 32) / 2 ** 32);
  const pieces = [];
  const add = (mask, size) => pieces.push({ mask, totals: stats(...Array.from({ length: 5 }, () => random(size))), ref: pieces.length });
  for (let slot = 0; slot < 9; slot++) for (let i = 0; i < 5; i++) add(1 << slot, 3000);
  add(0b111, 9000);
  for (const worn of [[0, 5, 10, 15, 20, 25, 30, 35, 40], [45, 16, 21, 26, 31, 36, 41]]) {
    const total = (refs) => stats(...['att', 'def', 'arm', 'dam', 'hp'].map((s) => refs.reduce((sum, id) => sum + pieces[id].totals[s], 0)));
    const [best] = await matchSingles(pieces, total(worn), { breathe() { rounds++; } }, 5, 10_000);
    assert.equal(best.off, 0);
    assert.deepEqual(total(best.refs), total(worn));
  }
});

test('buffs and guild add up as on a real profile in four sets', () => {
  const none = stats(0, 0, 0, 0, 0);
  const own = stats(7300, 345, 1500, 1, 1105);
  const guild = globalThis.PvpEngine.guildBonus(stats(10, 10, 10, 10, 10), { 'Battle Totem': 40, Armory: 40, Weaponsmith: 30, 'Health Shrine': 40, 'Sharpening Stone': 20, 'Guard Tower': 20, Artificer: 20, 'War Shrine': 20, 'Healing Tent': 10 }, stats(true, true, false, true, true));
  const gear = { totals: stats(12548, 92641, 0, 70653, 0), bare: stats(8643, 63431, 0, 49094, 0), bonus: none, eliteBonus: none, sets: 4, allSet: true, complete: true, close: false, epic: 0, common: 0 };
  const profile = (levels, totals = gear.totals) => pick(profileStats({ ...gear, totals }, own, levels, guild));
  assert.deepEqual(profile({}), [22808, 106510, 1773, 80964, 1481]);
  assert.deepEqual(profile({ 'Keen Edge': 175 }), [38773, 106510, 1773, 80964, 1481]);
  assert.deepEqual(profile({ 'Keen Edge': 175, 'Coordinated Attack': 175 }), [42166, 106510, 1773, 88049, 1481]);
  assert.deepEqual(profile({ Rage: 175, 'Keen Edge': 175, 'Coordinated Attack': 175 }), [47573, 106510, 1773, 88049, 1481]);
  assert.deepEqual(profile({ Rage: 175 }), [25733, 106510, 1773, 80964, 1481]);
  // Epic Forge 175: its points count as gear. Each item has Damage and one other stat, so the forge's even split makes them add up
  assert.deepEqual(profile({}, stats(12548 + 563, 92641 + 3630, 0, 70653 + 563 + 3630, 0)), [23452, 110664, 1773, 85762, 1481]);
  assert.deepEqual(profile({ 'Layered Armor': 209 }), [22808, 106510, 7531, 80964, 1481]);
  const [, , , , hp] = profile({ 'Great Vigor': 209, 'Aura of Protection': 209, 'Perfect Fit': 209 });
  assert.equal(hp, 2503); // with some 60 buffs
  // Sludgey's Broom: Enchant Weapon alone, then with Epic Craft
  const broom = { slot: 'Weapon', ...stats(3975, 0, 0, 9195, 0), craft: stats(120, 0, 0, 200, 0) };
  const extra = (levels) => { const got = pieceStats(broom, stats(4618, 0, 0, 9838, 0), levels); return stats(12548 + got.att - 4618, 92641, 0, 70653 + got.dam - 9838, 0); };
  assert.deepEqual(profile({}, extra({ 'Enchant Weapon': 209 })), [23913, 106510, 1773, 83318, 1481]);
  // The shield has the same craft of 120 Attack
  const both = extra({ 'Enchant Weapon': 209, 'Epic Craft': 209 });
  assert.equal(profile({}, { ...both, att: both.att + 126 })[0], 24232);
});

test('matchRed finds the sets and single items from the red numbers alone', async () => {
  const { matchRed, guildBonus } = globalThis.PvpEngine;
  let seed = 5;
  const random = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 4294967296) * n); };
  const none = stats(0, 0, 0, 0, 0);
  const levels = { 'Keen Edge': 209, 'Shield Wall': 209, 'Smashing Hammer': 209, 'Coordinated Attack': 209, 'Coordinated Defense': 209, 'Perfect Fit': 209, 'Layered Armor': 209, Rage: 209, 'Balanced Attack': 209, Invigorate: 209 };
  const guild = guildBonus(stats(10, 10, 10, 10, 10), { Armory: 40 });
  const piece = (mask, single) => {
    const plain = stats(random(9000), random(9000), random(3000), random(9000), random(3000));
    const level = 1000 + random(60);
    return { mask, single, inSet: random(2) > 0, epic: single && random(3) === 0, low: level, high: level, gear: { totals: plain, bare: plain, bonus: none, eliteBonus: none }, plain };
  };
  const pieces = [...Array.from({ length: 24 }, (_, i) => piece([3, 12, 48, 192][i % 4] << (i > 11 ? 1 : 0), false)), ...Array.from({ length: 36 }, (_, i) => piece(1 << (i % 9), true))];
  pieces.forEach((p) => { p.ref = p; });
  const own = stats(700, 300, 1, 1, 10);
  for (const masks of [[3, 12, 48, 192, 256], [6, 24, 96, 384, 1], [3, 12, 48, 64, 384], [3, 12, 96, 16, 384]]) {
    const worn = masks.map((mask) => { const fitting = pieces.filter((p) => p.mask === mask); return fitting[random(fitting.length)]; });
    const total = Object.fromEntries(Object.keys(none).map((s) => [s, worn.reduce((sum, p) => sum + p.plain[s], 0)]));
    const singles = worn.filter((p) => p.single);
    const all = worn.map((p) => p.low);
    const shown = profileStats({ totals: total, bare: total, bonus: none, eliteBonus: none, sets: worn.length - singles.length, complete: singles.length === 0, allSet: singles.every((p) => p.inSet), epic: singles.filter((p) => p.epic).length, common: 0, close: Math.max(...all) - Math.min(...all) <= 25 }, own, levels, guild);
    const red = Object.fromEntries(Object.keys(none).map((s) => [s, shown[s] - total[s] - own[s]]));
    const found = await matchRed(pieces, red, { levels, guild, budget: 998 }, { breathe() {} }, 50);
    const mine = found.find(({ refs }) => refs.length === worn.length && worn.every((p) => refs.includes(p)));
    assert.ok(mine && mine.off < 20, `the real gear is found and fits: ${mine?.off}`);
    assert.ok(found.every(({ off }, i) => i === 0 || off >= found[i - 1].off));
  }
});
