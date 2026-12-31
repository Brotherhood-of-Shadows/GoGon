'use strict';

/**
 * Arena calculations with no page code, so tests/arena/engine.test.mjs can run them in Node.
 * A "fighter" is { totals: { att, def, arm, dam, hp }, moves: null | [10 move ids], shuffleMoves?: true }.
 * shuffleMoves reorders the moves every fight, for opponents whose order you can't know.
 */
(function initArenaEngine(root) {
  const STATS = ['att', 'def', 'arm', 'dam', 'hp'];
  const STAT_NAMES = { att: 'Attack', def: 'Defense', arm: 'Armor', dam: 'Damage' };

  const HELL_FORGE_TIERS = {
    0: { pct: 0, minPoints: 0 },
    1: { pct: 1, minPoints: 5 },
    2: { pct: 2, minPoints: 10 },
    3: { pct: 3, minPoints: 15 },
    4: { pct: 5, minPoints: 25 },
    5: { pct: 10, minPoints: 50 },
  };

  // Ids used by moves.js
  const MOVE = {
    BASIC: 'x', BLOCK: '0', COUNTER: '1', CRITICAL: '2', DEFEND: '3', DEFLECT: '4', DODGE: '5', LUNGE: '6', POWER: '7', SPIN: '8',
    PIERCE: '9', CRUSH: '10', WEAKEN: '11', ICE: '12', FIRE: '13', POISON: '14', EXPOSE: '15', WILD: '16', FROST: '17', RETORT: '18', ECHO: '19',
  };
  const STANCES = new Set([MOVE.BLOCK, MOVE.DEFEND, MOVE.DODGE, MOVE.DEFLECT]);
  const HALF_DODGED = new Set([MOVE.CRITICAL, MOVE.POWER, MOVE.LUNGE, MOVE.SPIN, MOVE.PIERCE, MOVE.FROST]);

  function clampNumber(value, min, max, fallback) {
    const parsed = String(value ?? '').trim() === '' ? NaN : Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  }

  // --- Stats and Hell Forge ---
  /**
   * One item after Hell Forge. The bonus is a percentage of the uncrafted points, at least minPoints plus the forge level
   * for every 50 item levels, and is split evenly over the stats the item has: a small stat gains as much as a big one.
   * `item` includes its perfect craft, repeated in item.craft.
   */
  function forgeItem(item, hellForgeLevel) {
    const level = HELL_FORGE_TIERS[hellForgeLevel] ? Number(hellForgeLevel) : 0;
    const tier = HELL_FORGE_TIERS[level];
    const base = (s) => item[s] - (item.craft?.[s] ?? 0);
    const raised = STATS.filter((s) => base(s) > 0);
    const points = raised.reduce((sum, s) => sum + base(s), 0);
    const minPoints = tier.minPoints + level * Math.floor((item.level ?? 0) / 50);
    // Rounded up: Snagger's Smiling Mask (8575 + 3675) gains 612.5 in each stat and shows 613 in the game
    const bonus = raised.length ? Math.ceil(Math.max(points * tier.pct, minPoints * 100) / (100 * raised.length)) : 0;
    return Object.fromEntries(STATS.map((s) => [s, item[s] + (raised.includes(s) ? bonus : 0)]));
  }

  /**
   * A whole set: every item forged on its own, plus the set bonus, which is never crafted or forged.
   * forgeBySlot ({ Ring: 3 }) overrides the level for single items.
   */
  function calculateEffectiveSetStats(setObj, hellForgeLevel, forgeBySlot = {}) {
    const totals = { ...setObj.bonus };
    for (const piece of setObj.pieces) {
      const forged = forgeItem(piece, forgeBySlot[piece.slot] ?? hellForgeLevel);
      for (const s of STATS) totals[s] += forged[s];
    }
    return totals;
  }

  /** The sets worn completely, so with their bonus. `ids` is a Set of equipped item ids. */
  const completeSets = (sets, ids) => sets.filter((s) => s.pieces.every((p) => ids.has(p.id)));

  // --- Combat ---
  const rollVariance = () => 1.01 + Math.random() * 0.04; // +1% to +5%, rolled once per fight

  function shuffled(list) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  function createFighter({ totals, moves, shuffleMoves }, baseHp) {
    // Base stats are never 0: 1 for Attack, Defense, Armor and Damage
    const hp = Math.max(1, totals.hp + baseHp);
    return {
      att: Math.floor(Math.max(1, totals.att + 1) * rollVariance()),
      dam: Math.floor(Math.max(1, totals.dam + 1) * rollVariance()),
      def: Math.max(1, totals.def + 1),
      arm: Math.max(1, totals.arm + 1),
      hp, maxHp: hp, moves: moves && shuffleMoves ? shuffled(moves) : moves, dealt: 0, fire: 0, poison: 0, frozen: 0, exposed: false,
    };
  }

  function finishFight(a, b, turns) {
    const bothDown = a.hp <= 0 && b.hp <= 0;
    const finishType = bothDown ? 'double_ko' : (a.hp <= 0 || b.hp <= 0 ? 'ko' : 'judges');
    let outcome = 'draw';
    if (finishType === 'ko') outcome = b.hp <= 0 ? 'A' : 'B';
    else if (a.dealt > b.dealt) outcome = 'A';
    else if (b.dealt > a.dealt) outcome = 'B';
    return { outcome, finishType, turns, aDealt: a.dealt, bDealt: b.dealt };
  }

  function fatigueFighter(f, fatiguePct) {
    // Multiply before dividing: a factor like 0.93 is inexact and can floor 1 too low
    f.def = Math.max(1, Math.floor((f.def * (100 - fatiguePct)) / 100));
    f.arm = Math.max(1, Math.floor((f.arm * (100 - fatiguePct)) / 100));
  }

  function simulateSingleFight(fighterA, fighterB, baseHp = 10, fatiguePct = 10) {
    const a = createFighter(fighterA, baseHp);
    const b = createFighter(fighterB, baseHp);
    const usesMoves = Boolean(a.moves || b.moves);

    let turn = 1;
    for (; turn <= 100; turn++) {
      // Fatigue lowers Defense and Armor on turns 11, 21, ..., 91
      if (turn > 10 && turn % 10 === 1) {
        fatigueFighter(a, fatiguePct);
        fatigueFighter(b, fatiguePct);
      }
      if (usesMoves) {
        playMovesTurn(a, b, turn);
      } else {
        // 2% rule: Attack at or above Defense always hits, otherwise 2%. With moves it must be above (owner, 2026-12-31)
        if (a.att >= b.def || Math.random() < 0.02) a.dealt += hit(a, b);
        if (b.att >= a.def || Math.random() < 0.02) b.dealt += hit(b, a);
      }
      if (a.hp <= 0 || b.hp <= 0) break;
    }
    return finishFight(a, b, Math.min(turn, 100));
  }

  function hit(from, to) {
    const damage = from.dam <= to.arm ? 1 : from.dam - to.arm;
    to.hp -= damage;
    return damage;
  }

  // Echo repeats the slot before it. First move of the fight, or after another Echo, it is a Basic Attack.
  function moveForTurn(f, turn) {
    if (!f.moves) return MOVE.BASIC;
    const slot = (turn - 1) % 10;
    if (f.moves[slot] !== MOVE.ECHO) return f.moves[slot];
    const previous = f.moves[(slot + 9) % 10];
    return turn === 1 || previous === MOVE.ECHO ? MOVE.BASIC : previous;
  }

  function applyLingeringEffects(f, opponent) {
    if (f.fire > 0) {
      const burn = Math.floor(f.hp * 0.2);
      f.hp -= burn;
      opponent.dealt += burn;
      f.fire--;
    }
    if (f.poison > 0) {
      const toxin = Math.max(1, Math.floor(f.maxHp * 0.05));
      f.hp -= toxin;
      opponent.dealt += toxin;
      f.poison--;
      f.att = Math.floor(f.att * 1.1);
      f.dam = Math.floor(f.dam * 1.1);
    }
  }

  function playMovesTurn(a, b, turn) {
    applyLingeringEffects(a, b);
    applyLingeringEffects(b, a);
    if (a.hp <= 0 || b.hp <= 0) return;

    const aFrozen = a.frozen > 0;
    const bFrozen = b.frozen > 0;
    const aMove = aFrozen ? MOVE.BASIC : moveForTurn(a, turn);
    const bMove = bFrozen ? MOVE.BASIC : moveForTurn(b, turn);
    if (aFrozen) a.frozen--;
    if (bFrozen) b.frozen--;

    // Both moves are worked out from the same starting state, then applied together
    const aResult = resolveMove(a, b, aMove, bMove, aFrozen, bFrozen);
    const bResult = resolveMove(b, a, bMove, aMove, bFrozen, aFrozen);
    a.exposed = false;
    b.exposed = false;
    applyMoveResult(a, b, aResult, bResult.targetDamageBoost);
    applyMoveResult(b, a, bResult, aResult.targetDamageBoost);
  }

  function applyMoveResult(user, target, r, damageBoost) {
    const damage = Math.floor(r.damage * damageBoost);
    const reflected = Math.floor(r.reflected * damageBoost);
    target.hp -= damage;
    user.dealt += damage;
    user.hp -= reflected;
    target.dealt += reflected;

    const scale = (f, stat, factor) => { if (factor !== 1) f[stat] = Math.max(1, Math.floor(f[stat] * factor)); };
    scale(user, 'att', r.userAtt);
    scale(user, 'dam', r.userDam);
    scale(target, 'att', r.targetAtt);
    scale(target, 'dam', r.targetDam);
    scale(target, 'def', r.targetDef);
    scale(target, 'arm', r.targetArm);

    if (r.inferno) {
      const burn = Math.floor(Math.max(0, target.hp) * 0.25);
      target.hp -= burn;
      user.dealt += burn;
    }
    target.fire = Math.max(target.fire, r.targetFire);
    user.fire = Math.max(user.fire, r.userFire);
    target.poison = Math.max(target.poison, r.targetPoison);
    user.poison = Math.max(user.poison, r.userPoison);
    if (r.shatter) target.frozen = 0;
    target.frozen = Math.max(target.frozen, r.freeze);
    if (r.expose) target.exposed = true;
  }

  /** One fighter's move against the opponent's move this turn, following the text in arena_moves-v3.csv. */
  function resolveMove(user, target, move, against, userFrozen, targetFrozen) {
    const M = MOVE;
    const r = {
      damage: 0, reflected: 0, targetDamageBoost: 1,
      userAtt: 1, userDam: 1, targetAtt: 1, targetDam: 1, targetDef: 1, targetArm: 1,
      targetFire: 0, userFire: 0, inferno: false, targetPoison: 0, userPoison: 0, freeze: 0, shatter: false, expose: false,
    };
    if (userFrozen) return r;
    if (move === M.EXPOSE) { r.expose = true; return r; }
    if (STANCES.has(move)) return r; // one skill per turn: a stance only defends, it doesn't attack
    if (move === M.POISON && against === M.LUNGE) r.targetPoison = 10; // applied automatically, even on a miss

    let att = user.att;
    if (move === M.SPIN && against !== M.BASIC) {
      r.userAtt = 1.2;
      att = Math.floor(att * 1.2);
    }
    if (move === M.LUNGE && (against === M.POISON || against === M.FIRE)) att = Math.floor(att * 1.1);

    const def = target.exposed ? Math.max(1, Math.floor(target.def / 2)) : target.def;
    const lands = move === M.WILD ? Math.random() < 0.3 : (att > def || Math.random() < 0.02);
    if (!lands) return r;
    if (against === M.DODGE && move !== M.CRUSH && Math.random() < (HALF_DODGED.has(move) ? 0.5 : 0.7)) return r;

    if (move === M.WEAKEN) {
      if (Math.random() < 0.5) r.targetDef = 0.75;
      return r;
    }

    const stopped = against === M.BLOCK || against === M.DEFEND;
    let mult = 1;
    switch (move) {
      case M.CRUSH:
        if (against === M.RETORT) mult = 0.5;
        break;
      case M.CRITICAL: {
        const roll = Math.random();
        mult = {
          [M.BASIC]: roll < 0.1 ? 3 : (roll < 0.9 ? 2 : 0.5),
          [M.BLOCK]: 1.1, [M.COUNTER]: 1.1, [M.DEFEND]: 1.05, [M.DEFLECT]: 2, [M.DODGE]: 2, [M.LUNGE]: 4, [M.PIERCE]: 5, [M.RETORT]: 0.5,
        }[against] ?? 1;
        break;
      }
      case M.POWER:
        mult = {
          [M.BASIC]: 2, [M.BLOCK]: 0, [M.COUNTER]: 1.2, [M.DEFEND]: 0, [M.DEFLECT]: 1.2, [M.DODGE]: 1.5, [M.LUNGE]: 4, [M.PIERCE]: 4, [M.RETORT]: 0.5,
        }[against] ?? 1;
        if (against !== M.RETORT) r.userDam = 1.2;
        if (against === M.BLOCK) r.targetAtt = 0.8;
        if (against === M.DEFEND) r.targetDam = 0.9;
        break;
      case M.LUNGE:
        mult = { [M.BASIC]: 1.5, [M.BLOCK]: 0, [M.COUNTER]: 1.5, [M.DEFEND]: 0, [M.DEFLECT]: 2, [M.DODGE]: 2, [M.LUNGE]: 5, [M.PIERCE]: 5 }[against] ?? 1;
        if (against === M.BLOCK) r.targetArm = 0.5;
        if (against === M.DEFEND) { r.targetArm = 0.75; r.targetDef = 0.75; }
        break;
      case M.PIERCE:
        mult = { [M.BLOCK]: 0, [M.DEFEND]: 0, [M.DODGE]: 1.5, [M.LUNGE]: 4, [M.PIERCE]: 8 }[against] ?? 1;
        r.targetArm = { [M.BASIC]: 0.25, [M.BLOCK]: 0.75, [M.COUNTER]: 0.75, [M.DEFEND]: 0.5, [M.LUNGE]: 0.5, [M.PIERCE]: 0.2 }[against] ?? 1;
        break;
      case M.SPIN:
        mult = stopped ? 0 : ({ [M.COUNTER]: 0.75, [M.DODGE]: 0.8 }[against] ?? 0.5);
        break;
      case M.FROST:
        if (targetFrozen) {
          mult = 2.5;
          r.shatter = true;
          r.targetArm = 0.75;
        } else if (stopped) {
          mult = 0;
        } else if (against !== M.FIRE && Math.random() < 0.45) {
          r.freeze = 1;
        }
        break;
      case M.WILD:
        mult = stopped ? 0 : 0.6;
        break;
      case M.COUNTER:
        mult = stopped ? 0 : ({ [M.BASIC]: 1.25, [M.POWER]: 0.5, [M.SPIN]: 0.75, [M.PIERCE]: 0.5 }[against] ?? 1);
        if (against === M.WILD && Math.random() >= 0.25) mult = 0;
        break;
      case M.RETORT:
        // A Basic Attack, plus a 75% strike back against the three moves it braces for
        if (stopped) mult = 0;
        else if (against === M.CRITICAL || against === M.POWER || against === M.CRUSH) mult = 1.75;
        break;
      default: // Basic Attack, and the ordinary hit that Fire Blast, Poison and Ice Shard also deal
        if (stopped) mult = 0;
    }

    if (mult > 0) {
      const arm = target.exposed ? Math.max(1, Math.floor(target.arm / 2)) : target.arm;
      const damage = Math.max(1, Math.floor((user.dam <= arm ? 1 : user.dam - arm) * mult));
      if (against === M.DEFLECT && move !== M.CRUSH && Math.random() < 0.25) {
        r.reflected = damage;
        r.targetArm = 1;
        r.freeze = 0;
      } else {
        r.damage = damage;
      }
    }

    if (move === M.FIRE) {
      if (against === M.DEFLECT) {
        if (Math.random() < 0.15) r.userFire = 3;
      } else if (Math.random() < (against === M.BLOCK ? 0.1 : 0.15)) {
        r.inferno = against === M.FIRE;
        r.targetFire = r.inferno ? 5 : 3;
      }
    } else if (move === M.POISON && against !== M.POISON && against !== M.DEFEND && Math.random() < 0.15) {
      if (against === M.DEFLECT) r.userPoison = 10;
      else r.targetPoison = 10;
    } else if (move === M.ICE) {
      if (against === M.FIRE) r.targetDamageBoost = 1.1;
      else if (Math.random() < 0.25) r.freeze = stopped ? 2 : 1;
    }
    return r;
  }

  // --- Win rates and equilibrium ---
  function computeWinRate(setupA, setupB, trials, arena) {
    let wins = 0;
    for (let t = 0; t < trials; t++) {
      const { outcome } = simulateSingleFight(setupA, setupB, arena.baseHp, arena.fatiguePct);
      if (outcome === 'A') wins++;
      else if (outcome === 'draw') wins += 0.5;
    }
    return wins / trials;
  }

  /** Average win rate against [{ setup, share }], where shares add up to 1. */
  function winRateAgainst(build, opponents, trials, arena) {
    return opponents.reduce((sum, o) => sum + o.share * computeWinRate(build, o.setup, trials, arena), 0);
  }

  /**
   * Nash equilibrium of the win-rate matrix via regret matching+. The answer is the weighted AVERAGE of all
   * steps: single steps keep cycling and never settle.
   * It is also an equilibrium of any single-elimination bracket: against this mix every build wins at most
   * 50% of each round, and the survivors keep the same mix, so no bracket-specific solve is needed.
   */
  function computeNashEquilibrium1v1(matrix, iterations = 5000) {
    const n = matrix.length;
    const regrets = new Array(n).fill(0);
    const average = new Array(n).fill(0);
    let weights = new Array(n).fill(1 / n);

    for (let iter = 1; iter <= iterations; iter++) {
      const payoffs = matrix.map((row) => row.reduce((sum, p, j) => sum + p * weights[j], 0));
      const avgPayoff = payoffs.reduce((sum, p, i) => sum + p * weights[i], 0);
      let regretSum = 0;
      for (let i = 0; i < n; i++) {
        regrets[i] = Math.max(0, regrets[i] + payoffs[i] - avgPayoff);
        regretSum += regrets[i];
      }
      weights = regrets.map((r) => (regretSum > 0 ? r / regretSum : 1 / n));
      for (let i = 0; i < n; i++) average[i] += iter * weights[i];
    }
    const total = average.reduce((a, b) => a + b, 0);
    return average.map((v) => v / total);
  }

  // --- Long searches pause regularly so the page stays responsive, and stop when job.check() throws ---
  const pause = () => new Promise((resolve) => { setTimeout(resolve, 0); });

  function createBreather(job) {
    let lastPause = Date.now();
    return async () => {
      if (Date.now() - lastPause < 40) return;
      await pause();
      job.check();
      lastPause = Date.now();
    };
  }

  // --- Every build worth considering ---
  /** Drops builds that another build matches or beats on all five stats, allowing `slack` points per stat. */
  async function dropDominated(builds, slack, breathe) {
    builds.sort((a, b) => b.total - a.total);
    const kept = [];
    // The kept stats, five in a row per build: this loop runs billions of times and flat numbers are much faster
    const flat = new Float64Array(builds.length * 5);
    let checked = 0;
    for (const b of builds) {
      const { att, def, arm, dam, hp } = b.totals;
      const [minAtt, minDef, minArm, minDam, minHp] = [att - slack, def - slack, arm - slack, dam - slack, hp - slack];
      const end = kept.length * 5;
      let at = 0;
      while (at < end && !(flat[at] >= minAtt && flat[at + 1] >= minDef && flat[at + 2] >= minArm && flat[at + 3] >= minDam && flat[at + 4] >= minHp)) at += 5;
      if (at === end) {
        flat.set([att, def, arm, dam, hp], end);
        kept.push(b);
      } else if (at > 0) {
        // Builds that eliminate many others are checked first next time
        const i = at / 5;
        const j = i >> 1;
        [kept[i], kept[j]] = [kept[j], kept[i]];
        for (let k = 0; k < 5; k++) [flat[at + k], flat[j * 5 + k]] = [flat[j * 5 + k], flat[at + k]];
      }
      if (++checked % 256 === 0) await breathe();
    }
    return kept;
  }

  /** The lowest level worth generating when none is chosen. Low levels have too little gear to leave any out; above, old gear only costs time. */
  const defaultMinLevel = (maxLevel) => (maxLevel <= 300 ? 1 : Math.floor(maxLevel * 0.8));

  /**
   * Combines pieces ({ mask, totals, ref }) into complete builds. Near-duplicates (within 1% of the largest
   * stat total) are merged, which keeps this fast enough to rerun whenever a rule changes.
   * A piece is a whole set or a single item: epics belong to no set, and the best builds often wear several.
   */
  async function enumerateBuilds(pieces, fullOnly, job) {
    const totalOf = (t) => t.att + t.def + t.arm + t.dam + t.hp;
    const byMask = new Map();
    for (const p of pieces) {
      if (!byMask.has(p.mask)) byMask.set(p.mask, []);
      byMask.get(p.mask).push({ mask: p.mask, totals: p.totals, total: totalOf(p.totals), refs: [p.ref] });
    }
    const breathe = createBreather(job);
    const groups = [];
    for (const [mask, list] of byMask) groups.push({ mask, list: await dropDominated(list, 0, breathe) });

    // best[mask] = builds filling exactly those slots. The next piece always covers the lowest slot, so
    // each combination appears once.
    const best = Array.from({ length: 512 }, () => []);
    best[0].push({ mask: 0, totals: { att: 0, def: 0, arm: 0, dam: 0, hp: 0 }, total: 0, refs: [] });
    for (let mask = 1; mask < 512; mask++) {
      const lowestSlot = mask & -mask;
      const combined = [];
      for (const group of groups) {
        if ((group.mask & lowestSlot) === 0 || (group.mask & mask) !== group.mask) continue;
        for (const base of best[mask ^ group.mask]) {
          for (const piece of group.list) {
            const a = base.totals;
            const b = piece.totals;
            combined.push({
              mask,
              totals: { att: a.att + b.att, def: a.def + b.def, arm: a.arm + b.arm, dam: a.dam + b.dam, hp: a.hp + b.hp },
              total: base.total + piece.total,
              refs: base.refs.concat(piece.refs),
            });
          }
        }
      }
      const slack = combined.reduce((max, b) => Math.max(max, b.total), 0) * 0.01;
      best[mask] = await dropDominated(combined, slack, breathe);
    }
    return fullOnly ? best[511] : dropDominated(best.slice(1).flat(), best[511].reduce((max, b) => Math.max(max, b.total), 0) * 0.01, breathe);
  }

  /** Runs score(build) for every build and returns the best ones, sorted. */
  async function pickBest(builds, count, score, job) {
    const scored = [];
    const breathe = createBreather(job);
    for (const build of builds) {
      scored.push({ build, score: score(build) });
      await breathe();
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, count);
  }

  function randomMoves(allowed) {
    const moves = [];
    while (moves.length < 10) {
      const move = allowed[Math.floor(Math.random() * allowed.length)];
      if (isMoveAllowed(moves, move)) moves.push(move);
    }
    return moves;
  }

  function isMoveAllowed(moves, move) {
    return move === MOVE.BASIC || moves.filter((m) => m === move).length < 3;
  }

  /** Hill-climbs a 10-move order for one build against the opponents. Finds a good order, not a proven best. */
  async function findMoves(build, opponents, allowed, arena, startOrders, steps, job) {
    const starts = [...startOrders, ...Array.from({ length: 12 }, () => randomMoves(allowed))];
    const [start] = await pickBest(starts, 1, (moves) => winRateAgainst({ ...build, moves }, opponents, 20, arena), job);
    let current = start.build;
    // The current order is re-tested every step, so one lucky measurement can't hold the lead
    let wins = 0;
    let tests = 0;
    const breathe = createBreather(job);
    for (let step = 0; step < steps; step++) {
      const next = current.slice();
      const slot = Math.floor(Math.random() * 10);
      if (Math.random() < 0.3) {
        const other = Math.floor(Math.random() * 10);
        [next[slot], next[other]] = [next[other], next[slot]];
      } else {
        const move = allowed[Math.floor(Math.random() * allowed.length)];
        next[slot] = MOVE.BASIC;
        if (!isMoveAllowed(next, move)) continue;
        next[slot] = move;
      }
      wins += winRateAgainst({ ...build, moves: current }, opponents, 25, arena);
      tests++;
      const first = winRateAgainst({ ...build, moves: next }, opponents, 25, arena);
      if (first <= wins / tests) continue;
      const confirmed = (first + 2 * winRateAgainst({ ...build, moves: next }, opponents, 50, arena)) / 3;
      if (confirmed > wins / tests + 0.005) {
        current = next;
        wins = confirmed * 3;
        tests = 3;
      }
      await breathe();
    }
    return { ...build, moves: current };
  }

  /** Best answers to the opponents: gear only, or gear plus a move order when `allowedMoves` is given. */
  async function findBestBuilds(builds, opponents, allowedMoves, arena, count, steps, job) {
    if (!allowedMoves) {
      const screened = await pickBest(builds, Math.max(40, count * 3), (b) => winRateAgainst(b, opponents, 6, arena), job);
      return pickBest(screened.map((s) => s.build), count, (b) => winRateAgainst(b, opponents, 150, arena), job);
    }
    const orders = opponents.slice().sort((a, b) => b.share - a.share).map((o) => o.setup.moves).filter(Boolean).slice(0, 3);
    if (orders.length === 0) orders.push(new Array(10).fill(MOVE.BASIC));
    // Gear is screened with move orders that already work, then the best gear gets its own order
    const usable = orders.filter((moves) => moves.every((m) => allowedMoves.includes(m)));
    const trialOrders = usable.length > 0 ? usable : [randomMoves(allowedMoves)];
    const screened = await pickBest(builds, count * 2, (b) =>
      Math.max(...trialOrders.map((moves) => winRateAgainst({ ...b, moves }, opponents, 6, arena))), job);
    const tuned = [];
    for (const { build } of screened) tuned.push(await findMoves(build, opponents, allowedMoves, arena, trialOrders, steps, job));
    return pickBest(tuned, count, (b) => winRateAgainst(b, opponents, 150, arena), job);
  }

  /** The stats that make up at least a fifth of a build, in the order of STATS: what kind of build it is. */
  const mainStats = (totals) => STATS.filter((s) => totals[s] * 5 >= STATS.reduce((sum, k) => sum + totals[k], 0));

  // The kinds players mostly bring (owner, 2026-12-31). With moves, an attack above the enemy's Defense is needed to hit, so one more kind has some.
  const MAIN_KINDS = ['arm+dam', 'def+dam', 'def+arm+dam'];
  const MOVES_KIND = 'att+def+dam';
  const kindOf = ({ totals }) => mainStats(totals).join('+');

  const MAX_OPPONENTS = 12;

  /** How much beating the opponent at each place counts: #1 twice as much as #2 and twelve times #12. */
  const weightAt = (place) => 1 / (place + 1);

  /**
   * Builds strongest first, where beating a strong one counts more than beating many weak ones. Who is strong depends on
   * the ranking itself, so it is worked out again and again, each time against the average of the rankings before.
   * matrix[i][j] = how often i beats j.
   */
  function rankByStrength(matrix) {
    const weights = matrix.map(() => 1);
    let ranked = [];
    for (let round = 1; round <= 200; round++) {
      const scores = matrix.map((row) => row.reduce((sum, p, j) => sum + p * weights[j], 0));
      ranked = matrix.map((_, i) => i).sort((a, b) => scores[b] - scores[a]);
      ranked.forEach((i, place) => { weights[i] += (weightAt(place) - weights[i]) / (round + 1); });
    }
    return ranked;
  }

  /** The opponents to beat, from builds ranked strongest first: near-copies count once, and the best of each main kind is always there. */
  function weighOpponents(ranked, kinds) {
    const alike = (a, b) => STATS.every((s) => Math.abs(a.totals[s] - b.totals[s]) <= 0.03 * STATS.reduce((sum, k) => sum + a.totals[k], 0));
    const distinct = ranked.filter((b, i) => !ranked.slice(0, i).some((better) => alike(better, b)));
    const needed = new Set(kinds.map((kind) => distinct.find((b) => kindOf(b) === kind)).filter(Boolean));
    let free = MAX_OPPONENTS - needed.size;
    const chosen = distinct.filter((b) => needed.has(b) || free-- > 0);
    const total = chosen.reduce((sum, _, i) => sum + weightAt(i), 0);
    return chosen.map((setup, i) => ({ setup, share: weightAt(i) / total }));
  }

  /**
   * Works out the strongest opponents for these rules: start with a few builds, find what beats them, add it,
   * and rebalance until nothing clearly beats the mix. Then the best of each main kind joins, and all are ranked.
   * With moves, every opponent's order is shuffled each fight:
   * a fixed order can always be countered by someone who knows it, which no one does in a real tournament.
   * Returns [{ setup, share }], strongest first, where share is how much beating it counts.
   */
  async function solveMeta(builds, allowedMoves, arena, job, budgetMs) {
    const deadline = Date.now() + budgetMs;
    if (allowedMoves) builds = builds.map((b) => ({ ...b, shuffleMoves: true }));
    const basicOrder = allowedMoves ? new Array(10).fill(MOVE.BASIC) : null;
    const pool = [];
    const matrix = [];
    const add = (setup) => {
      if (!setup.moves && pool.some((p) => STATS.every((s) => p.totals[s] === setup.totals[s]))) return;
      const row = pool.map((other) => computeWinRate(setup, other, 200, arena));
      row.forEach((p, j) => matrix[j].push(1 - p));
      matrix.push([...row, 0.5]);
      pool.push(setup);
    };
    for (const key of [...STATS.map((s) => (b) => b.totals[s]), (b) => b.total]) {
      const top = builds.reduce((a, b) => (key(b) > key(a) ? b : a));
      add({ ...top, moves: basicOrder });
    }

    let opponents = [];
    for (let round = 1; round <= 40; round++) {
      const shares = computeNashEquilibrium1v1(matrix, 1500);
      const main = pool.map((setup, i) => ({ setup, share: shares[i] })).filter((o) => o.share >= 0.01);
      const total = main.reduce((sum, o) => sum + o.share, 0);
      opponents = main.map((o) => ({ ...o, share: o.share / total })).sort((a, b) => b.share - a.share);
      job.progress(`Finding the strongest opponents, round ${round}`);
      await pause();
      job.check();
      if (Date.now() > deadline) break;

      const counters = await findBestBuilds(builds, opponents, allowedMoves, arena, allowedMoves ? 5 : 4, 80, job);
      if (counters[0].score < 0.52) break;
      counters.filter((c) => c.score > 0.505).forEach((c) => add(c.build));
    }

    const kinds = allowedMoves ? [...MAIN_KINDS, MOVES_KIND] : MAIN_KINDS;
    for (const kind of kinds) {
      job.progress(`Finding the strongest ${kind.split('+').map((s) => STAT_NAMES[s]).join(' + ')} opponents`);
      const own = builds.filter((b) => kindOf(b) === kind);
      if (own.length > 0) (await findBestBuilds(own, opponents, allowedMoves, arena, allowedMoves ? 1 : 3, 80, job)).forEach(({ build }) => add(build));
    }
    return weighOpponents(rankByStrength(matrix).map((i) => pool[i]), kinds);
  }

  const api = {
    STATS, MOVE, clampNumber, forgeItem, calculateEffectiveSetStats, completeSets, simulateSingleFight, resolveMove, createFighter, computeWinRate, winRateAgainst,
    computeNashEquilibrium1v1, defaultMinLevel, enumerateBuilds, mainStats, rankByStrength, weighOpponents, isMoveAllowed, dropDominated, pickBest, findBestBuilds, solveMeta,
  };
  root.ArenaEngine = api;
})(typeof window === 'undefined' ? globalThis : window);
