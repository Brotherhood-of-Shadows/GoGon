'use strict';

/**
 * Fallen Sword Arena Setup Optimizer - page code. All calculations live in engine.js.
 * Sets and items come from GoGon's database, saved setups belong to the signed-in account (arena/server.mjs).
 * Opponents and results are always worked out from the current rules; nothing is hardcoded.
 */
(async function initFallenSwordArenaApp() {
  // The two arenas are separate pages: index.html (No Moves) and index.html?arena=moves (With Moves)
  const WITH_MOVES = new URLSearchParams(window.location.search).get('arena') === 'moves';
  const ARENA = WITH_MOVES ? 'moves' : 'none';
  const PLUS_ONE_ITEMS_KEY = 'fallensword_arena_plusone_items_v8';
  const SKIPPED_SETS_KEY = 'fallensword_arena_skipped_sets'; // shared by both arenas, like the +1 items

  const {
    STATS, MOVE, clampNumber, forgeItem, calculateEffectiveSetStats, completeSets, simulateSingleFight, computeWinRate,
    computeNashEquilibrium1v1, enumerateBuilds, isMoveAllowed, findBestBuilds, solveMeta,
  } = window.ArenaEngine;
  const RANGES_KEY = 'fallensword_arena_level_ranges';
  const RANGE_INPUTS = ['minEquipLevelInput', 'maxEquipLevelInput', 'explorerMinLevelInput', 'explorerMaxLevelInput'];
  const RESULTS_KEY = `fallensword_arena_results_v1_${ARENA}`; // raise the version when engine.js calculates differently
  const MATCHUP_TRIALS = 300;
  const MAX_FORGE = 5;
  const { between, el, rarityClass, settings, table } = window.Site;
  const PVP = window.PvpEngine;
  const STAT_LABELS = { att: 'Att', def: 'Def', arm: 'Arm', dam: 'Dam', hp: 'HP' };
  const CANCELLED = new Error('A newer calculation replaced this one');

  let dataset;
  try {
    dataset = { ...await api('GET', 'catalog'), moves: window.ARENA_MOVES };
  } catch (error) {
    showStatus(`Could not load the item list: ${error.message}`, false);
    return;
  }
  // Changes when the item list does, so stored results never outlive it
  const catalogHash = [...JSON.stringify([dataset.items, dataset.sets])].reduce((hash, c) => (Math.imul(hash, 31) + c.charCodeAt(0)) | 0, 0);
  const itemsById = new Map(dataset.items.map((it) => [`catalog_${it.id}`, it]));
  // Set totals here include the perfect craft but no Hell Forge
  dataset.sets = dataset.sets.map((s) => {
    const set = { ...s, items: s.pieces.length, pieces: s.pieces.map((id) => itemsById.get(`catalog_${id}`)) };
    return { ...set, ...calculateEffectiveSetStats(set, 0) };
  });

  const movesById = new Map(dataset.moves.map((m) => [m.id, m]));
  // Files exported by the old site spell some names without apostrophes
  const nameKey = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const setsByName = new Map(dataset.sets.map((s) => [nameKey(s.name), s]));

  let latestOptimizerResults = [];
  let currentMeta = null; // { opponents: [{ setup, share, name }], bestCounter }
  let latestRun = 0;
  let storedResults = loadFromStorage(RESULTS_KEY, []); // [key, value], last used first: a refresh or known rules calculate nothing
  const equipped = new Map(); // Build My Own: slot -> { item, forge }
  let compareId = ''; // Build My Own: id of the saved setup it is compared with
  let builderMoves = WITH_MOVES ? new Array(10).fill(MOVE.BASIC) : null;
  const buildsCache = new Map(); // gear rules -> builds
  let latestGeneratedLobbies = [];
  let savedSetups = [];
  let pickItem = null; // what the open item picker does with the chosen item
  let plusOneItems = loadFromStorage(PLUS_ONE_ITEMS_KEY, loadFromStorage('fallensword_arena_plusone_items_v7', []));
  // Drop the made-up sample items older versions shipped with
  plusOneItems = normalizeList(plusOneItems, normalizeItem).filter((it) => !(it.id.startsWith('item_sample_') && it.name.startsWith('Sample +1')));
  let tournamentFieldValues = new Map();

  // --- Utility & Input Sanitization ---
  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatNumber(num) {
    return Math.floor(Number(num) || 0).toLocaleString('en-US');
  }

  function showToast(message) {
    const banner = document.getElementById('toastBanner');
    banner.textContent = message;
    banner.classList.remove('hidden');
    clearTimeout(showToast.timerId);
    showToast.timerId = setTimeout(() => banner.classList.add('hidden'), 3400);
  }

  function shuffleInPlace(array) {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = array[i];
      array[i] = array[j];
      array[j] = tmp;
    }
    return array;
  }

  function loadFromStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (error) {
      console.warn(`Storage read failed for ${key}:`, error);
      return fallback;
    }
  }

  async function api(method, path, body) {
    const response = await fetch(`api/${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    if (response.status === 401) window.location.reload(); // signed out: the server now answers with the login page
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    return data;
  }

  /** Runs a server action and shows its failure. */
  async function attempt(action) {
    try { await action(); } catch (error) { showToast(error.message); }
  }

  function saveToStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (error) {
      showToast('Warning: Could not persist data to localStorage.');
    }
  }

  function recall(key) {
    const found = storedResults.find(([k]) => k === key);
    // Moved to the front, so opponents in use are never the ones dropped
    if (found) storedResults = [found, ...storedResults.filter((entry) => entry !== found)];
    return found?.[1];
  }
  function remember(key, value) {
    storedResults = [[key, value], ...storedResults.filter(([k]) => k !== key)].slice(0, 20);
    saveToStorage(RESULTS_KEY, storedResults);
  }

  function readPlayerCount() {
    return Math.floor(clampNumber(document.getElementById('tourneyPlayersInput').value, 8, 16, 8));
  }

  // --- Validation of stored / imported data (returns null when unusable) ---
  function normalizeItem(raw) {
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !dataset.slots.includes(raw.slot)) return null;
    const level = clampNumber(raw.level, 1, 10000, null);
    if (level === null) return null;
    const item = { id: String(raw.id || ''), name: raw.name.trim().slice(0, 80), slot: raw.slot, level };
    for (const stat of ['att', 'def', 'arm', 'dam', 'hp']) {
      const value = Number(raw[stat] ?? 0);
      if (!Number.isFinite(value)) return null;
      item[stat] = Math.floor(value);
    }
    return item;
  }

  /** A +1 item as equipped: catalog items get the Hell Forge level, typed-in items already include it. */
  function plusOneStats(item, hellForgeLevel) {
    const known = itemsById.get(item.id);
    return known ? { id: item.id, name: known.name, slot: known.slot, level: known.level, rarity: known.rarity, ...forgeItem(known, hellForgeLevel) } : item;
  }

  // Set stats always come from the catalog and totals are recomputed, so a file can never supply inconsistent numbers
  function normalizeSetup(raw) {
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !Array.isArray(raw.sets)) return null;
    // A setup belongs to one arena only
    const moves = normalizeMoves(raw.moves);
    if (WITH_MOVES ? !moves : Array.isArray(raw.moves)) return null;
    const sets = raw.sets.map((s) => setsByName.get(nameKey(s?.name)));
    let mask = 0;
    for (const s of sets) {
      if (!s || (mask & s.mask) !== 0) return null;
      mask |= s.mask;
    }
    const openSlots = dataset.slots.filter((_, i) => (mask & (1 << i)) === 0);
    const rulesSnapshot = {
      maxLevel: clampNumber(raw.rulesSnapshot?.maxLevel, 1, 10000, Math.max(1, ...sets.map((s) => s.level))),
      hellForgeLevel: Math.floor(clampNumber(raw.rulesSnapshot?.hellForgeLevel, 0, 5, 5)),
    };
    // Hell Forge of single items, when it differs from rulesSnapshot
    const forgeBySlot = Object.fromEntries(dataset.slots.map((slot) => [slot, raw.forgeBySlot?.[slot]]).filter(([, level]) => Number.isInteger(level) && level >= 0 && level <= MAX_FORGE));
    const customItemsBySlot = {};
    for (const slotName of openSlots) {
      const item = normalizeItem(raw.customItemsBySlot?.[slotName]);
      if (item && item.slot === slotName) customItemsBySlot[slotName] = plusOneStats(item, forgeBySlot[slotName] ?? rulesSnapshot.hellForgeLevel);
    }
    if (sets.length === 0 && Object.keys(customItemsBySlot).length === 0) return null;
    return {
      id: String(raw.id || ''),
      number: raw.number ?? null,
      moves,
      name: raw.name.trim().slice(0, 90),
      savedAt: String(raw.savedAt || new Date().toISOString()),
      mask,
      slotsUsed: 9 - openSlots.length,
      openSlots,
      isBisPlusOne: openSlots.length === 1,
      customItemsBySlot,
      forgeBySlot,
      sets,
      totals: sumSetupStats(sets, rulesSnapshot.hellForgeLevel, customItemsBySlot, forgeBySlot),
      rulesSnapshot,
      predicted: clampNumber(raw.predicted, 0, 100, null),
    };
  }

  function normalizeMoves(raw) {
    if (!Array.isArray(raw) || raw.length !== 10) return null;
    const moves = [];
    for (const move of raw) {
      if (!movesById.has(move) || !isMoveAllowed(moves, move)) return null;
      moves.push(move);
    }
    return moves;
  }

  function normalizeList(list, normalize) {
    const seenIds = new Set();
    return list.map(normalize).filter(Boolean).map((entry, idx) => {
      if (!entry.id || entry.id === '__custom__' || seenIds.has(entry.id)) entry.id = `import_${Date.now()}_${idx}`;
      seenIds.add(entry.id);
      return entry;
    });
  }

  function parseImport(text, normalize) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new SyntaxError('Expected a JSON array.');
    const entries = normalizeList(parsed, normalize);
    if (entries.length === 0) throw new SyntaxError('No valid entries for this arena; nothing was imported.');
    const skipped = parsed.length - entries.length;
    return { entries, skippedText: skipped > 0 ? ` (${skipped} invalid skipped)` : '' };
  }

  function sumSetupStats(setsList, hellForgeLevel, customItemsBySlot, forgeBySlot) {
    const totals = setsList.reduce(
      (acc, setObj) => {
        const eff = calculateEffectiveSetStats(setObj, hellForgeLevel, forgeBySlot);
        acc.att += eff.att;
        acc.def += eff.def;
        acc.arm += eff.arm;
        acc.dam += eff.dam;
        acc.hp  += eff.hp;
        return acc;
      },
      { att: 0, def: 0, arm: 0, dam: 0, hp: 0, total: 0 }
    );

    if (customItemsBySlot && typeof customItemsBySlot === 'object') {
      for (const item of Object.values(customItemsBySlot)) {
        if (!item) continue;
        totals.att += Math.floor(Number(item.att) || 0);
        totals.def += Math.floor(Number(item.def) || 0);
        totals.arm += Math.floor(Number(item.arm) || 0);
        totals.dam += Math.floor(Number(item.dam) || 0);
        totals.hp  += Math.floor(Number(item.hp)  || 0);
      }
    }

    totals.total = totals.att + totals.def + totals.arm + totals.dam + totals.hp;
    return totals;
  }

  function getArena() {
    return {
      baseHp: clampNumber(document.getElementById('simBaseHpInput').value, 1, 10000, 10),
      fatiguePct: clampNumber(document.getElementById('simFatiguePctInput').value, 0, 50, 10),
    };
  }

  function runMonteCarloSimulation(fighterA, fighterB, trials, arena) {
    let aWins = 0;
    let bWins = 0;
    let draws = 0;
    let totalTurns = 0;
    let totalADealt = 0;
    let totalBDealt = 0;
    let koCount = 0;
    let doubleKoCount = 0;
    let judgesCount = 0;

    for (let i = 0; i < trials; i++) {
      const res = simulateSingleFight(fighterA, fighterB, arena.baseHp, arena.fatiguePct);
      if (res.outcome === 'A') aWins++;
      else if (res.outcome === 'B') bWins++;
      else draws++;

      totalTurns += res.turns;
      totalADealt += res.aDealt;
      totalBDealt += res.bDealt;
      if (res.finishType === 'ko') koCount++;
      else if (res.finishType === 'double_ko') doubleKoCount++;
      else judgesCount++;
    }

    return {
      trials,
      aWins,
      bWins,
      draws,
      aWinPct: (aWins / trials) * 100,
      bWinPct: (bWins / trials) * 100,
      avgTurns: totalTurns / trials,
      avgADealt: totalADealt / trials,
      avgBDealt: totalBDealt / trials,
      koPct: (koCount / trials) * 100,
      doubleKoPct: (doubleKoCount / trials) * 100,
      judgesPct: (judgesCount / trials) * 100,
    };
  }

  // --- Live calculation: strongest opponents for the rules, then your best builds against them ---
  function scheduleRecalculate() {
    clearTimeout(scheduleRecalculate.timerId);
    latestRun++; // stops a calculation that is already out of date
    showStatus('Calculating…', true);
    scheduleRecalculate.timerId = setTimeout(recalculate, 400);
    renderBuilder();
  }

  function showStatus(message, busy) {
    const status = document.getElementById('resultsMeta');
    status.textContent = message;
    document.getElementById('optimizerResults').setAttribute('aria-busy', String(busy));
  }

  function clearResults(message) {
    currentMeta = null;
    latestOptimizerResults = [];
    for (const id of ['metaTableBody', 'metaNote', 'optimizerResultsContainer']) document.getElementById(id).textContent = '';
    showStatus(message, false);
    renderBuilder();
  }

  async function recalculate() {
    const run = ++latestRun;
    const job = {
      check() { if (run !== latestRun) throw CANCELLED; },
      progress(message) { showStatus(`${message}…`, true); },
    };
    try {
      const rules = readRulesFromForm();
      if (rules.maxLevel === null) return clearResults('Enter your max equip level to start.');
      const arena = getArena();
      const meta = await loadMeta(rules, arena, job);
      const { results, matching } = await loadResults(rules, meta, arena, job);

      currentMeta = meta;
      latestOptimizerResults = results;
      const kind = rules.focus.length > 0 ? rules.focus.map((s) => STAT_LABELS[s]).join(' + ') : 'overall';
      document.getElementById('resultsHeading').textContent = `Best ${kind} builds, level ${rules.maxLevel}, ${WITH_MOVES ? 'With Moves arena' : 'No Moves arena'}`;
      showStatus(`${results.length} shown from ${formatNumber(matching)} matching builds, ranked by win chance against the ${meta.opponents.length} strongest opponents below.${WITH_MOVES ? '' : ' These opponents are the best there are, so about 50% is already excellent.'}`, false);
      renderMeta();
      renderOptimizerCards();
      renderBuilder();
    } catch (error) {
      if (error === CANCELLED) return;
      console.error(error);
      clearResults(`Calculation failed: ${error.message}`);
    }
  }

  /** Your best builds against `meta`: { results, matching }, stored in this browser. */
  async function loadResults(rules, meta, arena, job) {
    const key = JSON.stringify([meta.id, rules, plusOneItems], (_, value) => (value instanceof Set ? [...value] : value));
    if (!recall(key)) {
      job.progress('Finding your builds');
      const mine = await loadBuilds(rules, rules, job);
      const others = STATS.filter((s) => !rules.focus.includes(s));
      const wanted = mine.filter(({ totals }) => matchesStyle(totals, rules.style) && (rules.focus.length === 0
        || Math.min(...rules.focus.map((s) => totals[s])) > Math.max(0, ...others.map((s) => totals[s]))));

      let results = [];
      if (wanted.length > 0) {
        const myMoves = WITH_MOVES ? dataset.moves.map((m) => m.id).filter((id) => !rules.blockedMoves.has(id)) : null;
        const best = await findBestBuilds(wanted, meta.opponents, myMoves, arena, WITH_MOVES ? 6 : 12, 150, job);
        results = best.map(({ build }) => toResult(build, rules));
        for (const result of results) {
          result.matchups = computeMatchups(result, meta.opponents, arena);
          await new Promise((resolve) => { setTimeout(resolve, 0); });
          job.check();
        }
        results.sort((a, b) => averageWinPct(b) - averageWinPct(a));
      }

      remember(key, { matching: wanted.length, results: results.map((r) => ({ setup: setupData(r), winPcts: r.matchups.map((m) => m.winPct) })) });
    }
    const stored = recall(key);
    return {
      matching: stored.matching,
      results: stored.results.map(({ setup, winPcts }) => {
        const result = normalizeSetup({ ...setup, name: 'Result' });
        return { ...result, autoItemsBySlot: { ...result.customItemsBySlot }, matchups: meta.opponents.map((o, i) => ({ ...o, winPct: winPcts[i] })) };
      }),
    };
  }

  function matchesStyle(totals, style) {
    const sum = STATS.reduce((total, s) => total + totals[s], 0);
    const withoutAttack = totals.att < sum * 0.1;
    const stacked = STATS.some((s) => totals[s] >= sum * 0.6);
    return { any: true, noAttack: withoutAttack, stacked, both: withoutAttack && stacked }[style];
  }

  /** Opponents can use any set, so your own filters (rarity, skipped sets, +1 items) don't apply to them. */
  async function loadMeta(rules, arena, job) {
    const key = JSON.stringify([catalogHash, rules.maxLevel, rules.hellForgeLevel, arena]);
    if (!recall(key)) {
      job.progress('Combining sets into builds');
      const builds = await loadBuilds(rules, null, job);
      if (builds.length === 0) throw new Error('no sets exist at this level');
      const { opponents, bestCounter } = await solveMeta(builds, WITH_MOVES ? dataset.moves.map((m) => m.id) : null, arena, job, WITH_MOVES ? 30000 : 12000);
      remember(key, { id: Date.now(), bestCounter, opponents: opponents.map(({ setup, share }) => ({ share, setup: setupData(toResult(setup, rules)) })) });
    }
    const stored = recall(key);
    return {
      ...stored,
      opponents: stored.opponents.map(({ share, setup }, i) => {
        const name = `#${i + 1} ${describeStats(normalizeSetup({ ...setup, name: 'Opponent' }).totals)}`;
        return { share, name, setup: { ...normalizeSetup({ ...setup, name }), shuffleMoves: WITH_MOVES } };
      }),
    };
  }

  /** `buffs` ({ buff: level }) is for PvP: they raise single items before the best are chosen. */
  async function loadBuilds(rules, filters, job, buffs = null) {
    const worn = (item, forged) => (buffs ? { ...forged, ...PVP.pieceStats(item, forged, buffs) } : forged);
    const setTotals = (s) => s.pieces.reduce((sum, piece) => { const got = worn(piece, forgeItem(piece, rules.hellForgeLevel)); for (const stat of STATS) sum[stat] += got[stat]; return sum; }, { ...s.bonus });
    const skipped = new Set((filters?.excludeNames || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    const sets = dataset.sets.filter((s) => s.level <= rules.maxLevel
      && (!filters || (s.level >= filters.minLevel && filters.allowedRarities.has(s.rarity) && !skipped.has(s.name.toLowerCase()))));
    // Opponents always get the best +1; you choose between that, your own list, or an open slot
    const plusOne = filters?.plusOne ?? 'auto';
    const items = filters && plusOne !== 'none' ? plusOneItems.filter((it) => it.level <= rules.maxLevel).map((it) => plusOneStats(it, rules.hellForgeLevel)) : [];
    const skippedPieces = new Set(dataset.sets.filter((s) => skipped.has(s.name.toLowerCase())).flatMap((s) => s.pieces));
    const singles = plusOne !== 'auto' ? [] : dataset.items.filter((it) => it.level <= rules.maxLevel
      && (!filters || (filters.allowedRarities.has(it.rarity) && !skipped.has(it.name.toLowerCase()) && !skippedPieces.has(it))));
    const fullOnly = Boolean(filters?.requireFullNineSlots);
    const key = JSON.stringify([sets.map((s) => s.id), items, singles.map((it) => it.id), fullOnly, rules.hellForgeLevel, buffs]);
    if (!buildsCache.has(key)) {
      const pieces = [
        ...sets.map((s) => ({ mask: s.mask, totals: setTotals(s), ref: { set: s } })),
        ...items.map((item) => ({ mask: 1 << dataset.slots.indexOf(item.slot), totals: item, ref: { item } })),
      ];
      const builds = await enumerateBuilds(pieces, fullOnly, job, singles.map((it) => {
        const item = worn(it, plusOneStats({ id: `catalog_${it.id}` }, rules.hellForgeLevel));
        return { mask: 1 << dataset.slots.indexOf(it.slot), totals: item, ref: { item } };
      }));
      if (buildsCache.size >= 6) buildsCache.delete(buildsCache.keys().next().value);
      buildsCache.set(key, builds);
    }
    return buildsCache.get(key);
  }

  function toResult(build, rules) {
    const sets = build.refs.filter((ref) => ref.set).map((ref) => ref.set).sort((a, b) => a.id - b.id);
    const mask = sets.reduce((m, s) => m | s.mask, 0);
    const openSlots = dataset.slots.filter((_, i) => (mask & (1 << i)) === 0);
    const customItemsBySlot = Object.fromEntries(build.refs.filter((ref) => ref.item).map(({ item }) => [item.slot, { ...item }]));
    return {
      mask,
      slotsUsed: 9 - openSlots.length,
      openSlots,
      isBisPlusOne: openSlots.length === 1,
      customItemsBySlot,
      autoItemsBySlot: { ...customItemsBySlot },
      sets,
      moves: build.moves ?? null,
      totals: sumSetupStats(sets, rules.hellForgeLevel, customItemsBySlot),
      rulesSnapshot: { maxLevel: rules.maxLevel, hellForgeLevel: rules.hellForgeLevel },
    };
  }

  /** "Def+Dam": the stats that make up at least a fifth of the build, largest first. */
  function describeStats(totals) {
    return STATS.filter((s) => totals[s] * 5 >= STATS.reduce((sum, k) => sum + totals[k], 0))
      .sort((a, b) => totals[b] - totals[a]).map((s) => STAT_LABELS[s]).join('+') || 'Mixed';
  }

  function formatStats(totals) {
    return STATS.map((s) => `${STAT_LABELS[s]} ${formatNumber(totals[s])}`).join(' / ');
  }

  /** " + [+1 Ring: Name]" for filled open slots, " (empty: Rune)" for the rest. */
  function plusOneText(setup) {
    const filled = Object.values(setup.customItemsBySlot).map((it) => ` + [+1 ${it.slot}: ${it.name}]`).join('');
    const empty = setup.openSlots.filter((slot) => !setup.customItemsBySlot[slot]);
    return filled + (empty.length > 0 ? ` (empty: ${empty.join(', ')})` : '');
  }

  /** "HF5", or "HF5 (Ring 3, Rune 0)" when single items differ. */
  function forgeText({ rulesSnapshot, forgeBySlot }) {
    const levels = Object.entries(forgeBySlot);
    const main = levels.length > 0 ? Math.max(...levels.map(([, level]) => level)) : rulesSnapshot.hellForgeLevel;
    const others = levels.filter(([, level]) => level !== main).map(([slot, level]) => `${slot} ${level}`);
    return `HF${main}${others.length > 0 ? ` (${others.join(', ')})` : ''}`;
  }

  /** An item or set name in its rarity's colour. */
  const nameHtml = ({ name, rarity }) => `<strong class="${escapeHtml(rarityClass(rarity))}">${escapeHtml(name)}</strong>`;

  function formatMoves(moves) {
    return moves.map((id) => movesById.get(id).name).join(', ');
  }

  // Refresh a card after its +1 item or moves changed
  function recomputeResult(result) {
    const { hellForgeLevel } = result.rulesSnapshot;
    result.totals = sumSetupStats(result.sets, hellForgeLevel, result.customItemsBySlot);
    result.matchups = computeMatchups(result, currentMeta.opponents, getArena());
  }

  function computeMatchups(build, opponents, arena, trials = MATCHUP_TRIALS) {
    return opponents.map(({ setup, share, name }) => ({ setup, share, name, winPct: computeWinRate(build, setup, trials, arena) * 100 }));
  }

  function averageWinPct(result) {
    return result.matchups.reduce((sum, m) => sum + m.share * m.winPct, 0);
  }

  function renderMatchups(build) {
    const shown = build.matchups.slice(0, 12).sort((a, b) => b.winPct - a.winPct);
    const row = (label, cls, list) => list.length === 0 ? '' : `
      <div class="matchup-row">
        <span class="matchup-label ${cls}">${label} ${list.length}</span>
        ${list.map(({ setup, name, winPct }) => `<span class="matchup-chip" title="${escapeHtml(`${setup.sets.map((s) => s.name).join(' + ')} | ${formatStats(setup.totals)}`)}">${escapeHtml(name)} <strong>${winPct.toFixed(0)}%</strong></span>`).join('')}
      </div>`;
    return `
      <div class="matchups">
        <div class="muted">Win chance against the ${shown.length} most common strong opponents (numbered as in the Setup Optimizer tab):</div>
        ${row('Beats', 'text-ok', shown.filter((m) => m.winPct > 55))}
        ${row('Even with', 'muted', shown.filter((m) => m.winPct >= 45 && m.winPct <= 55))}
        ${row('Loses to', 'text-warn', shown.filter((m) => m.winPct < 45))}
      </div>`;
  }

  function renderMoveEditor(result, idx) {
    if (!result.moves) return '';
    return `
      <div class="move-order">
        <div class="muted">Move order (repeats after 10). Change any move to see the win chances update.</div>
        <div class="move-grid">
          ${result.moves.map((id, slot) => `
            <select class="move-select" data-result-index="${idx}" data-move-slot="${slot}" aria-label="Move ${slot + 1}">
              ${dataset.moves.map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === id ? 'selected' : ''}>${slot + 1}. ${escapeHtml(m.name)}</option>`).join('')}
            </select>`).join('')}
        </div>
      </div>`;
  }

  function renderMeta() {
    const { opponents, bestCounter } = currentMeta;
    document.getElementById('metaNote').textContent = WITH_MOVES
      ? 'Estimate: there are too many move orders to check them all, so results vary between runs. Opponents play their moves in a random order, because you can\'t know it in advance. Someone with a well-planned order will be tougher than these numbers suggest.'
      : `Calculated for these rules. If everyone picked from this list in these shares, the best answer found would win ${(bestCounter * 100).toFixed(0)}% of fights (50% means nobody can do better).`;
    document.getElementById('metaTableBody').innerHTML = opponents.map(({ setup, share, name }, i) => `
      <tr>
        <td><strong>${escapeHtml(name)}</strong></td>
        <td>${(share * 100).toFixed(0)}%</td>
        <td>${setup.sets.map((s) => `${nameHtml(s)} (${s.level})`).join(' + ')}${escapeHtml(plusOneText(setup))}
          ${setup.moves ? `<div class="muted">Moves: ${escapeHtml(formatMoves(setup.moves))}</div>` : ''}</td>
        ${STATS.map((s) => `<td>${formatNumber(setup.totals[s])}</td>`).join('')}
        <td><button class="btn btn-secondary btn-sm save-meta-btn" data-meta-index="${i}">Save</button></td>
      </tr>`).join('');
  }

  async function saveMetaOpponents(indexes) {
    if (!currentMeta) {
      showToast('Still calculating. Try again in a moment.');
      return;
    }
    const same = (a, b) => STATS.every((k) => a.totals[k] === b.totals[k]) && String(a.moves) === String(b.moves);
    const wanted = indexes.map((i) => currentMeta.opponents[i]).filter(({ setup }) => !savedSetups.some((s) => same(s, setup)))
      .map(({ setup, name }) => ({ ...setup, name: `Lvl ${setup.rulesSnapshot.maxLevel} ${name}` }));
    if (wanted.length > 0) await saveSetups(wanted);
    showToast(wanted.length > 0 ? `Saved ${wanted.length} setups.` : 'Already saved.');
  }

  /** What is stored of a setup: totals are always worked out again by normalizeSetup(). */
  const setupData = (s) => ({ sets: s.sets.map(({ name }) => ({ name })), customItemsBySlot: s.customItemsBySlot, forgeBySlot: s.forgeBySlot, moves: s.moves, rulesSnapshot: s.rulesSnapshot });

  /** Stores setups in the account; the server numbers them. */
  async function saveSetups(setups) {
    const rows = await api('POST', 'setups', { setups: setups.map((s) => ({
      name: s.name.trim().slice(0, 90), arena: ARENA,
      // The win chance shown when saving, to compare with the real results in Arena History
      data: { ...setupData(s), predicted: s.matchups ? averageWinPct(s) : s.predicted },
    })) });
    savedSetups.unshift(...rows.map(setupFromRow).filter(Boolean).reverse());
    tournamentFieldValues.clear();
    refreshSavedSetups();
  }

  function setupFromRow({ id, number, name, data, createdAt }) {
    return normalizeSetup({ ...data, id, number, name, savedAt: createdAt });
  }

  // --- Filters shared by every list: name, level, stat, slot, rarity ---
  function filterBar(prefix, { slot = false, rarity = false } = {}) {
    const options = (list) => list.map((value) => `<option>${escapeHtml(value)}</option>`).join('');
    return `
      <div class="filter-bar" id="${prefix}Filters">
        <input type="search" data-filter="name" placeholder="Name" aria-label="Name" />
        <input type="number" data-filter="min" min="1" placeholder="Min level" aria-label="Min level" />
        <input type="number" data-filter="max" min="1" placeholder="Max level" aria-label="Max level" />
        <select data-filter="stat" aria-label="Stat"><option value="">Any stat</option>${STATS.map((s) => `<option value="${s}">Has ${STAT_LABELS[s]}, highest first</option>`).join('')}</select>
        ${slot ? `<select data-filter="slot" aria-label="Slot"><option value="">Any slot</option>${options(dataset.slots)}</select>` : ''}
        ${rarity ? `<select data-filter="rarity" aria-label="Rarity"><option value="">Any rarity</option>${options([...new Set(dataset.items.map((it) => it.rarity))].sort())}</select>` : ''}
      </div>`;
  }

  /** Entries of { name, level, stats, slot?, rarity? } that pass a filter bar, sorted by its stat. */
  function applyFilters(prefix, entries) {
    const value = (name) => document.querySelector(`#${prefix}Filters [data-filter="${name}"]`)?.value.trim() ?? '';
    const [name, stat, slot, rarity] = [value('name').toLowerCase(), value('stat'), value('slot'), value('rarity')];
    const [min, max] = [Number(value('min')) || 0, Number(value('max')) || Infinity];
    const shown = entries.filter((e) => e.name.toLowerCase().includes(name) && e.level >= min && e.level <= max
      && (!stat || e.stats[stat] > 0) && (!slot || e.slot === slot) && (!rarity || e.rarity === rarity));
    return stat ? shown.sort((a, b) => b.stats[stat] - a.stats[stat]) : shown;
  }

  // --- Item picker: every catalog item and own +1 item allowed for one slot ---
  function openItemPicker(slot, maxLevel, hellForgeLevel, onPick) {
    const own = plusOneItems.filter((it) => !itemsById.has(it.id));
    const entries = [...own.map((it) => ({ ...it, rarity: 'My item' })), ...dataset.items.map((it) => ({ id: `catalog_${it.id}`, slot: it.slot, level: it.level }))]
      .filter((it) => it.slot === slot && it.level <= maxLevel)
      .map((it) => { const item = plusOneStats(it, hellForgeLevel); return { ...item, stats: item }; })
      .sort((a, b) => b.level - a.level);
    const render = () => {
      const shown = applyFilters('picker', entries);
      document.getElementById('pickerCount').textContent = `${formatNumber(shown.length)} items${shown.length > 100 ? ', first 100 shown' : ''}. Stats include perfect craft and Hell Forge ${hellForgeLevel}.`;
      document.getElementById('pickerBody').innerHTML = shown.slice(0, 100).map((it) => `
        <tr><td>${it.level}</td><td>${nameHtml(it)}</td><td>${escapeHtml(it.rarity)}</td>
          ${STATS.map((s) => `<td>${formatNumber(it[s])}</td>`).join('')}
          <td><button type="button" class="btn btn-primary btn-sm" data-pick="${escapeHtml(it.id)}">Choose</button></td></tr>`).join('');
    };
    document.getElementById('pickerTitle').textContent = `Choose a ${slot}, up to level ${maxLevel}`;
    document.getElementById('pickerFilterSlot').innerHTML = filterBar('picker', { rarity: true });
    document.getElementById('pickerFilters').addEventListener('input', render);
    pickItem = (id) => { const { stats, ...item } = entries.find((it) => it.id === id); onPick(item); };
    render();
    document.getElementById('itemPicker').showModal();
  }

  // --- Single-Elimination Tournament Bracket Engine (8-16 Players) ---
  function computePairwiseMatrix(setups, trialsPerPair, arena) {
    const n = setups.length;
    const matrix = Array.from({ length: n }, () => new Array(n).fill(0.5));

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const p = computeWinRate(setups[i], setups[j], trialsPerPair, arena);
        matrix[i][j] = p;
        matrix[j][i] = 1 - p;
      }
    }
    return matrix;
  }

  function simulateBracketOddsForCandidate(candidateIdx, totalPlayers, fieldMode, fixedOpponents, cumulativeProbs, pairwiseMatrix, numBrackets) {
    let wins = 0;
    let finals = 0;
    let semis = 0;
    const numOpponents = totalPlayers - 1;

    function sampleOpponentIndex() {
      const r = Math.random();
      for (let i = 0; i < cumulativeProbs.length; i++) {
        if (r <= cumulativeProbs[i]) return i;
      }
      return cumulativeProbs.length - 1;
    }

    for (let b = 0; b < numBrackets; b++) {
      const entrants = [{ setupIdx: candidateIdx, isPlayer: true }];
      if (fieldMode === 'counts') {
        for (let k = 0; k < fixedOpponents.length; k++) {
          entrants.push({ setupIdx: fixedOpponents[k], isPlayer: false });
        }
      } else {
        for (let k = 0; k < numOpponents; k++) {
          entrants.push({ setupIdx: sampleOpponentIndex(), isPlayer: false });
        }
      }

      shuffleInPlace(entrants);

      let alive = entrants;
      let playerAlive = true;

      let powerOfTwo = 1;
      while (powerOfTwo * 2 <= alive.length) {
        powerOfTwo *= 2;
      }

      if (alive.length > powerOfTwo) {
        const playInMatches = alive.length - powerOfTwo;
        const byeCount = alive.length - (playInMatches * 2);
        const nextRound = alive.slice(0, byeCount);

        for (let m = 0; m < playInMatches; m++) {
          const f1 = alive[byeCount + m * 2];
          const f2 = alive[byeCount + m * 2 + 1];
          const f1Wins = Math.random() < pairwiseMatrix[f1.setupIdx][f2.setupIdx];
          const winner = f1Wins ? f1 : f2;
          if ((f1.isPlayer && !f1Wins) || (f2.isPlayer && f1Wins)) {
            playerAlive = false;
          }
          nextRound.push(winner);
        }
        alive = nextRound;
      }

      while (alive.length > 1) {
        if (playerAlive && alive.length === 4) semis++;
        if (playerAlive && alive.length === 2) finals++;

        const nextRound = [];
        for (let i = 0; i < alive.length; i += 2) {
          const f1 = alive[i];
          const f2 = alive[i + 1];
          const f1Wins = Math.random() < pairwiseMatrix[f1.setupIdx][f2.setupIdx];
          const winner = f1Wins ? f1 : f2;
          if ((f1.isPlayer && !f1Wins) || (f2.isPlayer && f1Wins)) {
            playerAlive = false;
          }
          nextRound.push(winner);
        }
        alive = nextRound;
      }

      if (playerAlive) wins++;
    }

    return {
      winPct: (wins / numBrackets) * 100,
      finalsPct: (finals / numBrackets) * 100,
      semisPct: totalPlayers >= 4 ? (semis / numBrackets) * 100 : (wins / numBrackets) * 100,
    };
  }

  function probsToIntegerCounts(probs, totalOpponents) {
    const raw = probs.map((p) => p * totalOpponents);
    const counts = raw.map((v) => Math.floor(v));
    const rem = totalOpponents - counts.reduce((a, b) => a + b, 0);
    const remainders = raw.map((v, i) => ({ i, frac: v - counts[i] })).sort((a, b) => b.frac - a.frac);
    for (let k = 0; k < rem; k++) {
      counts[remainders[k].i]++;
    }
    return counts;
  }

  function formatLobbyCounts(counts, setups) {
    const parts = [];
    counts.forEach((c, idx) => {
      if (c > 0) {
        const shortName = setups[idx].name.replace(/^Lvl \d+\s+/, '').replace(/\s*\[BiS.*?\]/, '');
        parts.push(`${c}× ${shortName}`);
      }
    });
    return parts.join(', ');
  }

  function generateDiverseLobbies(numOpponents, numSetups, targetCount, nashCounts) {
    const lobbies = [];
    const seen = new Set();

    function addLobby(counts) {
      const key = counts.join(',');
      if (seen.has(key)) return false;
      seen.add(key);
      lobbies.push(counts);
      return true;
    }

    addLobby(nashCounts);
    for (let i = 0; i < numSetups; i++) {
      const c = new Array(numSetups).fill(0);
      c[i] = numOpponents;
      addLobby(c);
    }

    let attempts = 0;
    const maxAttempts = targetCount * 8;
    while (lobbies.length < targetCount && attempts < maxAttempts) {
      attempts++;
      const activeK = Math.min(numSetups, 2 + Math.floor(Math.random() * Math.max(1, numSetups - 1)));
      const indices = Array.from({ length: numSetups }, (_, i) => i);
      shuffleInPlace(indices);
      const chosen = indices.slice(0, activeK);

      const cuts = [0, numOpponents];
      for (let k = 0; k < activeK - 1; k++) {
        cuts.push(Math.floor(Math.random() * (numOpponents + 1)));
      }
      cuts.sort((a, b) => a - b);

      const counts = new Array(numSetups).fill(0);
      for (let k = 0; k < activeK; k++) {
        counts[chosen[k]] = cuts[k + 1] - cuts[k];
      }
      addLobby(counts);
    }

    return lobbies;
  }

  // --- UI Rendering: Optimizer & Inline Available-Slot +1 Customizer ---
  function readRulesFromForm() {
    const allowedRarities = new Set();
    document.querySelectorAll('#rarityFilterGroup input[type="checkbox"]:checked').forEach((cb) => {
      allowedRarities.add(cb.value);
    });

    return {
      maxLevel: clampNumber(document.getElementById('maxEquipLevelInput').value, 1, 10000, null),
      minLevel: clampNumber(document.getElementById('minEquipLevelInput').value, 1, 10000, 1),
      style: WITH_MOVES ? 'any' : document.getElementById('styleSelect').value,
      focus: Array.from(document.querySelectorAll('#focusStatsGroup input:checked'), (cb) => cb.value),
      blockedMoves: new Set(Array.from(document.querySelectorAll('#ownedMovesGroup input:not(:checked)'), (cb) => cb.value)),
      hellForgeLevel: clampNumber(document.getElementById('hellForgeSelect').value, 0, 5, 5),
      allowedRarities,
      requireFullNineSlots: document.getElementById('requireFullNineSlots').checked,
      excludeNames: document.getElementById('excludeSetsInput').value || '',
      plusOne: document.getElementById('plusOneSelect').value,
    };
  }

  function renderOptimizerCards() {
    const results = latestOptimizerResults;
    const container = document.getElementById('optimizerResultsContainer');
    if (results.length === 0) {
      container.innerHTML = '<div class="card"><p class="muted">No build matches all of these. Tick different stats, or loosen the style and filters.</p></div>';
      return;
    }

    container.innerHTML = results.map((res, idx) => {
      const filledCount = res.slotsUsed + Object.keys(res.customItemsBySlot || {}).length;
      const openBadgeHtml = res.openSlots.length === 1
        ? `<span class="bis-badge">BiS +1 (Available Slot: ${escapeHtml(res.openSlots[0])})</span>`
        : (res.openSlots.length > 1
            ? `<span class="bis-badge">Open Slots: ${escapeHtml(res.openSlots.join(', '))}</span>`
            : '<span class="muted" style="margin-left:8px;">9/9 Full</span>');

      const setRowsHtml = res.sets.map((s) => {
        const eff = calculateEffectiveSetStats(s, res.rulesSnapshot.hellForgeLevel);
        return `
          <tr>
            <td>${s.level}</td>
            <td>${nameHtml(s)}</td>
            <td>${escapeHtml(s.rarity)}</td>
            <td>${escapeHtml(s.slots.join(', '))}</td>
            <td>${formatNumber(eff.att)}</td>
            <td>${formatNumber(eff.def)}</td>
            <td>${formatNumber(eff.arm)}</td>
            <td>${formatNumber(eff.dam)}</td>
            <td>${formatNumber(eff.hp)}</td>
          </tr>
        `;
      }).join('');

      const plusOneRowsHtml = res.openSlots.map((slotName) => {
        const item = res.customItemsBySlot?.[slotName];
        if (!item) return '';
        return `
          <tr class="plus-one-row">
            <td>${item.level || '+1'}</td>
            <td>${nameHtml({ name: item.name || `Custom +1 ${slotName}`, rarity: item.rarity })}</td>
            <td>+1 Item</td>
            <td>${escapeHtml(slotName)}</td>
            <td>${formatNumber(item.att)}</td>
            <td>${formatNumber(item.def)}</td>
            <td>${formatNumber(item.arm)}</td>
            <td>${formatNumber(item.dam)}</td>
            <td>${formatNumber(item.hp)}</td>
          </tr>
        `;
      }).join('');

      // Inline customization block showing ONLY the available open slot(s)
      let inlineCustomizerHtml = '';
      if (res.openSlots.length > 0) {
        const slotRows = res.openSlots.map((slotName) => {
          const activeItem = res.customItemsBySlot?.[slotName] || null;
          const autoItem = res.autoItemsBySlot?.[slotName];
          return `
            <div class="inline-slot-row" data-result-index="${idx}" data-slot-name="${escapeHtml(slotName)}">
              <span class="slot-pill">Slot: ${escapeHtml(slotName)}</span>
              <strong class="inline-item-name">${activeItem ? escapeHtml(activeItem.name) : 'Empty'}${autoItem && activeItem?.id === autoItem.id ? ' <span class="muted">(best in slot)</span>' : ''}</strong>
              <button class="btn btn-primary btn-sm" data-plus-one="pick">Choose item…</button>
              ${autoItem && activeItem?.id !== autoItem.id ? '<button class="btn btn-secondary btn-sm" data-plus-one="auto">Best in slot</button>' : ''}
              ${activeItem ? '<button class="btn btn-secondary btn-sm" data-plus-one="empty">Leave empty</button>' : ''}
              <input type="number" class="inline-stat-input" data-stat="att" placeholder="Att" title="Attack" value="${activeItem ? activeItem.att : 0}" />
              <input type="number" class="inline-stat-input" data-stat="def" placeholder="Def" title="Defense" value="${activeItem ? activeItem.def : 0}" />
              <input type="number" class="inline-stat-input" data-stat="arm" placeholder="Arm" title="Armor" value="${activeItem ? activeItem.arm : 0}" />
              <input type="number" class="inline-stat-input" data-stat="dam" placeholder="Dam" title="Damage" value="${activeItem ? activeItem.dam : 0}" />
              <input type="number" class="inline-stat-input" data-stat="hp"  placeholder="HP"  title="HP"      value="${activeItem ? activeItem.hp  : 0}" />
              <button class="btn btn-secondary btn-sm apply-inline-plusone-btn" data-result-index="${idx}" data-slot-name="${escapeHtml(slotName)}">Apply</button>
            </div>
          `;
        }).join('');

        inlineCustomizerHtml = `
          <div class="inline-plus-one-panel">
            <div class="inline-plus-one-header">
              <span class="inline-plus-one-title">+1 item: ${escapeHtml(res.openSlots.join(', '))}</span>
              <span class="muted" style="font-size:0.76rem;">Choose any item up to level ${res.rulesSnapshot.maxLevel}, or type its final stats and press Apply</span>
            </div>
            ${slotRows}
          </div>
        `;
      }

      return `
        <article class="setup-card">
          <div class="setup-card-top">
            <div>
              <span class="rank-badge">#${idx + 1}</span>
              <strong>Wins ${averageWinPct(res).toFixed(0)}% overall</strong>
              ${openBadgeHtml}
              <span class="muted" style="margin-left:6px;">(${filledCount}/9 equipped)</span>
            </div>
            <div class="button-group">
              <button class="btn btn-secondary btn-sm save-result-btn" data-result-index="${idx}">Save Setup</button>
            </div>
          </div>

          <div class="stats-bar">
            <div class="stat-box att"><span class="label">Attack (+1)</span><span class="val">${formatNumber(res.totals.att)}</span></div>
            <div class="stat-box def"><span class="label">Defense (+1)</span><span class="val">${formatNumber(res.totals.def)}</span></div>
            <div class="stat-box arm"><span class="label">Armor (+1)</span><span class="val">${formatNumber(res.totals.arm)}</span></div>
            <div class="stat-box dam"><span class="label">Damage (+1)</span><span class="val">${formatNumber(res.totals.dam)}</span></div>
            <div class="stat-box hp"><span class="label">HP (+10)</span><span class="val">${formatNumber(res.totals.hp)}</span></div>
            <div class="stat-box"><span class="label">Total</span><span class="val">${formatNumber(res.totals.total)}</span></div>
          </div>

          ${renderMatchups(res)}
          ${renderMoveEditor(res, idx)}

          ${inlineCustomizerHtml}

          <div class="table-wrapper">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Lvl</th><th>Set / +1 Item</th><th>Rarity</th><th>Slots</th>
                  <th>Att</th><th>Def</th><th>Arm</th><th>Dam</th><th>HP</th>
                </tr>
              </thead>
              <tbody>${setRowsHtml}${plusOneRowsHtml}</tbody>
            </table>
          </div>
        </article>
      `;
    }).join('');
  }

  // --- Build My Own ---
  const equip = (slot, item) => equipped.set(slot, { item, forge: MAX_FORGE });

  /** Every set whose slots are all free, with sortable stats. */
  function openSetPicker() {
    const form = document.getElementById('setPickerFilters');
    const total = (s) => STATS.reduce((sum, stat) => sum + s.stats[stat], 0);
    const sets = dataset.sets.filter((s) => !s.slots.some((slot) => equipped.has(slot))).map((s) => ({ ...s, stats: calculateEffectiveSetStats(s, MAX_FORGE) }));
    const current = builtSetup(readRulesFromForm())?.totals ?? { att: 0, def: 0, arm: 0, dam: 0, hp: 0 };
    const withSet = (s) => Object.fromEntries(STATS.map((stat) => [stat, current[stat] + s.stats[stat]]));
    const mine = document.getElementById('setPickerMine');
    mine.checked = equipped.size > 0;
    mine.closest('label').hidden = equipped.size === 0;
    const rules = readRulesFromForm();
    const opponents = opponentsFor(rules);
    const winPcts = new Map();
    let run = 0;
    /** Fills in the win chances of the listed sets, a little at a time so the page stays usable. */
    async function work(rows) {
      const mineRun = ++run;
      const status = document.getElementById('setPickerWins');
      if (!opponents) { status.textContent = rules.maxLevel === null ? 'Enter your max equip level in the Setup Optimizer tab to see win chances.' : 'The strongest opponents are still being calculated. Open this list again for win chances.'; return; }
      const todo = rows.filter((s) => s.level <= rules.maxLevel && !winPcts.has(s.id));
      let paused = Date.now();
      for (const [i, s] of todo.entries()) {
        winPcts.set(s.id, averageWinPct({ matchups: computeMatchups({ totals: withSet(s), moves: builderMoves }, opponents, getArena(), 60) }));
        if (Date.now() - paused < 40) continue;
        status.textContent = `Working out win chances: ${Math.round(((i + 1) / todo.length) * 100)}%`;
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        if (mineRun !== run || !document.getElementById('setPicker').open) return;
        paused = Date.now();
      }
      status.textContent = 'Win chance is with the set added to your build. Empty slots count as nothing, so it stays low until the build is full.';
      if (todo.length > 0) render();
    }
    const add = (set) => {
      for (const piece of set.pieces) equip(piece.slot, plusOneStats({ id: `catalog_${piece.id}` }, 0));
      document.getElementById('setPicker').close();
      renderBuilder();
    };
    const columns = [
      { key: 'level', label: 'Level', value: (s) => s.level },
      { key: 'name', label: 'Set', text: true, value: (s) => s.name, cell: (s) => el('strong', { className: rarityClass(s.rarity) }, s.name) },
      { key: 'slots', label: 'Pieces', value: (s) => s.items, cell: (s) => s.slots.join(', ') },
      { key: 'win', label: 'Win chance', value: (s) => winPcts.get(s.id) ?? null, cell: (s) => (winPcts.has(s.id) ? `${winPcts.get(s.id).toFixed(0)}%` : '–') },
      ...STATS.map((stat) => ({ key: stat, label: STAT_LABELS[stat], value: (s) => (mine.checked ? withSet(s) : s.stats)[stat] })),
      { key: 'total', label: 'Total', value: total },
      { key: 'each', label: 'Total per piece', value: (s) => Math.round(total(s) / s.items) },
      { key: 'add', label: '', value: () => null, cell: (s) => el('button', { type: 'button', className: 'btn btn-primary btn-sm', 'aria-label': `Add ${s.name}`, onclick: () => add(s) }, 'Add') },
    ];
    const state = { sort: 'level', descending: true };
    const render = () => {
      const { name, min, max, slot } = Object.fromEntries(new FormData(form));
      const rows = sets.filter((s) => s.name.toLowerCase().includes(name.trim().toLowerCase()) && between(s.level, min, max) && (!slot || s.slots.includes(slot)));
      document.getElementById('setPickerCount').textContent = `${formatNumber(rows.length)} sets${equipped.size > 0 ? ' that fit your free slots. Remove an item to free its slot' : ''}.`;
      table(document.getElementById('setPickerTable'), { columns, rows, state, onSort: render });
      return rows;
    };
    form.elements.slot.replaceChildren(el('option', { value: '' }, 'Any slot'), ...dataset.slots.filter((slot) => !equipped.has(slot)).map((slot) => el('option', {}, slot)));
    form.elements.max.value = readRulesFromForm().maxLevel ?? '';
    form.oninput = () => work(render());
    document.getElementById('setPicker').showModal();
    work(render());
  }

  /** The equipped items as a setup, with its win chances once the opponents for these rules are known; null when empty. */
  function builtSetup({ maxLevel, hellForgeLevel }) {
    const worn = [...equipped.values()].map(({ item }) => item);
    const sets = completeSets(dataset.sets, new Set(worn.filter((it) => itemsById.has(it.id)).map((it) => itemsById.get(it.id).id)));
    const inSet = new Set(sets.flatMap((s) => s.slots));
    const setup = normalizeSetup({ name: 'My build', sets, moves: builderMoves, rulesSnapshot: { maxLevel, hellForgeLevel },
      forgeBySlot: Object.fromEntries([...equipped].filter(([, { item }]) => itemsById.has(item.id)).map(([slot, { forge }]) => [slot, forge])),
      customItemsBySlot: Object.fromEntries([...equipped].filter(([slot]) => !inSet.has(slot)).map(([slot, { item }]) => [slot, item])) });
    const opponents = opponentsFor({ maxLevel, hellForgeLevel });
    return setup && opponents && worn.every((it) => it.level <= maxLevel) ? { ...setup, matchups: computeMatchups(setup, opponents, getArena()) } : setup;
  }

  /** The strongest opponents, or null while they are not worked out for these rules. */
  function opponentsFor({ maxLevel, hellForgeLevel }) {
    const known = currentMeta?.opponents[0].setup.rulesSnapshot;
    return known?.maxLevel === maxLevel && known.hellForgeLevel === hellForgeLevel ? currentMeta.opponents : null;
  }

  /** Puts a setup in Build My Own. Saving it there makes a new setup, so the history of the old one stays true. */
  function openInBuilder(setup) {
    equipped.clear();
    const forge = (slot) => setup.forgeBySlot?.[slot] ?? setup.rulesSnapshot.hellForgeLevel;
    const wear = (slot, item) => equipped.set(slot, { item: plusOneStats(item, 0), forge: forge(slot) });
    for (const piece of setup.sets.flatMap((s) => s.pieces)) wear(piece.slot, { id: `catalog_${piece.id}` });
    for (const [slot, item] of Object.entries(setup.customItemsBySlot)) wear(slot, item);
    if (setup.moves) builderMoves = setup.moves.slice();
    const level = document.getElementById('maxEquipLevelInput');
    if (!level.value) { level.value = setup.rulesSnapshot.maxLevel; level.dispatchEvent(new Event('input', { bubbles: true })); }
    renderBuilder();
    document.querySelector('[data-tab="builderTab"]').click();
    window.scrollTo(0, 0);
  }

  function renderBuilder() {
    const rules = readRulesFromForm();
    const setup = builtSetup(rules);
    const tooHigh = [...equipped.values()].map(({ item }) => item).filter((it) => it.level > (rules.maxLevel ?? Infinity));
    const status = !setup ? 'Nothing equipped yet.'
      : rules.maxLevel === null ? 'Enter your max equip level in the Setup Optimizer tab to see win chances.'
        : tooHigh.length > 0 ? `Above your max level ${rules.maxLevel}: ${tooHigh.map((it) => `${it.name} (${it.level})`).join(', ')}.`
          : setup.matchups ? `Wins ${averageWinPct(setup).toFixed(0)}% overall against the strongest level ${rules.maxLevel} opponents` : 'Calculating the strongest opponents…';
    const worn = new Map([...equipped].map(([slot, { item, forge }]) => [slot, plusOneStats(item, forge)]));
    const sumRow = (label, value, last = '') => `<tr><th colspan="5" scope="row">${label}</th>${STATS.map((s) => `<td class="stat-${s}">${formatNumber(value(s))}</td>`).join('')}<td>${last}</td></tr>`;
    const other = savedSetups.find((s) => s.id === compareId);
    document.getElementById('builderView').innerHTML = `
      <div class="setup-card-top">
        <strong role="status">${escapeHtml(status)}</strong>
        ${setup?.matchups ? '<button class="btn btn-primary btn-sm" data-builder-save>Save Setup</button>' : ''}
      </div>
      ${setup?.matchups ? renderMatchups(setup) : ''}
      ${renderMoveEditor({ moves: builderMoves }, 0)}
      <div class="table-wrapper"><table class="data-table">
        <thead><tr><th>Slot</th><th aria-label="Icon"></th><th>Lvl</th><th>Item</th><th>Hell Forge
          ${worn.size > 0 ? `<select data-builder-forge-all aria-label="Hell Forge of all items"><option value="">All…</option>${Array.from({ length: MAX_FORGE + 1 }, (_, level) => `<option>${level}</option>`).join('')}</select>` : ''}</th>${STATS.map((s) => `<th class="stat-${s}">${STAT_LABELS[s]}</th>`).join('')}<th></th></tr></thead>
        <tbody>${dataset.slots.map((slot) => {
          const item = worn.get(slot);
          const forge = equipped.get(slot)?.forge;
          return `<tr><td><span class="slot-pill">${slot}</span></td>
            <td><span class="item-icon">${itemsById.has(item?.id) ? `<img src="https://cdn2.fallensword.com/items/${itemsById.get(item.id).id}.gif" alt="" referrerpolicy="no-referrer" />` : ''}</span></td>
            <td>${item?.level ?? ''}</td><td>${item ? nameHtml(item) : '<span class="muted">Empty</span>'}</td>
            <td>${!item ? '' : !itemsById.has(item.id) ? '<span class="muted">Included</span>' : `<select data-builder-forge="${slot}" aria-label="Hell Forge of ${slot}">${Array.from({ length: MAX_FORGE + 1 }, (_, level) => `<option ${level === forge ? 'selected' : ''}>${level}</option>`).join('')}</select>`}</td>
            ${STATS.map((s) => `<td>${item ? formatNumber(item[s]) : ''}</td>`).join('')}
            <td><button class="btn btn-secondary btn-sm" data-builder-pick="${slot}" aria-label="Choose ${slot}">Choose…</button>
              ${item ? `<button class="btn btn-secondary btn-sm" data-builder-remove="${slot}" aria-label="Remove ${slot}">Remove</button>` : ''}</td></tr>`;
        }).join('')}</tbody>
        ${setup ? `<tfoot>${setup.sets.map((set) => sumRow(`Set bonus: ${nameHtml(set)}`, (s) => set.bonus[s], `<button class="btn btn-secondary btn-sm" data-builder-remove-set="${set.id}" aria-label="Remove ${escapeHtml(set.name)}">Remove set</button>`)).join('')}${sumRow('Total', (s) => setup.totals[s])}${other ? compareRows(setup, other) : ''}</tfoot>` : ''}
      </table></div>
      ${setup ? compareControl(setup, other) : ''}`;
  }

  function compareRows(setup, other) {
    const row = (label, cell) => `<tr><th colspan="5" scope="row">${label}</th>${STATS.map(cell).join('')}<td></td></tr>`;
    return row(`#${other.number} ${escapeHtml(other.name)}`, (s) => `<td>${formatNumber(other.totals[s])}</td>`)
      + row('Your build has', (s) => {
        const more = setup.totals[s] - other.totals[s];
        return `<td class="${more > 0 ? 'text-ok' : more < 0 ? 'text-warn' : 'muted'}">${more > 0 ? '+' : ''}${formatNumber(more)}</td>`;
      });
  }

  function compareControl(setup, other) {
    const versus = other && computeWinRate(setup, other, 2000, getArena()) * 100;
    const theirs = other && setup.matchups && averageWinPct({ matchups: computeMatchups(other, currentMeta.opponents, getArena()) });
    return `
      <div class="compare">
        <label>Compare with <select data-builder-compare><option value="">a saved setup…</option>${savedSetups.map((s) => `<option value="${escapeHtml(s.id)}" ${s === other ? 'selected' : ''}>#${s.number} ${escapeHtml(s.name)}</option>`).join('')}</select></label>
        ${other ? `<p>Your build wins <strong>${versus.toFixed(0)}%</strong> of fights against #${other.number}.${setup.matchups ? ` Against the strongest opponents, yours wins <strong>${averageWinPct(setup).toFixed(0)}%</strong> and #${other.number} wins <strong>${theirs.toFixed(0)}%</strong>.` : ''}</p>` : ''}
      </div>`;
  }

  // --- Beat a Player: PvP outside the arena, with buffs and enhancements (pvp.js) ---
  const PVP_KEY = 'gogon_pvp_v1';
  const pvpForm = document.getElementById('pvpForm');
  const pvpSides = { o: ['fight', 'optional'], m: ['gear', 'fight', 'optional'] }; // opponent: the stats you type already hold the gear buffs
  const pvpGroup = (side, group) => PVP.BUFFS[group].filter((name) => !(side === 'o' ? PVP.ATTACK_ONLY : PVP.DEFEND_ONLY).includes(name));
  const pvpBuffs = (side) => pvpSides[side].flatMap((group) => pvpGroup(side, group));
  const pvpNumber = (name, max) => clampNumber(pvpForm.elements[name].value, 0, max, 0);
  let latestPvpRun = 0;
  let pvpResults = [];

  function buildPvpForm() {
    const number = (name, label, value = '') => `<label class="field"><span>${escapeHtml(label)}</span><input type="number" name="${escapeHtml(name)}" min="0" value="${value}" /></label>`;
    const groups = { gear: 'Buffs on your stats', fight: 'Buffs in the fight', optional: 'Buffs with a downside or a condition (off unless you use them)' };
    for (const side of ['o', 'm']) {
      document.getElementById(`pvpStats_${side}`).innerHTML = STATS.map((s) => number(`${side}_${s}`, { att: 'Attack', def: 'Defense', arm: 'Armor', dam: 'Damage', hp: 'HP' }[s])).join('');
      pvpForm.elements[`${side}_preset`].innerHTML = Object.entries(PVP.PRESETS).map(([key, label]) => `<option value="${key}">${label}</option>`).join('');
      document.getElementById(`pvpBuffs_${side}`).innerHTML = pvpSides[side].map((group) => `<h4>${groups[group]}</h4><div class="stat-grid">${pvpGroup(side, group).map((name) => number(`${side}:${name}`, name)).join('')}</div>`).join('');
    }
    document.getElementById('pvpEnh').innerHTML = PVP.ENHANCEMENTS.map((name, i) => number(`e_${i}`, `${name} %`)).join('');
    const saved = settings.load(PVP_KEY);
    for (const side of ['o', 'm']) { pvpForm.elements[`${side}_preset`].value = saved[`${side}_preset`] ?? 'regular'; fillPreset(side); }
    for (const [name, value] of Object.entries(saved)) if (pvpForm.elements[name]) pvpForm.elements[name].value = value;
  }

  function fillPreset(side) {
    for (const name of pvpBuffs(side)) pvpForm.elements[`${side}:${name}`].value = PVP.presetLevel(pvpForm.elements[`${side}_preset`].value, name, dataset.potions);
  }

  const pvpLevels = (side) => Object.fromEntries(pvpBuffs(side).map((name) => [name, pvpNumber(`${side}:${name}`, 5000)]));
  const pvpStats = (side) => Object.fromEntries(STATS.map((s) => [s, pvpNumber(`${side}_${s}`, 1e7)]));
  const setPieces = new Set(dataset.sets.flatMap((s) => s.pieces));

  /** Every worthwhile build as a PvP fighter. `levels` are the wearer's buffs, `naked` their stats without gear. */
  async function pvpCandidates(levels, naked, rules, job) {
    job.progress('Combining sets into builds');
    // shortcut: builds are thinned out on the five stats alone, so one that is only good for its enhancements can be missed
    const builds = await loadBuilds(rules, null, job, levels);
    return builds.map((build) => pvpFighter(build, levels, naked));
  }

  function pvpFighter(build, levels, naked) {
    const sets = build.refs.filter((ref) => ref.set).map((ref) => ref.set);
    const items = [...sets.flatMap((s) => s.pieces), ...build.refs.filter((ref) => ref.item).map(({ item }) => itemsById.get(item.id) ?? item)];
    const itemLevels = items.map((it) => it.level);
    const bonusOf = (list) => Object.fromEntries(STATS.map((s) => [s, list.reduce((sum, set) => sum + set.bonus[s], 0)]));
    const count = (rarity) => items.filter((it) => it.rarity === rarity).length;
    const profile = PVP.profileStats({ totals: build.totals, bonus: bonusOf(sets), eliteBonus: bonusOf(sets.filter((s) => s.rarity === 'Super Elite')), sets: sets.length,
      allSet: items.every((it) => setPieces.has(it)), complete: build.refs.every((ref) => ref.set), epic: count('Epic'), common: count('Common'), close: Math.max(...itemLevels) - Math.min(...itemLevels) <= 25 }, naked, levels);
    const enh = PVP.ENHANCEMENTS.map((_, i) => [...items, ...sets].reduce((sum, it) => sum + (it.enh?.[i] ?? 0), 0));
    return { build, profile, enh, fighter: PVP.createFighter(profile, enh, levels), total: STATS.reduce((sum, s) => sum + profile[s], 0) };
  }

  /** What is worn in Build My Own as a PvP fighter, or null. */
  function builderFighter(rules, levels, naked) {
    const setup = builtSetup(rules);
    if (!setup) return null;
    const totals = Object.fromEntries(STATS.map((s) => [s, setup.sets.reduce((sum, set) => sum + set.bonus[s], 0)]));
    for (const { item, forge } of equipped.values()) {
      const known = itemsById.get(item.id);
      const got = known ? PVP.pieceStats(known, forgeItem(known, forge), levels) : item;
      for (const s of STATS) totals[s] += got[s];
    }
    return pvpFighter({ totals, refs: [...setup.sets.map((set) => ({ set })), ...Object.values(setup.customItemsBySlot).map((item) => ({ item }))] }, levels, naked);
  }

  async function runPvp(hardest) {
    const run = ++latestPvpRun;
    const status = document.getElementById('pvpStatus');
    const output = document.getElementById('pvpOutput');
    let paused = Date.now();
    const job = {
      check() { if (run !== latestPvpRun) throw CANCELLED; },
      progress(message) { status.textContent = `${message}…`; },
      async breathe() {
        if (Date.now() - paused < 40) return;
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        job.check();
        paused = Date.now();
      },
    };
    output.replaceChildren();
    settings.save(PVP_KEY, Object.fromEntries(new FormData(pvpForm)));
    try {
      const rules = readRulesFromForm();
      if (rules.maxLevel === null) { status.textContent = 'Enter your max equip level in the Setup Optimizer tab first.'; return; }
      const [mine, naked] = [pvpLevels('m'), pvpStats('m')];
      if (!hardest && STATS.every((s) => pvpStats('o')[s] === 0)) { status.textContent = 'Type the opponent\'s stats first. If they are hidden, use "Find the hardest set to beat" for the worst case.'; return; }
      const attackers = await pvpCandidates(mine, naked, rules, job);
      if (attackers.length === 0) throw new Error('no sets exist at this level');
      let opponent = null;
      if (hardest) {
        // The opponent wears gear too, so they get the gear buffs of the preset, and your own stats without gear
        const preset = pvpForm.elements.o_preset.value;
        const theirs = { ...Object.fromEntries(PVP.BUFFS.gear.map((name) => [name, PVP.presetLevel(preset, name, dataset.potions)])), ...pvpLevels('o') };
        const { defender } = await PVP.hardestToBeat(attackers, await pvpCandidates(theirs, naked, rules, job), job);
        opponent = defender;
      }
      const target = opponent?.fighter ?? PVP.createFighter(pvpStats('o'), PVP.ENHANCEMENTS.map((_, i) => pvpNumber(`e_${i}`, 1000)), pvpLevels('o'));
      job.progress('Finding the best sets against it');
      const found = await PVP.best(attackers, ({ fighter }, trials) => { const { win, none } = PVP.odds(fighter, target, trials); return win + none / 1000; }, job);
      const result = (candidate) => ({ ...candidate, ...PVP.odds(candidate.fighter, target, 4000) });
      const own = builderFighter(rules, mine, naked);
      renderPvp({ opponent, results: found.map(result).sort((a, b) => b.win - a.win), own: own && result(own), rules, deflected: PVP.deflected(found[0].fighter, target) });
      status.textContent = '';
    } catch (error) {
      if (error === CANCELLED) return;
      console.error(error);
      status.textContent = `Calculation failed: ${error.message}`;
    }
  }

  function renderPvp({ opponent, results, own, rules, deflected }) {
    const pct = (value) => `${(value * 100).toFixed(0)}%`;
    const setup = ({ build }) => toResult(build, rules);
    pvpResults = [...results, ...(opponent ? [opponent] : [])].map(setup);
    const names = ({ build }) => build.refs.map((ref) => nameHtml(ref.set ?? itemsById.get(ref.item.id) ?? ref.item)).join(' + ');
    const row = (candidate, i, label) => `<tr><td>${label}</td><td>${names(candidate)}</td>${candidate.win === undefined ? '<td></td><td></td>' : `<td><strong>${pct(candidate.win)}</strong></td><td>${pct(candidate.none)}</td>`}
      ${STATS.map((s) => `<td class="stat-${s}">${formatNumber(candidate.profile[s])}</td>`).join('')}
      <td>${i === null ? '' : `<button type="button" class="btn btn-secondary btn-sm" data-pvp-open="${i}">Open in builder</button>`}</td></tr>`;
    const best = results[0];
    const verdict = opponent ? `The hardest set found: even the best answer wins only ${pct(best.win)} of attacks.`
      : best.win >= 0.55 ? `You can beat this player: the best set wins ${pct(best.win)} of attacks.` : best.win > 0 ? `This is a hard fight: the best set wins ${pct(best.win)} of attacks.` : 'No set at your level beats this player with these buffs.';
    document.getElementById('pvpOutput').innerHTML = `
      <h3>${verdict}</h3>
      <div class="table-wrapper"><table class="data-table">
        <thead><tr><th></th><th>Sets and items</th><th>You win</th><th>Unresolved</th>${STATS.map((s) => `<th class="stat-${s}">${STAT_LABELS[s]}</th>`).join('')}<th></th></tr></thead>
        <tbody>${opponent ? row(opponent, results.length, 'Opponent') : ''}${results.map((r, i) => row(r, i, `#${i + 1}`)).join('')}${own ? row(own, null, 'Build My Own') : ''}</tbody>
      </table></div>
      <p class="muted">Stats are as your profile would show them with these buffs. "Unresolved" means nobody won after 50 rounds, or their Deflect stopped the attack. Both count as a failed attack.${deflected > 0 ? ` Their Deflect alone stops ${pct(deflected)} of attacks, whatever you wear.` : ''}</p>`;
  }

  // --- UI Rendering: My +1 Item List ---
  function renderPlusOneItemsTable() {
    document.getElementById('itemsCountPill').textContent = String(plusOneItems.length);
    const tbody = document.getElementById('plusOneItemsTableBody');
    if (plusOneItems.length === 0) {
      tbody.innerHTML = '<tr><td colspan="10" class="muted">No +1 items saved yet. Add your single non-set items above.</td></tr>';
      return;
    }

    const { hellForgeLevel } = readRulesFromForm();
    const shown = applyFilters('myItems', plusOneItems.map((raw, idx) => { const item = plusOneStats(raw, hellForgeLevel); return { ...item, idx, stats: item }; }));
    tbody.innerHTML = shown.map(({ idx, ...item }) => {
      const total = item.att + item.def + item.arm + item.dam + item.hp;
      return `
        <tr>
          <td><span class="slot-pill">${escapeHtml(item.slot)}</span></td>
          <td>${item.level}</td>
          <td>${nameHtml(item)}</td>
          <td>${formatNumber(item.att)}</td>
          <td>${formatNumber(item.def)}</td>
          <td>${formatNumber(item.arm)}</td>
          <td>${formatNumber(item.dam)}</td>
          <td>${formatNumber(item.hp)}</td>
          <td><strong>${formatNumber(total)}</strong></td>
          <td><button class="btn btn-danger btn-sm delete-item-btn" data-item-index="${idx}">Delete</button></td>
        </tr>
      `;
    }).join('');
  }

  // --- UI Rendering: Saved Setups & Simulators ---
  function refreshSavedSetups() {
    window.ArenaTracker.setSetups(savedSetups);
    updateSavedSetupsUI();
    renderTournamentFieldTable();
  }

  function updateSavedSetupsUI() {
    document.getElementById('savedCountPill').textContent = String(savedSetups.length);
    const container = document.getElementById('savedSetupsContainer');

    if (savedSetups.length === 0) {
      container.innerHTML = '<p class="muted">No saved setups yet. Save a build from the Setup Optimizer tab, or press "Add strongest opponents".</p>';
    } else {
      container.innerHTML = applyFilters('saved', savedSetups.map((item, idx) => ({ ...item, idx, level: item.rulesSnapshot.maxLevel, stats: item.totals }))).map(({ idx, ...item }) => {
        const customItems = Object.entries(item.customItemsBySlot || {});
        const customText = customItems.length > 0
          ? ` + [+1 ${customItems.map(([slot, it]) => `${slot}: ${it.name}`).join(', ')}]`
          : '';
        const bisTag = item.isBisPlusOne && customItems.length === 0
          ? ` | BiS +1 (${escapeHtml(item.openSlots[0])})`
          : '';
        return `
          <article class="setup-card">
            <div class="setup-card-top">
              <div>
                <strong>#${item.number} ${escapeHtml(item.name)}</strong>
                <div class="muted">Max Lvl ${item.rulesSnapshot?.maxLevel ?? '?'} | ${forgeText(item)} | ${item.slotsUsed + customItems.length}/9 slots${bisTag}</div>
              </div>
              <div class="button-group">
                <button class="btn btn-secondary btn-sm" data-saved-open="${idx}">Open in builder</button>
                <button class="btn btn-danger btn-sm delete-saved-btn" data-saved-index="${idx}">Delete</button>
              </div>
            </div>
            <div class="stats-bar">
              <div class="stat-box att"><span class="label">Att</span><span class="val">${formatNumber(item.totals.att)}</span></div>
              <div class="stat-box def"><span class="label">Def</span><span class="val">${formatNumber(item.totals.def)}</span></div>
              <div class="stat-box arm"><span class="label">Arm</span><span class="val">${formatNumber(item.totals.arm)}</span></div>
              <div class="stat-box dam"><span class="label">Dam</span><span class="val">${formatNumber(item.totals.dam)}</span></div>
              <div class="stat-box hp"><span class="label">HP</span><span class="val">${formatNumber(item.totals.hp)}</span></div>
              <div class="stat-box"><span class="label">Total</span><span class="val">${formatNumber(item.totals.total)}</span></div>
            </div>
            <div class="muted">${item.sets.map((s) => `${nameHtml(s)} (Lvl ${s.level})`).join(' + ')}${escapeHtml(customText)}</div>
            ${item.moves ? `<div class="muted">Moves: ${escapeHtml(formatMoves(item.moves))}</div>` : ''}
          </article>
        `;
      }).join('');
    }

    const selectA = document.getElementById('simFighterASelect');
    const selectB = document.getElementById('simFighterBSelect');
    const optionsHtml = savedSetups.length > 0
      ? savedSetups.map((s, i) => `<option value="${i}">#${s.number} ${escapeHtml(s.name)} (Att ${formatNumber(s.totals.att)} / Def ${formatNumber(s.totals.def)} / Arm ${formatNumber(s.totals.arm)} / Dam ${formatNumber(s.totals.dam)})</option>`).join('')
      : '<option value="">Add or save setups first</option>';

    selectA.innerHTML = optionsHtml;
    selectB.innerHTML = optionsHtml;
    if (savedSetups.length > 1) selectB.selectedIndex = 1;
  }

  function distributeFieldEvenly() {
    const totalPlayers = readPlayerCount();
    const mode = document.getElementById('tourneyFieldModeSelect').value;
    const n = savedSetups.length;
    if (n === 0) return;

    tournamentFieldValues.clear();
    if (mode === 'counts') {
      const opponentsNeeded = totalPlayers - 1;
      const base = Math.floor(opponentsNeeded / n);
      let remainder = opponentsNeeded % n;
      savedSetups.forEach((s) => {
        const val = base + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;
        tournamentFieldValues.set(s.id, val);
      });
    } else {
      const evenPct = Math.round((100 / n) * 10) / 10;
      savedSetups.forEach((s) => tournamentFieldValues.set(s.id, evenPct));
    }
    renderTournamentFieldTable();
  }

  function updateFieldCompositionSummary() {
    const totalPlayers = readPlayerCount();
    const mode = document.getElementById('tourneyFieldModeSelect').value;
    const opponentsNeeded = totalPlayers - 1;
    let sum = 0;
    savedSetups.forEach((s) => {
      sum += Number(tournamentFieldValues.get(s.id) || 0);
    });

    const summaryEl = document.getElementById('fieldCompositionSummary');
    if (mode === 'counts') {
      const statusClass = sum === opponentsNeeded ? 'text-ok' : 'text-warn';
      summaryEl.innerHTML = `<span class="${statusClass}">Assigned: ${sum} / ${opponentsNeeded} opponents</span> (for ${totalPlayers}-player bracket)`;
    } else {
      summaryEl.innerHTML = `<span class="text-ok">Total Weight: ${sum.toFixed(1)}</span> (auto-normalized to 100% across ${opponentsNeeded} random opponents)`;
    }
  }

  function renderTournamentFieldTable() {
    const container = document.getElementById('tournamentFieldContainer');
    if (savedSetups.length === 0) {
      container.innerHTML = '<p class="muted">Save at least 2 setups first, or press "Add strongest opponents" above.</p>';
      document.getElementById('fieldCompositionSummary').textContent = '';
      return;
    }

    const mode = document.getElementById('tourneyFieldModeSelect').value;
    const totalPlayers = readPlayerCount();
    if (tournamentFieldValues.size === 0) {
      const opponentsNeeded = totalPlayers - 1;
      const base = Math.floor(opponentsNeeded / savedSetups.length);
      let rem = opponentsNeeded % savedSetups.length;
      savedSetups.forEach((s) => {
        const val = mode === 'counts' ? base + (rem-- > 0 ? 1 : 0) : Math.round((100 / savedSetups.length) * 10) / 10;
        tournamentFieldValues.set(s.id, val);
      });
    }

    const colHeader = mode === 'counts' ? '# of Opponents' : 'Meta Share / Weight';
    container.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Saved Setup</th>
            <th>Att</th><th>Def</th><th>Arm</th><th>Dam</th><th>HP</th>
            <th>${colHeader}</th>
          </tr>
        </thead>
        <tbody>
          ${savedSetups.map((s) => {
            const val = tournamentFieldValues.get(s.id) ?? 0;
            return `
              <tr>
                <td><strong>${escapeHtml(s.name)}</strong></td>
                <td>${formatNumber(s.totals.att)}</td>
                <td>${formatNumber(s.totals.def)}</td>
                <td>${formatNumber(s.totals.arm)}</td>
                <td>${formatNumber(s.totals.dam)}</td>
                <td>${formatNumber(s.totals.hp)}</td>
                <td>
                  <input type="number" class="field-count-input" data-setup-id="${escapeHtml(s.id)}"
                         min="0" max="1000" step="${mode === 'counts' ? '1' : '5'}" value="${val}" />
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
    updateFieldCompositionSummary();
  }

  function renderGeneratedLobbiesTable() {
    const query = (document.getElementById('lobbySearchInput')?.value || '').trim().toLowerCase();
    const filtered = latestGeneratedLobbies.filter((item) => {
      if (!query) return true;
      return item.label.toLowerCase().includes(query) || item.bestName.toLowerCase().includes(query);
    });

    document.getElementById('generatedLobbiesBody').innerHTML = filtered.slice(0, 120).map((item) => `
      <tr>
        <td>${item.isNash ? '<span class="bis-badge" style="margin:0 6px 0 0;">Bracket Nash</span>' : ''}${escapeHtml(item.label)}</td>
        <td><strong>${escapeHtml(item.bestName)}</strong></td>
        <td><strong class="text-ok">${item.bestWinPct.toFixed(1)}%</strong></td>
        <td class="muted">${escapeHtml(item.runnerUpName)} (${item.runnerUpWinPct.toFixed(1)}%)</td>
      </tr>
    `).join('');
  }

  function renderPairwiseMatrixCard(matrix) {
    document.getElementById('pairwiseCardSection').classList.remove('hidden');
    const shortLabels = savedSetups.map((_, i) => `S${i + 1}`);
    document.getElementById('pairwiseMatrixContainer').innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Setup (Row vs Col)</th>
            ${savedSetups.map((s, i) => `<th title="${escapeHtml(s.name)}" style="text-align:center;">${shortLabels[i]}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${savedSetups.map((rowSetup, i) => `
            <tr>
              <td><strong>${shortLabels[i]}:</strong> ${escapeHtml(rowSetup.name)}</td>
              ${savedSetups.map((_, j) => {
                if (i === j) return '<td class="matrix-cell-self">50.0%</td>';
                const pct = matrix[i][j] * 100;
                const cls = pct >= 65 ? 'matrix-cell-high' : (pct <= 35 ? 'matrix-cell-low' : 'matrix-cell-mid');
                return `<td class="${cls}">${pct.toFixed(1)}%</td>`;
              }).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  }

  function runAutoTournamentSolver() {
    if (savedSetups.length < 2) {
      showToast('Please save at least 2 setups first.');
      return;
    }

    const totalPlayers = readPlayerCount();
    const pairwiseTrials = clampNumber(document.getElementById('tourneyPairwiseTrialsInput').value, 100, 5000, 500);
    const numLobbies = clampNumber(document.getElementById('tourneyLobbiesInput').value, 50, 2000, 300);
    const arena = getArena();
    const numOpponents = totalPlayers - 1;
    const n = savedSetups.length;

    const startTime = performance.now();
    const matrix = computePairwiseMatrix(savedSetups, pairwiseTrials, arena);
    const nashProbs = computeNashEquilibrium1v1(matrix);
    const nashCounts = probsToIntegerCounts(nashProbs, numOpponents);

    const lobbies = generateDiverseLobbies(numOpponents, n, numLobbies, nashCounts);
    const bracketsPerLobby = Math.max(80, Math.min(250, Math.floor(45000 / Math.max(1, lobbies.length * n))));

    const sumWinPct = new Array(n).fill(0);
    const bestWinPct = new Array(n).fill(-1);
    const worstWinPct = new Array(n).fill(101);
    const nashWinPct = new Array(n).fill(0);
    const uniformWinPct = new Array(n).fill(0);

    const uniformCum = Array.from({ length: n }, (_, i) => (i + 1) / n);
    for (let i = 0; i < n; i++) {
      uniformWinPct[i] = simulateBracketOddsForCandidate(i, totalPlayers, 'weights', [], uniformCum, matrix, 1500).winPct;
    }

    latestGeneratedLobbies = [];
    for (let lIdx = 0; lIdx < lobbies.length; lIdx++) {
      const counts = lobbies[lIdx];
      const fixedOpps = [];
      counts.forEach((c, setupIdx) => {
        for (let k = 0; k < c; k++) fixedOpps.push(setupIdx);
      });

      const lobbyScores = [];
      for (let i = 0; i < n; i++) {
        const trials = lIdx === 0 ? 1500 : bracketsPerLobby;
        const winPct = simulateBracketOddsForCandidate(i, totalPlayers, 'counts', fixedOpps, [], matrix, trials).winPct;
        sumWinPct[i] += winPct;
        if (winPct > bestWinPct[i]) bestWinPct[i] = winPct;
        if (winPct < worstWinPct[i]) worstWinPct[i] = winPct;
        if (lIdx === 0) nashWinPct[i] = winPct;
        lobbyScores.push({ idx: i, winPct });
      }

      lobbyScores.sort((a, b) => b.winPct - a.winPct);
      latestGeneratedLobbies.push({
        isNash: lIdx === 0,
        label: formatLobbyCounts(counts, savedSetups),
        bestName: savedSetups[lobbyScores[0].idx].name,
        bestWinPct: lobbyScores[0].winPct,
        runnerUpName: savedSetups[lobbyScores[1].idx].name,
        runnerUpWinPct: lobbyScores[1].winPct,
      });
    }

    const leaderboard = savedSetups.map((s, i) => ({
      name: s.name,
      avgAllLobbies: sumWinPct[i] / lobbies.length,
      nashPct: nashWinPct[i],
      uniformPct: uniformWinPct[i],
      bestPct: bestWinPct[i],
      worstPct: worstWinPct[i],
    }));
    leaderboard.sort((a, b) => b.avgAllLobbies - a.avgAllLobbies);

    const elapsedMs = (performance.now() - startTime).toFixed(0);
    document.getElementById('autoTournamentResultsSection').classList.remove('hidden');
    document.getElementById('autoTourneyTitle').textContent =
      `${totalPlayers}-Player Arena Auto-Analysis (${numOpponents} Opponents)`;
    document.getElementById('autoTourneyMeta').textContent =
      `Evaluated ${formatNumber(lobbies.length)} distinct lobby compositions + Bracket-Aware Nash Equilibrium + Uniform Field in ${elapsedMs} ms.`;

    document.getElementById('nashEquilibriumBanner').innerHTML =
      `<strong>${totalPlayers}-Player Bracket Nash Equilibrium (${numOpponents} Opponents):</strong> ${escapeHtml(formatLobbyCounts(nashCounts, savedSetups))}`;

    document.getElementById('autoLeaderboardBody').innerHTML = leaderboard.map((row, rank) => `
      <tr>
        <td><span class="rank-badge">#${rank + 1}</span></td>
        <td><strong>${escapeHtml(row.name)}</strong></td>
        <td><strong class="text-ok">${row.avgAllLobbies.toFixed(1)}%</strong></td>
        <td>${row.nashPct.toFixed(1)}%</td>
        <td>${row.uniformPct.toFixed(1)}%</td>
        <td>${row.bestPct.toFixed(1)}%</td>
        <td class="muted">${row.worstPct.toFixed(1)}%</td>
      </tr>
    `).join('');

    renderGeneratedLobbiesTable();
    renderPairwiseMatrixCard(matrix);
  }

  function runCustomTournamentSimulation() {
    if (savedSetups.length < 2) {
      showToast('Please save at least 2 setups first.');
      return;
    }

    const totalPlayers = readPlayerCount();
    const mode = document.getElementById('tourneyFieldModeSelect').value;
    const pairwiseTrials = clampNumber(document.getElementById('tourneyPairwiseTrialsInput').value, 100, 5000, 500);
    const numBrackets = clampNumber(document.getElementById('tourneyBracketsInput').value, 500, 25000, 5000);
    const arena = getArena();
    const opponentsNeeded = totalPlayers - 1;

    const fixedOpponents = [];
    const weights = savedSetups.map((s) => Math.max(0, Number(tournamentFieldValues.get(s.id) || 0)));

    if (mode === 'counts') {
      savedSetups.forEach((s, idx) => {
        const count = Math.round(weights[idx]);
        for (let c = 0; c < count; c++) fixedOpponents.push(idx);
      });
      if (fixedOpponents.length !== opponentsNeeded) {
        showToast(`Opponent count (${fixedOpponents.length}) must equal ${opponentsNeeded} for a ${totalPlayers}-player Arena.`);
        return;
      }
    } else if (weights.reduce((a, b) => a + b, 0) <= 0) {
      showToast('Please enter positive Meta Share weights for at least one opponent.');
      return;
    }

    const rawTotal = weights.reduce((a, b) => a + b, 0);
    const oppProbs = weights.map((w) => w / rawTotal);
    const cumulativeProbs = [];
    let running = 0;
    for (let i = 0; i < oppProbs.length; i++) {
      running += oppProbs[i];
      cumulativeProbs.push(running);
    }

    const startTime = performance.now();
    const matrix = computePairwiseMatrix(savedSetups, pairwiseTrials, arena);

    const leaderboard = savedSetups.map((setup, idx) => {
      let weighted1v1 = 0;
      for (let j = 0; j < savedSetups.length; j++) {
        weighted1v1 += matrix[idx][j] * oppProbs[j];
      }
      const bracketOdds = simulateBracketOddsForCandidate(
        idx, totalPlayers, mode, fixedOpponents, cumulativeProbs, matrix, numBrackets
      );
      return {
        name: setup.name,
        weighted1v1Pct: weighted1v1 * 100,
        semisPct: bracketOdds.semisPct,
        finalsPct: bracketOdds.finalsPct,
        winPct: bracketOdds.winPct,
      };
    });

    leaderboard.sort((a, b) => b.winPct - a.winPct || b.finalsPct - a.finalsPct);
    const elapsedMs = (performance.now() - startTime).toFixed(0);
    const maxWinPct = Math.max(1, leaderboard[0].winPct);

    document.getElementById('tournamentResultsSection').classList.remove('hidden');
    document.getElementById('tournamentLeaderboardTitle').textContent =
      `Custom ${totalPlayers}-Player Arena Bracket Odds (${opponentsNeeded} Opponents)`;
    document.getElementById('tournamentLeaderboardMeta').textContent =
      `Simulated ${formatNumber(numBrackets)} brackets per candidate (${formatNumber(pairwiseTrials)} 1v1 trials/pair) in ${elapsedMs} ms.`;

    document.getElementById('tournamentLeaderboardBody').innerHTML = leaderboard.map((row, rank) => {
      const barWidth = Math.min(100, (row.winPct / maxWinPct) * 100);
      return `
        <tr>
          <td><span class="rank-badge">#${rank + 1}</span></td>
          <td><strong>${escapeHtml(row.name)}</strong></td>
          <td>${row.weighted1v1Pct.toFixed(1)}%</td>
          <td>${row.semisPct.toFixed(1)}%</td>
          <td>${row.finalsPct.toFixed(1)}%</td>
          <td>
            <div class="odds-bar-wrap">
              <strong style="min-width:52px;">${row.winPct.toFixed(1)}%</strong>
              <div class="odds-bar-track"><div class="odds-bar-fill" style="width:${barWidth.toFixed(1)}%"></div></div>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    renderPairwiseMatrixCard(matrix);
  }

  // --- Explorer & Moves ---
  function renderExplorerTable() {
    const search = (document.getElementById('explorerSearchInput').value || '').trim().toLowerCase();
    const maxLvl = clampNumber(document.getElementById('explorerMaxLevelInput').value, 1, 10000, 10000);
    const minLvl = clampNumber(document.getElementById('explorerMinLevelInput').value, 1, 10000, 1);
    const rarity = document.getElementById('explorerRaritySelect').value;
    const slot = document.getElementById('explorerSlotSelect').value;
    const sortBy = document.getElementById('explorerSortSelect').value;

    const filtered = dataset.sets.filter((s) => {
      if (s.level > maxLvl || s.level < minLvl) return false;
      if (rarity && s.rarity !== rarity) return false;
      if (slot && !s.slots.includes(slot)) return false;
      if (search && !s.name.toLowerCase().includes(search)) return false;
      return true;
    });

    const getTotal = (s) => s.att + s.def + s.arm + s.dam + s.hp;
    const sorters = {
      totalDesc:   (a, b) => getTotal(b) - getTotal(a),
      perSlotDesc: (a, b) => (getTotal(b) / b.items) - (getTotal(a) / a.items),
      levelDesc:   (a, b) => b.level - a.level,
      attDesc:     (a, b) => b.att - a.att,
      defDesc:     (a, b) => b.def - a.def,
      armDesc:     (a, b) => b.arm - a.arm,
      damDesc:     (a, b) => b.dam - a.dam,
      hpDesc:      (a, b) => b.hp - a.hp,
    };

    filtered.sort(sorters[sortBy] || sorters.totalDesc);
    const capped = filtered.slice(0, 200);

    document.getElementById('explorerCountText').textContent =
      `Showing ${capped.length} of ${formatNumber(filtered.length)} matching sets.`;

    document.getElementById('explorerTableBody').innerHTML = capped.map((s) => {
      const total = getTotal(s);
      return `
        <tr>
          <td>${s.level}</td>
          <td>${nameHtml(s)}</td>
          <td>${escapeHtml(s.rarity)}</td>
          <td>${escapeHtml(s.slots.join(', '))}</td>
          <td>${formatNumber(s.att)}</td>
          <td>${formatNumber(s.def)}</td>
          <td>${formatNumber(s.arm)}</td>
          <td>${formatNumber(s.dam)}</td>
          <td>${formatNumber(s.hp)}</td>
          <td><strong>${formatNumber(total)}</strong></td>
          <td>${formatNumber(total / s.items)}</td>
        </tr>
      `;
    }).join('');
  }

  function renderMovesTable() {
    const search = (document.getElementById('movesSearchInput').value || '').trim().toLowerCase();
    const category = document.getElementById('movesCategorySelect').value;

    const filtered = dataset.moves.filter((m) => {
      if (category && m.category !== category) return false;
      if (search) {
        const hay = `${m.name} ${m.baseDescription} ${m.matchupEffects}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    document.getElementById('movesTableBody').innerHTML = filtered.map((m) => `
      <tr>
        <td>${escapeHtml(m.id)}</td>
        <td><strong>${escapeHtml(m.name)}</strong></td>
        <td>${escapeHtml(m.category)}</td>
        <td>${escapeHtml(m.maxLimit)}</td>
        <td>${escapeHtml(m.baseDescription)}</td>
        <td>${escapeHtml(m.matchupEffects)}</td>
      </tr>
    `).join('');
  }

  function downloadMovesAsCsv() {
    const headers = ['Move ID', 'Move Name', 'Category', 'Max Limit', 'Setup Slots Total', 'Base Description', 'Matchup Effects', 'Icon URL'];
    const csvEscape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [
      headers.map(csvEscape).join(','),
      ...dataset.moves.map((m) =>
        [m.id, m.name, m.category, m.maxLimit, 10, m.baseDescription, m.matchupEffects, m.iconUrl].map(csvEscape).join(',')
      ),
    ];
    const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'arena_moves-v3.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  // --- Event Binding ---
  function bindEvents() {
    // Tabs
    document.querySelectorAll('.tab-button').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-button').forEach((b) => {
          b.classList.remove('active');
          b.setAttribute('aria-selected', 'false');
        });
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
        document.getElementById(btn.dataset.tab).classList.add('active');
      });
    });

    // Keep Base HP & Fatigue % synced between 1v1 Sim tab and Tournament tab
    const syncPair = (id1, id2) => {
      document.getElementById(id1).addEventListener('input', (e) => {
        document.getElementById(id2).value = e.target.value;
      });
      document.getElementById(id2).addEventListener('input', (e) => {
        document.getElementById(id1).value = e.target.value;
      });
    };
    syncPair('simBaseHpInput', 'tourneyBaseHpInput');
    syncPair('simFatiguePctInput', 'tourneyFatiguePctInput');

    // Any rule change recalculates everything that depends on it
    const controls = document.getElementById('optimizerControls');
    controls.addEventListener('input', scheduleRecalculate);
    RANGE_INPUTS.forEach((id) => document.getElementById(id).addEventListener('input', () =>
      saveToStorage(RANGES_KEY, RANGE_INPUTS.map((input) => document.getElementById(input).value))));
    document.getElementById('excludeSetsInput').addEventListener('input', (e) => saveToStorage(SKIPPED_SETS_KEY, [e.target.value]));
    ['simBaseHpInput', 'simFatiguePctInput', 'tourneyBaseHpInput', 'tourneyFatiguePctInput']
      .forEach((id) => document.getElementById(id).addEventListener('input', scheduleRecalculate));

    document.getElementById('metaTableBody').addEventListener('click', (e) => {
      const btn = e.target.closest('.save-meta-btn');
      if (btn) attempt(() => saveMetaOpponents([Number(btn.dataset.metaIndex)]));
    });
    document.querySelectorAll('.add-meta-btn').forEach((btn) => btn.addEventListener('click', () => {
      attempt(() => saveMetaOpponents((currentMeta?.opponents ?? []).slice(0, 10).map((_, i) => i)));
    }));

    // Inline +1 customization inside Optimizer result cards (ONLY displays available slot)
    const resultsContainer = document.getElementById('optimizerResultsContainer');

    resultsContainer.addEventListener('change', (e) => {
      const moveSelect = e.target.closest('.move-select');
      if (moveSelect) {
        const result = latestOptimizerResults[Number(moveSelect.dataset.resultIndex)];
        const moves = result.moves.slice();
        moves[Number(moveSelect.dataset.moveSlot)] = moveSelect.value;
        if (normalizeMoves(moves)) {
          result.moves = moves;
          recomputeResult(result);
        } else {
          showToast('Each move can be used at most 3 times.');
        }
        renderOptimizerCards();
        return;
      }

    });

    resultsContainer.addEventListener('click', (e) => {
      const plusOneBtn = e.target.closest('[data-plus-one]');
      if (plusOneBtn) {
        const { resultIndex, slotName } = plusOneBtn.closest('.inline-slot-row').dataset;
        const result = latestOptimizerResults[Number(resultIndex)];
        const equip = (item) => {
          if (item) result.customItemsBySlot[slotName] = item; else delete result.customItemsBySlot[slotName];
          recomputeResult(result);
          renderOptimizerCards();
        };
        const { maxLevel, hellForgeLevel } = result.rulesSnapshot;
        if (plusOneBtn.dataset.plusOne === 'pick') openItemPicker(slotName, maxLevel, hellForgeLevel, equip);
        else equip(plusOneBtn.dataset.plusOne === 'auto' ? result.autoItemsBySlot[slotName] : null);
        return;
      }

      const applyBtn = e.target.closest('.apply-inline-plusone-btn');
      if (applyBtn) {
        const idx = Number(applyBtn.dataset.resultIndex);
        const slotName = applyBtn.dataset.slotName;
        const result = latestOptimizerResults[idx];
        if (!result) return;

        const rowEl = applyBtn.closest('.inline-slot-row');
        const readStat = (s) => Math.floor(Number(rowEl.querySelector(`.inline-stat-input[data-stat="${s}"]`).value) || 0);
        const att = readStat('att');
        const def = readStat('def');
        const arm = readStat('arm');
        const dam = readStat('dam');
        const hp  = readStat('hp');

        if (!result.customItemsBySlot) result.customItemsBySlot = {};
        if (att === 0 && def === 0 && arm === 0 && dam === 0 && hp === 0) {
          delete result.customItemsBySlot[slotName];
        } else {
          const existing = result.customItemsBySlot[slotName];
          const isSameItem = existing && existing.att === att && existing.def === def && existing.arm === arm && existing.dam === dam && existing.hp === hp;
          result.customItemsBySlot[slotName] = isSameItem
            ? existing
            : { id: '__custom__', name: `Custom +1 ${slotName}`, slot: slotName, level: result.rulesSnapshot.maxLevel, att, def, arm, dam, hp };
        }

        recomputeResult(result);
        renderOptimizerCards();
        showToast(`Updated ${slotName} slot on Setup #${idx + 1}.`);
        return;
      }

      const saveBtn = e.target.closest('.save-result-btn');
      if (!saveBtn) return;
      const idx = Number(saveBtn.dataset.resultIndex);
      const result = latestOptimizerResults[idx];
      if (!result) return;

      const customEntries = Object.entries(result.customItemsBySlot || {});
      const suffix = customEntries.length > 0
        ? ` [+1 ${customEntries.map(([sl, it]) => it.name).join(', ')}]`
        : (result.isBisPlusOne ? ` [BiS +1 ${result.openSlots[0]}]` : '');
      const defaultName = `Lvl ${result.rulesSnapshot.maxLevel} ${describeStats(result.totals)} #${idx + 1}${suffix}`;
      const chosenName = prompt('Enter a name for this saved setup:', defaultName);
      if (!chosenName || !chosenName.trim()) return;

      attempt(async () => {
        await saveSetups([{ ...result, name: chosenName }]);
        showToast(`Saved as setup #${savedSetups[0].number}.`);
      });
    });

    // Build My Own
    document.getElementById('builderAddSet').addEventListener('click', openSetPicker);
    document.getElementById('setPickerClose').addEventListener('click', () => document.getElementById('setPicker').close());
    document.getElementById('setPickerFilters').addEventListener('submit', (e) => e.preventDefault());
    document.getElementById('builderClear').addEventListener('click', () => { equipped.clear(); renderBuilder(); });
    const builderView = document.getElementById('builderView');
    builderView.addEventListener('change', (e) => {
      const { builderForge, builderForgeAll, builderCompare } = e.target.dataset;
      if (builderForgeAll !== undefined || builderCompare !== undefined) {
        if (builderCompare !== undefined) compareId = e.target.value;
        else for (const worn of equipped.values()) worn.forge = Number(e.target.value);
        renderBuilder();
        builderView.querySelector(builderCompare !== undefined ? '[data-builder-compare]' : '[data-builder-forge-all]').focus();
        return;
      }
      if (builderForge) {
        equipped.get(builderForge).forge = Number(e.target.value);
        renderBuilder();
        builderView.querySelector(`[data-builder-forge="${builderForge}"]`).focus(); // the list was drawn again
        return;
      }
      const moves = builderMoves.slice();
      moves[Number(e.target.dataset.moveSlot)] = e.target.value;
      if (normalizeMoves(moves)) builderMoves = moves; else showToast('Each move can be used at most 3 times.');
      renderBuilder();
    });
    builderView.addEventListener('click', (e) => {
      const { builderPick, builderRemove, builderRemoveSet, builderSave } = e.target.dataset;
      const rules = readRulesFromForm();
      if (builderPick) {
        openItemPicker(builderPick, rules.maxLevel ?? 10000, MAX_FORGE, (item) => { equip(builderPick, item); renderBuilder(); });
      } else if (builderRemove) {
        equipped.delete(builderRemove);
        renderBuilder();
      } else if (builderRemoveSet) {
        for (const slot of dataset.sets.find((s) => s.id === Number(builderRemoveSet)).slots) equipped.delete(slot);
        renderBuilder();
      } else if (builderSave !== undefined) {
        const setup = builtSetup(rules);
        const name = prompt('Enter a name for this setup:', `My lvl ${rules.maxLevel} ${describeStats(setup.totals)}`)?.trim();
        if (name) attempt(async () => {
          await saveSetups([{ ...setup, name }]);
          showToast(`Saved as setup #${savedSetups[0].number}.`);
        });
      }
    });

    // Beat a Player
    buildPvpForm();
    pvpForm.addEventListener('submit', (e) => { e.preventDefault(); runPvp(false); });
    document.getElementById('pvpHardest').addEventListener('click', () => runPvp(true));
    pvpForm.addEventListener('change', (e) => { if (e.target.name.endsWith('_preset')) fillPreset(e.target.name[0]); });
    document.getElementById('pvpOutput').addEventListener('click', (e) => { if (e.target.dataset.pvpOpen) openInBuilder(pvpResults[Number(e.target.dataset.pvpOpen)]); });

    // My +1 Item List CRUD + JSON export/import
    document.getElementById('myItemsFilters').addEventListener('input', renderPlusOneItemsTable);
    document.getElementById('hellForgeSelect').addEventListener('input', renderPlusOneItemsTable);
    document.getElementById('pickCatalogItemButton').addEventListener('click', () => {
      openItemPicker(document.getElementById('newItemSlot').value, 10000, readRulesFromForm().hellForgeLevel, (item) => {
        if (plusOneItems.some((it) => it.id === item.id)) return showToast(`"${item.name}" is already in your list.`);
        plusOneItems.unshift(normalizeItem(item));
        saveToStorage(PLUS_ONE_ITEMS_KEY, plusOneItems);
        renderPlusOneItemsTable();
        scheduleRecalculate();
        showToast(`Added "${item.name}".`);
      });
    });
    document.getElementById('itemPicker').addEventListener('click', (e) => {
      const id = e.target.closest('[data-pick]')?.dataset.pick;
      if (!id && !e.target.closest('#pickerClose')) return;
      document.getElementById('itemPicker').close();
      if (id) pickItem(id);
    });
    document.getElementById('addPlusOneItemForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = (document.getElementById('newItemName').value || '').trim();
      if (!name) return;

      const newItem = {
        id: `item_${Date.now()}`,
        name: name.slice(0, 80),
        slot: document.getElementById('newItemSlot').value,
        level: clampNumber(document.getElementById('newItemLevel').value, 1, 10000, 4600),
        att: Math.floor(Number(document.getElementById('newItemAtt').value) || 0),
        def: Math.floor(Number(document.getElementById('newItemDef').value) || 0),
        arm: Math.floor(Number(document.getElementById('newItemArm').value) || 0),
        dam: Math.floor(Number(document.getElementById('newItemDam').value) || 0),
        hp:  Math.floor(Number(document.getElementById('newItemHp').value)  || 0),
      };

      plusOneItems.unshift(newItem);
      saveToStorage(PLUS_ONE_ITEMS_KEY, plusOneItems);
      renderPlusOneItemsTable();
      scheduleRecalculate();
      e.target.reset();
      document.getElementById('newItemLevel').value = document.getElementById('maxEquipLevelInput').value || 4600;
      showToast(`Added "${newItem.name}" (${newItem.slot}) to My +1 Item List!`);
    });

    document.getElementById('plusOneItemsTableBody').addEventListener('click', (e) => {
      const btn = e.target.closest('.delete-item-btn');
      if (!btn) return;
      const idx = Number(btn.dataset.itemIndex);
      if (idx >= 0 && idx < plusOneItems.length) {
        const removed = plusOneItems.splice(idx, 1)[0];
        saveToStorage(PLUS_ONE_ITEMS_KEY, plusOneItems);
        renderPlusOneItemsTable();
        scheduleRecalculate();
        showToast(`Deleted "${removed.name}".`);
      }
    });

    document.getElementById('exportItemsButton').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(plusOneItems, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'fallensword_plusone_items.json';
      a.click();
      URL.revokeObjectURL(url);
      showToast('Exported +1 Item List to JSON.');
    });

    document.getElementById('importItemsInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const { entries, skippedText } = parseImport(String(reader.result), normalizeItem);
          plusOneItems = entries;
          saveToStorage(PLUS_ONE_ITEMS_KEY, plusOneItems);
          renderPlusOneItemsTable();
          scheduleRecalculate();
          showToast(`Imported ${entries.length} +1 items!${skippedText}`);
        } catch (error) {
          showToast(`Import failed: ${error.message}`);
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    // Saved Setups & 1v1 Sim
    document.getElementById('savedFilters').addEventListener('input', updateSavedSetupsUI);
    document.getElementById('savedSetupsContainer').addEventListener('click', (e) => {
      if (e.target.dataset.savedOpen) return openInBuilder(savedSetups[Number(e.target.dataset.savedOpen)]);
      const btn = e.target.closest('.delete-saved-btn');
      if (!btn) return;
      const idx = Number(btn.dataset.savedIndex);
      if (idx >= 0 && idx < savedSetups.length) {
        attempt(async () => {
          const { id, name } = savedSetups[idx];
          await api('DELETE', `setups/${id}`);
          savedSetups = savedSetups.filter((s) => s.id !== id);
          tournamentFieldValues.delete(id);
          refreshSavedSetups();
          showToast(`Deleted "${name}".`);
        });
      }
    });

    document.getElementById('runSimulationButton').addEventListener('click', () => {
      const idxA = Number(document.getElementById('simFighterASelect').value);
      const idxB = Number(document.getElementById('simFighterBSelect').value);
      if (!savedSetups[idxA] || !savedSetups[idxB]) {
        showToast('Please save or load at least one setup first.');
        return;
      }
      const trials = clampNumber(document.getElementById('simTrialsInput').value, 1, 20000, 2000);

      const fighterA = savedSetups[idxA];
      const fighterB = savedSetups[idxB];
      const sim = runMonteCarloSimulation(fighterA, fighterB, trials, getArena());

      const winnerLabel = sim.aWinPct > sim.bWinPct
        ? `${fighterA.name} (${sim.aWinPct.toFixed(1)}% win rate)`
        : (sim.bWinPct > sim.aWinPct ? `${fighterB.name} (${sim.bWinPct.toFixed(1)}% win rate)` : 'Exact 50/50 Tie');

      const output = document.getElementById('simulationOutput');
      output.classList.remove('hidden');
      output.innerHTML = `
        <div class="sim-winner">Projected Winner: ${escapeHtml(winnerLabel)}</div>
        <div class="winrate-bar">
          <div class="winrate-a" style="width:${sim.aWinPct.toFixed(1)}%">${sim.aWinPct >= 12 ? `A: ${sim.aWinPct.toFixed(1)}%` : ''}</div>
          <div class="winrate-b" style="width:${sim.bWinPct.toFixed(1)}%">${sim.bWinPct >= 12 ? `B: ${sim.bWinPct.toFixed(1)}%` : ''}</div>
        </div>
        <p class="muted">
          <strong>${escapeHtml(fighterA.name)}</strong>: ${formatNumber(sim.aWins)} wins (${sim.aWinPct.toFixed(1)}%) | Avg Dmg: ${formatNumber(sim.avgADealt)}<br/>
          <strong>${escapeHtml(fighterB.name)}</strong>: ${formatNumber(sim.bWins)} wins (${sim.bWinPct.toFixed(1)}%) | Avg Dmg: ${formatNumber(sim.avgBDealt)}<br/>
          Draws: ${formatNumber(sim.draws)} | Avg Combat Length: ${sim.avgTurns.toFixed(1)} turns | Finishes: ${sim.koPct.toFixed(1)}% KO, ${sim.doubleKoPct.toFixed(1)}% Double-KO (Dmg Tiebreak), ${sim.judgesPct.toFixed(1)}% Judges
        </p>
      `;
    });

    // Tournament Controls
    document.getElementById('quickEightPlayerBtn').addEventListener('click', () => {
      document.getElementById('tourneyPlayersInput').value = 8;
      distributeFieldEvenly();
    });
    document.getElementById('quickTwelvePlayerBtn').addEventListener('click', () => {
      document.getElementById('tourneyPlayersInput').value = 12;
      distributeFieldEvenly();
    });
    document.getElementById('quickSixteenPlayerBtn').addEventListener('click', () => {
      document.getElementById('tourneyPlayersInput').value = 16;
      distributeFieldEvenly();
    });

    document.getElementById('tourneyPlayersInput').addEventListener('input', updateFieldCompositionSummary);
    document.getElementById('tourneyPlayersInput').addEventListener('change', (e) => { e.target.value = readPlayerCount(); });
    document.getElementById('tourneyFieldModeSelect').addEventListener('change', distributeFieldEvenly);
    document.getElementById('distributeEvenlyBtn').addEventListener('click', distributeFieldEvenly);
    document.getElementById('clearFieldCountsBtn').addEventListener('click', () => {
      savedSetups.forEach((s) => tournamentFieldValues.set(s.id, 0));
      renderTournamentFieldTable();
    });

    document.getElementById('tournamentFieldContainer').addEventListener('input', (e) => {
      const inp = e.target.closest('.field-count-input');
      if (!inp) return;
      tournamentFieldValues.set(inp.dataset.setupId, clampNumber(inp.value, 0, 1000, 0));
      updateFieldCompositionSummary();
    });

    document.getElementById('runAutoTournamentButton').addEventListener('click', runAutoTournamentSolver);
    document.getElementById('runTournamentSimButton').addEventListener('click', runCustomTournamentSimulation);
    document.getElementById('lobbySearchInput').addEventListener('input', renderGeneratedLobbiesTable);

    // Saved Setups Export/Import/Presets
    document.getElementById('exportSavedButton').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(savedSetups, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `fallensword_setups_${WITH_MOVES ? 'with' : 'no'}_moves.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Exported saved setups to JSON.');
    });

    document.getElementById('importSavedInput').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const { entries, skippedText } = parseImport(String(reader.result), normalizeSetup);
          attempt(async () => {
            await saveSetups(entries);
            showToast(`Added ${entries.length} setups.${skippedText}`);
          });
        } catch (error) {
          showToast(`Import failed: ${error.message}`);
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    // Explorer & Moves
    ['explorerSearchInput', 'explorerMinLevelInput', 'explorerMaxLevelInput', 'explorerRaritySelect', 'explorerSlotSelect', 'explorerSortSelect']
      .forEach((id) => document.getElementById(id).addEventListener('input', renderExplorerTable));
    document.getElementById('movesSearchInput').addEventListener('input', renderMovesTable);
    document.getElementById('movesCategorySelect').addEventListener('change', renderMovesTable);
    document.getElementById('downloadMovesCsvButton').addEventListener('click', downloadMovesAsCsv);
  }

  // --- Bootstrap ---
  document.getElementById('datasetCountBadge').textContent = `${formatNumber(dataset.sets.length)} sets, ${formatNumber(dataset.items.length)} items`;
  if (dataset.unverified > 0) {
    const notice = document.getElementById('catalogNotice');
    notice.textContent = `${formatNumber(dataset.unverified)} items, and the sets they belong to, are left out because GoGon has not read their Defense and Damage from the Guide yet.`;
    notice.classList.remove('hidden');
  }
  document.getElementById('savedFilterSlot').innerHTML = filterBar('saved');
  document.getElementById('myItemsFilterSlot').innerHTML = filterBar('myItems', { slot: true });
  loadFromStorage(RANGES_KEY, []).forEach((value, i) => { document.getElementById(RANGE_INPUTS[i]).value = value; });
  bindEvents();
  renderPlusOneItemsTable();
  await window.ArenaTracker.start({ api, attempt, escapeHtml, showToast, arena: ARENA });
  await attempt(async () => {
    const rows = (await api('GET', 'setups')).filter((row) => row.arena === ARENA);
    savedSetups = rows.map(setupFromRow).filter(Boolean);
    const unusable = rows.length - savedSetups.length;
    document.getElementById('savedNotice').textContent = unusable > 0 ? `${unusable} saved setups are not shown because the item list no longer has one of their sets.` : '';
  });
  refreshSavedSetups();
  distributeFieldEvenly();
  document.getElementById('ownedMovesGroup').innerHTML = dataset.moves.filter((m) => m.id !== MOVE.BASIC).map((m) =>
    `<label class="checkbox-label" title="${escapeHtml(m.baseDescription)}"><input type="checkbox" value="${escapeHtml(m.id)}" checked /> ${escapeHtml(m.name)}</label>`).join('');
  const skippedInput = document.getElementById('excludeSetsInput');
  [skippedInput.value = ''] = loadFromStorage(SKIPPED_SETS_KEY, []);
  if (skippedInput.value) skippedInput.closest('details').open = true; // an active skip must be visible to be removed
  recalculate();
  renderExplorerTable();
  renderMovesTable();
})();
