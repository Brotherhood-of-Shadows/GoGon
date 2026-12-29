'use strict';

/** The route planner and the checklist of a started route (chests?route and chests?route=ID). Started routes are kept in the account. */
window.ChestRoutePage = (() => {
  const { el, get, send, settings, show, table } = window.Site;
  const KEY = 'gogon_chest_route_v2';
  const MAX_MOVES = 8; // after each teleport
  // shortcut: event chests are known by name, as both so far are Mystic crates; list them here if an event brings another
  const isEvent = (chest) => chest.startsWith('Mystic ');
  const GROUPS = { normal: ['Normal chests', (chest) => !isEvent(chest)], all: ['Normal and event chests', () => true], event: ['Event chests only', isEvent] };

  const count = (n, one, many = `${one}s`) => `${show(n)} ${n === 1 ? one : many}`;
  /** Chests found per 100 realms checked: compares routes of any length. */
  const rate = ({ found, visited }) => (visited ? (found / visited) * 100 : null);
  const rateText = (route) => (rate(route) === null ? '–' : rate(route).toFixed(1));
  const tile = (label, value, note) => el('div', { className: 'tile' }, el('span', { className: 'tile-label' }, label), el('strong', {}, value), note ? el('span', { className: 'tile-note' }, note) : null);
  const realmLink = (name) => el('a', { href: `chests?realm=${encodeURIComponent(name)}` }, name);
  const totals = (routes) => routes.reduce((sum, r) => ({ found: sum.found + r.found, visited: sum.visited + r.visited }), { found: 0, visited: 0 });

  /** Every realm of a stop once, in walking order. way is the walk to it: where you stand, the checked realms you pass, and the realm itself. */
  function stepsOf(stops) {
    const seen = new Set();
    return stops.map(({ path }) => {
      const steps = [];
      let way = [];
      for (const id of path) {
        way.push(id);
        if (seen.has(id)) continue;
        seen.add(id);
        steps.push({ id, way, landing: steps.length === 0 });
        way = [id];
      }
      return steps;
    });
  }

  function stopCard({ area, level }, index, image, note, open, rows) {
    return el('details', { className: 'stop', open },
      el('summary', {}, el('span', { className: 'stop-number' }, index + 1),
        image ? el('img', { src: image, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onerror: (event) => event.target.remove() }) : null,
        el('span', { className: 'stop-title' }, el('strong', {}, area), el('span', { className: 'muted' }, `Teleport from Krul Island, level ${show(level)}`)),
        note),
      el('ol', { className: 'steps' }, rows));
  }
  /** A realm's name, level and how to walk there. */
  function realmText({ id, way, landing }, realms, name) {
    const nameOf = (realmId) => realms.get(realmId)?.name ?? `realm ${realmId}`;
    const exit = (from, to) => { const spot = realms.get(from)?.spots.get(to); return `the exit${spot ? ` at (${spot.join(', ')})` : ''} to ${nameOf(to)}`; };
    const walk = way.slice(1).map((to, i) => exit(way[i], to)).join(', then ');
    const text = !walk ? 'The teleport brings you here' : `${landing ? `The teleport brings you to ${nameOf(way[0])}, already on your list. Take` : `From ${nameOf(way[0])}, take`} ${walk}`;
    const level = realms.get(id)?.level ?? null;
    return el('span', { className: 'step-text' }, el('span', { className: 'step-title' }, name, level === null ? null : el('span', { className: 'step-level' }, `Level ${show(level)}`)), el('small', {}, text));
  }
  const realmsOf = (map) => new Map(map.realms.map(([id, name, level, exits, spots]) => [id, { name, level, spots: new Map(exits.map((to, i) => [to, spots[i]])) }]));
  const pastChip = (n) => (n ? el('span', { className: 'chip', title: 'Chests players found here before' }, `${show(n)} found before`) : null);

  async function planner(view, map, rows) {
    const realms = realmsOf(map);
    const saved = settings.load(KEY);
    const field = (label, control, hint) => el('label', { className: 'field' }, el('span', {}, label), control, hint ? el('small', {}, hint) : null);
    const number = (name, value, props) => el('input', { type: 'number', name, min: 1, value: saved[name] ?? value, ...props });
    const chests = [...new Set(rows.map((row) => row.chest))].sort((a, b) => a.localeCompare(b, 'en'));
    const pick = el('select', { name: 'chest' }, Object.entries(GROUPS).map(([value, [label]]) => el('option', { value }, label)),
      el('optgroup', { label: 'One chest' }, chests.map((name) => el('option', { value: name }, name))));
    if (saved.chest in GROUPS || chests.includes(saved.chest)) pick.value = saved.chest;
    const form = el('form', { className: 'route-form' }, field('Chests', pick),
      field('From level', number('min', 1, { max: 10000, required: true })), field('To your level', number('max', '', { max: 10000, required: true, placeholder: 'Your level' })),
      field('Teleports', number('teleports', '', { placeholder: 'All' })),
      el('button', { type: 'submit', className: 'btn btn-primary' }, 'Plan route'));
    window.Site.steppers(form);
    const plan = el('div', { 'aria-live': 'polite' });
    const history = el('div');

    function draw() {
      const values = Object.fromEntries(new FormData(form));
      settings.save(KEY, values);
      const [label, wanted] = GROUPS[values.chest] ?? [values.chest, (chest) => chest === values.chest];
      const [minLevel, maxLevel] = [Number(values.min), Number(values.max)];
      const finds = new Map();
      for (const row of rows) if (row.realmId !== null && wanted(row.chest)) finds.set(row.realmId, (finds.get(row.realmId) ?? 0) + row.found);
      const stops = window.ChestRoute.planRoute({ ...map, finds, minLevel, maxLevel, stops: Number(values.teleports) || Infinity, moves: MAX_MOVES });
      if (!stops.length) { plan.replaceChildren(el('p', { className: 'empty' }, 'No chest has been found in realms of these levels.')); return; }
      const steps = stepsOf(stops);
      const start = el('button', { type: 'button', className: 'btn btn-primary' }, 'Start this route');
      const problem = el('p', { className: 'text-warn', role: 'alert' });
      start.addEventListener('click', async () => {
        start.disabled = true;
        try {
          const { id } = await send('POST', 'routes', { name: `${label}, levels ${minLevel}–${maxLevel}`, stops: stops.map(({ area, path }) => ({ area: area.name, level: area.level, path })) });
          window.location.href = `chests?route=${id}`;
        } catch (error) { problem.textContent = error.message; start.disabled = false; }
      });
      plan.replaceChildren(
        el('div', { className: 'tiles' }, tile('Teleports', show(stops.length)), tile('Realms to check', show(steps.flat().length)), tile('Found here before', show(stops.reduce((sum, stop) => sum + stop.found, 0)), 'by all players'),
          el('div', { className: 'tile tile-action' }, start, el('small', {}, 'Tick realms and count chests as you go'))),
        problem,
        el('div', { className: 'stops' }, stops.map(({ area, found }, i) => stopCard({ area: area.name, level: area.level }, i, area.image,
          el('span', { className: 'stop-note' }, count(found, 'chest')), i === 0,
          steps[i].map((step) => el('li', { className: 'step' }, el('span', { className: 'step-name' }, realmText(step, realms, realmLink(realms.get(step.id).name))), pastChip(finds.get(step.id))))))),
      );
    }

    async function drawHistory() {
      const routes = await get('routes');
      if (!routes.length) { history.replaceChildren(); return; }
      const state = { sort: 'started', descending: true };
      const root = el('div');
      const remove = async (route) => {
        if (!window.confirm(`Delete "${route.name}" and its ${count(route.found, 'chest')}?`)) return;
        await send('DELETE', `routes/${route.id}`).catch((error) => window.alert(error.message));
        drawHistory();
      };
      const render = () => table(root, { rows: routes, state, onSort: render, columns: [
        { key: 'started', label: 'Started', value: (r) => r.createdAt, cell: (r) => new Date(r.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) },
        { key: 'name', label: 'Route', text: true, value: (r) => r.name, cell: (r) => el('a', { href: `chests?route=${r.id}` }, r.name) },
        { key: 'visited', label: 'Realms checked', value: (r) => r.visited, cell: (r) => `${show(r.visited)} of ${show(r.realms)}` },
        { key: 'found', label: 'Chests found', value: (r) => r.found },
        { key: 'rate', label: 'Chests per 100 realms', value: rate, cell: rateText },
        { key: 'remove', label: '', value: () => null, cell: (r) => el('button', { type: 'button', className: 'btn btn-danger btn-sm', 'aria-label': `Delete ${r.name}`, onclick: () => remove(r) }, 'Delete') },
      ] });
      render();
      history.replaceChildren(el('h3', {}, 'My routes'), el('p', { className: 'muted' }, 'More chests per 100 realms means a better route.'), root);
    }

    form.addEventListener('submit', (event) => { event.preventDefault(); draw(); });
    view.replaceChildren(el('p', {}, el('a', { href: 'chests' }, '← All chests')), el('h2', {}, 'Plan a chest route'),
      el('p', { className: 'muted' }, `Teleport from Krul Island, walk up to ${MAX_MOVES} realms, go back and teleport again. Leave Teleports empty to cover every realm in reach where these chests were found.`),
      form, plan, history);
    if (form.checkValidity()) draw();
    await drawHistory();
  }

  async function checklist(view, map, id) {
    const [route, routes] = await Promise.all([get(`routes/${id}`), get('routes')]);
    const realms = realmsOf(map);
    const images = new Map(map.areas.map(({ name, image }) => [name, image]));
    const visits = new Map(route.visits);
    const steps = stepsOf(route.stops);
    const all = steps.flat().map((step) => step.id);
    const others = totals(routes.filter((r) => r.id !== route.id));
    const summary = el('div', { className: 'route-summary' });
    const problem = el('p', { className: 'text-warn', role: 'alert' });
    const updates = []; // one per realm or stop, run after every change
    let saving = Promise.resolve(); // one at a time, so quick clicks arrive in order

    function set(realmId, found) {
      if (found === null) visits.delete(realmId); else visits.set(realmId, found);
      refresh();
      saving = saving.then(() => send('PUT', `routes/${id}`, { realmId, found })).then(() => { problem.textContent = ''; }, (error) => {
        problem.textContent = `Not saved: ${error.message} Reload the page to see what was saved.`;
      });
    }

    function realmRow(step) {
      const realmId = step.id;
      const name = realms.get(realmId)?.name ?? `Realm ${realmId}`;
      const box = el('input', { type: 'checkbox', onchange: () => set(realmId, box.checked ? visits.get(realmId) ?? 0 : null) });
      const output = el('output', { 'aria-label': `Chests found in ${name}` });
      const change = (by) => set(realmId, Math.min(999, Math.max(0, (visits.get(realmId) ?? 0) + by)));
      const less = el('button', { type: 'button', 'aria-label': `One chest less in ${name}`, onclick: () => change(-1) }, '−');
      const row = el('li', { className: 'step' }, el('label', { className: 'step-name' }, box, realmText(step, realms, el('span', { className: 'realm-name' }, name))),
        el('span', { className: 'stepper' }, less, output, el('button', { type: 'button', 'aria-label': `One chest more in ${name}`, onclick: () => change(1) }, '+')));
      updates.push((next) => {
        const found = visits.get(realmId);
        box.checked = found !== undefined;
        output.textContent = found ?? 0;
        less.disabled = !found;
        row.classList.toggle('done', found !== undefined);
        row.classList.toggle('has-chest', found > 0);
        row.classList.toggle('next', realmId === next);
      });
      return row;
    }

    const nextOf = () => all.find((realmId) => !visits.has(realmId));
    const cards = route.stops.map((stop, i) => {
      const note = el('span', { className: 'stop-note' });
      const card = stopCard(stop, i, images.get(stop.area), note, steps[i].some((step) => step.id === nextOf()), steps[i].map(realmRow));
      updates.push((next) => {
        const done = steps[i].filter((step) => visits.has(step.id));
        const found = done.reduce((sum, step) => sum + visits.get(step.id), 0);
        note.textContent = `${done.length}/${steps[i].length}${found ? ` · ${count(found, 'chest')}` : ''}`;
        const finished = done.length === steps[i].length;
        // Moves on to the next stop by itself, only at the moment this one is finished
        if (finished && !card.classList.contains('finished') && card.open) { card.open = false; const following = cards[steps.findIndex((list) => list.some((step) => step.id === next))]; if (following) following.open = true; }
        card.classList.toggle('finished', finished);
      });
      return card;
    });

    function refresh() {
      const mine = { visited: visits.size, found: [...visits.values()].reduce((a, b) => a + b, 0) };
      const share = Math.round((mine.visited / all.length) * 100);
      const [own, usual] = [rate(mine), rate(others)];
      summary.replaceChildren(
        el('div', { className: 'tiles' }, tile('Realms checked', `${show(mine.visited)} / ${show(all.length)}`), tile('Chests found', show(mine.found)),
          tile('Chests per 100 realms', rateText(mine), usual === null ? 'Your other routes will show here to compare' : `Your other routes: ${usual.toFixed(1)}${own === null ? '' : own > usual ? ', this one is better' : own < usual ? ', this one is worse' : ''}`)),
        el('progress', { max: all.length, value: mine.visited, 'aria-label': `${share}% of the route checked` }));
      const next = nextOf();
      for (const update of updates) update(next);
    }
    refresh();
    view.replaceChildren(el('p', {}, el('a', { href: 'chests?route' }, '← Plan and my routes')), el('h2', {}, route.name),
      el('p', { className: 'muted' }, 'Tick a realm once you have searched it. Press + for each chest you found there. Everything is saved to your account.'), summary, problem, el('div', { className: 'stops' }, cards));
  }

  return {
    isEvent,
    /** Shows the planner, or the started route when `id` is given. */
    async open(view, rows, id) {
      try {
        const map = await get('chest-map');
        await (id ? checklist(view, map, id) : planner(view, map, rows));
      } catch (error) { view.replaceChildren(el('p', {}, el('a', { href: 'chests?route' }, '← Plan a route')), el('p', { role: 'alert' }, `Could not open this page: ${error.message}`)); }
    },
  };
})();
