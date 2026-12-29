'use strict';

/** Arena history: which setup was used in which arena, win or loss, and the master user's view of every account. */
window.ArenaTracker = (() => {
  let page; // { api, attempt, escapeHtml, showToast, arena } from app.js
  let accounts = [];
  const byId = (id) => document.getElementById(id);

  function record(list) {
    const wins = list.filter((r) => r.outcome === 'win').length;
    const losses = list.filter((r) => r.outcome === 'loss').length;
    return recordText(wins, losses, list.length - wins - losses);
  }
  function recordText(wins, losses, pending) {
    const played = wins + losses;
    return `${wins} W / ${losses} L${played > 0 ? ` (${((wins / played) * 100).toFixed(0)}% wins)` : ''}${pending > 0 ? `, ${pending} pending` : ''}`;
  }

  /** Renders results with filters into `root`; entries can be changed only when `editable`. */
  function showHistory(root, title, results, editable) {
    const esc = page.escapeHtml;
    root.innerHTML = `
      <h2>${esc(title)}</h2>
      <div class="filter-bar">
        <input type="search" data-filter="text" placeholder="Arena ID, setup or set name" aria-label="Arena ID, setup or set name" />
        <select data-filter="outcome" aria-label="Result"><option value="">Any result</option><option value="win">Wins</option><option value="loss">Losses</option><option value="pending">Pending</option></select>
        <select data-filter="arena" aria-label="Arena type"><option value="">Both arenas</option><option value="none">No Moves</option><option value="moves">With Moves</option></select>
      </div>
      <p><strong data-total></strong></p>
      <div class="table-wrapper"><table class="data-table"><thead><tr><th>Setup</th><th title="Calculated when the setup was saved: its chance to win one fight against the strongest opponents. Winning an arena takes several fights in a row.">Predicted, per fight</th><th>Arenas won / lost</th></tr></thead><tbody data-setups></tbody></table></div>
      <div class="table-wrapper"><table class="data-table"><thead><tr><th>Arena ID</th><th>Arena</th><th>Setup</th><th>Recorded</th><th>Result</th></tr></thead><tbody data-results></tbody></table></div>`;
    const setupHtml = ({ number, name, data }) => `<strong>#${number}</strong> ${esc(name)}<div class="muted">${esc((data.sets ?? []).map((s) => s.name).join(' + '))}</div>`;
    const resultHtml = ({ id, outcome }) => !editable ? { win: 'Win', loss: 'Loss', pending: 'Pending' }[outcome]
      : `${[['win', 'Win'], ['loss', 'Loss'], ['pending', 'Pending']].map(([value, label]) => `<button class="btn btn-sm ${value === outcome ? 'btn-primary' : 'btn-secondary'}" data-id="${id}" data-outcome="${value}" aria-pressed="${value === outcome}">${label}</button>`).join(' ')}
        <button class="btn btn-sm btn-danger" data-id="${id}" data-remove>Delete</button>`;
    const render = () => {
      const filter = (name) => root.querySelector(`[data-filter="${name}"]`).value.trim().toLowerCase();
      const shown = results.filter((r) => (!filter('outcome') || r.outcome === filter('outcome')) && (!filter('arena') || r.setup.arena === filter('arena'))
        && [r.arenaId, `#${r.setup.number}`, r.setup.name, ...(r.setup.data.sets ?? []).map((s) => s.name)].join(' ').toLowerCase().includes(filter('text')));
      const bySetup = Map.groupBy(shown, (r) => r.setup.id);
      root.querySelector('[data-total]').textContent = shown.length > 0 ? `Total: ${record(shown)}` : 'Nothing recorded here yet.';
      root.querySelector('[data-setups]').innerHTML = [...bySetup.values()].map((list) => `<tr><td>${setupHtml(list[0].setup)}</td><td>${Number.isFinite(list[0].setup.data.predicted) ? `${list[0].setup.data.predicted.toFixed(0)}%` : '–'}</td><td>${record(list)}</td></tr>`).join('');
      root.querySelector('[data-results]').innerHTML = shown.map((r) => `
        <tr><td><strong>${r.arenaId}</strong></td><td>${r.setup.arena === 'moves' ? 'With Moves' : 'No Moves'}</td><td>${setupHtml(r.setup)}</td>
          <td>${new Date(r.createdAt).toLocaleDateString()}</td><td>${resultHtml(r)}</td></tr>`).join('');
    };
    root.querySelector('.filter-bar').addEventListener('input', render);
    render();
  }

  async function loadHistory() {
    const results = await page.api('GET', 'results');
    byId('historyCountPill').textContent = String(results.length);
    // Keep the filters while entries are being marked
    const kept = [...byId('historyView').querySelectorAll('[data-filter]')].map((el) => el.value);
    showHistory(byId('historyView'), 'My arenas', results, true);
    byId('historyView').querySelectorAll('[data-filter]').forEach((el, i) => { el.value = kept[i] ?? ''; });
    byId('historyView').querySelector('.filter-bar').dispatchEvent(new Event('input'));
  }

  function renderAccounts() {
    const text = byId('accountSearch').value.trim().toLowerCase();
    byId('accountsBody').innerHTML = accounts.filter((a) => a.username.includes(text) || a.discordUserId.includes(text)).map((a) => `
      <tr><td><strong>${page.escapeHtml(a.username)}</strong></td><td>${page.escapeHtml(a.discordUserId)}</td><td>${new Date(a.createdAt).toLocaleDateString()}</td>
        <td>${a.setups}</td><td>${recordText(a.wins, a.losses, a.pending)}</td><td><button class="btn btn-secondary btn-sm" data-account="${a.id}">History</button></td></tr>`).join('');
  }

  function bind() {
    byId('logoutButton').addEventListener('click', () => page.attempt(async () => {
      await page.api('POST', 'logout');
      window.location.reload();
    }));
    byId('resultForm').addEventListener('submit', (event) => {
      event.preventDefault();
      page.attempt(async () => {
        const arenaId = Number(byId('resultArenaId').value);
        await page.api('POST', 'results', { arenaId, setupId: Number(byId('resultSetup').value), outcome: byId('resultOutcome').value });
        byId('resultArenaId').value = '';
        await loadHistory();
        page.showToast(`Arena ${arenaId} recorded.`);
      });
    });
    byId('historyView').addEventListener('click', (event) => {
      const button = event.target.closest('[data-id]');
      if (!button) return;
      page.attempt(async () => {
        if (button.dataset.outcome) await page.api('PATCH', `results/${button.dataset.id}`, { outcome: button.dataset.outcome });
        else await page.api('DELETE', `results/${button.dataset.id}`);
        await loadHistory();
      });
    });
    byId('accountSearch').addEventListener('input', renderAccounts);
    byId('accountsBody').addEventListener('click', (event) => {
      const id = Number(event.target.closest('[data-account]')?.dataset.account);
      if (!id) return;
      page.attempt(async () => {
        const results = await page.api('GET', `accounts/${id}`);
        byId('accountHistoryView').classList.remove('hidden');
        showHistory(byId('accountHistoryView'), `History of ${accounts.find((a) => a.id === id).username}`, results, false);
      });
    });
    byId('masterTabButton').addEventListener('click', () => page.attempt(async () => {
      accounts = await page.api('GET', 'accounts');
      renderAccounts();
    }));
  }

  return {
    async start(options) {
      page = options;
      bind();
      await page.attempt(async () => {
        const me = await page.api('GET', 'me');
        byId('accountBadge').textContent = me.username;
        byId('masterTabButton').classList.toggle('hidden', !me.master);
        await loadHistory();
      });
    },
    setSetups(setups) {
      byId('resultSetup').innerHTML = setups.length > 0
        ? setups.map((s) => `<option value="${page.escapeHtml(s.id)}">#${s.number} ${page.escapeHtml(s.name)}</option>`).join('')
        : '<option value="">Save a setup first</option>';
    },
  };
})();
