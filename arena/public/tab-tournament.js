/** Tournament Meta: brackets of 8 to 16 players between saved setups. */
import {
  clampNumber, computeWinRate, escapeHtml, formatNumber, keepFields, saved, showToast,
} from './arena-core.js';

const { computeNashEquilibrium1v1 } = window.ArenaEngine;
let latestGeneratedLobbies = [];
const tournamentFieldValues = new Map(); // setup id -> opponents, or weight
const tourneyArena = () => ({
  baseHp: clampNumber(document.getElementById('tourneyBaseHpInput').value, 1, 10000, 10), fatiguePct: clampNumber(document.getElementById('tourneyFatiguePctInput').value, 0, 50, 10),
});

function shuffleInPlace(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = array[i];
    array[i] = array[j];
    array[j] = tmp;
  }
  return array;
}

function readPlayerCount() {
  return Math.floor(clampNumber(document.getElementById('tourneyPlayersInput').value, 8, 16, 8));
}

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

function distributeFieldEvenly() {
  const totalPlayers = readPlayerCount();
  const mode = document.getElementById('tourneyFieldModeSelect').value;
  const n = saved.list.length;
  if (n === 0) return;

  tournamentFieldValues.clear();
  if (mode === 'counts') {
    const opponentsNeeded = totalPlayers - 1;
    const base = Math.floor(opponentsNeeded / n);
    let remainder = opponentsNeeded % n;
    saved.list.forEach((s) => {
      const val = base + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder--;
      tournamentFieldValues.set(s.id, val);
    });
  } else {
    const evenPct = Math.round((100 / n) * 10) / 10;
    saved.list.forEach((s) => tournamentFieldValues.set(s.id, evenPct));
  }
  renderTournamentFieldTable();
}

function updateFieldCompositionSummary() {
  const totalPlayers = readPlayerCount();
  const mode = document.getElementById('tourneyFieldModeSelect').value;
  const opponentsNeeded = totalPlayers - 1;
  let sum = 0;
  saved.list.forEach((s) => {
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
  if (saved.list.length === 0) {
    container.innerHTML = '<p class="muted">Save at least 2 setups first, or press "Add strongest opponents" above.</p>';
    document.getElementById('fieldCompositionSummary').textContent = '';
    return;
  }

  const mode = document.getElementById('tourneyFieldModeSelect').value;
  const totalPlayers = readPlayerCount();
  if (tournamentFieldValues.size === 0) {
    const opponentsNeeded = totalPlayers - 1;
    const base = Math.floor(opponentsNeeded / saved.list.length);
    let rem = opponentsNeeded % saved.list.length;
    saved.list.forEach((s) => {
      const val = mode === 'counts' ? base + (rem-- > 0 ? 1 : 0) : Math.round((100 / saved.list.length) * 10) / 10;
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
        ${saved.list.map((s) => {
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
  const shortLabels = saved.list.map((_, i) => `S${i + 1}`);
  document.getElementById('pairwiseMatrixContainer').innerHTML = `
    <table class="data-table">
      <thead>
        <tr>
          <th>Setup (Row vs Col)</th>
          ${saved.list.map((s, i) => `<th title="${escapeHtml(s.name)}" style="text-align:center;">${shortLabels[i]}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${saved.list.map((rowSetup, i) => `
          <tr>
            <td><strong>${shortLabels[i]}:</strong> ${escapeHtml(rowSetup.name)}</td>
            ${saved.list.map((_, j) => {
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
  if (saved.list.length < 2) {
    showToast('Please save at least 2 setups first.');
    return;
  }

  const totalPlayers = readPlayerCount();
  const pairwiseTrials = clampNumber(document.getElementById('tourneyPairwiseTrialsInput').value, 100, 5000, 500);
  const numLobbies = clampNumber(document.getElementById('tourneyLobbiesInput').value, 50, 2000, 300);
  const arena = tourneyArena();
  const numOpponents = totalPlayers - 1;
  const n = saved.list.length;

  const startTime = performance.now();
  const matrix = computePairwiseMatrix(saved.list, pairwiseTrials, arena);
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
      label: formatLobbyCounts(counts, saved.list),
      bestName: saved.list[lobbyScores[0].idx].name,
      bestWinPct: lobbyScores[0].winPct,
      runnerUpName: saved.list[lobbyScores[1].idx].name,
      runnerUpWinPct: lobbyScores[1].winPct,
    });
  }

  const leaderboard = saved.list.map((s, i) => ({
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
    `<strong>${totalPlayers}-Player Bracket Nash Equilibrium (${numOpponents} Opponents):</strong> ${escapeHtml(formatLobbyCounts(nashCounts, saved.list))}`;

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
  if (saved.list.length < 2) {
    showToast('Please save at least 2 setups first.');
    return;
  }

  const totalPlayers = readPlayerCount();
  const mode = document.getElementById('tourneyFieldModeSelect').value;
  const pairwiseTrials = clampNumber(document.getElementById('tourneyPairwiseTrialsInput').value, 100, 5000, 500);
  const numBrackets = clampNumber(document.getElementById('tourneyBracketsInput').value, 500, 25000, 5000);
  const arena = tourneyArena();
  const opponentsNeeded = totalPlayers - 1;

  const fixedOpponents = [];
  const weights = saved.list.map((s) => Math.max(0, Number(tournamentFieldValues.get(s.id) || 0)));

  if (mode === 'counts') {
    saved.list.forEach((s, idx) => {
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
  const matrix = computePairwiseMatrix(saved.list, pairwiseTrials, arena);

  const leaderboard = saved.list.map((setup, idx) => {
    let weighted1v1 = 0;
    for (let j = 0; j < saved.list.length; j++) {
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

// --- Events ---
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
  saved.list.forEach((s) => tournamentFieldValues.set(s.id, 0));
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

document.addEventListener('savedsetups', () => { tournamentFieldValues.clear(); renderTournamentFieldTable(); });
keepFields('gogon_arena_tournament', ['tourneyBaseHpInput', 'tourneyFatiguePctInput', 'tourneyPlayersInput', 'tourneyPairwiseTrialsInput', 'tourneyLobbiesInput', 'tourneyBracketsInput']);
