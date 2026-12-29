/** Starts the arena page: loads the tabs of the page that is open, then the account's own data. The tabs' code is in tab-*.js, what they share in arena-core.js. */
import { ARENA, IS_PVP, api, attempt, dataset, escapeHtml, formatNumber, saved, savedChanged, setupFromRow, showToast } from './arena-core.js';
import './tab-builder.js';
import './tab-saved.js';

if (IS_PVP) {
  await import('./tab-pvp.js');
  document.querySelector('[data-tab="pvpTab"]').click();
} else await Promise.all([import('./tab-optimizer.js'), import('./tab-tournament.js'), import('./tab-explorer.js')]);

document.getElementById('datasetCountBadge').textContent = `${formatNumber(dataset.sets.length)} sets, ${formatNumber(dataset.items.length)} items`;
if (dataset.unverified > 0) {
  const notice = document.getElementById('catalogNotice');
  notice.textContent = `${formatNumber(dataset.unverified)} items, and the sets they belong to, are left out because GoGon has not read their Defense and Damage from the Guide yet.`;
  notice.classList.remove('hidden');
}
document.addEventListener('savedsetups', () => window.ArenaTracker.setSetups(saved.list));
await window.ArenaTracker.start({ api, attempt, escapeHtml, showToast, arena: ARENA });
await attempt(async () => {
  const rows = (await api('GET', 'setups')).filter((row) => (row.data.pvp ? 'pvp' : row.arena) === ARENA);
  saved.list = rows.map(setupFromRow).filter(Boolean);
  const unusable = rows.length - saved.list.length;
  document.getElementById('savedNotice').textContent = unusable > 0 ? `${unusable} saved setups are not shown because the item list no longer has one of their sets.` : '';
});
savedChanged();
