'use strict';

/** Arena History: your own arenas, every player's record per arena type, and the fights of an arena. All of it comes from the bot's tracker. */
(() => {
  const { el, get, send, table, show } = window.Site;
  const byId = (id) => document.getElementById(id);
  const view = byId('view');
  const type = byId('arenaType');
  const dialog = byId('details');
  const yesNo = (value) => (value ? 'Yes' : 'No');
  const day = (iso) => new Date(iso).toLocaleDateString();
  const pct = (wins, losses) => (wins + losses > 0 ? (wins / (wins + losses)) * 100 : null);
  const arenaPct = (p) => pct(p.arenasWon, p.arenas - p.arenasWon);
  const record = (wins, losses) => `${show(wins)} won, ${show(losses)} lost${wins + losses > 0 ? ` (${pct(wins, losses).toFixed(0)}% wins)` : ''}`;
  const sum = (list, key) => list.reduce((total, entry) => total + entry[key], 0);
  const button = (text, onclick, look = 'btn-secondary') => el('button', { type: 'button', className: `btn btn-sm ${look}`, onclick }, text);
  let me; // { username, master, playerId }
  let open = 'mine';
  let latest = 0;
  let minArenas = 10; // one arena won out of one is 100%, which would lead the list

  function toast(message) {
    const banner = byId('toastBanner');
    (dialog.open ? dialog : document.querySelector('main')).prepend(banner); // a dialog covers the page
    banner.textContent = message;
    banner.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => banner.classList.add('hidden'), 3400);
  }
  async function attempt(action) {
    try { await action(); } catch (error) { toast(error.message); }
  }

  // --- Lists ---
  /** A sortable table that draws itself again. */
  function list(columns, rows, sort, empty) {
    if (rows.length === 0) return el('p', { className: 'empty' }, empty);
    const root = el('div');
    const state = { sort, descending: true };
    const draw = () => table(root, { columns, rows, state, onSort: draw });
    draw();
    return root;
  }
  const playerButton = ({ id, name }) => button(name, () => openPlayer(id, name));
  const arenaColumns = [
    { key: 'id', label: 'Arena', value: (a) => a.id, cell: (a) => button(String(a.id), () => openArena(a.id)) },
    { key: 'players', label: 'Players', value: (a) => a.players },
    { key: 'specials', label: 'Moves', value: (a) => yesNo(a.specials) },
    { key: 'hellforge', label: 'Hell Forge', value: (a) => yesNo(a.hellforge) },
    { key: 'epic', label: 'Epics', value: (a) => yesNo(a.epic) },
    { key: 'level', label: 'Max level', value: (a) => a.level },
  ];
  const winnerColumn = { key: 'winner', label: 'Winner', text: true, value: (a) => a.winner.name, cell: (a) => playerButton(a.winner) };
  const dateColumn = { key: 'date', label: 'Seen', value: (a) => a.trackedAt, cell: (a) => day(a.trackedAt) };
  const ownColumns = [
    { key: 'fights', label: 'Fights won / lost', value: (a) => a.wins, cell: (a) => `${a.wins} / ${a.losses}` },
    { key: 'result', label: 'Result', value: (a) => yesNo(a.losses === 0), cell: (a) => el('strong', { className: a.losses === 0 ? 'text-ok' : 'text-warn' }, a.losses === 0 ? 'Won' : 'Lost') },
  ];

  const typeQuery = () => new URLSearchParams([...new FormData(type)].filter(([, value]) => value !== ''));
  function ofType(a) {
    const want = Object.fromEntries(typeQuery());
    return (!want.players || a.players === Number(want.players)) && ['specials', 'hellforge', 'epic'].every((key) => !want[key] || Number(a[key]) === Number(want[key]))
      && (!want.min || a.level >= Number(want.min)) && (!want.max || a.level <= Number(want.max));
  }
  const totals = (p) => el('p', {}, el('strong', {}, `Fights: ${record(p.wins, p.losses)}. Arenas: ${show(p.arenasWon)} won of ${show(p.arenas)}${p.arenas > 0 ? ` (${arenaPct(p).toFixed(2)}%)` : ''}.`), p.arenas > p.newest.length ? ` The newest ${p.newest.length} are listed.` : '');

  // --- One player: arenas, and for an account the setups worn ---
  const setupName = (setup) => `#${setup.number} ${setup.name}`;
  /** Fights won with each setup, next to the chance it was saved with. */
  function setupTable(results) {
    const groups = [...Map.groupBy(results.filter((r) => r.arena && ofType(r.arena)), (r) => r.setup.id).values()].map((group) => {
      const arenas = group.map((r) => r.arena);
      return { setup: group[0].setup, wins: sum(arenas, 'wins'), losses: sum(arenas, 'losses'), arenas: arenas.length, won: arenas.filter((a) => a.losses === 0).length };
    });
    return groups.length === 0 ? null : [el('h3', {}, 'Setups used'), list([
      { key: 'setup', label: 'Setup', value: (g) => g.setup.number, cell: (g) => el('strong', {}, setupName(g.setup)) },
      { key: 'predicted', label: 'Predicted per fight', value: (g) => g.setup.data.predicted ?? null, cell: (g) => (Number.isFinite(g.setup.data.predicted) ? `${g.setup.data.predicted.toFixed(0)}%` : '–') },
      { key: 'real', label: 'Real', value: (g) => pct(g.wins, g.losses), cell: (g) => record(g.wins, g.losses) },
      { key: 'arenas', label: 'Arenas won', value: (g) => g.won, cell: (g) => `${g.won} of ${g.arenas}` },
    ], groups, 'setup')];
  }
  /** Entries without a tracked arena of the account's player, such as those typed in before arenas were tracked. */
  function oldEntries(results, editable) {
    const old = results.filter((r) => !r.arena);
    return old.length === 0 ? null : el('details', { className: 'more' }, el('summary', {}, `Other recorded arenas (${old.length})`), list([
      { key: 'arena', label: 'Arena', value: (r) => r.arenaId, cell: (r) => String(r.arenaId) },
      { key: 'setup', label: 'Setup', value: (r) => r.setup.number, cell: (r) => setupName(r.setup) },
      { key: 'outcome', label: 'Result', text: true, value: (r) => ({ win: 'Win', loss: 'Loss', pending: 'Not known' })[r.outcome] },
      ...(editable ? [{ key: 'delete', label: '', value: () => null, cell: (r) => button('Delete', () => attempt(async () => { await send('DELETE', `results/${r.id}`); await load(); }), 'btn-danger') }] : []),
    ], old, 'arena'));
  }

  function linkForm() {
    const input = el('input', { type: 'number', id: 'playerId', min: 1, max: 1e12, step: 1, value: me.playerId ?? '', placeholder: 'e.g. 4714638' });
    const save = (event) => { event.preventDefault(); attempt(async () => {
      await send('PUT', 'me', { playerId: input.value === '' ? null : Number(input.value) });
      me.playerId = input.value === '' ? null : Number(input.value);
      await load();
      toast(me.playerId ? 'Saved. Your fights are read within about 10 minutes.' : 'Removed.');
    }); };
    return el('form', { className: 'link-player', onsubmit: save }, el('label', { htmlFor: 'playerId' }, 'Your game player ID'), input, el('button', { type: 'submit', className: 'btn btn-primary' }, 'Save'),
      el('p', { className: 'helper-note' }, 'The number after player_id= in the address of your profile in the game. With it you see your own arenas here, and your fights turn by turn.'));
  }

  async function mine() {
    if (!me.playerId) return [el('h2', {}, 'My arenas'), linkForm(), oldEntries(await get('results'), true)];
    const [player, results, setups] = await Promise.all([get(`players/${me.playerId}?${typeQuery()}`), get('results'), get('setups')]);
    const worn = new Map(results.map((r) => [r.arenaId, r.setup.id]));
    const choose = (a) => el('select', { 'aria-label': `Setup used in arena ${a.id}`, onchange: (event) => attempt(async () => {
      await send('PUT', `arenas/${a.id}`, { setupId: event.target.value === '' ? null : Number(event.target.value) });
      await load();
    }) }, el('option', { value: '' }, 'Choose…'), setups.filter((s) => (s.arena === 'moves') === a.specials && !s.data.pvp).map((s) => el('option', { value: s.id, selected: worn.get(a.id) === s.id }, setupName(s))));
    return [el('h2', {}, 'My arenas'), linkForm(), totals(player), setupTable(results), el('h3', {}, 'Arenas'),
      list([...arenaColumns, ...ownColumns, { key: 'setup', label: 'Setup used', value: (a) => worn.get(a.id) ?? null, cell: choose }, dateColumn], player.newest, 'id', String(typeQuery()) ? 'None of your arenas are of this type.' : 'No arena with your player yet. Check the player ID if you have played since the tracker started.'),
      oldEntries(results, true)];
  }

  async function players() {
    const rows = (await get(`players?${typeQuery()}`)).sort((a, b) => b.arenasWon - a.arenasWon || b.wins - a.wins); // the order among equal ratios
    const search = el('input', { type: 'search' });
    const least = el('input', { type: 'number', min: 1, step: 1, value: minArenas });
    const root = el('div');
    const draw = () => root.replaceChildren(list([
      { key: 'name', label: 'Player', text: true, value: (p) => p.name, cell: playerButton },
      { key: 'wins', label: 'Fights won', value: (p) => p.wins },
      { key: 'losses', label: 'Fights lost', value: (p) => p.losses },
      { key: 'ratio', label: 'Fight win %', value: (p) => pct(p.wins, p.losses), cell: (p) => `${pct(p.wins, p.losses).toFixed(0)}%` },
      { key: 'arenasWon', label: 'Arenas won', value: (p) => p.arenasWon },
      { key: 'arenas', label: 'Arenas', value: (p) => p.arenas },
      { key: 'arenaRatio', label: 'Arena win %', value: arenaPct, cell: (p) => `${arenaPct(p).toFixed(2)}%` },
    ], rows.filter((p) => p.arenas >= minArenas && p.name.toLowerCase().includes(search.value.trim().toLowerCase())), 'arenaRatio', `No players with at least ${minArenas} arenas found.`));
    search.addEventListener('input', draw);
    least.addEventListener('input', () => { minArenas = Math.max(1, Number(least.value) || 1); draw(); });
    draw();
    return [el('h2', {}, 'Players'), el('div', { className: 'filter-bar' }, el('label', { className: 'field' }, el('span', {}, 'Player name'), search), el('label', { className: 'field' }, el('span', {}, 'Minimum arenas played'), least)), root];
  }

  const arenas = async () => [el('h2', {}, 'All arenas'), el('p', { className: 'muted' }, 'The newest 500 of this type.'), list([...arenaColumns, winnerColumn, dateColumn], await get(`arenas?${typeQuery()}`), 'id', 'No arenas of this type yet.')];

  async function accounts() {
    const rows = await get('accounts');
    const link = (a) => {
      const input = el('input', { type: 'number', min: 1, max: 1e12, value: a.playerId ?? '', 'aria-label': `Player ID of ${a.username}` });
      return el('form', { className: 'link-player', onsubmit: (event) => { event.preventDefault(); attempt(async () => {
        await send('PUT', `accounts/${a.id}`, { playerId: input.value === '' ? null : Number(input.value) });
        await load();
        toast(`Saved for ${a.username}.`);
      }); } }, input, el('button', { type: 'submit', className: 'btn btn-secondary btn-sm' }, 'Save'));
    };
    return [el('h2', {}, 'All accounts'), list([
      { key: 'username', label: 'Login', text: true, value: (a) => a.username, cell: (a) => el('strong', {}, a.username) },
      { key: 'discord', label: 'Discord ID', text: true, value: (a) => a.discordUserId },
      { key: 'createdAt', label: 'Registered', value: (a) => a.createdAt, cell: (a) => day(a.createdAt) },
      { key: 'setups', label: 'Setups', value: (a) => a.setups },
      { key: 'player', label: 'Player', text: true, value: (a) => a.player },
      { key: 'playerId', label: 'Player ID', value: (a) => a.playerId, cell: link },
      { key: 'history', label: '', value: () => null, cell: (a) => button('History', () => openPlayer(a.playerId, a.player ?? a.username, a.id)) },
    ], rows, 'createdAt', 'No accounts.')];
  }

  // --- Details ---
  function openDialog(title, ...content) {
    byId('detailsTitle').textContent = title;
    byId('detailsBody').replaceChildren(...content.flat(2).filter(Boolean));
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
  }
  const openPlayer = (id, name, accountId = null) => attempt(async () => {
    const [player, results] = await Promise.all([id ? get(`players/${id}?${typeQuery()}`) : null, accountId ? get(`accounts/${accountId}`) : []]);
    openDialog(name, player ? [totals(player), list([...arenaColumns, ...ownColumns, dateColumn], player.newest, 'id', 'No arenas of this type.')] : el('p', { className: 'empty' }, 'This account has no player ID yet.'), setupTable(results), oldEntries(results, false));
  });

  const openArena = (id) => attempt(async () => {
    const arena = await get(`arenas/${id}`);
    const rounds = [];
    // Half the players leave in each round, and fights are numbered in the order they were fought
    for (let left = arena.combats.slice(), size = arena.players / 2; left.length > 0; size = Math.max(1, size / 2)) rounds.push(left.splice(0, size));
    const side = (player, won) => el('span', { className: `fighter ${won ? 'text-ok' : 'muted'}` }, playerButton(player), won ? ' won' : ' lost');
    openDialog(`Arena ${id}`,
      el('p', {}, `${arena.players} players, max level ${show(arena.level)}, ${arena.specials ? 'with' : 'no'} moves, ${arena.hellforge ? 'with' : 'no'} Hell Forge, ${arena.epic ? 'with' : 'no'} epics. Winner: `, el('strong', {}, arena.winner.name)),
      rounds.map((fights, i) => [el('h3', {}, i === rounds.length - 1 ? 'Final' : `Round ${i + 1}`), el('ul', { className: 'fights' }, fights.map((fight) => el('li', {},
        side(fight.attacker, fight.attackerWin), el('span', { className: 'muted' }, 'against'), side(fight.defender, !fight.attackerWin),
        fight.hasLog ? button('View fight', () => openFight(arena, fight), 'btn-primary') : null)))]).flat());
  });

  // The game numbers moves one higher than its pictures; 0 is a Basic Attack
  const moveOf = (number) => window.ARENA_MOVES.find((move) => move.id === (number === 0 ? 'x' : String(number - 1)));
  const openFight = (arena, fight) => attempt(async () => {
    const log = await get(`combats/${fight.id}`);
    const names = [fight.attacker.name, fight.defender.name];
    const turn = ({ moves, fatigue }, i) => el('li', {}, el('strong', {}, `Turn ${i + 1}${fatigue ? ' (fatigue)' : ''}`), moves.map(({ info, hp, move }, who) => {
      const known = moveOf(move);
      return el('div', { className: 'fight-move' }, known ? el('img', { src: known.iconUrl, alt: known.name, title: known.name, width: 25, height: 25, loading: 'lazy' }) : null,
        el('span', {}, info), el('span', { className: 'muted' }, `${names[who]}: ${show(hp)} HP`));
    }));
    openDialog(`${names[0]} against ${names[1]}`, button(`Back to arena ${arena.id}`, () => openArena(arena.id)),
      el('p', {}, `Starting HP: ${names[0]} ${show(log.attacker_hp)}, ${names[1]} ${show(log.defender_hp)}. Winner: `, el('strong', {}, names[fight.attackerWin ? 0 : 1]), log.judge ? ', decided by the judges.' : '.'),
      el('ol', { className: 'fight-log' }, log.combat.map(turn)));
  });

  // --- Page ---
  const VIEWS = { mine, players, arenas, accounts };
  async function load() {
    const run = ++latest;
    for (const tab of byId('views').children) { tab.classList.toggle('active', tab.dataset.view === open); tab.setAttribute('aria-pressed', String(tab.dataset.view === open)); }
    type.hidden = open === 'accounts';
    let content;
    try { content = await VIEWS[open](); } catch (error) { content = [el('p', { className: 'empty' }, error.message)]; }
    if (run === latest) view.replaceChildren(...content.flat().filter(Boolean)); // an older, slower answer must not replace a newer one
  }
  byId('views').addEventListener('click', (event) => { if (event.target.dataset.view) { open = event.target.dataset.view; load(); } });
  type.addEventListener('submit', (event) => event.preventDefault());
  type.addEventListener('input', () => { clearTimeout(load.timer); load.timer = setTimeout(load, 300); });
  byId('detailsClose').addEventListener('click', () => dialog.close());

  attempt(async () => {
    me = await get('me');
    byId('accountBadge').textContent = me.username;
    document.querySelector('[data-view="accounts"]').hidden = !me.master;
    await load();
  });
})();
