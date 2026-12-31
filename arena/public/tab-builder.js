/** Build My Own: choose sets and items, and see how the result does. */
import {
  ARENA, CANCELLED, GAME_ARENA, IS_PVP, MAX_FORGE, STATS, STAT_LABELS, WITH_MOVES, attempt, averageWinPct, calculateEffectiveSetStats, clampNumber,
  computeMatchups, computeWinRate, dataset, describeStats, escapeHtml, formatNumber, gearHtml, itemsById, keepFields, loadMeta, nameHtml, normalizeItem,
  normalizeMoves, normalizeSetup, openItemPicker, plusOneStats, rarityClass, renderMatchups, renderMoveEditor, saveSetups, saved, settings, showToast, wornLayout,
} from './arena-core.js';

const { completeSets, MOVE } = window.ArenaEngine;
const { between, el, table } = window.Site;
const BUILDER_KEY = `gogon_arena_builder_${ARENA}`;
const levelInput = document.getElementById('builderLevel');
const forgeInput = document.getElementById('builderOpponentForge');
const epicsInput = document.getElementById('builderEpics');
export const equipped = new Map(); // slot -> { item, forge }
let builderMoves = WITH_MOVES ? new Array(10).fill(MOVE.BASIC) : null;
let compareId = ''; // id of the saved setup it is compared with
let meta = null; // { maxLevel, hellForgeLevel, epics, opponents }
let problem = '';
let latestRun = 0;

const equip = (slot, item) => equipped.set(slot, { item, forge: MAX_FORGE });

/** Every set whose slots are all free, with sortable stats. */
function openSetPicker() {
  const form = document.getElementById('setPickerFilters');
  const total = (s) => STATS.reduce((sum, stat) => sum + s.stats[stat], 0);
  const sets = dataset.sets.filter((s) => !s.slots.some((slot) => equipped.has(slot))).map((s) => ({ ...s, stats: calculateEffectiveSetStats(s, MAX_FORGE) }));
  const current = builtSetup(builderRules())?.totals ?? { att: 0, def: 0, arm: 0, dam: 0, hp: 0 };
  const withSet = (s) => Object.fromEntries(STATS.map((stat) => [stat, current[stat] + s.stats[stat]]));
  const mine = document.getElementById('setPickerMine');
  mine.checked = equipped.size > 0;
  mine.closest('label').hidden = equipped.size === 0;
  const rules = builderRules();
  const opponents = opponentsFor(rules);
  const winPcts = new Map();
  let run = 0;
  /** Fills in the win chances of the listed sets, a little at a time so the page stays usable. */
  async function work(rows) {
    const mineRun = ++run;
    const status = document.getElementById('setPickerWins');
    if (IS_PVP) return;
    if (!opponents) { status.textContent = rules.maxLevel === null ? 'Enter your max equip level above to see win chances.' : 'The strongest opponents are still being calculated. Open this list again for win chances.'; return; }
    const todo = rows.filter((s) => s.level <= rules.maxLevel && !winPcts.has(s.id));
    let paused = Date.now();
    for (const [i, s] of todo.entries()) {
      winPcts.set(s.id, averageWinPct({ matchups: computeMatchups({ totals: withSet(s), moves: builderMoves }, opponents, GAME_ARENA, 60) }));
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
    ...(IS_PVP ? [] : [{ key: 'win', label: 'Win chance', value: (s) => winPcts.get(s.id) ?? null, cell: (s) => (winPcts.has(s.id) ? `${winPcts.get(s.id).toFixed(0)}%` : '–') }]),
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
  form.elements.max.value = builderRules().maxLevel ?? '';
  form.oninput = () => work(render());
  document.getElementById('setPicker').showModal();
  work(render());
}

/** The equipped items as a setup, with its win chances once the opponents for these rules are known; null when empty. */
export function builtSetup(rules) {
  const { maxLevel, hellForgeLevel } = rules;
  const worn = [...equipped.values()].map(({ item }) => item);
  const sets = completeSets(dataset.sets, new Set(worn.filter((it) => itemsById.has(it.id)).map((it) => itemsById.get(it.id).id)));
  const inSet = new Set(sets.flatMap((s) => s.slots));
  const setup = normalizeSetup({ name: 'My build', sets, moves: builderMoves, rulesSnapshot: { maxLevel: maxLevel ?? Math.max(1, ...worn.map((it) => it.level)), hellForgeLevel },
    forgeBySlot: Object.fromEntries([...equipped].filter(([, { item }]) => itemsById.has(item.id)).map(([slot, { forge }]) => [slot, forge])),
    customItemsBySlot: Object.fromEntries([...equipped].filter(([slot]) => !inSet.has(slot)).map(([slot, { item }]) => [slot, item])) });
  const opponents = opponentsFor(rules);
  return setup && opponents && worn.every((it) => it.level <= maxLevel) ? { ...setup, matchups: computeMatchups(setup, opponents, GAME_ARENA) } : setup;
}

/** The strongest opponents, or null while they are not worked out for these rules. */
const opponentsFor = ({ maxLevel, hellForgeLevel, epics }) => (meta?.maxLevel === maxLevel && meta.hellForgeLevel === hellForgeLevel && meta.epics === epics ? meta.opponents : null);

const builderRules = () => ({ maxLevel: clampNumber(levelInput.value, 1, 10000, null), hellForgeLevel: Number(forgeInput.value), epics: epicsInput.value === 'yes' });

/** Works out this tab's own strongest opponents, once the tab is open. */
async function refreshOpponents() {
  const run = ++latestRun; // stops a calculation that is already out of date
  const rules = builderRules();
  problem = '';
  if (IS_PVP || rules.maxLevel === null || opponentsFor(rules) || !document.getElementById('builderTab').classList.contains('active')) return;
  const job = { check() { if (run !== latestRun) throw CANCELLED; }, progress() {} };
  try {
    const { opponents } = await loadMeta(rules, GAME_ARENA, job);
    job.check();
    meta = { ...rules, opponents };
  } catch (error) {
    if (error === CANCELLED) return;
    console.error(error);
    problem = `Win chances failed: ${error.message}`;
  }
  renderBuilder();
}

/** Keeps what is worn, so a refresh loses nothing. */
const saveBuilder = () => settings.save(BUILDER_KEY, { worn: [...equipped], moves: builderMoves });

/** Puts a setup in Build My Own. Saving it there makes a new setup, so the history of the old one stays true. */
export function openInBuilder(setup) {
  equipped.clear();
  const forge = (slot) => setup.forgeBySlot?.[slot] ?? setup.rulesSnapshot.hellForgeLevel;
  const wear = (slot, item) => equipped.set(slot, { item: plusOneStats(item, 0), forge: forge(slot) });
  for (const piece of setup.sets.flatMap((s) => s.pieces)) wear(piece.slot, { id: `catalog_${piece.id}` });
  for (const [slot, item] of Object.entries(setup.customItemsBySlot)) wear(slot, item);
  if (setup.moves) builderMoves = setup.moves.slice();
  levelInput.value = setup.rulesSnapshot.maxLevel;
  levelInput.dispatchEvent(new Event('input'));
  document.querySelector('[data-tab="builderTab"]').click();
  window.scrollTo(0, 0);
}

export function renderBuilder() {
  saveBuilder();
  const rules = builderRules();
  const setup = builtSetup(rules);
  const tooHigh = [...equipped.values()].map(({ item }) => item).filter((it) => it.level > (rules.maxLevel ?? Infinity));
  const status = !setup ? 'Nothing equipped yet.'
    : rules.maxLevel === null && !IS_PVP ? 'Enter your max equip level above to see win chances.'
      : tooHigh.length > 0 ? `Above your max level ${rules.maxLevel}: ${tooHigh.map((it) => `${it.name} (${it.level})`).join(', ')}.`
        : IS_PVP ? 'Stats without buffs. Beat a Player shows how this setup does against an opponent.'
          : setup.matchups ? `Wins ${averageWinPct(setup).toFixed(0)}% overall against the strongest level ${rules.maxLevel} opponents` : problem || 'Calculating the strongest opponents…';
  const worn = new Map([...equipped].map(([slot, { item, forge }]) => [slot, plusOneStats(item, forge)]));
  const other = saved.list.find((s) => s.id === compareId);
  document.getElementById('builderView').innerHTML = `
    <div class="setup-card-top">
      <strong role="status">${escapeHtml(status)}</strong>
      ${setup ? '<button class="btn btn-primary btn-sm" data-builder-save>Save Setup</button>' : ''}
    </div>
    ${setup?.matchups ? renderMatchups(setup) : ''}
    ${renderMoveEditor({ moves: builderMoves }, 0)}
    ${wornLayout(gearHtml(worn, (slot) => equipped.get(slot).forge), `
      <thead><tr><th>Slot</th><th aria-label="Icon"></th><th>Lvl</th><th>Item</th><th>Hell Forge
        ${worn.size > 0 ? `<select data-builder-forge-all aria-label="Hell Forge of all items"><option value="">All…</option>${Array.from({ length: MAX_FORGE + 1 }, (_, level) => `<option>${level}</option>`).join('')}</select>` : ''}</th>${STATS.map((s) => `<th class="stat-${s}">${STAT_LABELS[s]}</th>`).join('')}<th></th></tr></thead>
      <tbody>${dataset.slots.map((slot) => {
        const item = worn.get(slot);
        const forge = equipped.get(slot)?.forge;
        return `<tr><td><span class="slot-pill">${slot}</span></td>
          <td><span class="item-icon">${itemsById.has(item?.id) ? `<img src="https://cdn2.fallensword.com/items/${itemsById.get(item.id).id}.gif" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}</span></td>
          <td>${item?.level ?? ''}</td><td>${item ? nameHtml(item) : '<span class="muted">Empty</span>'}</td>
          <td>${!item ? '' : !itemsById.has(item.id) ? '<span class="muted">Included</span>' : `<select data-builder-forge="${slot}" aria-label="Hell Forge of ${slot}">${Array.from({ length: MAX_FORGE + 1 }, (_, level) => `<option ${level === forge ? 'selected' : ''}>${level}</option>`).join('')}</select>`}</td>
          ${STATS.map((s) => `<td>${item ? formatNumber(item[s]) : ''}</td>`).join('')}
          <td><button class="btn btn-secondary btn-sm" data-builder-pick="${slot}" aria-label="Choose ${slot}">Choose…</button>
            ${item ? `<button class="btn btn-secondary btn-sm" data-builder-remove="${slot}" aria-label="Remove ${slot}">Remove</button>` : ''}</td></tr>`;
      }).join('')}</tbody>
      ${setup ? `<tfoot>${setup.sets.map((set) => `<tr><th colspan="5" scope="row">Set bonus: ${nameHtml(set)}</th>${STATS.map((s) => `<td class="stat-${s}">${formatNumber(set.bonus[s])}</td>`).join('')}<td><button class="btn btn-secondary btn-sm" data-builder-remove-set="${set.id}" aria-label="Remove ${escapeHtml(set.name)}">Remove set</button></td></tr>`).join('')}</tfoot>` : ''}`, setup?.totals)}
    ${setup ? compareControl(setup, other) : ''}`;
}

function compareRows(setup, other) {
  const row = (label, cell) => `<tr><th scope="row">${label}</th>${STATS.map(cell).join('')}</tr>`;
  return `<div class="table-wrapper"><table class="data-table"><thead><tr><th></th>${STATS.map((s) => `<th class="stat-${s}">${STAT_LABELS[s]}</th>`).join('')}</tr></thead><tbody>${row(`#${other.number} ${escapeHtml(other.name)}`, (s) => `<td>${formatNumber(other.totals[s])}</td>`)}${
    row('Your build has', (s) => {
      const more = setup.totals[s] - other.totals[s];
      return `<td class="${more > 0 ? 'text-ok' : more < 0 ? 'text-warn' : 'muted'}">${more > 0 ? '+' : ''}${formatNumber(more)}</td>`;
    })}</tbody></table></div>`;
}

function compareControl(setup, other) {
  const versus = other && !IS_PVP && computeWinRate(setup, other, 2000, GAME_ARENA) * 100;
  const theirs = other && setup.matchups && averageWinPct({ matchups: computeMatchups(other, opponentsFor(builderRules()), GAME_ARENA) });
  return `
    <div class="compare">
      <label>Compare with <select data-builder-compare><option value="">a saved setup…</option>${saved.list.map((s) => `<option value="${escapeHtml(s.id)}" ${s === other ? 'selected' : ''}>#${s.number} ${escapeHtml(s.name)}</option>`).join('')}</select></label>
      ${other ? compareRows(setup, other) : ''}
      ${other && !IS_PVP ? `<p>Your build wins <strong>${versus.toFixed(0)}%</strong> of fights against #${other.number}.${setup.matchups ? ` Against the strongest opponents, yours wins <strong>${averageWinPct(setup).toFixed(0)}%</strong> and #${other.number} wins <strong>${theirs.toFixed(0)}%</strong>.` : ''}</p>` : ''}
    </div>`;
}

// --- Events ---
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
  const rules = builderRules();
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
    const name = prompt('Enter a name for this setup:', `My lvl ${setup.rulesSnapshot.maxLevel} ${describeStats(setup.totals)}`)?.trim();
    if (name) attempt(async () => {
      await saveSetups([{ ...setup, name }]);
      showToast(`Saved as setup #${saved.list[0].number}.`);
    });
  }
});

levelInput.addEventListener('input', rulesChanged);
forgeInput.addEventListener('input', rulesChanged);
epicsInput.addEventListener('input', rulesChanged);
function rulesChanged() {
  latestRun++;
  renderBuilder();
  clearTimeout(rulesChanged.timerId);
  rulesChanged.timerId = setTimeout(refreshOpponents, 400);
}
document.querySelector('[data-tab="builderTab"]').addEventListener('click', refreshOpponents);
document.addEventListener('savedsetups', renderBuilder);

keepFields(`${BUILDER_KEY}_rules`, ['builderLevel', 'builderOpponentForge', 'builderEpics']);
const { worn = [], moves } = settings.load(BUILDER_KEY);
for (const [slot, { item, forge }] of worn) {
  const known = normalizeItem(item);
  if (known?.slot === slot) equipped.set(slot, { item: plusOneStats(known, 0), forge });
}
if (WITH_MOVES) builderMoves = normalizeMoves(moves) ?? builderMoves;
renderBuilder();
