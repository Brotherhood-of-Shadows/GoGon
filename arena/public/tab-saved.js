/** Saved Setups and the 1v1 simulator. */
import {
  ARENA, IS_PVP, api, applyFilters, attempt, clampNumber, escapeHtml, filterBar, forgeText, formatMoves, formatNumber, keepFields, nameHtml,
  normalizeSetup, parseImport, saveSetups, saved, savedChanged, showToast,
} from './arena-core.js';
import { openInBuilder } from './tab-builder.js';

const { simulateSingleFight } = window.ArenaEngine;
document.getElementById('savedFilterSlot').innerHTML = filterBar('saved');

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

function updateSavedSetupsUI() {
  document.getElementById('savedCountPill').textContent = String(saved.list.length);
  const container = document.getElementById('savedSetupsContainer');

  if (saved.list.length === 0) {
    container.innerHTML = `<p class="muted">No saved setups yet. ${IS_PVP ? 'Save one from Build My Own.' : 'Save a build from the Setup Optimizer tab, or press "Add strongest opponents".'}</p>`;
  } else {
    container.innerHTML = applyFilters('saved', saved.list.map((item, idx) => ({ ...item, idx, level: item.rulesSnapshot.maxLevel, stats: item.totals }))).map(({ idx, ...item }) => {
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
  const optionsHtml = saved.list.length > 0
    ? saved.list.map((s, i) => `<option value="${i}">#${s.number} ${escapeHtml(s.name)} (Att ${formatNumber(s.totals.att)} / Def ${formatNumber(s.totals.def)} / Arm ${formatNumber(s.totals.arm)} / Dam ${formatNumber(s.totals.dam)})</option>`).join('')
    : '<option value="">Add or save setups first</option>';

  selectA.innerHTML = optionsHtml;
  selectB.innerHTML = optionsHtml;
  if (saved.list.length > 1) selectB.selectedIndex = 1;
}

// --- Events ---
// Saved Setups & 1v1 Sim
document.getElementById('savedFilters').addEventListener('input', updateSavedSetupsUI);
document.getElementById('savedSetupsContainer').addEventListener('click', (e) => {
  if (e.target.dataset.savedOpen) return openInBuilder(saved.list[Number(e.target.dataset.savedOpen)]);
  const btn = e.target.closest('.delete-saved-btn');
  if (!btn) return;
  const idx = Number(btn.dataset.savedIndex);
  if (idx >= 0 && idx < saved.list.length) {
    attempt(async () => {
      const { id, name } = saved.list[idx];
      await api('DELETE', `setups/${id}`);
      saved.list = saved.list.filter((s) => s.id !== id);
      savedChanged();
      showToast(`Deleted "${name}".`);
    });
  }
});

document.getElementById('runSimulationButton').addEventListener('click', () => {
  const idxA = Number(document.getElementById('simFighterASelect').value);
  const idxB = Number(document.getElementById('simFighterBSelect').value);
  if (!saved.list[idxA] || !saved.list[idxB]) {
    showToast('Please save or load at least one setup first.');
    return;
  }
  const trials = clampNumber(document.getElementById('simTrialsInput').value, 1, 20000, 2000);

  const fighterA = saved.list[idxA];
  const fighterB = saved.list[idxB];
  const sim = runMonteCarloSimulation(fighterA, fighterB, trials, {
    baseHp: clampNumber(document.getElementById('simBaseHpInput').value, 1, 10000, 10), fatiguePct: clampNumber(document.getElementById('simFatiguePctInput').value, 0, 50, 10),
  });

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

// Saved Setups Export/Import/Presets
document.getElementById('exportSavedButton').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(saved.list, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `fallensword_setups_${{ none: 'no_moves', moves: 'with_moves', pvp: 'pvp' }[ARENA]}.json`;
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

document.addEventListener('savedsetups', updateSavedSetupsUI);
keepFields('gogon_arena_simulator', ['simTrialsInput', 'simBaseHpInput', 'simFatiguePctInput']);
