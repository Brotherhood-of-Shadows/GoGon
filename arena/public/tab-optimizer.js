/** Setup Optimizer: the strongest opponents for the rules, then your best builds against them. */
import {
  CANCELLED, GAME_ARENA, STATS, STAT_LABELS, WITH_MOVES, attempt, averageWinPct, calculateEffectiveSetStats, clampNumber, computeMatchups, dataset,
  describeStats, escapeHtml, formatMoves, formatNumber, keepFields, loadBuilds, loadMeta, nameHtml, normalizeMoves, normalizeSetup,
  openItemPicker, plusOneText, recall, remember, renderMatchups, renderMoveEditor, saveSetups, saved, setupData, showToast, sumSetupStats, toResult,
} from './arena-core.js';

let latestOptimizerResults = [];
let currentMeta = null; // { opponents: [{ setup, share, name }], bestCounter }
let latestRun = 0;

function scheduleRecalculate() {
  clearTimeout(scheduleRecalculate.timerId);
  latestRun++; // stops a calculation that is already out of date
  showStatus('Calculating…', true);
  scheduleRecalculate.timerId = setTimeout(recalculate, 400);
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
    const arena = GAME_ARENA;
    const meta = await loadMeta(rules, arena, job);
    const { results, matching } = await loadResults(rules, meta, arena, job);

    currentMeta = meta;
    latestOptimizerResults = results;
    const kind = rules.focus.length > 0 ? rules.focus.map((s) => STAT_LABELS[s]).join(' + ') : 'overall';
    document.getElementById('resultsHeading').textContent = `Best ${kind} builds, level ${rules.maxLevel}, ${WITH_MOVES ? 'With Moves arena' : 'No Moves arena'}`;
    showStatus(`${results.length} shown from ${formatNumber(matching)} matching builds, ranked by win chance against the ${meta.opponents.length} strongest opponents below.${WITH_MOVES ? '' : ' These opponents are the best there are, so about 50% is already excellent.'}`, false);
    renderMeta();
    renderOptimizerCards();
  } catch (error) {
    if (error === CANCELLED) return;
    console.error(error);
    clearResults(`Calculation failed: ${error.message}`);
  }
}

/** Your best builds against `meta`: { results, matching }, stored in this browser. */
async function loadResults(rules, meta, arena, job) {
  const key = JSON.stringify([meta.id, rules], (_, value) => (value instanceof Set ? [...value] : value));
  if (!recall(key)) {
    job.progress('Finding your builds');
    const mine = await loadBuilds(rules, rules, job);
    const others = STATS.filter((s) => !rules.focus.includes(s));
    const wanted = mine.filter(({ totals }) => matchesStyle(totals, rules.style) && (rules.focus.length === 0
      || Math.min(...rules.focus.map((s) => totals[s])) > Math.max(0, ...others.map((s) => totals[s]))));

    let results = [];
    if (wanted.length > 0) {
      const myMoves = WITH_MOVES ? dataset.moves.map((m) => m.id).filter((id) => !rules.blockedMoves.has(id)) : null;
      const best = await window.ArenaEngine.findBestBuilds(wanted, meta.opponents, myMoves, arena, WITH_MOVES ? 6 : 12, 150, job);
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

// Refresh a card after its +1 item or moves changed
function recomputeResult(result) {
  const { hellForgeLevel } = result.rulesSnapshot;
  result.totals = sumSetupStats(result.sets, hellForgeLevel, result.customItemsBySlot);
  result.matchups = computeMatchups(result, currentMeta.opponents, GAME_ARENA);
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
  const wanted = indexes.map((i) => currentMeta.opponents[i]).filter(({ setup }) => !saved.list.some((s) => same(s, setup)))
    .map(({ setup, name }) => ({ ...setup, name: `Lvl ${setup.rulesSnapshot.maxLevel} ${name}` }));
  if (wanted.length > 0) await saveSetups(wanted);
  showToast(wanted.length > 0 ? `Saved ${wanted.length} setups.` : 'Already saved.');
}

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

// --- Events ---
// Any rule change recalculates everything that depends on it
const controls = document.getElementById('optimizerControls');
controls.addEventListener('input', scheduleRecalculate);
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
    showToast(`Saved as setup #${saved.list[0].number}.`);
  });
});

document.getElementById('ownedMovesGroup').innerHTML = dataset.moves.filter((m) => m.id !== window.ArenaEngine.MOVE.BASIC).map((m) =>
  `<label class="checkbox-label" title="${escapeHtml(m.baseDescription)}"><input type="checkbox" value="${escapeHtml(m.id)}" checked /> ${escapeHtml(m.name)}</label>`).join('');
keepFields('gogon_arena_optimizer', ['minEquipLevelInput', 'maxEquipLevelInput', 'hellForgeSelect', 'excludeSetsInput']);
const skippedInput = document.getElementById('excludeSetsInput');
if (skippedInput.value) skippedInput.closest('details').open = true; // an active skip must be visible to be removed
recalculate();
