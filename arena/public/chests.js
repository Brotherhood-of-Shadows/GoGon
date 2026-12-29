'use strict';
(async () => {
  const { el, show, sorted, table } = window.Site;
  const view = document.getElementById('view');
  const params = new URLSearchParams(window.location.search);
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const count = (n, one, many = `${one}s`) => `${show(n)} ${n === 1 ? one : many}`;
  const percent = (part, whole) => `${Math.round((part / whole) * 100)}%`;
  const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  // Plain links, so the browser's Back button works.
  const link = (kind, name) => el('a', { href: `chests?${kind}=${encodeURIComponent(name)}` }, name);
  const spot = ([x, y, times]) => `(${x}, ${y})${times > 1 ? ` ×${times}` : ''}`;
  const spots = (row) => (row.spots.length <= 4 ? row.spots.map(spot).join(' · ') || 'Not recorded'
    : el('details', {}, el('summary', {}, `${row.spots.slice(0, 4).map(spot).join(' · ')} and ${row.spots.length - 4} more`), row.spots.slice(4).map(spot).join(' · ')));

  let rows;
  try { rows = await window.Site.get('chests'); } catch { view.replaceChildren('The site did not answer. Reload the page to try again.'); return; }

  const total = (list) => list.reduce((sum, row) => sum + row.found, 0);
  const top = (list) => list.reduce((best, row) => (row.found > best.found ? row : best));
  const newest = (list) => list.reduce((best, row) => (row.last > best ? row.last : best), '');
  /** The levels holding the middle half of the finds; a realm with ten finds counts ten times. */
  function usualLevels(list) {
    const levels = sorted(list.filter((row) => row.level !== null), (row) => row.level).flatMap((row) => Array(row.found).fill(row.level));
    const at = (part) => levels[Math.floor((levels.length - 1) * part)];
    return levels.length ? { low: at(0.25), high: at(0.75) } : null;
  }
  const levelText = (range) => (!range ? 'Unknown' : range.low === range.high ? show(range.low) : `${show(range.low)} to ${show(range.high)}`);

  function sheet(columns, list, sort) {
    const root = el('div');
    const state = { sort, descending: true };
    const draw = () => table(root, { columns, rows: list, state, onSort: draw });
    draw();
    return root;
  }
  const group = (list, key) => [...Map.groupBy(list, (row) => row[key].toLowerCase()).values()];

  const back = () => el('p', {}, el('a', { href: 'chests' }, '← All chests'));

  function chestPage(list) {
    const [found, best, range] = [total(list), top(list), usualLevels(list)];
    const advice = found < 8 ? 'Too few finds to see a pattern yet.'
      : best.found / found >= 0.5 ? ['Usually found in ', link('realm', best.realm), ` (${percent(best.found, found)} of the time).`]
        : list.length >= found / 2 ? 'It turns up in many different realms, with no clear favourite.'
          : ['Most often found in ', link('realm', best.realm), ` (${percent(best.found, found)} of the time).`];
    view.replaceChildren(back(), el('h2', {}, list[0].chest),
      el('p', { className: 'answer' }, advice),
      el('p', {}, `Found ${count(found, 'time')} in ${count(list.length, 'realm')}. Last found ${day(newest(list))}.`,
        found >= 8 && range ? ` Most common realm levels: ${levelText(range)}.` : ''),
      el('h3', {}, 'Where to look'),
      sheet([
        { key: 'realm', label: 'Realm', text: true, value: (row) => row.realm, cell: (row) => link('realm', row.realm) },
        { key: 'level', label: 'Realm level', value: (row) => row.level },
        { key: 'found', label: 'Times found', value: (row) => row.found },
        { key: 'spots', label: 'Coordinates', value: (row) => row.spots.length, cell: spots },
      ], list, 'found'));
  }

  function realmPage(list) {
    const [found, best] = [total(list), top(list)];
    const { realm, realmId, level } = list[0];
    view.replaceChildren(back(), el('h2', {}, realm),
      el('p', { className: 'answer' }, 'Most common chest here: ', link('chest', best.chest), ` (${percent(best.found, found)}).`),
      el('p', {}, `${level === null ? '' : `Realm level ${show(level)}. `}${count(found, 'chest')} found here. Last one ${day(newest(list))}. `,
        realmId === null ? '' : el('a', { href: `guide#realm/${realmId}` }, 'See its creatures and quests')),
      el('h3', {}, 'Chests found here'),
      sheet([
        { key: 'chest', label: 'Chest', text: true, value: (row) => row.chest, cell: (row) => link('chest', row.chest) },
        { key: 'found', label: 'Times found', value: (row) => row.found, cell: (row) => `${show(row.found)} (${percent(row.found, found)})` },
        { key: 'spots', label: 'Coordinates', value: (row) => row.spots.length, cell: spots },
      ], list, 'found'));
  }

  const ROUTE_KEY = 'gogon_chest_route';
  const MAX_MOVES = 8; // after each teleport
  // shortcut: event chests are known by name, as both so far are Mystic crates; list them here if an event brings another
  const isEvent = (chest) => chest.startsWith('Mystic ');
  const CHEST_GROUPS = { normal: ['Normal chests', (chest) => !isEvent(chest)], all: ['Normal and event chests', () => true], event: ['Event chests only', isEvent] };

  async function routePage() {
    let map;
    try { map = await window.Site.get('chest-map'); } catch { view.replaceChildren(back(), 'The site did not answer. Reload the page to try again.'); return; }
    const names = new Map(map.realms.map(([id, name]) => [id, name]));
    const saved = window.Site.settings.load(ROUTE_KEY);
    const number = (name, label, max, value) => el('label', {}, label, ' ', el('input', { type: 'number', name, min: 1, max, required: true, value: saved[name] ?? value }));
    const chests = group(rows, 'chest').map((entry) => entry[0].chest).sort((a, b) => a.localeCompare(b, 'en'));
    const pick = el('select', { name: 'chest' }, Object.entries(CHEST_GROUPS).map(([value, [label]]) => el('option', { value }, label)),
      el('optgroup', { label: 'One chest' }, chests.map((name) => el('option', { value: name }, name))));
    if (saved.chest in CHEST_GROUPS || chests.includes(saved.chest)) pick.value = saved.chest;
    const results = el('div', { 'aria-live': 'polite' });
    const form = el('form', { className: 'filter-bar' }, number('min', 'From level', 10000, 1), number('max', 'To your level', 10000, ''), number('stops', 'Teleports', 20, 5),
      el('label', {}, 'Chests ', pick), el('button', { type: 'submit', className: 'btn btn-primary' }, 'Plan my route'));

    function draw() {
      const values = Object.fromEntries(new FormData(form));
      window.Site.settings.save(ROUTE_KEY, values);
      const wanted = CHEST_GROUPS[values.chest]?.[1] ?? ((chest) => chest === values.chest);
      const finds = new Map();
      for (const row of rows) if (row.realmId !== null && wanted(row.chest)) finds.set(row.realmId, (finds.get(row.realmId) ?? 0) + row.found);
      const route = window.ChestRoute.planRoute({ ...map, finds, minLevel: Number(values.min), maxLevel: Number(values.max), stops: Number(values.stops), moves: MAX_MOVES });
      if (!route.length) { results.replaceChildren(el('p', {}, 'No chest has been found in realms of these levels.')); return; }
      const walked = new Set();
      const step = (id) => {
        const again = walked.has(id);
        walked.add(id);
        return [' → ', link('realm', names.get(id)), again ? ' (walk back)' : finds.has(id) ? ` (${finds.get(id)})` : ''];
      };
      results.replaceChildren(
        el('p', { className: 'answer' }, `${count(route.reduce((sum, stop) => sum + stop.found, 0), 'chest')} found so far along this route. The number after a realm is how many were found there.`),
        el('ol', {}, route.map(({ area, path, found }) => el('li', {}, el('strong', {}, `Teleport to ${area.name}`), ` (level ${show(area.level)}, ${count(found, 'chest')})`,
          el('p', {}, 'Walk', path.map(step), '. Then go back to Krul Island.')))),
      );
    }
    form.addEventListener('submit', (event) => { event.preventDefault(); draw(); });
    view.replaceChildren(back(), el('h2', {}, 'Plan a chest route'),
      el('p', {}, `Teleport from Krul Island, walk up to ${MAX_MOVES} realms, go back and teleport again.`), form, results);
    if (form.checkValidity()) draw();
  }

  function searchPage() {
    const search = el('input', { type: 'search', placeholder: 'Type a chest or a realm', 'aria-label': 'Type a chest or a realm', autofocus: true });
    const results = el('div', { 'aria-live': 'polite' });
    const chests = group(rows, 'chest').map((list) => ({ name: list[0].chest, found: total(list), range: usualLevels(list), last: newest(list) }));
    const realms = group(rows, 'realm').map((list) => ({ name: list[0].realm, found: total(list), level: list[0].level, best: top(list).chest }));
    function draw() {
      const text = search.value.trim().toLowerCase();
      const matching = (list) => list.filter((entry) => entry.name.toLowerCase().includes(text));
      const [someChests, someRealms] = [matching(chests), text ? matching(realms) : []];
      results.replaceChildren(...[
        someChests.length ? [el('h3', {}, 'Chests'), sheet([
          { key: 'name', label: 'Chest', text: true, value: (c) => c.name, cell: (c) => link('chest', c.name) },
          { key: 'found', label: 'Times found', value: (c) => c.found },
          { key: 'level', label: 'Common realm levels', value: (c) => c.range?.low, cell: (c) => levelText(c.range) },
          { key: 'last', label: 'Last found', value: (c) => c.last, cell: (c) => day(c.last) },
        ], someChests, 'found')] : [],
        someRealms.length ? [el('h3', {}, 'Realms'), sheet([
          { key: 'name', label: 'Realm', text: true, value: (r) => r.name, cell: (r) => link('realm', r.name) },
          { key: 'level', label: 'Level', value: (r) => r.level },
          { key: 'found', label: 'Chests found', value: (r) => r.found },
          { key: 'best', label: 'Most common chest', text: true, value: (r) => r.best, cell: (r) => link('chest', r.best) },
        ], someRealms, 'found')] : [],
        someChests.length + someRealms.length ? [] : [el('p', {}, rows.length ? 'Nothing found with that name.' : 'No chest has been recorded yet.')],
      ].flat());
    }
    search.addEventListener('input', draw);
    view.replaceChildren(el('p', {}, el('a', { href: 'chests?route' }, 'Plan a chest route →')), search, results);
    draw();
  }

  const [chest, realm] = [params.get('chest'), params.get('realm')];
  const list = rows.filter((row) => (chest ? same(row.chest, chest) : realm ? same(row.realm, realm) : false));
  if (params.has('route')) routePage();
  else if (list.length) (chest ? chestPage : realmPage)(list);
  else if (chest || realm) view.replaceChildren(back(), el('p', {}, `No chest has been recorded for ${chest ?? realm} yet.`));
  else searchPage();
})();
