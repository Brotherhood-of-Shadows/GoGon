/** Set Explorer and Arena Moves. */
import {
  clampNumber, dataset, escapeHtml, formatNumber, keepFields, nameHtml,
} from './arena-core.js';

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

// --- Events ---
// Explorer & Moves
['explorerSearchInput', 'explorerMinLevelInput', 'explorerMaxLevelInput', 'explorerRaritySelect', 'explorerSlotSelect', 'explorerSortSelect']
  .forEach((id) => document.getElementById(id).addEventListener('input', renderExplorerTable));
document.getElementById('movesSearchInput').addEventListener('input', renderMovesTable);
document.getElementById('movesCategorySelect').addEventListener('change', renderMovesTable);
document.getElementById('downloadMovesCsvButton').addEventListener('click', downloadMovesAsCsv);

keepFields('gogon_arena_explorer', ['explorerMinLevelInput', 'explorerMaxLevelInput']);
renderExplorerTable();
renderMovesTable();
