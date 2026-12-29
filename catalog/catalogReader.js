// catalog/catalogReader.js - specs/tasks/2026-11-guide-catalog-reader.md
// Read-only views of the local catalog for the site's guide page and the owner dashboard, read through
// code-owned column lists and relation queries; caller text is only ever a bound parameter. Nothing
// here reaches the game or guide.fallensword.com, and no provenance, run or Guide-attempt state
// leaves this module.
import { CatalogError } from '../_gg_data/handler/catalogStore.js';

export const BROWSE_KINDS = Object.freeze(['item', 'creature', 'realm', 'master_realm', 'relic', 'quest', 'shop']);
export const MAX_RELATED = 25;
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
export const likePattern = text => `%${text.replace(/[!%_]/g, m => `!${m}`)}%`;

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

// A whole number inside a JSON text column; NULL for anything else, so no stored row can fail a list.
const jsonNumber = (column, path) => `CASE WHEN JSON_VALID(${column}) THEN CASE WHEN JSON_TYPE(JSON_EXTRACT(${column}, '$.${path}')) = 'INTEGER' THEN JSON_VALUE(${column}, '$.${path}' RETURNING SIGNED) END END`;
const STAT_NAMES = { attack: 'Attack', defense: 'Defense', armor: 'Armor', damage: 'Damage', hp: 'HP', xpGain: 'XP Gain', stamina: 'Stamina', staminaGain: 'Stamina Gain', goldGain: 'Gold Gain' };
const RANGE_NAMES = { xp: 'XP', gold: 'Gold', attack: 'Attack', defense: 'Defense', armor: 'Armor', damage: 'Damage', hp: 'HP' };
const numbers = (names, sql) => Object.fromEntries(Object.entries(names).map(([key, label]) => [key, { label, sql: sql(key) }]));
/** The stored numbers index() lists per kind. Creature stats are ranges and count by their highest value. */
const BROWSE_NUMBERS = Object.freeze({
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

// Item type/level and creature class/level come from migration 023's indexed virtual columns.
const BROWSE_SQL = Object.freeze({
    item: { from: 'items s', level: 's.stat_level' },
    creature: { from: 'creatures s', level: 's.stat_level' },
    realm: { from: 'realms s', level: 's.min_level' },
    master_realm: { from: 'master_realms s', level: 's.min_level' },
    relic: { from: 'relics s LEFT JOIN realms r ON r.id = s.realm_id', level: null },
    shop: { from: 'shops s LEFT JOIN realms r ON r.id = s.realm_id', level: null },
    quest: { from: 'quests s LEFT JOIN realms r ON r.id = s.realm_id', level: 's.min_level' },
});

const RANK_CASE = `CASE ${Object.keys(RANK_SQL).map(rank => `WHEN ${RANK_SQL[rank]} THEN '${rank}'`).join(' ')} END`;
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

/**
 * @param {{db: {query: Function}}} deps Migrated catalog connection (read-only use).
 * @returns {{index: Function, card: Function}} Reader.
 */
export function createCatalogReader({ db }) {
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
    };
}
