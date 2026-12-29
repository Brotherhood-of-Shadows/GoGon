// tests/arena/pvp.test.mjs - player against player with buffs (arena/public/pvp.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../arena/public/pvp.js';

const { presetLevel, pieceStats, profileStats, createFighter, odds, hardestToBeat } = globalThis.PvpEngine;
const stats = (att, def, arm, dam, hp) => ({ att, def, arm, dam, hp });
const fighter = (profile, levels = {}, enh = []) => createFighter(profile, enh, levels);
const pick = ({ att, def, arm, dam, hp }) => [att, def, arm, dam, hp];

test('presets: composed and potion levels, capped buffs, and trades left off', () => {
  assert.deepEqual(['regular', 'high', 'composed', 'potions'].map((p) => presetLevel(p, 'Flinch', { Flinch: 500 })), [175, 209, 400, 500]);
  assert.deepEqual([presetLevel('composed', 'Dark Curse'), presetLevel('high', 'Deflect'), presetLevel('potions', 'Entrench')], [175, 175, 0]);
});

test('buffs add up: item, sets worn, then the fight', () => {
  const item = { slot: 'Weapon', ...stats(1000, -5, 0, 0, 0) };
  assert.deepEqual(pieceStats(item, stats(1100, -5, 0, 0, 0), { 'Epic Forge': 200, 'Enchant Weapon': 100, 'Iron Fist': 100 }), stats(1310, -5, 0, 0, 0));
  assert.deepEqual(pieceStats({ ...item, craft: stats(120, 0, 0, 0, 0) }, stats(1100, -5, 0, 0, 0), { 'Epic Craft': 175 }), stats(1205, -5, 0, 0, 0));
  const none = stats(0, 0, 0, 0, 0);
  const gear = { totals: stats(900, 1000, 0, 0, 0), bonus: none, eliteBonus: none, epic: 0, common: 0, complete: true, sets: 2, allSet: true, close: false };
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
  const foe = fighter(stats(1, 9000, 0, 1, 900)); // only a critical hit gets through, and one kills
  const { win } = odds(fighter(stats(100, 100, 0, 1000, 100), {}, [0, 100]), foe, 20000);
  assert.ok(Math.abs(win - (1 - 0.98 ** 50)) < 0.02, String(win));
  assert.equal(odds(fighter(stats(100, 100, 0, 1000, 100)), foe, 100).win, 0);
  assert.equal(Math.round(fighter(stats(1000, 0, 0, 0, 0), {}, [0, 0, 0, 0, 0, 0, 50]).enh.duelist * 1000), 50);
  assert.equal(fighter(stats(1, 1, 1, 1, 1), { 'Side Step': 100 }, [0, 0, 150]).enh.dodge.toFixed(3), '0.048');
});

test('buffs that build up during the fight only help the player who starts it', () => {
  const [low, armored] = [stats(3000, 9000, 9000, 1000, 100), stats(1, 1, 2000, 1, 900)]; // armor eats every hit
  assert.deepEqual(odds(fighter(low), fighter(armored), 100), { win: 0, none: 1 });
  assert.equal(odds(fighter(low, { Bloodlust: 175 }), fighter(armored), 100).win, 1);
  const guarded = stats(1, 6000, 1, 1, 900); // defense stops every hit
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
  const wall = side(stats(10, 3000, 100, 10, 100));
  const { defender, win } = await hardestToBeat(attackers, [side(stats(5000, 100, 100, 5000, 100)), wall], { progress() {}, async breathe() {} });
  assert.deepEqual([defender, win], [wall, 0]);
});
