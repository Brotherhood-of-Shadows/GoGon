'use strict';
(() => {
  const { creatureClass, el, between, rarityClass, settings, show, table } = window.Site;
  const KEY = 'gogon_guide';
  const KINDS = { creature: 'Creatures', item: 'Items', realm: 'Realms', master_realm: 'Master realms', relic: 'Relics', quest: 'Quests', shop: 'Shops' };
  // Positions in an index entry (catalogReader.js index()).
  const [ID, NAME, LEVEL, GROUPS, NUMBERS, RELATED, EXTRA] = [0, 1, 2, 3, 4, 5, 6];
  const byId = (id) => document.getElementById(id);
  const form = byId('filters');
  const lists = new Map();
  const RELATED_HINT = { creature: 'Name of an item', item: 'Name of a creature', realm: 'Name of a creature', master_realm: 'Name of a realm', shop: 'Name of an item' };
  const saved = settings.load(KEY);
  const view = { kind: Object.hasOwn(KINDS, saved.kind) ? saved.kind : 'creature', kinds: saved.kinds ?? {} };
  const stateOf = (kind) => (view.kinds[kind] ??= { sort: kind === 'creature' ? 'XP' : 'level', descending: true, filters: {} });

  const colorOf = (kind, name, rarity) => (kind === 'creature' ? creatureClass(name) : kind === 'item' ? rarityClass(rarity) : '');

  function load(kind) {
    if (!lists.has(kind)) {
      const list = window.Site.get(`guide/${kind}`);
      lists.set(kind, list);
      list.catch(() => lists.delete(kind));
    }
    return lists.get(kind);
  }

  /** Name, level, text groups and the sorted number; every number only when asked, to keep the table small. */
  function columnsOf(list, { sort, filters }) {
    const numbers = list.numbers.map((label, i) => ({ key: label, label, value: (entry) => entry[NUMBERS][i] }));
    const plain = ['name', 'level', list.related, ...list.groups, ...list.numbers];
    const enhancements = [...new Set([sort, filters.enhancement])].filter((key) => key && !plain.includes(key));
    numbers.unshift(...enhancements.map((key) => ({ key, label: key, value: (entry) => entry[EXTRA][key] })));
    const columns = [
      { key: 'name', label: 'Name', text: true, value: (entry) => entry[NAME], cell: (entry) => el('button', { type: 'button', className: `link-button ${colorOf(list.kind, entry[NAME], entry[GROUPS][list.groups.indexOf('Rarity')])}`, onclick: () => openCard(list.kind, entry[ID]) }, entry[NAME]) },
      { key: 'level', label: 'Level', value: (entry) => entry[LEVEL] },
      ...numbers.filter(({ key }) => key === sort || enhancements.includes(key) || filters.allStats),
      ...list.groups.map((label, i) => ({ key: label, label, text: true, value: (entry) => entry[GROUPS][i] })),
    ];
    if (list.related) columns.push({ key: list.related, label: list.related, value: (entry) => entry[RELATED].length,
      cell: (entry) => (entry[RELATED].length > 3 ? `${entry[RELATED].slice(0, 3).join(', ')} and ${entry[RELATED].length - 3} more` : entry[RELATED].join(', ') || '–') });
    return columns;
  }

  function buildFilters(list) {
    const { filters, sort } = stateOf(list.kind);
    const input = (name, label, props = {}) => el('label', {}, `${label} `, el('input', { type: 'search', name, value: filters[name] ?? '', ...props }));
    const extras = [...new Set(list.entries.flatMap((entry) => Object.keys(entry[EXTRA])))].filter((name) => !list.numbers.includes(name)).sort();
    const option = (value, label = value) => el('option', { value, selected: value === sort }, label);
    const choice = (name, label, values, any = 'Any') => {
      if (!values.includes(filters[name])) delete filters[name]; // typed in an older version of this page, or gone from the Guide
      return el('label', {}, `${label} `, el('select', { name }, el('option', { value: '' }, any), values.map((value) => el('option', { value, selected: value === filters[name] }, value))));
    };
    const more = [
      input('minLevel', 'Level from', { type: 'number', min: 0 }), input('maxLevel', 'Level to', { type: 'number', min: 0 }),
      input('minValue', 'Sorted number from', { type: 'number' }), input('maxValue', 'Sorted number to', { type: 'number' }),
      ...(list.numbers.length ? [el('label', { className: 'check' }, el('input', { type: 'checkbox', name: 'allStats', checked: Boolean(filters.allStats) }), ' Show all stats')] : []),
    ];
    const moreInUse = Object.entries(filters).some(([name, value]) => value && /^(min|max|all)/.test(name));
    form.replaceChildren(
      el('div', { className: 'filter-bar' },
        input('name', 'Name'),
        ...list.groups.map((label, i) => choice(`group${i}`, label, [...new Set(list.entries.map((entry) => entry[GROUPS][i]).filter(Boolean))].sort())),
        ...(extras.length ? [choice('enhancement', 'Enhancement', extras)] : []),
        ...(list.related ? [input('related', list.related, { placeholder: RELATED_HINT[list.kind] })] : []),
        el('label', {}, 'Sort by ', el('select', { name: 'sort' }, option('level', 'Level'), option('name', 'Name'), list.groups.map((label) => option(label)), list.numbers.map((label) => option(label)),
          ...(extras.length ? [el('optgroup', { label: 'Enhancements' }, extras.map((name) => option(name)))] : []))),
        el('button', { type: 'button', id: 'order', className: 'btn btn-secondary', onclick: () => { stateOf(list.kind).descending = !stateOf(list.kind).descending; render(list); } })),
      el('details', { open: moreInUse }, el('summary', {}, 'More filters'), el('div', { className: 'filter-bar' }, more)),
      el('button', { type: 'reset', className: 'btn btn-secondary btn-sm' }, 'Clear everything'),
    );
    window.Site.steppers(form);
  }

  function render(list) {
    const state = stateOf(list.kind);
    settings.save(KEY, view);
    const { filters } = state;
    const columns = columnsOf(list, state);
    const column = columns.find((c) => c.key === state.sort) ?? columns[0];
    const typed = (name) => (filters[name] ?? '').trim().toLowerCase();
    const [name, related] = [typed('name'), typed('related')];
    const rows = list.entries.filter((entry) => entry[NAME].toLowerCase().includes(name)
      && between(entry[LEVEL], filters.minLevel, filters.maxLevel)
      && list.groups.every((_, i) => !filters[`group${i}`] || entry[GROUPS][i] === filters[`group${i}`])
      && (!filters.enhancement || entry[EXTRA][filters.enhancement] > 0)
      && (column.text || between(column.value(entry), filters.minValue, filters.maxValue))
      && (!related || entry[RELATED].some((value) => value.toLowerCase().includes(related))));
    byId('order').textContent = column.text ? (state.descending ? 'Z to A' : 'A to Z') : (state.descending ? 'Highest first' : 'Lowest first');
    byId('summary').textContent = rows.length ? `${show(rows.length)} ${KINDS[list.kind].toLowerCase()} found` : 'Nothing matches. Try fewer filters.';
    table(byId('results'), { columns, rows, state, onSort: () => { buildFilters(list); render(list); } });
  }

  async function openKind(kind) {
    view.kind = kind;
    byId('kinds').replaceChildren(...Object.entries(KINDS).map(([key, label]) => el('button', {
      type: 'button', className: `tab-button${key === kind ? ' active' : ''}`, 'aria-pressed': key === kind, onclick: () => openKind(key),
    }, label)));
    form.replaceChildren();
    byId('results').replaceChildren();
    byId('summary').textContent = 'Loading…';
    try {
      const list = await load(kind);
      if (view.kind !== kind) return; // another category was chosen meanwhile
      buildFilters(list);
      render(list);
    } catch (error) {
      if (view.kind === kind) byId('summary').textContent = `Could not load this list: ${error.message}`;
    }
  }

  async function update() {
    const { kind } = view;
    const list = await load(kind);
    if (view.kind !== kind) return;
    const state = stateOf(kind);
    const chosen = form.elements.enhancement?.value ?? '';
    // A chosen enhancement sorts the list, highest first; without one the list goes back to level.
    if (chosen !== (state.filters.enhancement ?? '')) form.elements.sort.value = chosen || 'level';
    const { sort, ...filters } = Object.fromEntries(new FormData(form));
    if (sort !== state.sort) {
      state.descending = !columnsOf(list, { sort, filters }).find((column) => column.key === sort)?.text;
      // Bounds typed for one stat mean nothing for another.
      for (const bound of ['minValue', 'maxValue']) { filters[bound] = ''; form.elements[bound].value = ''; }
    }
    Object.assign(state, { sort, filters });
    render(list);
  }
  form.addEventListener('input', update);
  form.addEventListener('submit', (event) => event.preventDefault());
  form.addEventListener('reset', (event) => {
    event.preventDefault(); // reset would bring back the saved filters the fields were built with
    form.querySelectorAll('input, select:not([name=sort])').forEach((input) => { if (input.type === 'checkbox') input.checked = false; else input.value = ''; });
    update();
  });

  // --- details ---
  const STATS = { attack: 'Attack', defense: 'Defense', armor: 'Armor', damage: 'Damage', hp: 'HP', xp: 'XP', gold: 'Gold', xpGain: 'XP Gain', stamina: 'Stamina', staminaGain: 'Stamina Gain', goldGain: 'Gold Gain' };
  const RELATIONS = { droppedBy: 'Dropped by', setPieces: 'Other pieces of the set', drops: 'Drops', realms: 'Realms', creatures: 'Creatures', relics: 'Relics', quests: 'Quests', stairways: 'Stairways', items: 'Sells' };
  const has = (value) => value !== null && value !== undefined && value !== '';
  const amount = (value) => (typeof value === 'object' ? (value.min === value.max ? show(value.max) : `${show(value.min)}–${show(value.max)}`) : show(value));
  const link = (entry) => (entry.known ? el('button', { type: 'button', className: `link-button ${colorOf(entry.kind, entry.name, entry.rarity)}`, onclick: () => openCard(entry.kind, entry.id) }, entry.name) : entry.name);
  const block = (title, ...content) => el('section', {}, el('h3', {}, title), content);
  const listOf = (title, values) => (values?.length ? block(title, el('ul', {}, values.map((value) => el('li', {}, value)))) : null);
  function facts(title, pairs) {
    const known = pairs.filter(([, value]) => has(value));
    return known.length ? block(title, el('dl', { className: 'facts' }, known.map(([label, value]) => [el('dt', {}, label), el('dd', {}, value)]))) : null;
  }

  function renderCard(card) {
    return [
      el('div', { className: 'card-header-flex' }, el('h2', { className: colorOf(card.kind, card.name, card.rarity) }, card.name), el('button', { type: 'button', className: 'btn btn-secondary btn-sm', onclick: () => byId('details').close() }, 'Close')),
      card.imageUrl ? el('img', { src: card.imageUrl, alt: '', referrerPolicy: 'no-referrer' }) : null,
      card.completeness === 'incomplete' ? el('p', { className: 'text-warn' }, 'GoGon has not collected everything about this entry yet.') : null,
      facts('About', [['Type', card.type], ['Class', card.class], ['Rarity', card.rarity && el('span', { className: rarityClass(card.rarity) }, card.rarity)], ['Level', has(card.level) ? show(card.level) : null], ['Minimum level', has(card.minLevel) ? show(card.minLevel) : null],
        ['Realm', card.realm && link(card.realm)], ['Master realm', card.masterRealm && link(card.masterRealm)], ['Location', card.location], ['Prerequisites', card.prerequisites], ['Set', card.set?.name],
        ['XP reward', has(card.rewards?.xp) ? show(card.rewards.xp) : null], ['Gold reward', has(card.rewards?.gold) ? show(card.rewards.gold) : null]]),
      facts('Stats', Object.entries(card.stats ?? {}).map(([key, value]) => [STATS[key] ?? key, amount(value)])),
      facts('Set bonus', Object.entries(card.set?.bonuses ?? {}).filter(([, value]) => typeof value === 'number' && value !== 0).map(([key, value]) => [STATS[key] ?? key, show(value)])),
      listOf('Enhancements', card.enhancements?.map((e) => (typeof e === 'string' ? e : `${e.name}: ${show(e.value)}`))),
      card.description ? block('Description', el('p', {}, card.description)) : null,
      ...[...(card.sections ?? []), ...(card.stages ?? [])].map((section) => block(section.heading, el('p', { className: 'stored-text' }, section.text))),
      listOf('Tooltip', card.tooltip?.rows),
      listOf('Prices', card.prices), listOf('Places', card.places), listOf('Shops', card.shops),
      ...Object.entries(card.relations ?? {}).map(([key, { entries, total }]) => listOf(`${RELATIONS[key] ?? key} (${show(total)})`,
        [...entries.map((entry) => [link(entry), has(entry.minLevel) ? ` Level ${show(entry.minLevel)}` : '']), ...(total > entries.length ? [`and ${show(total - entries.length)} more`] : [])])),
      card.kind === 'realm' ? el('p', {}, el('a', { href: `chests?realm=${encodeURIComponent(card.name)}` }, 'Chests found in this realm')) : null,
    ];
  }

  async function openCard(kind, id) {
    const dialog = byId('details');
    dialog.replaceChildren('Loading…');
    if (!dialog.open) dialog.showModal();
    try {
      dialog.replaceChildren(...renderCard(await window.Site.get(`guide/${kind}/${id}`)).filter(Boolean));
      dialog.scrollTop = 0;
    } catch (error) { dialog.replaceChildren(el('p', { role: 'alert' }, `Could not load the details: ${error.message}`), el('button', { type: 'button', className: 'btn btn-secondary', onclick: () => dialog.close() }, 'Close')); }
  }
  byId('details').addEventListener('click', (event) => { if (event.target === byId('details')) byId('details').close(); });

  openKind(view.kind);
  // The chests page links to a realm's details: guide#realm/12
  const [, kind, id] = window.location.hash.match(/^#([a-z_]+)\/(\d+)$/) ?? [];
  if (Object.hasOwn(KINDS, kind)) openCard(kind, id);
})();
