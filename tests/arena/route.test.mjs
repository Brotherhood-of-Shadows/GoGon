// tests/arena/route.test.mjs - chest route planner (arena/public/route.js)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../arena/public/route.js';

const { planRoute } = globalThis.ChestRoute;
//  1 - 2 - 3    10 - 11    20 (too high)   30 -> 31 is one way, and 31 is a dead end
const realms = [[1, 'a', 5, [2]], [2, 'b', 5, [1, 3]], [3, 'c', 5, [2]], [10, 'd', 8, [11, 20]], [11, 'e', 8, [10]], [20, 'f', 99, [10]], [30, 'g', 5, [31, 32]], [31, 'h', 5, []], [32, 'i', null, []]];
const areas = [{ name: 'A', level: 5, entries: [1, 2] }, { name: 'B', level: 8, entries: [10] }, { name: 'C', level: 5, entries: [30] }, { name: 'High', level: 99, entries: [20] }];
const finds = new Map([[1, 2], [3, 6], [11, 5], [20, 50], [31, 1], [32, 50]]);
const plan = (options) => planRoute({ areas, realms, finds, minLevel: 1, maxLevel: 10, stops: 5, moves: 4, ...options }).map(({ area, path, found }) => [area.name, path, found]);

test('visits the best areas first, never above the level, through unknown levels or into a realm twice', () => {
  assert.deepEqual(plan(), [['A', [1, 2, 3], 8], ['B', [10, 11], 5], ['C', [30, 31], 1]]);
});
test('teleports to the same entry again until every realm in reach is covered', () => {
  const star = [[1, 'hub', 5, [2, 3]], [2, 'left', 5, [1]], [3, 'right', 5, [1]]];
  const route = planRoute({ areas: [{ name: 'A', level: 5, entries: [1] }], realms: star, finds: new Map([[2, 4], [3, 2]]), minLevel: 1, maxLevel: 10, stops: Infinity, moves: 1 });
  assert.deepEqual(route.map(({ path }) => path), [[1, 2], [1, 3]]);
});
test('respects the moves, stops and lowest level', () => {
  assert.deepEqual(plan({ moves: 1, stops: 1 }), [['A', [2, 3], 6]]);
  assert.deepEqual(plan({ minLevel: 6 }), [['B', [10, 11], 5]]);
  assert.deepEqual(plan({ maxLevel: 1 }), []);
});
