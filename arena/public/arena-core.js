/**
 * What every tab of the arena page shares: the item list, checks on stored data, the builds and opponents, and small drawing helpers.
 * All calculations live in engine.js. Each tab is its own file (tab-*.js) with its own settings; a tab never reads another tab's fields.
 * Sets and items come from GoGon's database, saved setups belong to the signed-in account (arena/server.mjs).
 */
export const { rarityClass, settings } = window.Site;
export const { STATS, clampNumber, forgeItem, calculateEffectiveSetStats, computeWinRate } = window.ArenaEngine;
const { defaultMinLevel, enumerateBuilds, mainStats, isMoveAllowed, solveMeta } = window.ArenaEngine;
const PVP = window.PvpEngine;

// index.html is three pages: No Moves (none), With Moves (moves) and fights between players outside the arena (pvp). mode.js reads which from the address
export const ARENA = document.documentElement.dataset.arena;
export const WITH_MOVES = ARENA === 'moves';
export const IS_PVP = ARENA === 'pvp';
document.querySelector(`.arena-switch [data-page="${ARENA}"]`).setAttribute('aria-current', 'page');
/** The game's arena rules. Only the simulators let you change them, each for itself. */
export const GAME_ARENA = { baseHp: 10, fatiguePct: 10 };
export const MAX_FORGE = 5;
export const STAT_LABELS = { att: 'Att', def: 'Def', arm: 'Arm', dam: 'Dam', hp: 'HP' };
export const CANCELLED = new Error('A newer calculation replaced this one');
const RESULTS_KEY = `fallensword_arena_results_v4_${ARENA}`; // raise the version when engine.js calculates differently
const MATCHUP_TRIALS = 300;

export const dataset = await api('GET', 'catalog').catch((error) => {
  document.getElementById('resultsMeta').textContent = `Could not load the item list: ${error.message}`;
  throw error;
});
dataset.moves = window.ARENA_MOVES;
// Changes when the item list does, so stored results never outlive it
const catalogHash = [...JSON.stringify([dataset.items, dataset.sets])].reduce((hash, c) => (Math.imul(hash, 31) + c.charCodeAt(0)) | 0, 0);
export const itemsById = new Map(dataset.items.map((it) => [`catalog_${it.id}`, it]));
// Set totals here include the perfect craft but no Hell Forge
dataset.sets = dataset.sets.map((s) => {
  const set = { ...s, items: s.pieces.length, pieces: s.pieces.map((id) => itemsById.get(`catalog_${id}`)) };
  return { ...set, ...calculateEffectiveSetStats(set, 0) };
});
export const movesById = new Map(dataset.moves.map((m) => [m.id, m]));

// Files exported by the old site spell some names without apostrophes
const nameKey = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const setsByName = new Map(dataset.sets.map((s) => [nameKey(s.name), s]));

// Tabs. Registered before any tab's own listeners, so a tab is already open when they run
for (const button of document.querySelectorAll('.tab-button')) {
  button.addEventListener('click', () => {
    for (const other of document.querySelectorAll('.tab-button')) {
      other.classList.toggle('active', other === button);
      other.setAttribute('aria-selected', String(other === button));
    }
    for (const panel of document.querySelectorAll('.tab-panel')) panel.classList.toggle('active', panel.id === button.dataset.tab);
  });
}

let storedResults = loadFromStorage(RESULTS_KEY, []); // [key, value], last used first: a refresh or known rules calculate nothing
const buildsCache = new Map(); // gear rules -> builds
let pickItem = null; // what the open item picker does with the chosen item
/** The account's saved setups. Tabs that show them listen for "savedsetups" on the document. */
export const saved = { list: [] };
export const savedChanged = () => document.dispatchEvent(new Event('savedsetups'));

/** Remembers fields of one tab in this browser, under the tab's own key. A stored value is put back before anything is calculated. */
export function keepFields(key, ids) {
  const fields = ids.map((id) => document.getElementById(id));
  const stored = settings.load(key);
  for (const field of fields) {
    if (stored[field.id] !== undefined) field.value = stored[field.id];
    field.addEventListener('input', () => settings.save(key, Object.fromEntries(fields.map((f) => [f.id, f.value]))));
  }
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatNumber(num) {
  return Math.floor(Number(num) || 0).toLocaleString('en-US');
}

export function showToast(message) {
  const banner = document.getElementById('toastBanner');
  banner.textContent = message;
  banner.classList.remove('hidden');
  clearTimeout(showToast.timerId);
  showToast.timerId = setTimeout(() => banner.classList.add('hidden'), 3400);
}

export function loadFromStorage(key, fallback) {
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

export async function api(method, path, body) {
  const response = await fetch(`api/${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  if (response.status === 401) window.location.reload(); // signed out: the server now answers with the login page
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

/** Runs a server action and shows its failure. */
export async function attempt(action) {
  try { await action(); } catch (error) { showToast(error.message); }
}

export function saveToStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (error) {
    showToast('Warning: Could not persist data to localStorage.');
  }
}

export function recall(key) {
  const found = storedResults.find(([k]) => k === key);
  // Moved to the front, so opponents in use are never the ones dropped
  if (found) storedResults = [found, ...storedResults.filter((entry) => entry !== found)];
  return found?.[1];
}

export function remember(key, value) {
  storedResults = [[key, value], ...storedResults.filter(([k]) => k !== key)].slice(0, 20);
  saveToStorage(RESULTS_KEY, storedResults);
}

export function normalizeItem(raw) {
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
export function plusOneStats(item, hellForgeLevel) {
  const known = itemsById.get(item.id);
  return known ? { id: item.id, name: known.name, slot: known.slot, level: known.level, rarity: known.rarity, ...forgeItem(known, hellForgeLevel) } : item;
}

// Set stats always come from the catalog and totals are recomputed, so a file can never supply inconsistent numbers
export function normalizeSetup(raw) {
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

export function normalizeMoves(raw) {
  if (!Array.isArray(raw) || raw.length !== 10) return null;
  const moves = [];
  for (const move of raw) {
    if (!movesById.has(move) || !isMoveAllowed(moves, move)) return null;
    moves.push(move);
  }
  return moves;
}

export function normalizeList(list, normalize) {
  const seenIds = new Set();
  return list.map(normalize).filter(Boolean).map((entry, idx) => {
    if (!entry.id || entry.id === '__custom__' || seenIds.has(entry.id)) entry.id = `import_${Date.now()}_${idx}`;
    seenIds.add(entry.id);
    return entry;
  });
}

export function parseImport(text, normalize) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new SyntaxError('Expected a JSON array.');
  const entries = normalizeList(parsed, normalize);
  if (entries.length === 0) throw new SyntaxError('No valid entries for this arena; nothing was imported.');
  const skipped = parsed.length - entries.length;
  return { entries, skippedText: skipped > 0 ? ` (${skipped} invalid skipped)` : '' };
}

export function sumSetupStats(setsList, hellForgeLevel, customItemsBySlot, forgeBySlot) {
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

/** Opponents can use any gear of the rules' levels: your own filters (rarity, skipped sets, single items) don't apply to them, except that nobody wears epics when rules.epics is false. */
export async function loadMeta(rules, arena, job) {
  const key = JSON.stringify([catalogHash, rules.maxLevel, minLevelOf(rules), rules.epics !== false, rules.hellForgeLevel, arena]);
  if (!recall(key)) {
    job.progress('Combining sets into builds');
    const builds = await loadBuilds(rules, null, job);
    if (builds.length === 0) throw new Error('no gear exists at these levels');
    const opponents = await solveMeta(builds, WITH_MOVES ? dataset.moves.map((m) => m.id) : null, arena, job, WITH_MOVES ? 30000 : 12000);
    remember(key, { id: Date.now(), opponents: opponents.map(({ setup, share }) => ({ share, setup: setupData(toResult(setup, rules)) })) });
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

const minLevelOf = (rules) => rules.minLevel ?? defaultMinLevel(rules.maxLevel);

/** `buffs` ({ buff: level }) is for PvP: they raise single items before the best are chosen. */
export async function loadBuilds(rules, filters, job, buffs = null) {
  const worn = (item, forged) => (buffs ? { ...forged, ...PVP.pieceStats(item, forged, buffs) } : forged);
  const setTotals = (s) => s.pieces.reduce((sum, piece) => { const got = worn(piece, forgeItem(piece, rules.hellForgeLevel)); for (const stat of STATS) sum[stat] += got[stat]; return sum; }, { ...s.bonus });
  const skipped = new Set((filters?.excludeNames || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  const inRules = ({ level, rarity }) => level <= rules.maxLevel && level >= minLevelOf(rules) && (rules.epics !== false || rarity !== 'Epic');
  const sets = dataset.sets.filter((s) => inRules(s)
    && (!filters || (filters.allowedRarities.has(s.rarity) && !skipped.has(s.name.toLowerCase()))));
  // Opponents always wear the best single items too; you can also use whole sets only
  const plusOne = filters?.plusOne ?? 'auto';
  const skippedPieces = new Set(dataset.sets.filter((s) => skipped.has(s.name.toLowerCase())).flatMap((s) => s.pieces));
  const singles = plusOne !== 'auto' ? [] : dataset.items.filter((it) => inRules(it)
    && (!filters || (filters.allowedRarities.has(it.rarity) && !skipped.has(it.name.toLowerCase()) && !skippedPieces.has(it))));
  const fullOnly = Boolean(filters?.requireFullNineSlots);
  const key = JSON.stringify([sets.map((s) => s.id), singles.map((it) => it.id), fullOnly, rules.hellForgeLevel, buffs]);
  if (!buildsCache.has(key)) {
    const pieces = [
      ...sets.map((s) => ({ mask: s.mask, totals: setTotals(s), ref: { set: s } })),
      ...singles.map((it) => {
        const item = worn(it, plusOneStats({ id: `catalog_${it.id}` }, rules.hellForgeLevel));
        return { mask: 1 << dataset.slots.indexOf(it.slot), totals: item, ref: { item } };
      }),
    ];
    const builds = await enumerateBuilds(pieces, fullOnly, job);
    if (buildsCache.size >= 6) buildsCache.delete(buildsCache.keys().next().value);
    buildsCache.set(key, builds);
  }
  return buildsCache.get(key);
}

export function toResult(build, rules) {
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
export function describeStats(totals) {
  return mainStats(totals)
    .sort((a, b) => totals[b] - totals[a]).map((s) => STAT_LABELS[s]).join('+') || 'Mixed';
}

export function formatStats(totals) {
  return STATS.map((s) => `${STAT_LABELS[s]} ${formatNumber(totals[s])}`).join(' / ');
}

/** " + [+1 Ring: Name]" for filled open slots, " (empty: Rune)" for the rest. */
export function plusOneText(setup) {
  const filled = Object.values(setup.customItemsBySlot).map((it) => ` + [+1 ${it.slot}: ${it.name}]`).join('');
  const empty = setup.openSlots.filter((slot) => !setup.customItemsBySlot[slot]);
  return filled + (empty.length > 0 ? ` (empty: ${empty.join(', ')})` : '');
}

/** "HF5", or "HF5 (Ring 3, Rune 0)" when single items differ. */
export function forgeText({ rulesSnapshot, forgeBySlot }) {
  const levels = Object.entries(forgeBySlot);
  const main = levels.length > 0 ? Math.max(...levels.map(([, level]) => level)) : rulesSnapshot.hellForgeLevel;
  const others = levels.filter(([, level]) => level !== main).map(([slot, level]) => `${slot} ${level}`);
  return `HF${main}${others.length > 0 ? ` (${others.join(', ')})` : ''}`;
}

/** An item or set name in its rarity's colour. */
export const nameHtml = ({ name, rarity }) => `<strong class="${escapeHtml(rarityClass(rarity))}">${escapeHtml(name)}</strong>`;

const GAME_ORDER = ['Gloves', 'Helmet', 'Amulet', 'Weapon', 'Armor', 'Shield', 'Ring', 'Boots', 'Rune']; // as a profile shows them
const forgeOf = (setup, slot) => setup.forgeBySlot?.[slot] ?? setup.rulesSnapshot.hellForgeLevel;

/** What a setup wears: slot -> item with its final stats. */
const wornItems = (setup) => new Map([
  ...setup.sets.flatMap((s) => s.pieces).map((it) => plusOneStats({ id: `catalog_${it.id}` }, forgeOf(setup, it.slot))),
  ...Object.values(setup.customItemsBySlot),
].map((it) => [it.slot, it]));

/** The nine slots as a profile shows them, with the Hell Forge of each item. */
export function gearHtml(worn, forgeOn) {
  return `<div class="gear">${GAME_ORDER.map((slot) => {
    const item = worn.get(slot);
    if (!item) return `<div class="gear-slot"><span class="muted">${slot}</span></div>`;
    const known = itemsById.get(item.id);
    const forge = forgeOn(slot);
    const name = `${item.name} (level ${item.level} ${slot})`;
    return `<div class="gear-slot ${escapeHtml(rarityClass((known ?? item).rarity))}" title="${escapeHtml(name)}">
      ${known ? `<img src="https://cdn2.fallensword.com/items/${known.id}.gif" alt="${escapeHtml(name)}" loading="lazy" referrerpolicy="no-referrer" />
      <span class="gear-forge" aria-label="Hell Forge ${forge}">${'◆'.repeat(forge)}</span>` : `<span>${escapeHtml(item.name)}</span>`}</div>`;
  }).join('')}</div>`;
}

export const setupGearHtml = (setup) => gearHtml(wornItems(setup), (slot) => forgeOf(setup, slot));

const TOTAL_NAMES = { att: 'Attack', def: 'Defense', arm: 'Armor', dam: 'Damage', hp: 'HP', total: 'Total' };

/** The gear with the totals under it on the left, the list of items on the right. */
export const wornLayout = (gear, table, totals) => `
  <div class="worn-layout">
    <div>${gear}<dl class="worn-totals">${Object.entries(TOTAL_NAMES).map(([s, name]) => `<div class="${s}"><dt>${name}:</dt> <dd>${formatNumber(totals?.[s] ?? 0)}</dd></div>`).join('')}</dl></div>
    <div class="table-wrapper"><table class="data-table">${table}</table></div>
  </div>`;

/** A setup as worn, to look at; Build My Own has its own list with controls. */
export function setupView(setup) {
  const worn = wornItems(setup);
  const cells = (stats) => STATS.map((s) => `<td>${formatNumber(stats[s])}</td>`).join('');
  return wornLayout(setupGearHtml(setup), `
    <thead><tr><th>Slot</th><th>Lvl</th><th>Item</th><th>Hell Forge</th>${STATS.map((s) => `<th class="stat-${s}">${STAT_LABELS[s]}</th>`).join('')}</tr></thead>
    <tbody>${dataset.slots.map((slot) => {
      const item = worn.get(slot);
      return `<tr${setup.customItemsBySlot[slot] ? ' class="plus-one-row"' : ''}><td><span class="slot-pill">${slot}</span></td>${item
        ? `<td>${item.level}</td><td>${nameHtml(item)}</td><td>${itemsById.has(item.id) ? forgeOf(setup, slot) : '<span class="muted">Included</span>'}</td>${cells(item)}`
        : `<td></td><td><span class="muted">Empty</span></td><td></td>${'<td></td>'.repeat(STATS.length)}`}</tr>`;
    }).join('')}</tbody>
    <tfoot>${setup.sets.map((set) => `<tr><th colspan="4" scope="row">Set bonus: ${nameHtml(set)} (Lvl ${set.level})</th>${cells(set.bonus)}</tr>`).join('')}</tfoot>`, setup.totals);
}

export function formatMoves(moves) {
  return moves.map((id) => movesById.get(id).name).join(', ');
}

export function computeMatchups(build, opponents, arena, trials = MATCHUP_TRIALS) {
  return opponents.map(({ setup, share, name }) => ({ setup, share, name, winPct: computeWinRate(build, setup, trials, arena) * 100 }));
}

export function averageWinPct(result) {
  return result.matchups.reduce((sum, m) => sum + m.share * m.winPct, 0);
}

export function renderMatchups(build) {
  const shown = build.matchups.slice(0, 12).sort((a, b) => b.winPct - a.winPct);
  const row = (label, cls, list) => list.length === 0 ? '' : `
    <div class="matchup-row">
      <span class="matchup-label ${cls}">${label} ${list.length}</span>
      ${list.map(({ setup, name, winPct }) => `<span class="matchup-chip" title="${escapeHtml(`${setup.sets.map((s) => s.name).join(' + ')} | ${formatStats(setup.totals)}`)}">${escapeHtml(name)} <strong>${winPct.toFixed(0)}%</strong></span>`).join('')}
    </div>`;
  return `
    <div class="matchups">
      <div class="muted">Win chance against the ${shown.length} strongest opponents. #1 is the strongest and counts most in the overall win chance:</div>
      ${row('Beats', 'text-ok', shown.filter((m) => m.winPct > 55))}
      ${row('Even with', 'muted', shown.filter((m) => m.winPct >= 45 && m.winPct <= 55))}
      ${row('Loses to', 'text-warn', shown.filter((m) => m.winPct < 45))}
    </div>`;
}

export function renderMoveEditor(result, idx) {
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

/** What is stored of a setup: totals are always worked out again by normalizeSetup(). */
export const setupData = (s) => ({ sets: s.sets.map(({ name }) => ({ name })), customItemsBySlot: s.customItemsBySlot, forgeBySlot: s.forgeBySlot, moves: s.moves, rulesSnapshot: s.rulesSnapshot });

/**
 * Stores setups in the account; the server numbers them.
 * shortcut: the arena column knows only the two arenas, so PvP setups are marked in their data; add 'pvp' to the column when the server must tell them apart.
 */
export async function saveSetups(setups) {
  const rows = await api('POST', 'setups', { setups: setups.map((s) => ({
    name: s.name.trim().slice(0, 90), arena: IS_PVP ? 'none' : ARENA,
    // The win chance shown when saving, to compare with the real results in Arena History
    data: { ...setupData(s), ...(IS_PVP && { pvp: true }), predicted: s.matchups ? averageWinPct(s) : s.predicted },
  })) });
  saved.list.unshift(...rows.map(setupFromRow).filter(Boolean).reverse());
  savedChanged();
}

export function setupFromRow({ id, number, name, data, createdAt }) {
  return normalizeSetup({ ...data, id, number, name, savedAt: createdAt });
}

export function filterBar(prefix, { rarity = false } = {}) {
  const options = (list) => list.map((value) => `<option>${escapeHtml(value)}</option>`).join('');
  return `
    <div class="filter-bar" id="${prefix}Filters">
      <input type="search" data-filter="name" placeholder="Name" aria-label="Name" />
      <input type="number" data-filter="min" min="1" placeholder="Min level" aria-label="Min level" />
      <input type="number" data-filter="max" min="1" placeholder="Max level" aria-label="Max level" />
      <select data-filter="stat" aria-label="Stat"><option value="">Any stat</option>${STATS.map((s) => `<option value="${s}">Has ${STAT_LABELS[s]}, highest first</option>`).join('')}</select>
      ${rarity ? `<select data-filter="rarity" aria-label="Rarity"><option value="">Any rarity</option>${options([...new Set(dataset.items.map((it) => it.rarity))].sort())}</select>` : ''}
    </div>`;
}

/** Entries of { name, level, stats, rarity? } that pass a filter bar, sorted by its stat. */
export function applyFilters(prefix, entries) {
  const value = (name) => document.querySelector(`#${prefix}Filters [data-filter="${name}"]`)?.value.trim() ?? '';
  const [name, stat, rarity] = [value('name').toLowerCase(), value('stat'), value('rarity')];
  const [min, max] = [Number(value('min')) || 0, Number(value('max')) || Infinity];
  const shown = entries.filter((e) => e.name.toLowerCase().includes(name) && e.level >= min && e.level <= max
    && (!stat || e.stats[stat] > 0) && (!rarity || e.rarity === rarity));
  return stat ? shown.sort((a, b) => b.stats[stat] - a.stats[stat]) : shown;
}

export function openItemPicker(slot, maxLevel, hellForgeLevel, onPick) {
  const entries = dataset.items.map((it) => ({ id: `catalog_${it.id}`, slot: it.slot, level: it.level }))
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
  window.Site.steppers(document.getElementById('pickerFilterSlot'));
  document.getElementById('pickerFilters').addEventListener('input', render);
  pickItem = (id) => { const { stats, ...item } = entries.find((it) => it.id === id); onPick(item); };
  render();
  document.getElementById('itemPicker').showModal();
}

document.getElementById('itemPicker').addEventListener('click', (e) => {
  const id = e.target.closest('[data-pick]')?.dataset.pick;
  if (!id && !e.target.closest('#pickerClose')) return;
  document.getElementById('itemPicker').close();
  if (id) pickItem(id);
});
