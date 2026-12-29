'use strict';

/** Shared by the chests and guide pages. Text from the database only ever becomes text nodes. */
window.Site = (() => {
  const PAGE = 100;

  /** An element with properties (dataset and aria through setAttribute names) and children. */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (name in node) node[name] = value; else node.setAttribute(name, value);
    }
    node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== ''));
    return node;
  }

  async function api(method, path, data) {
    const response = await fetch(`api/${path}`, { method, headers: data ? { 'Content-Type': 'application/json' } : {}, body: data && JSON.stringify(data) });
    if (response.status === 401) { window.location.reload(); return new Promise(() => {}); } // signed out: the server now answers with the login page
    const body = await response.json();
    if (!response.ok) throw new Error(body.error);
    return body;
  }

  /** View preferences: kept in this browser only, and harmless to lose. */
  const settings = {
    load(key) { try { return JSON.parse(localStorage.getItem(key)) ?? {}; } catch { return {}; } },
    save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage is off or full */ } },
  };

  const empty = (value) => value === null || value === undefined || value === '';
  /** Sorted copy; rows without the value come last in both directions. */
  function sorted(rows, valueOf, descending) {
    const sign = descending ? -1 : 1;
    return rows.map((row) => [valueOf(row), row]).sort(([a], [b]) => {
      if (empty(a) || empty(b)) return empty(a) - empty(b);
      return sign * (typeof a === 'number' ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true }));
    }).map(([, row]) => row);
  }

  /** The number typed in a filter, or null when it is empty. */
  const numberOf = (value) => (empty(value) || !Number.isFinite(Number(value)) ? null : Number(value));
  /** Whether a value is inside the typed bounds; an unknown value is only when there are none. */
  function between(value, min, max) {
    const [low, high] = [numberOf(min), numberOf(max)];
    if (low === null && high === null) return true;
    return !empty(value) && (low === null || value >= low) && (high === null || value <= high);
  }

  const show = (value) => (typeof value === 'number' ? value.toLocaleString('en-US') : empty(value) ? '–' : value);

  /**
   * A table with sortable headers that shows 100 rows at a time.
   * columns: { key, label, value(row), cell?(row), text? } (text sorts A to Z first, numbers highest first)
   * state: { sort, descending }, changed by a click on a header, then onSort() runs.
   */
  function table(root, { columns, rows, state, onSort }) {
    const column = columns.find((c) => c.key === state.sort) ?? columns[0];
    const list = sorted(rows, column.value, state.descending);
    const body = el('tbody');
    const more = el('button', { type: 'button', className: 'btn btn-secondary full-width', onclick: () => add() });
    let shown = 0;
    function add() {
      body.append(...list.slice(shown, shown + PAGE).map((row) => el('tr', {}, columns.map((c) => el('td', {}, c.cell ? c.cell(row) : show(c.value(row)))))));
      shown = Math.min(shown + PAGE, list.length);
      more.hidden = shown === list.length;
      more.textContent = `Show more (${show(list.length - shown)} left)`;
    }
    add();
    const head = el('tr', {}, columns.map((c) => {
      const active = c === column;
      return el('th', { 'aria-sort': active ? (state.descending ? 'descending' : 'ascending') : null }, el('button', {
        type: 'button', className: 'sort-button',
        onclick: () => { state.descending = active ? !state.descending : !c.text; state.sort = c.key; onSort(); },
      }, `${c.label}${active ? (state.descending ? ' ▼' : ' ▲') : ''}`));
    }));
    root.replaceChildren(el('div', { className: 'table-wrapper' }, el('table', { className: 'data-table' }, el('thead', {}, head), body)), more);
  }

  /** Puts − and + in the number fields of `root`; the keyboard has the arrow keys for that. */
  function steppers(root = document) {
    for (const input of root.querySelectorAll('input[type="number"]:not(.number > input, .inline-mini-input)')) {
      const limit = (value, otherwise) => (value === '' ? otherwise : Number(value));
      const button = (sign, text) => el('button', { type: 'button', tabIndex: -1, 'aria-hidden': 'true', onclick: () => {
        const next = (Number(input.value) || 0) + sign * (Number(input.step) || 1);
        input.value = Math.min(limit(input.max, Infinity), Math.max(limit(input.min, -Infinity), next));
        for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
      } }, text);
      const box = el('span', { className: 'number' });
      input.replaceWith(box);
      box.append(input, button(-1, '−'), button(1, '+')); // the field first: a label belongs to the first control in it
    }
  }
  steppers();

  // Name colours as in the game (styles.css, .q-*). A creature's rank is only in its name: "(Champion)", "(Dragon LE)", "(Xmas Titan)".
  const rarityClass = (rarity) => (rarity ? `q-${rarity.replace(/ \(.*\)$/, '').toLowerCase().replaceAll(' ', '-')}` : '');
  const creatureClass = (name) => `q-${name.match(/\((Champion|Elite|Super Elite)\)$/)?.[1].toLowerCase().replace(' ', '-') ?? (/(\(Legendary| LE|\(LE)\)$/.test(name) ? 'legendary' : /Titan\)$/.test(name) ? 'titan' : 'common')}`;

  document.getElementById('logoutButton')?.addEventListener('click', async () => {
    await api('POST', 'logout').catch(() => {});
    window.location.reload();
  });

  return { el, get: (path) => api('GET', path), send: api, rarityClass, creatureClass, settings, sorted, between, show, table, steppers };
})();
