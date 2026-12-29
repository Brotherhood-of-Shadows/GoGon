// tests/arena/engine.test.mjs - arena combat and Hell Forge rules (arena/public/engine.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../arena/public/engine.js';

const E = globalThis.ArenaEngine;
const M = E.MOVE;
const fighter = (att, def, arm, dam, hp, moves = null) => ({ totals: { att, def, arm, dam, hp }, moves });
const realRandom = Math.random;
const withRolls = (roll, run) => { Math.random = roll; try { return run(); } finally { Math.random = realRandom; } };
const seeded = (seed) => () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };

const stats = (att = 0, def = 0, arm = 0, dam = 0, hp = 0) => ({ att, def, arm, dam, hp });
const job = { check() {}, progress() {} };

test('Hell Forge: even split, never on craft or set bonus, minimum by item level', () => {
  const mask = { ...stats(0, 8775, 3795), craft: stats(0, 200, 120), level: 6050 }; // Snagger's Smiling Mask, as seen in the game
  assert.deepEqual(E.forgeItem(mask, 5), stats(0, 9388, 4408));
  assert.deepEqual(E.forgeItem(mask, 0), stats(0, 8775, 3795));
  assert.deepEqual(E.forgeItem({ ...stats(100), level: 150 }, 5), stats(165)); // 50 + 5 x 3
  assert.deepEqual(E.forgeItem({ ...stats(100), level: 149 }, 2), stats(114)); // 10 + 2 x 2
  assert.deepEqual(E.forgeItem(stats(100, -15), 5), stats(150, -15));
  assert.deepEqual(E.forgeItem(stats(), 5), stats());
  assert.deepEqual(E.calculateEffectiveSetStats({ pieces: [stats(1000), stats(0, 1000)], bonus: stats(500) }, 5), stats(1600, 1100));
  const pair = { pieces: [{ slot: 'Ring', ...stats(1000) }, { slot: 'Rune', ...stats(0, 1000) }], bonus: stats() };
  assert.deepEqual(E.calculateEffectiveSetStats(pair, 5, { Ring: 0 }), stats(1000, 1100));
});

test('a set counts as worn only with every piece on', () => {
  const sets = [{ name: 'whole', pieces: [{ id: 1 }, { id: 2 }] }, { name: 'partial', pieces: [{ id: 3 }, { id: 4 }] }];
  assert.deepEqual(E.completeSets(sets, new Set([1, 2, 3])).map((s) => s.name), ['whole']);
});

test('an open slot is filled with the best single item for it', async () => {
  const set = { mask: 510, totals: stats(10, 10, 10, 10, 10), ref: 'set' };
  const single = (ref, mask, totals) => ({ mask, totals, ref });
  const builds = await E.enumerateBuilds([set], true, job, [single('weak', 1, stats(1)), single('strong', 1, stats(5)), single('wrong slot', 2, stats(99))]);
  assert.deepEqual(builds.map((b) => [b.refs, b.totals.att]), [[['set', 'strong'], 15]]);
});

test('combat rules', () => {
// A move list of Basic Attacks is the same fight as "no moves"
const basics = new Array(10).fill(M.BASIC);
for (let seed = 1; seed <= 500; seed++) {
  const a = fighter(20000, 5000, 9000, 20000, 9000);
  const b = fighter(9000, 21000, 15000, 12000, 30000);
  const plain = withRolls(seeded(seed), () => E.simulateSingleFight(a, b));
  const moves = withRolls(seeded(seed), () => E.simulateSingleFight({ ...a, moves: basics }, { ...b, moves: basics }));
  assert.deepEqual(moves, plain);
}

// Double KO goes to whoever dealt more, overkill included
assert.equal(E.simulateSingleFight(fighter(100, 0, 500, 5000, 0), fighter(100, 0, 0, 5000, 0)).outcome, 'A');

// Single move interactions. Damage before multipliers is 1000 - 200 = 800. A roll of 0.5 is an ordinary outcome.
const state = (over = {}) => ({ att: 1000, def: 100, arm: 200, dam: 1000, hp: 5000, exposed: false, ...over });
const play = (move, against, { roll = 0.5, user, target, frozen = false } = {}) =>
  withRolls(() => roll, () => E.resolveMove(state(user), state(target), move, against, false, frozen));
assert.equal(play(M.BASIC, M.BASIC).damage, 800);
assert.equal(play(M.BASIC, M.BLOCK).damage, 0);
assert.equal(play(M.BLOCK, M.BASIC).damage, 0);
assert.equal(play(M.CRITICAL, M.BASIC).damage, 1600);
assert.equal(play(M.CRITICAL, M.PIERCE).damage, 4000);
assert.equal(play(M.PIERCE, M.PIERCE).damage, 6400);
assert.equal(play(M.PIERCE, M.BASIC).targetArm, 0.25);
assert.equal(play(M.LUNGE, M.DEFEND).targetDef, 0.75);
assert.equal(play(M.POWER, M.RETORT).damage, 400);
assert.equal(play(M.RETORT, M.POWER).damage, 1400);
assert.equal(play(M.POWER, M.RETORT).userDam, 1);
assert.equal(play(M.CRUSH, M.BLOCK).damage, 800);
assert.equal(play(M.COUNTER, M.BASIC).damage, 1000);
assert.equal(play(M.BASIC, M.DODGE).damage, 0); // 0.5 is under the 70% dodge chance
assert.equal(play(M.LUNGE, M.DODGE, { roll: 0.6 }).damage, 1600); // 0.6 beats the 50% dodge chance
assert.equal(play(M.BASIC, M.DEFLECT, { roll: 0.1 }).reflected, 800);
assert.equal(play(M.FROST, M.BASIC, { frozen: true }).damage, 2000);
assert.equal(play(M.WILD, M.BASIC, { roll: 0.2, user: { att: 1 } }).damage, 480);
assert.equal(play(M.EXPOSE, M.BASIC, { user: { att: 1 } }).expose, true);
assert.equal(play(M.BASIC, M.BASIC, { target: { exposed: true } }).damage, 900);
assert.equal(play(M.POISON, M.LUNGE).targetPoison, 10);
assert.equal(play(M.ICE, M.BLOCK, { roll: 0.1 }).freeze, 2);

// Equilibrium: rock-paper-scissors is an even three-way split
E.computeNashEquilibrium1v1([[0.5, 1, 0], [0, 0.5, 1], [1, 0, 0.5]]).forEach((share) => assert.ok(Math.abs(share - 1 / 3) < 0.01));
});
