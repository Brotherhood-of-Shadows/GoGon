// catalog/catalogReader.js - specs/tasks/2026-11-guide-catalog-reader.md
// Read-only views of the local catalog for the Discord guide and the owner dashboard. Search, cards
// and browse lists (specs/tasks/2026-11-guide-browse.md) read serving rows through code-owned column
// lists and relation queries; caller text is only ever a bound parameter. Nothing here reaches the
// game or guide.fallensword.com, and no provenance, run or Guide-attempt state leaves this module.
import { CatalogError } from '../_gg_data/handler/catalogStore.js';

export const BROWSE_KINDS = Object.freeze(['item', 'creature', 'realm', 'master_realm', 'relic', 'quest', 'shop']);
export const MAX_SEARCH_RESULTS = 25;
export const MAX_RELATED = 25;
export const MAX_QUERY_LENGTH = 64;
const SEARCH_CANDIDATES = 200;
const MAX_JSON_OUT = 16 * 1024;
const MAX_ID = Number.MAX_SAFE_INTEGER;

/** Plain-language incomplete reasons; keep identical to REASON_LABELS in control-plane/public/app.js. */
export const INCOMPLETE_REASON_LABELS = Object.freeze({
    manual_field_incomplete: 'some fields are awaiting Guide updates',
    guide_detail_missing: 'guide detail not read yet',
    guide_detail_failed: 'guide detail failed validation',
    required_field_missing: 'a required field is missing',
    known_drop_unresolved: 'a known drop is not in the catalog',
});

/** Serving columns each kind may return. JSON columns are parsed and size-bounded on the way out. */
export const SERVING = Object.freeze({
    item: { table: 'items', list: ['id', 'name', 'rarity', 'imageUrl'], detail: ['id', 'name', 'rarity', 'imageUrl', 'stats', 'enhancements', 'droppedBy', 'setBonuses', 'setId', 'setName', 'guideSections', 'details'], json: ['stats', 'enhancements', 'droppedBy', 'setBonuses', 'guideSections', 'details'] },
    creature: { table: 'creatures', list: ['id', 'name', 'imageUrl'], detail: ['id', 'name', 'imageUrl', 'description', 'stats', 'enhancements', 'droppedItems', 'guideSections'], json: ['stats', 'enhancements', 'droppedItems', 'guideSections'] },
    realm: { table: 'realms', list: ['id', 'name', 'min_level', 'master_realm_id'], detail: ['id', 'name', 'min_level', 'master_realm_id', 'shops', 'connections', 'map_objects'], json: ['shops', 'connections', 'map_objects'] },
    master_realm: { table: 'master_realms', list: ['id', 'name'], detail: ['id', 'name', 'min_level', 'imageUrl', 'connected_realms'], json: ['connected_realms'] },
    relic: { table: 'relics', list: ['id', 'name', 'realm_id'], detail: ['id', 'name', 'realm_id', 'details'], json: ['details'], natural: true },
    quest: { table: 'quests', list: ['id', 'name', 'realm_id', 'min_level'], detail: ['id', 'name', 'realm_id', 'min_level', 'details'], json: ['details'], natural: true },
    shop: { table: 'shops', list: ['id', 'name', 'realm_id'], detail: ['id', 'name', 'imageUrl', 'realm_id', 'location', 'items'], json: ['items'] },
});
const INT_COLUMNS = new Set(['id', 'min_level', 'master_realm_id', 'setId', 'realm_id']);

/** A LIKE substring pattern for `ESCAPE '!'`; % and _ in the text match literally. */
export const likePattern = (text, { prefix = false } = {}) => `${prefix ? '' : '%'}${text.replace(/[!%_]/g, m => `!${m}`)}%`;

/** One serving column as returned to callers: integers as numbers, JSON parsed (bounded), text capped. */
export function cellValue(col, value, spec) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'bigint' || INT_COLUMNS.has(col)) return Number(value);
    if (spec.json.includes(col)) {
        if (typeof value !== 'string' || value.length > MAX_JSON_OUT) return { truncated: true };
        try { return JSON.parse(value); } catch { return null; }
    }
    return typeof value === 'string' ? value.slice(0, 8192) : value;
}

/** The catalog_entities key of a serving row. */
export const servingKey = (kind, row) => (SERVING[kind].natural ? `${row.realm_id}:${row.name}` : String(row.id));

// Relation queries shared by the dashboard (getEntity) and cards. `from`/`where` are code-owned;
// every value is a bound parameter. Rows expose id, name and optional extra columns.
const RELATIONS = Object.freeze({
    realmCreatures: { kind: 'creature', cols: 'c.id, c.name', from: 'realm_creatures rc JOIN creatures c ON c.id = rc.creature_id', where: 'rc.realm_id = ?', order: 'c.id' },
    realmRelics: { kind: 'relic', cols: 'id, name', from: 'relics', where: 'realm_id = ?', order: 'name' },
    realmQuests: { kind: 'quest', cols: 'id, name, min_level', from: 'quests', where: 'realm_id = ?', order: 'name' },
    creatureRealms: { kind: 'realm', cols: 'r.id, r.name', from: 'realm_creatures rc JOIN realms r ON r.id = rc.realm_id', where: 'rc.creature_id = ?', order: 'r.id' },
    creatureDrops: { kind: 'item', cols: 'i.id, i.name, i.rarity', from: 'creature_drops cd JOIN items i ON i.id = cd.item_id', where: 'cd.creature_id = ?', order: 'i.id' },
    itemDroppedBy: { kind: 'creature', cols: 'c.id, c.name', from: 'creature_drops cd JOIN creatures c ON c.id = cd.creature_id', where: 'cd.item_id = ?', order: 'c.id' },
    itemSetPieces: { kind: 'item', cols: 'id, name, rarity', from: 'items', where: 'setId = ? AND id <> ?', order: 'id' },
    masterRealmRealms: { kind: 'realm', cols: 'id, name, min_level', from: 'realms', where: 'master_realm_id = ?', order: 'min_level, id' },
});

/** Rows of one relation, at most `limit`, with the full count when more exist.
 * @param {{query: Function}} db Catalog connection.
 * @param {keyof RELATIONS} name Relation.
 * @param {Array<number>} params Bound IDs.
 * @param {number} limit Row cap.
 * @returns {Promise<{total: number, rows: object[]}>} Bounded rows.
 */
export async function relatedRows(db, name, params, limit) {
    const r = RELATIONS[name];
    const rows = await db.query(`SELECT ${r.cols} FROM ${r.from} WHERE ${r.where} ORDER BY ${r.order} LIMIT ${limit + 1}`, params);
    if (rows.length <= limit) return { total: rows.length, rows };
    const [{ n }] = await db.query(`SELECT COUNT(*) AS n FROM ${r.from} WHERE ${r.where}`, params);
    return { total: Number(n), rows: rows.slice(0, limit) };
}

/** The owner dashboard's relation lists (shape unchanged since CAT-TASK-005, 200 rows each).
 * @param {{query: Function}} db Catalog connection.
 * @param {string} kind Catalog kind.
 * @param {object} fields Parsed serving fields of the entity.
 * @returns {Promise<object>} Relations keyed as getEntity() returns them.
 */
export async function dashboardRelations(db, kind, fields) {
    const id = Number(fields.id);
    const rows = async (name, params = [id]) => (await relatedRows(db, name, params, 200)).rows;
    if (kind === 'master_realm') {
        return { connectedRealms: Array.isArray(fields.connected_realms)
            ? fields.connected_realms.map(realm => ({ id: realm.realmId, name: realm.realmName, minLevel: realm.minLevel })) : [] };
    }
    if (kind === 'realm') {
        return {
            creatures: (await rows('realmCreatures')).map(r => ({ id: Number(r.id), name: r.name })),
            relics: (await rows('realmRelics')).map(r => r.name),
            quests: (await rows('realmQuests')).map(r => ({ name: r.name, minLevel: r.min_level === null ? null : Number(r.min_level) })),
        };
    }
    if (kind === 'creature') {
        return {
            realms: (await rows('creatureRealms')).map(r => ({ id: Number(r.id), name: r.name })),
            drops: (await rows('creatureDrops')).map(r => ({ id: Number(r.id), name: r.name })),
        };
    }
    if (kind === 'item') return { droppedBy: (await rows('itemDroppedBy')).map(r => ({ id: Number(r.id), name: r.name })) };
    return {};
}

const asArray = value => (Array.isArray(value) ? value : []);
const asObject = value => (value && typeof value === 'object' && !Array.isArray(value) && !value.truncated ? value : {});
const text = (value, max = 191) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const int = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const entry = (kind, id, name, extra = {}) => ({ kind, id: Number(id), name: text(name) ?? `#${id}`, known: true, ...extra });

function validKind(kind) {
    if (!BROWSE_KINDS.includes(kind)) throw new CatalogError('invalid', 'Unknown kind.', { field: 'kind' });
}
function validId(id) {
    if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ID) throw new CatalogError('invalid', 'ID must be a positive integer.', { field: 'id' });
}

// Short text that tells same-named entries apart in search results.
function searchHint(kind, row) {
    const stats = asObject(cellValue('stats', row.stats ?? null, { json: ['stats'] }));
    const level = value => (int(value) === null ? null : `Lvl ${int(value)}`);
    const parts = {
        item: [text(stats.type, 64), text(row.rarity, 64), level(stats.level)],
        creature: [text(stats.class, 64), level(stats.level)],
        realm: [level(row.min_level)],
        master_realm: [level(row.min_level)],
        relic: [text(row.realm_name)],
        quest: [text(row.realm_name), level(row.min_level)],
        shop: [text(row.realm_name)],
    }[kind];
    return parts.filter(Boolean).join(' • ').slice(0, 100);
}

// --- browse (specs/tasks/2026-11-guide-browse.md) ----------------------------------------------
export const BROWSE_PAGE_SIZE = 10;
export const MAX_BROWSE_PAGE = 9999;
export const MAX_BROWSE_LEVEL = 1_000_000;
const MAX_FILTER_TEXT = 64;

const LEVELS = [{ key: 'minLevel', type: 'level' }, { key: 'maxLevel', type: 'level' }];

// A whole number inside a JSON text column; NULL for anything else, so no stored row can fail a list.
const jsonNumber = (column, path) => `CASE WHEN JSON_VALID(${column}) THEN CASE WHEN JSON_TYPE(JSON_EXTRACT(${column}, '$.${path}')) = 'INTEGER' THEN JSON_VALUE(${column}, '$.${path}' RETURNING SIGNED) END END`;
const STAT_NAMES = { attack: 'Attack', defense: 'Defense', armor: 'Armor', damage: 'Damage', hp: 'HP', xpGain: 'XP Gain', stamina: 'Stamina', staminaGain: 'Stamina Gain', goldGain: 'Gold Gain' };
const RANGE_NAMES = { xp: 'XP', gold: 'Gold', attack: 'Attack', defense: 'Defense', armor: 'Armor', damage: 'Damage', hp: 'HP' };
const numbers = (names, sql) => Object.fromEntries(Object.entries(names).map(([key, label]) => [key, { label, sql: sql(key) }]));
/** The stored numbers each kind can be sorted by; `level` and `name` are added where they apply.
 * Creature stats are ranges and sort by their highest value. */
export const BROWSE_NUMBERS = Object.freeze({
    item: numbers(STAT_NAMES, key => jsonNumber('s.stats', key)),
    creature: numbers(RANGE_NAMES, key => jsonNumber('s.stats', `${key}.max`)),
    realm: {}, master_realm: {}, shop: {},
    relic: numbers(STAT_NAMES, key => jsonNumber('s.details', `stats.${key}`)),
    quest: numbers({ xp: 'XP reward', gold: 'Gold reward' }, key => jsonNumber('s.details', `rewards.${key}`)),
});
// The Guide names a creature's rank only in its name: "(Champion)", "(Dragon LE)", "(Xmas Titan)".
const RANKS = { Champion: ['%(Champion)'], Elite: ['%(Elite)'], 'Super Elite': ['%(Super Elite)'], Legendary: ['%(Legendary)', '% LE)', '%(LE)'], Titan: ['%Titan)'] };
const rankSql = patterns => `(${patterns.map(pattern => `s.name LIKE '${pattern}'`).join(' OR ')})`;
const RANK_SQL = { ...Object.fromEntries(Object.entries(RANKS).map(([rank, patterns]) => [rank, rankSql(patterns)])), Normal: `NOT ${rankSql(Object.values(RANKS).flat())}` };
export const CREATURE_RANKS = Object.freeze(['Normal', ...Object.keys(RANKS)]);
const SORTED_BY_REALM = new Set(['relic', 'shop']);
export const browseSorts = kind => [SORTED_BY_REALM.has(kind) ? 'realm' : 'level', 'name', ...Object.keys(BROWSE_NUMBERS[kind])];
// Added after each kind's own filters: any stored text, the order, and bounds on the sorted number.
const common = kind => [{ key: 'text', type: 'text' }, { key: 'sort', type: 'choice', values: browseSorts(kind) }, { key: 'order', type: 'choice', values: ['asc', 'desc'] },
    ...(Object.keys(BROWSE_NUMBERS[kind]).length ? [{ key: 'minValue', type: 'amount' }, { key: 'maxValue', type: 'amount' }] : [])];
export const MAX_BROWSE_AMOUNT = 1e12;
/** Each kind's browse filters, in the order list state encodes them. */
export const BROWSE_FILTERS = Object.freeze({
    item: Object.freeze([{ key: 'rarity', type: 'text' }, { key: 'type', type: 'text' }, ...LEVELS, ...common('item')]),
    creature: Object.freeze([{ key: 'class', type: 'text' }, ...LEVELS, { key: 'rank', type: 'choice', values: CREATURE_RANKS }, ...common('creature')]),
    realm: Object.freeze([{ key: 'masterRealm', type: 'id' }, ...LEVELS, ...common('realm')]),
    master_realm: Object.freeze([...LEVELS, ...common('master_realm')]),
    relic: Object.freeze([{ key: 'realm', type: 'id' }, ...common('relic')]),
    quest: Object.freeze([{ key: 'realm', type: 'id' }, ...LEVELS, ...common('quest')]),
    shop: Object.freeze([{ key: 'realm', type: 'id' }, ...common('shop')]),
});

// Code-owned SQL per kind: `match` fragments take exactly one bound value; `values` are the
// columns whose distinct stored values autocomplete text filters. Item type/level and creature
// class/level come from migration 023's indexed virtual columns. `text` lists the columns the text
// filter reads.
// shortcut: the text filter and number sorts read every row of the kind; index them if a list gets slow.
const BROWSE_SQL = Object.freeze({
    item: { cols: 's.id, s.name, s.rarity, s.stats', from: 'items s', level: 's.stat_level', text: 's.name, s.setName, s.enhancements, s.droppedBy, s.guideSections',
        match: { rarity: 's.rarity = ?', type: 's.stat_type = ?' }, values: { rarity: ['items', 'rarity'], type: ['items', 'stat_type'] } },
    creature: { cols: 's.id, s.name, s.stats', from: 'creatures s', level: 's.stat_level', text: 's.name, s.description, s.enhancements, s.droppedItems, s.guideSections',
        match: { class: 's.stat_class = ?' }, values: { class: ['creatures', 'stat_class'] } },
    realm: { cols: 's.id, s.name, s.min_level', from: 'realms s', level: 's.min_level', text: 's.name, s.shops, s.map_objects', match: { masterRealm: 's.master_realm_id = ?' }, refs: { masterRealm: 'master_realms' } },
    master_realm: { cols: 's.id, s.name, s.min_level', from: 'master_realms s', level: 's.min_level', text: 's.name, s.connected_realms', match: {} },
    relic: { cols: 's.id, s.name, s.realm_id, r.name AS realm_name', from: 'relics s LEFT JOIN realms r ON r.id = s.realm_id', level: null, text: 's.name, s.details',
        match: { realm: 's.realm_id = ?' }, refs: { realm: 'realms' } },
    shop: { cols: 's.id, s.name, s.realm_id, r.name AS realm_name', from: 'shops s LEFT JOIN realms r ON r.id = s.realm_id', level: null, text: 's.name, s.items',
        match: { realm: 's.realm_id = ?' }, refs: { realm: 'realms' } },
    quest: { cols: 's.id, s.name, s.realm_id, s.min_level, r.name AS realm_name', from: 'quests s LEFT JOIN realms r ON r.id = s.realm_id', level: 's.min_level', text: 's.name, s.details',
        match: { realm: 's.realm_id = ?' }, refs: { realm: 'realms' } },
});

const RANK_CASE = `CASE ${CREATURE_RANKS.map(rank => `WHEN ${RANK_SQL[rank]} THEN '${rank}'`).join(' ')} END`;
// What index() adds to each kind's level and BROWSE_NUMBERS: text groups, and the names of related entries.
const INDEX_SQL = Object.freeze({
    item: { groups: { Type: 's.stat_type', Rarity: 's.rarity', Set: 's.setName' }, stored: 's.enhancements', setBonus: 's.setBonuses',
        related: ['Dropped by', 'SELECT cd.item_id AS id, c.name FROM creature_drops cd JOIN creatures c ON c.id = cd.creature_id'] },
    creature: { groups: { Class: 's.stat_class', Rank: RANK_CASE }, stored: 's.enhancements',
        related: ['Drops', 'SELECT cd.creature_id AS id, i.name FROM creature_drops cd JOIN items i ON i.id = cd.item_id'] },
    realm: { groups: { 'Master realm': '(SELECT m.name FROM master_realms m WHERE m.id = s.master_realm_id)' },
        related: ['Creatures', 'SELECT rc.realm_id AS id, c.name FROM realm_creatures rc JOIN creatures c ON c.id = rc.creature_id'] },
    master_realm: { groups: {}, related: ['Realms', 'SELECT master_realm_id AS id, name FROM realms WHERE master_realm_id IS NOT NULL'] },
    relic: { groups: { Realm: 'r.name' } },
    quest: { groups: { Realm: 'r.name' } },
    shop: { groups: { Realm: 'r.name' }, stored: 's.items', related: ['Sells'] },
});
const parsedObject = value => { try { return asObject(JSON.parse(value)); } catch { return {}; } };
const parsedArray = value => { try { return asArray(JSON.parse(value)); } catch { return []; } };
/** { enhancement: % } from a stored list: items have { name, value }, creatures "Dodge:45% - 50%" (the highest counts). The snapshot's nameless "Enhancement #123" is left out. */
function enhancementValues(list, suffix = '') {
    return Object.fromEntries(asArray(list).flatMap(e => {
        const [, name, value] = typeof e === 'string' ? e.match(/^([^\d:]+?)\s*:?\s*(?:\d+%\s*-\s*)?(\d+)%$/) ?? [] : [null, text(e?.name), e?.value];
        return name && !/^Enhancement #\d+$/.test(name) && int(value) !== null ? [[name + suffix, int(value)]] : [];
    }));
}
// The fsdatabase snapshot escapes some apostrophes: Mentu\'s Set.
const plainName = value => (value === null || value === undefined ? null : String(value).replaceAll("\\'", "'"));

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const invalidFilter = (key, message) => new CatalogError('invalid', message, { field: key });

/** Validated browse filters: only the kind's keys, levels ordered min <= max.
 * @param {string} kind Catalog kind.
 * @param {object} filters Raw filters.
 * @returns {object} Normalized filters (unset keys omitted).
 */
export function normalizeBrowseFilters(kind, filters = {}) {
    validKind(kind);
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw invalidFilter('filters', 'Filters must be an object.');
    const allowed = new Map(BROWSE_FILTERS[kind].map(filter => [filter.key, filter]));
    const out = {};
    for (const [key, value] of Object.entries(filters)) {
        if (value === undefined || value === null) continue;
        const { type, values } = allowed.get(key) ?? {};
        if (!type) throw invalidFilter(key, 'Unknown filter.');
        if (type === 'text' && !(typeof value === 'string' && value.length >= 1 && value.length <= MAX_FILTER_TEXT && !CONTROL_CHARS.test(value))) throw invalidFilter(key, `Filter text must be 1-${MAX_FILTER_TEXT} characters.`);
        if (type === 'id' && !(Number.isSafeInteger(value) && value >= 1)) throw invalidFilter(key, 'ID must be a positive integer.');
        if (type === 'level' && !(Number.isSafeInteger(value) && value >= 0 && value <= MAX_BROWSE_LEVEL)) throw invalidFilter(key, `Level must be 0-${MAX_BROWSE_LEVEL}.`);
        if (type === 'choice' && !values.includes(value)) throw invalidFilter(key, 'Unknown choice.');
        if (type === 'amount' && !(Number.isSafeInteger(value) && value >= 0 && value <= MAX_BROWSE_AMOUNT)) throw invalidFilter(key, `Value must be 0-${MAX_BROWSE_AMOUNT}.`);
        out[key] = value;
    }
    if ((out.minValue !== undefined || out.maxValue !== undefined) && !BROWSE_NUMBERS[kind][out.sort]) throw invalidFilter('sort', 'A minimum or maximum value needs a stat to sort by.');
    if (out.minValue !== undefined && out.maxValue !== undefined && out.minValue > out.maxValue) [out.minValue, out.maxValue] = [out.maxValue, out.minValue];
    if (out.minLevel !== undefined && out.maxLevel !== undefined && out.minLevel > out.maxLevel) [out.minLevel, out.maxLevel] = [out.maxLevel, out.minLevel];
    return out;
}

function browseWhere(kind, filters) {
    const sql = BROWSE_SQL[kind];
    const clauses = ['s.name IS NOT NULL'];
    const params = [];
    for (const { key } of BROWSE_FILTERS[kind]) {
        if (filters[key] === undefined) continue;
        if (key === 'minLevel') clauses.push(`${sql.level} >= ?`);
        else if (key === 'maxLevel') clauses.push(`${sql.level} <= ?`);
        else if (key === 'minValue') clauses.push(`${BROWSE_NUMBERS[kind][filters.sort].sql} >= ?`);
        else if (key === 'maxValue') clauses.push(`${BROWSE_NUMBERS[kind][filters.sort].sql} <= ?`);
        else if (key === 'text') { clauses.push(`LOWER(CONCAT_WS(' ', ${sql.text})) LIKE ? ESCAPE '!'`); params.push(likePattern(filters.text.trim().toLowerCase())); continue; }
        else if (key === 'rank') { clauses.push(RANK_SQL[filters.rank]); continue; }
        else if (key === 'sort' || key === 'order') continue;
        else clauses.push(sql.match[key]);
        params.push(filters[key]);
    }
    return { where: clauses.join(' AND '), params };
}

// Numbers list highest first unless asked otherwise; levels, names and realms lowest first. Entries
// without a value come last either way.
function browseOrder(kind, { sort, order }) {
    const number = BROWSE_NUMBERS[kind][sort]?.sql;
    const column = number ?? (sort === 'name' ? 's.name' : SORTED_BY_REALM.has(kind) ? 'r.name' : BROWSE_SQL[kind].level);
    const direction = (order ?? (number ? 'desc' : 'asc')).toUpperCase();
    return `${column} IS NULL, ${column} ${direction}, s.name, s.id`;
}

function valueColumn(kind, key) {
    validKind(kind);
    const column = BROWSE_SQL[kind].values?.[key];
    if (!column) throw invalidFilter(key, 'This filter has no stored values.');
    return column;
}

const SEARCH_SQL = Object.freeze({
    item: { cols: 's.id, s.name, s.rarity, s.stats', from: 'items s' },
    creature: { cols: 's.id, s.name, s.stats', from: 'creatures s' },
    realm: { cols: 's.id, s.name, s.min_level', from: 'realms s' },
    master_realm: { cols: 's.id, s.name, s.min_level', from: 'master_realms s' },
    relic: { cols: 's.id, s.name, r.name AS realm_name', from: 'relics s LEFT JOIN realms r ON r.id = s.realm_id' },
    quest: { cols: 's.id, s.name, s.min_level, r.name AS realm_name', from: 'quests s LEFT JOIN realms r ON r.id = s.realm_id' },
    shop: { cols: 's.id, s.name, r.name AS realm_name', from: 'shops s LEFT JOIN realms r ON r.id = s.realm_id' },
});

/**
 * @param {{db: {query: Function}}} deps Migrated catalog connection (read-only use).
 * @returns {{index: Function, search: Function, findExact: Function, card: Function, browse: Function, filterValues: Function,
 *     resolveFilterValue: Function}} Reader.
 */
export function createCatalogReader({ db }) {
    const searchResult = (kind, row) => ({ kind, id: Number(row.id), name: text(row.name) ?? `#${row.id}`, hint: searchHint(kind, row) });

    async function completenessOf(kind, row) {
        const [state] = await db.query('SELECT completeness, incomplete_reason FROM catalog_entities WHERE entity_kind = ? AND entity_key = ?', [kind, servingKey(kind, row)]);
        if (!state?.completeness) return { completeness: null, reasons: [] };
        const reasons = state.completeness === 'incomplete' && state.incomplete_reason
            ? String(state.incomplete_reason).split(',').filter(reason => Object.hasOwn(INCOMPLETE_REASON_LABELS, reason)) : [];
        return { completeness: state.completeness, reasons };
    }

    async function relation(name, params) {
        const { total, rows } = await relatedRows(db, name, params, MAX_RELATED);
        const kind = RELATIONS[name].kind;
        return { kind, total, entries: rows.map(row => entry(kind, row.id, row.name, row.min_level === undefined ? {} : { minLevel: int(row.min_level) })).map((related, i) => (rows[i].rarity ? { ...related, rarity: rows[i].rarity } : related)) };
    }

    // A related list taken from a JSON column: IDs present in `table` open their card; others are
    // listed by their stored name only.
    async function storedRelation(kind, table, list) {
        const items = list.filter(item => Number.isSafeInteger(item.id) && item.id > 0);
        const ids = [...new Set(items.map(item => item.id))].slice(0, 200);
        const known = ids.length
            ? new Map((await db.query(`SELECT id, name FROM ${table} WHERE id IN (${ids.map(() => '?').join(', ')})`, ids)).map(row => [Number(row.id), row.name]))
            : new Map();
        const entries = items.map(item => (known.has(item.id)
            ? entry(kind, item.id, known.get(item.id) ?? item.name)
            : { ...entry(kind, item.id, item.name), known: false }));
        return { kind, total: entries.length, entries: entries.slice(0, MAX_RELATED) };
    }

    async function realmRef(realmId) {
        if (realmId === null) return null;
        const [realm] = await db.query('SELECT id, name FROM realms WHERE id = ?', [realmId]);
        return realm ? entry('realm', realm.id, realm.name) : { kind: 'realm', id: realmId, name: `Realm #${realmId}`, known: false };
    }

    const sections = details => asArray(asObject(details).sections)
        .filter(section => text(section?.heading) && typeof section.text === 'string')
        .map(section => ({ heading: text(section.heading), text: section.text.slice(0, 8192) }));

    const builders = {
        async item(f) {
            const stats = asObject(f.stats);
            const details = asObject(f.details);
            return {
                rarity: text(f.rarity, 64), type: text(stats.type, 64), level: int(stats.level),
                stats: Object.fromEntries(Object.entries(stats).filter(([key, value]) => !['type', 'level'].includes(key) && int(value) !== null).map(([key, value]) => [key, int(value)])),
                enhancements: asArray(f.enhancements).filter(e => text(e?.name) && int(e.value) !== null).map(e => ({ name: text(e.name), value: int(e.value) })),
                set: f.setId || text(f.setName) ? { id: int(f.setId), name: text(f.setName), bonuses: asObject(f.setBonuses) } : null,
                tooltip: {
                    rows: asArray(details.tooltipRows).filter(row => typeof row === 'string').slice(0, 100),
                    notes: asArray(details.notes).filter(note => typeof note === 'string').slice(0, 100),
                    typeDetails: asArray(details.typeDetails).filter(value => typeof value === 'string').slice(0, 16),
                    durability: details.durability && int(details.durability.max) !== null ? { current: int(details.durability.current), max: int(details.durability.max) } : null,
                },
                sections: sections({ sections: f.guideSections }),
                relations: {
                    droppedBy: await relation('itemDroppedBy', [f.id]),
                    ...(f.setId ? { setPieces: await relation('itemSetPieces', [f.setId, f.id]) } : {}),
                },
            };
        },
        async creature(f) {
            const stats = asObject(f.stats);
            const range = value => (value && int(value.min) !== null && int(value.max) !== null ? { min: int(value.min), max: int(value.max) } : null);
            return {
                class: text(stats.class, 64), level: int(stats.level), description: text(f.description, 4096),
                stats: Object.fromEntries(['attack', 'defense', 'armor', 'damage', 'hp', 'gold', 'xp'].map(key => [key, range(stats[key])]).filter(([, value]) => value)),
                enhancements: asArray(f.enhancements).map(value => text(typeof value === 'string' ? value : value?.name, 256)).filter(Boolean),
                sections: sections({ sections: f.guideSections }),
                relations: { drops: await relation('creatureDrops', [f.id]), realms: await relation('creatureRealms', [f.id]) },
            };
        },
        async realm(f) {
            const stairways = asArray(f.connections).map(target => ({ id: int(target?.targetRealmId), name: target?.targetRealmName }));
            return {
                minLevel: int(f.min_level),
                masterRealm: f.master_realm_id === null ? null : await (async () => {
                    const [master] = await db.query('SELECT id, name FROM master_realms WHERE id = ?', [f.master_realm_id]);
                    return master ? entry('master_realm', master.id, master.name) : null;
                })(),
                places: asArray(f.map_objects).filter(place => text(place?.name) && int(place.x) !== null && int(place.y) !== null).slice(0, 60).map(place => `${text(place.name)} (${int(place.x)}, ${int(place.y)})`),
                shops: asArray(f.shops).map(shop => text(shop?.shopName)).filter(Boolean).slice(0, 50),
                relations: {
                    creatures: await relation('realmCreatures', [f.id]),
                    relics: await relation('realmRelics', [f.id]),
                    quests: await relation('realmQuests', [f.id]),
                    stairways: await storedRelation('realm', 'realms', stairways),
                },
            };
        },
        async master_realm(f) {
            const linked = (await relatedRows(db, 'masterRealmRealms', [f.id], 200)).rows.map(row => ({ id: Number(row.id), name: row.name }));
            const listed = asArray(f.connected_realms).map(realm => ({ id: int(realm?.realmId), name: realm?.realmName }));
            const merged = [...new Map([...listed, ...linked].filter(realm => realm.id).map(realm => [realm.id, realm])).values()];
            return { minLevel: int(f.min_level), relations: { realms: await storedRelation('realm', 'realms', merged) } };
        },
        async relic(f) {
            return { realm: await realmRef(f.realm_id), sections: sections(f.details) };
        },
        async quest(f) {
            const { prerequisites, rewards } = asObject(f.details);
            return { realm: await realmRef(f.realm_id), minLevel: int(f.min_level), stages: sections(f.details), prerequisites: text(prerequisites, 1000), rewards: { xp: int(rewards?.xp), gold: int(rewards?.gold) } };
        },
        async shop(f) {
            const items = asArray(f.items).filter(item => int(item?.itemId));
            return {
                realm: await realmRef(f.realm_id), location: text(f.location, 32),
                prices: items.map(item => `${text(item.itemName) ?? `#${item.itemId}`}: ${int(item.price)?.toLocaleString('en-US') ?? '?'} ${text(item.currency, 32) ?? ''}`.trim()),
                relations: { items: await storedRelation('item', 'items', items.map(item => ({ id: item.itemId, name: item.itemName }))) },
            };
        },
    };

    return {
        /** Every entry of a kind in a compact form, for a page that filters and sorts by itself.
         * @param {string} kind Catalog kind.
         * @returns {Promise<{kind: string, groups: string[], numbers: string[], related: string|null, entries: Array<Array>}>}
         *   entries: [id, name, level, group values, numbers, related names, enhancements by name (a set's end in " (set bonus)")], in the order of the headers.
         */
        async index(kind) {
            validKind(kind);
            const { groups, related, stored, setBonus } = INDEX_SQL[kind];
            const { from, level } = BROWSE_SQL[kind];
            const numbers = Object.values(BROWSE_NUMBERS[kind]);
            const cols = ['s.id', 's.name', `${level ?? 'r.min_level'} AS level`, ...Object.values(groups).map((sql, i) => `${sql} AS g${i}`),
                ...numbers.map(({ sql }, i) => `${sql} AS n${i}`), ...(stored ? [`${stored} AS stored_list`] : []), ...(setBonus ? [`${setBonus} AS set_bonus`] : [])];
            const rows = await db.query(`SELECT ${cols.join(', ')} FROM ${from} WHERE s.name IS NOT NULL ORDER BY s.id`);
            const names = new Map();
            for (const row of related?.[1] ? await db.query(related[1]) : []) {
                const id = Number(row.id);
                if (!names.has(id)) names.set(id, []);
                names.get(id).push(plainName(row.name));
            }
            return {
                kind, groups: Object.keys(groups), numbers: numbers.map(({ label }) => label), related: related?.[0] ?? null,
                entries: rows.map(row => {
                    const list = stored ? parsedArray(row.stored_list) : [];
                    return [Number(row.id), plainName(row.name), int(row.level), Object.keys(groups).map((_, i) => plainName(row[`g${i}`])), numbers.map((_, i) => int(row[`n${i}`])),
                        kind === 'shop' ? list.map(item => text(item?.itemName)).filter(Boolean) : names.get(Number(row.id)) ?? [],
                        kind === 'shop' ? {} : { ...enhancementValues(list), ...enhancementValues(parsedObject(row.set_bonus).enhancements, ' (set bonus)') }];
                }),
            };
        },

        /** AC-1: up to 25 entries whose names contain the text; prefix matches first, then shorter names.
         * @param {string} kind Catalog kind.
         * @param {string} query 0-64 characters; empty returns the newest entries.
         * @returns {Promise<Array<{kind: string, id: number, name: string, hint: string}>>} Results.
         */
        async search(kind, query) {
            validKind(kind);
            if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH) throw new CatalogError('invalid', `Query must be at most ${MAX_QUERY_LENGTH} characters.`, { field: 'query' });
            const sql = SEARCH_SQL[kind];
            const needle = query.trim().toLowerCase();
            if (!needle) {
                const rows = await db.query(`SELECT ${sql.cols} FROM ${sql.from} WHERE s.name IS NOT NULL ORDER BY s.id DESC LIMIT ${MAX_SEARCH_RESULTS}`);
                return rows.map(row => searchResult(kind, row));
            }
            const rows = await db.query(
                `SELECT ${sql.cols} FROM ${sql.from} WHERE LOWER(s.name) LIKE ? ESCAPE '!'
                 ORDER BY CASE WHEN LOWER(s.name) LIKE ? ESCAPE '!' THEN 0 ELSE 1 END, s.id LIMIT ${SEARCH_CANDIDATES}`,
                [likePattern(needle), likePattern(needle, { prefix: true })]);
            return rows
                .map(row => ({ row, name: String(row.name ?? '') }))
                .sort((a, b) => Number(!a.name.toLowerCase().startsWith(needle)) - Number(!b.name.toLowerCase().startsWith(needle))
                    || a.name.length - b.name.length || Number(a.row.id) - Number(b.row.id))
                .slice(0, MAX_SEARCH_RESULTS)
                .map(({ row }) => searchResult(kind, row));
        },

        /** Entries whose whole name matches case-insensitively (a typed name not picked from autocomplete).
         * @param {string} kind Catalog kind.
         * @param {string} name 1-64 characters.
         * @returns {Promise<Array<{kind: string, id: number, name: string, hint: string}>>} At most 25.
         */
        async findExact(kind, name) {
            validKind(kind);
            const needle = typeof name === 'string' ? name.trim().toLowerCase() : '';
            if (!needle || needle.length > MAX_QUERY_LENGTH) throw new CatalogError('invalid', `Name must be 1-${MAX_QUERY_LENGTH} characters.`, { field: 'name' });
            const sql = SEARCH_SQL[kind];
            const rows = await db.query(`SELECT ${sql.cols} FROM ${sql.from} WHERE LOWER(s.name) = ? ORDER BY s.id LIMIT ${MAX_SEARCH_RESULTS}`, [needle]);
            return rows.map(row => searchResult(kind, row));
        },

        /** AC-2/AC-3: display model of one entity with bounded relations and its completeness.
         * @param {string} kind Catalog kind.
         * @param {number} id Serving-table ID.
         * @returns {Promise<object|null>} Card, or null when the entity does not exist.
         */
        async card(kind, id) {
            validKind(kind);
            validId(id);
            const spec = SERVING[kind];
            const [row] = await db.query(`SELECT ${spec.detail.map(c => `\`${c}\``).join(', ')} FROM ${spec.table} WHERE id = ?`, [id]);
            if (!row) return null;
            const fields = Object.fromEntries(spec.detail.map(c => [c, cellValue(c, row[c], spec)]));
            const imageUrl = typeof fields.imageUrl === 'string' && /^https:\/\/[^\s]+$/.test(fields.imageUrl) ? fields.imageUrl : null;
            return {
                kind, id: fields.id, name: text(fields.name) ?? `#${fields.id}`, imageUrl,
                ...await completenessOf(kind, row),
                ...await builders[kind](fields),
            };
        },

        /** One page of a filtered list, by level unless `sort` says otherwise (entries without the value last).
         * @param {string} kind Catalog kind.
         * @param {object} [filters] BROWSE_FILTERS keys for the kind.
         * @param {number} [page] 1-based page; past the end shows the last page.
         * @returns {Promise<{kind: string, filters: object, filterNames: object, page: number, pages: number, total: number,
         *     entries: Array<{kind: string, id: number, name: string, hint: string, incomplete: boolean, value?: string}>}>} Page; `value` is the sorted number.
         */
        async browse(kind, filters = {}, page = 1) {
            const normalized = normalizeBrowseFilters(kind, filters);
            if (!Number.isSafeInteger(page) || page < 1 || page > MAX_BROWSE_PAGE) throw invalidFilter('page', `Page must be 1-${MAX_BROWSE_PAGE}.`);
            const sql = BROWSE_SQL[kind];
            const { where, params } = browseWhere(kind, normalized);
            const [{ n }] = await db.query(`SELECT COUNT(*) AS n FROM ${sql.from} WHERE ${where}`, params);
            const total = Number(n);
            const pages = Math.max(1, Math.ceil(total / BROWSE_PAGE_SIZE));
            const current = Math.min(page, pages);
            const order = browseOrder(kind, normalized);
            const sorted = BROWSE_NUMBERS[kind][normalized.sort];
            const rows = total ? await db.query(
                `SELECT ${sql.cols}${sorted ? `, ${sorted.sql} AS sort_value` : ''} FROM ${sql.from} WHERE ${where} ORDER BY ${order} LIMIT ${BROWSE_PAGE_SIZE} OFFSET ${(current - 1) * BROWSE_PAGE_SIZE}`, params) : [];
            const keys = rows.map(row => servingKey(kind, row));
            const incomplete = new Set(keys.length
                ? (await db.query(`SELECT entity_key FROM catalog_entities WHERE entity_kind = ? AND completeness = 'incomplete' AND entity_key IN (${keys.map(() => '?').join(', ')})`, [kind, ...keys]))
                    .map(row => String(row.entity_key))
                : []);
            const filterNames = {};
            for (const [key, table] of Object.entries(sql.refs ?? {})) {
                if (normalized[key] === undefined) continue;
                const [ref] = await db.query(`SELECT name FROM ${table} WHERE id = ?`, [normalized[key]]);
                filterNames[key] = text(ref?.name) ?? `#${normalized[key]}`;
            }
            return {
                kind, filters: normalized, filterNames, page: current, pages, total,
                entries: rows.map((row, i) => ({ ...searchResult(kind, row), incomplete: incomplete.has(keys[i]),
                    ...(sorted && row.sort_value !== null ? { value: `${sorted.label} ${Number(row.sort_value).toLocaleString('en-US')}` } : {}) })),
            };
        },

        /** Distinct stored values of a text filter containing the typed text (autocomplete).
         * @param {string} kind Catalog kind.
         * @param {string} key Text filter key (rarity, type, class).
         * @param {string} typed 0-64 characters.
         * @returns {Promise<string[]>} At most 25 values in stored spelling, alphabetical.
         */
        async filterValues(kind, key, typed) {
            const [table, column] = valueColumn(kind, key);
            if (typeof typed !== 'string' || typed.length > MAX_QUERY_LENGTH) throw invalidFilter(key, `Query must be at most ${MAX_QUERY_LENGTH} characters.`);
            const rows = await db.query(`SELECT DISTINCT ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL AND LOWER(${column}) LIKE ? ESCAPE '!' ORDER BY ${column} LIMIT ${MAX_SEARCH_RESULTS}`,
                [likePattern(typed.trim().toLowerCase())]);
            return rows.map(row => String(row.value));
        },

        /** The stored spelling of a text filter value typed in any case, or null when none matches.
         * @param {string} kind Catalog kind.
         * @param {string} key Text filter key.
         * @param {string} value 1-64 characters.
         * @returns {Promise<string|null>} Stored value.
         */
        async resolveFilterValue(kind, key, value) {
            const [table, column] = valueColumn(kind, key);
            const needle = typeof value === 'string' ? value.trim().toLowerCase() : '';
            if (!needle || needle.length > MAX_FILTER_TEXT) throw invalidFilter(key, `Filter text must be 1-${MAX_FILTER_TEXT} characters.`);
            const [row] = await db.query(`SELECT ${column} AS value FROM ${table} WHERE LOWER(${column}) = ? ORDER BY ${column} LIMIT 1`, [needle]);
            return row ? String(row.value) : null;
        },
    };
}
