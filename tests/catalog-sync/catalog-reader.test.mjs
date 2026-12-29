// tests/catalog-sync/catalog-reader.test.mjs - specs/tasks/2026-11-guide-catalog-reader.md
// The read model behind Discord /guide, on the fake MySQL (real MySQL in CI). Serving rows are
// inserted directly; catalog state comes from the real ingest path.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import { freshClient, closeClients } from '../helpers/db-client.mjs';
import { createCatalogStore, CatalogError } from '../../_gg_data/handler/catalogStore.js';
import { createCatalogReader, INCOMPLETE_REASON_LABELS, normalizeBrowseFilters } from '../../catalog/catalogReader.js';
import { parseQuestDetail, parseRelicDetail } from '../../catalog/guideParsers.js';

after(closeClients);

const json = value => JSON.stringify(value);
const doc = name => parseHTML(readFileSync(`tests/catalog-sync/fixtures/${name}`, 'utf8')).document;

async function setup() {
    const db = await freshClient();
    const store = createCatalogStore(db, { invalidateCaches: () => {} });
    const relic = parseRelicDetail(doc('guide-relic-live.html'), 600);
    const quest = parseQuestDetail(doc('guide-quest-live.html'), 160);
    await db.query('INSERT INTO master_realms (id, name, min_level, connected_realms) VALUES (?, ?, ?, ?)',
        [5, 'Elya Desert', 5, json([{ realmId: 9, realmName: 'Mountain Path', minLevel: 1 }, { realmId: 4444, realmName: 'Unread Realm', minLevel: 9 }])]);
    await db.query('INSERT INTO realms (id, name, min_level, master_realm_id, shops, connections) VALUES (?, ?, ?, ?, ?, ?)',
        [9, 'Mountain Path', 1, 5, json([{ shopId: 3, shopName: 'Trader Outpost' }]), json([{ targetRealmId: 7096, targetRealmName: 'Kanarak Forest (Frenzy)' }, { targetRealmId: 9999, targetRealmName: 'Hidden Vale' }])]);
    await db.query('INSERT INTO realms (id, name, min_level, master_realm_id) VALUES (?, ?, ?, ?)', [7096, 'Kanarak Forest (Frenzy)', 3500, 5]);
    await db.query('INSERT INTO items (id, name, rarity, imageUrl, stats, enhancements, setId, setName, setBonuses, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        17070, 'Twangy’s Axe', 'Epic', 'https://cdn2.fallensword.com/items/17070.gif',
        json({ type: 'Weapon', level: 6000, attack: 16940, damage: 7260 }), json([{ name: 'Dodge', value: 100 }]), 77, 'Twangy Set',
        json({ attack: 50, enhancements: [{ name: 'Duelist', value: 5 }] }), json({ durability: { current: 160, max: 160 }, notes: ['Used in recipes'] })]);
    await db.query('INSERT INTO items (id, name, rarity, stats, setId) VALUES (?, ?, ?, ?, ?)', [17071, 'Twangy Helm', 'Epic', json({ type: 'Helmet', level: 6000 }), 77]);
    await db.query('INSERT INTO items (id, name, stats) VALUES (?, ?, ?)', [17069, 'Twangy Core', json({ type: 'Quest' })]);
    await db.query('INSERT INTO items (id, name, stats) VALUES (?, ?, ?)', [12, 'Broken Data', '{not json']);
    await db.query('INSERT INTO creatures (id, name, stats, enhancements, description) VALUES (?, ?, ?, ?, ?)', [
        2277, 'Glacial Rat', json({ class: 'Beast', level: 1, attack: { min: 1, max: 3 }, hp: { min: 5, max: 9 } }), json(['Dodge 5%']), 'A small rat.']);
    await db.query('INSERT INTO realm_creatures (realm_id, creature_id) VALUES (?, ?)', [9, 2277]);
    await db.query('INSERT INTO creature_drops (creature_id, item_id) VALUES (?, ?)', [2277, 17070]);
    await db.query('INSERT INTO relics (id, realm_id, name, details) VALUES (?, ?, ?, ?)', [41, 7096, relic.name, json({ sections: relic.sections })]);
    await db.query('INSERT INTO quests (id, realm_id, name, min_level, details) VALUES (?, ?, ?, ?, ?)', [51, 9, quest.name, quest.minLevel, json({ sections: quest.sections })]);
    await store.ingest({ mode: 'observe_realm', source: 'game_session', observations: [{ kind: 'item', payload: { id: 17070, name: 'Twangy’s Axe' } }] });
    return { db, store, reader: createCatalogReader({ db }), relic, quest };
}

test('search ranks prefix matches, then shorter names, caps at 25 and disambiguates with hints', async () => {
    const { db, reader } = await setup();
    for (let n = 0; n < 30; n++) await db.query('INSERT INTO items (id, name, stats) VALUES (?, ?, ?)', [20000 + n, `Old Twangy Relic ${n}`, json({ type: 'Ring' })]);
    const results = await reader.search('item', 'TWANGY');
    assert.equal(results.length, 25);
    assert.deepEqual(results.slice(0, 4), [
        { kind: 'item', id: 17069, name: 'Twangy Core', hint: 'Quest' },
        { kind: 'item', id: 17070, name: 'Twangy’s Axe', hint: 'Weapon • Epic • Lvl 6000' },
        { kind: 'item', id: 17071, name: 'Twangy Helm', hint: 'Helmet • Epic • Lvl 6000' },
        { kind: 'item', id: 20000, name: 'Old Twangy Relic 0', hint: 'Ring' },
    ].sort((a, b) => Number(!a.name.toLowerCase().startsWith('twangy')) - Number(!b.name.toLowerCase().startsWith('twangy')) || a.name.length - b.name.length || a.id - b.id));
    assert.deepEqual((await reader.search('relic', 'circle')).map(r => [r.id, r.hint]), [[41, 'Kanarak Forest (Frenzy)']]);
    assert.deepEqual((await reader.search('quest', 'bandits')).map(r => [r.id, r.hint]), [[51, 'Mountain Path • Lvl 1']]);
    assert.deepEqual((await reader.search('creature', 'rat')).map(r => r.hint), ['Beast • Lvl 1']);
    assert.deepEqual((await reader.search('item', '')).slice(0, 2).map(r => r.id), [20029, 20028], 'empty query lists newest IDs');
    assert.deepEqual(await reader.search('item', '%'), [], 'LIKE wildcards match literally');
    assert.deepEqual((await reader.findExact('item', 'twangy core')).map(r => r.id), [17069]);
});

test('cards carry each kind\'s fields and bounded relations without provenance or Guide state', async () => {
    const { reader, relic, quest } = await setup();
    const item = await reader.card('item', 17070);
    assert.deepEqual({ ...item, relations: undefined }, {
        kind: 'item', id: 17070, name: 'Twangy’s Axe', imageUrl: 'https://cdn2.fallensword.com/items/17070.gif',
        completeness: 'incomplete', reasons: ['guide_detail_missing', 'required_field_missing'], rarity: 'Epic', type: 'Weapon', level: 6000,
        stats: { attack: 16940, damage: 7260 }, enhancements: [{ name: 'Dodge', value: 100 }],
        set: { id: 77, name: 'Twangy Set', bonuses: { attack: 50, enhancements: [{ name: 'Duelist', value: 5 }] } },
        tooltip: { rows: [], notes: ['Used in recipes'], typeDetails: [], durability: { current: 160, max: 160 } }, sections: [], relations: undefined,
    });
    assert.deepEqual(item.relations, {
        droppedBy: { kind: 'creature', total: 1, entries: [{ kind: 'creature', id: 2277, name: 'Glacial Rat', known: true }] },
        setPieces: { kind: 'item', total: 1, entries: [{ kind: 'item', id: 17071, name: 'Twangy Helm', known: true, rarity: 'Epic' }] },
    });
    assert.doesNotMatch(JSON.stringify(item), /runId|provenance|attempts|observation|hash/i);

    const creature = await reader.card('creature', 2277);
    assert.deepEqual([creature.class, creature.level, creature.stats, creature.enhancements, creature.description],
        ['Beast', 1, { attack: { min: 1, max: 3 }, hp: { min: 5, max: 9 } }, ['Dodge 5%'], 'A small rat.']);
    assert.deepEqual(creature.relations.drops.entries.map(e => e.id), [17070]);
    assert.deepEqual(creature.relations.realms.entries.map(e => e.id), [9]);
    assert.equal(creature.completeness, null, 'no catalog row');

    const realm = await reader.card('realm', 9);
    assert.deepEqual([realm.minLevel, realm.masterRealm, realm.shops], [1, { kind: 'master_realm', id: 5, name: 'Elya Desert', known: true }, ['Trader Outpost']]);
    assert.deepEqual(realm.relations.stairways.entries, [
        { kind: 'realm', id: 7096, name: 'Kanarak Forest (Frenzy)', known: true },
        { kind: 'realm', id: 9999, name: 'Hidden Vale', known: false },
    ]);
    assert.deepEqual(realm.relations.quests.entries, [{ kind: 'quest', id: 51, name: 'Angry Bandits', known: true, minLevel: 1 }]);
    assert.deepEqual(realm.relations.creatures.entries.map(e => e.id), [2277]);

    const master = await reader.card('master_realm', 5);
    assert.deepEqual(master.relations.realms.entries.map(e => [e.id, e.known]), [[9, true], [4444, false], [7096, true]]);

    const relicCard = await reader.card('relic', 41);
    assert.deepEqual([relicCard.realm, relicCard.sections], [{ kind: 'realm', id: 7096, name: 'Kanarak Forest (Frenzy)', known: true }, relic.sections]);
    const questCard = await reader.card('quest', 51);
    assert.equal(questCard.minLevel, 1);
    assert.deepEqual(questCard.stages.map(s => s.heading), quest.sections.map(s => s.heading));
    assert.equal(questCard.stages.length, 9);
});

test('relations over 25 report the total; completeness labels match the dashboard wording', async () => {
    const { db, reader } = await setup();
    for (let n = 0; n < 40; n++) {
        await db.query('INSERT INTO creatures (id, name) VALUES (?, ?)', [3000 + n, `Bandit ${n}`]);
        await db.query('INSERT INTO realm_creatures (realm_id, creature_id) VALUES (?, ?)', [9, 3000 + n]);
    }
    const { creatures } = (await reader.card('realm', 9)).relations;
    assert.equal(creatures.total, 41);
    assert.equal(creatures.entries.length, 25);
    await db.query("UPDATE catalog_entities SET completeness = 'complete', incomplete_reason = NULL WHERE entity_kind = 'item'");
    assert.deepEqual((({ completeness, reasons }) => ({ completeness, reasons }))(await reader.card('item', 17070)), { completeness: 'complete', reasons: [] });
    const dashboard = readFileSync('control-plane/public/app.js', 'utf8').match(/const REASON_LABELS = (\{[\s\S]*?\});/)[1];
    assert.deepEqual(INCOMPLETE_REASON_LABELS, Function(`return (${dashboard});`)(), 'Discord and dashboard reason wording stay identical');
});

test('invalid input is refused before SQL; missing rows are null and corrupt JSON degrades to empty', async () => {
    const { reader } = await setup();
    for (const call of [() => reader.search('spoon', 'x'), () => reader.search('item', 'x'.repeat(65)), () => reader.search('item', null),
        () => reader.card('item', '1 OR 1=1'), () => reader.card('item', 0), () => reader.card('item', 1.5), () => reader.findExact('item', '')]) {
        await assert.rejects(call(), error => error instanceof CatalogError && error.code === 'invalid');
    }
    assert.equal(await reader.card('item', 999999), null);
    const broken = await reader.card('item', 12);
    assert.deepEqual([broken.name, broken.stats, broken.type, broken.level], ['Broken Data', {}, null, null]);
});

// --- browse (specs/tasks/2026-11-guide-browse.md) ---------------------------------------------------

test('browse AC-3/AC-4: filters on stored rarity, type and level, ordered by level with unlevelled entries last', async () => {
    const { db, reader } = await setup();
    for (let n = 0; n < 14; n++) await db.query('INSERT INTO items (id, name, rarity, stats) VALUES (?, ?, ?, ?)', [30000 + n, `Helm ${String(n).padStart(2, '0')}`, 'Epic', json({ type: 'Helmet', level: 1000 + (n % 7) * 100 })]);
    await db.query('INSERT INTO items (id, name, rarity, stats) VALUES (?, ?, ?, ?)', [30100, 'Helm Unlevelled', 'Epic', json({ type: 'Helmet' })]);
    await db.query('INSERT INTO items (id, name, rarity, stats) VALUES (?, ?, ?, ?)', [30101, null, 'Epic', json({ type: 'Helmet', level: 1 })]);

    const all = await reader.browse('item', { rarity: 'Epic', type: 'Helmet' }, 1);
    assert.deepEqual([all.total, all.pages, all.page, all.entries.length], [16, 2, 1, 10], 'the unnamed row is never listed');
    assert.deepEqual(all.entries.slice(0, 3).map(e => [e.id, e.name]), [[30000, 'Helm 00'], [30007, 'Helm 07'], [30001, 'Helm 01']], 'level, then name');
    const last = await reader.browse('item', { rarity: 'Epic', type: 'Helmet' }, 2);
    assert.deepEqual(last.entries.slice(-2).map(e => e.id), [17071, 30100], 'level 6000 then no level, last');
    assert.equal(last.entries.at(-2).hint, 'Helmet • Epic • Lvl 6000');

    const range = await reader.browse('item', { type: 'Helmet', minLevel: 1500, maxLevel: 1100 }, 1);
    assert.deepEqual(range.filters, { type: 'Helmet', minLevel: 1100, maxLevel: 1500 }, 'swapped bounds are ordered');
    assert.ok(range.entries.every(e => /Lvl 1[1-5]00$/.test(e.hint)));
    assert.equal(range.total, 10);
    assert.equal((await reader.browse('item', { type: 'helmet' })).total, 0, 'values match the stored spelling exactly');

    const clamped = await reader.browse('item', { rarity: 'Epic', type: 'Helmet' }, 9999);
    assert.equal(clamped.page, 2, 'a page past the end shows the last page');
    const none = await reader.browse('item', { rarity: 'Nope' }, 3);
    assert.deepEqual([none.total, none.pages, none.page, none.entries], [0, 1, 1, []]);

    const unfiltered = await reader.browse('item', {}, 9999);
    assert.deepEqual(unfiltered.entries.slice(-3).map(e => e.id), [12, 30100, 17069], 'unlevelled rows, invalid stats JSON included, come last by name');
    assert.equal((await reader.browse('item', { maxLevel: 1000000 })).entries.some(e => e.id === 12), false);
});

test('browse AC-3/AC-4: incomplete marker, creature class, realm and quest levels, relics by realm', async () => {
    const { db, reader } = await setup();
    const epic = await reader.browse('item', { rarity: 'Epic' });
    assert.deepEqual(epic.entries.map(e => [e.id, e.incomplete]), [[17071, false], [17070, true]], 'same level: by name');

    await db.query('INSERT INTO creatures (id, name, stats) VALUES (?, ?, ?), (?, ?, ?)',
        [2278, 'Big Rat', json({ class: 'Beast', level: 40 }), 2279, 'Ghost', json({ class: 'Undead', level: 5 })]);
    assert.deepEqual((await reader.browse('creature', { class: 'Beast' })).entries.map(e => [e.id, e.hint]), [[2277, 'Beast • Lvl 1'], [2278, 'Beast • Lvl 40']]);
    assert.deepEqual((await reader.browse('creature', { minLevel: 5 })).entries.map(e => e.id), [2279, 2278]);

    assert.deepEqual((await reader.browse('realm', { masterRealm: 5 })).entries.map(e => [e.id, e.hint]), [[9, 'Lvl 1'], [7096, 'Lvl 3500']]);
    assert.deepEqual((await reader.browse('realm', { minLevel: 2 })).entries.map(e => e.id), [7096]);
    assert.deepEqual((await reader.browse('master_realm', { maxLevel: 5 })).entries.map(e => e.id), [5]);

    await db.query('INSERT INTO relics (id, realm_id, name) VALUES (?, ?, ?), (?, ?, ?)', [42, 9, 'Zeta Relic', 43, 9, 'Alpha Relic']);
    assert.deepEqual((await reader.browse('relic')).entries.map(e => [e.id, e.hint]),
        [[41, 'Kanarak Forest (Frenzy)'], [43, 'Mountain Path'], [42, 'Mountain Path']], 'realm name, then relic name');
    assert.deepEqual((await reader.browse('relic', { realm: 9 })).entries.map(e => e.id), [43, 42]);
    assert.deepEqual((await reader.browse('quest', { realm: 9, minLevel: 0, maxLevel: 1 })).entries.map(e => [e.id, e.hint]), [[51, 'Mountain Path • Lvl 1']]);
});

test('browse AC-2/AC-4: filter values autocomplete and resolve in stored spelling; invalid filters are refused before SQL', async () => {
    const { db, reader } = await setup();
    await db.query('INSERT INTO items (id, name, rarity, stats) VALUES (?, ?, ?, ?)', [30200, 'Ring', 'Super Elite', json({ type: 'Ring', level: 3 })]);
    assert.deepEqual(await reader.filterValues('item', 'type', 'hel'), ['Helmet']);
    assert.deepEqual(await reader.filterValues('item', 'type', ''), ['Helmet', 'Quest', 'Ring', 'Weapon']);
    assert.deepEqual(await reader.filterValues('item', 'rarity', 'E'), ['Epic', 'Super Elite']);
    assert.deepEqual(await reader.filterValues('creature', 'class', ''), ['Beast']);
    assert.deepEqual(await reader.filterValues('item', 'type', '%'), [], 'LIKE wildcards match literally');
    assert.equal(await reader.resolveFilterValue('item', 'rarity', ' super ELITE '), 'Super Elite');
    assert.equal(await reader.resolveFilterValue('item', 'type', 'Shield'), null);

    const statements = [];
    const spy = createCatalogReader({ db: { query: async sql => { statements.push(sql); return []; } } });
    for (const [kind, filters, page] of [
        ['item', { class: 'Beast' }, 1], ['creature', { minLevel: -1 }, 1], ['item', { maxLevel: 1000001 }, 1], ['realm', { masterRealm: 0 }, 1],
        ['item', { type: 'x'.repeat(65) }, 1], ['item', { type: 'a\nb' }, 1], ['item', {}, 0], ['item', {}, 10000], ['spoon', {}, 1], ['creature', { sort: 'xpGain' }, 1], ['creature', { minValue: 5 }, 1], ['creature', { sort: 'level', maxValue: 5 }, 1], ['creature', { rank: 'Boss' }, 1], ['item', { order: 'up' }, 1], ['item', [], 1],
    ]) await assert.rejects(spy.browse(kind, filters, page), err => err instanceof CatalogError && err.code === 'invalid', JSON.stringify([kind, filters, page]));
    await assert.rejects(spy.filterValues('realm', 'masterRealm', ''), err => err.code === 'invalid');
    await assert.rejects(spy.resolveFilterValue('item', 'type', ''), err => err.code === 'invalid');
    assert.deepEqual(statements, []);
    assert.deepEqual(normalizeBrowseFilters('item', { rarity: 'Epic', type: undefined, minLevel: null }), { rarity: 'Epic' });
});

test('browse: every stored number sorts and filters, with ranks, any text and shops', async () => {
    const { db, reader } = await setup();
    const creature = (id, name, level, xp, extra = '[]') => db.query('INSERT INTO creatures (id, name, stats, enhancements) VALUES (?, ?, ?, ?)', [id, name, json({ class: 'Beast', level, xp: xp && { min: 1, max: xp } }), extra]);
    await creature(9001, 'Low (Titan)', 5999, 99999);
    await creature(9002, 'Mid (Xmas Titan)', 6000, 2500);
    await creature(9003, 'Top (Dragon LE)', 6500, 12000, json(['Breaker:80% - 100%']));
    await creature(9004, 'Plain', 7000, 300);
    await creature(9005, 'Unknown', 7000, null);
    const ids = async (kind, filters) => (await reader.browse(kind, filters)).entries.map(e => e.id);
    const top = await reader.browse('creature', { minLevel: 6000, sort: 'xp' });
    assert.deepEqual(top.entries.map(e => [e.id, e.value ?? null]), [[9003, 'XP 12,000'], [9002, 'XP 2,500'], [9004, 'XP 300'], [9005, null]], 'level 6000+ by experience, unknown last');
    assert.deepEqual(await ids('creature', { minLevel: 6000, sort: 'xp', order: 'asc' }), [9004, 9002, 9003, 9005]);
    assert.deepEqual(await ids('creature', { sort: 'xp', minValue: 12000, maxValue: 300 }), [9003, 9002, 9004], 'swapped bounds are ordered');
    assert.deepEqual(await ids('creature', { rank: 'Titan', minLevel: 1000 }), [9001, 9002]);
    assert.deepEqual(await ids('creature', { rank: 'Legendary' }), [9003]);
    assert.deepEqual(await ids('creature', { rank: 'Normal', minLevel: 1000, sort: 'name', order: 'desc' }), [9005, 9004]);
    assert.deepEqual(await ids('creature', { text: ' BREAKER ' }), [9003]);
    assert.deepEqual(await ids('creature', { text: '100%_' }), [], 'wildcards match literally');

    await db.query('INSERT INTO items (id, name, stats, guideSections) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', [9101, 'Potion A', json({ type: 'Potion', level: 9, defense: null }), json([{ heading: 'Skills', text: 'Side Step (level 500)' }]),
        9102, 'Shield A', json({ type: 'Shield', level: 9, defense: 700 }), '[]']);
    assert.deepEqual(await ids('item', { text: 'side step' }), [9101]);
    assert.equal((await reader.browse('item', { sort: 'defense' })).entries[0].value, 'Defense 700');

    await db.query('INSERT INTO quests (realm_id, name, details) VALUES (?, ?, ?)', [9, 'Rich', json({ sections: [], rewards: { xp: 5, gold: 900 }, prerequisites: 'Rat Slayer' })]);
    const rich = (await reader.browse('quest', { sort: 'gold' })).entries[0];
    assert.deepEqual([rich.name, rich.value], ['Rich', 'Gold reward 900']);
    assert.equal((await reader.card('quest', rich.id)).prerequisites, 'Rat Slayer');
    await db.query('INSERT INTO relics (realm_id, name, details) VALUES (?, ?, ?)', [9, 'Strong Relic', json({ sections: [], stats: { stamina: 300 } })]);
    assert.equal((await reader.browse('relic', { sort: 'stamina' })).entries[0].name, 'Strong Relic');

    await db.query('INSERT INTO shops (id, name, realm_id, location, items) VALUES (?, ?, ?, ?, ?)', [151, 'Aarh Market', 9, '8,8', json([{ itemId: 9102, itemName: 'Shield A', price: 132850, currency: 'Gold' }, { itemId: 9999, itemName: 'Gone', price: null }])]);
    assert.deepEqual(await ids('shop', { realm: 9, text: 'shield' }), [151]);
    const shop = await reader.card('shop', 151);
    assert.deepEqual([shop.realm.name, shop.location, shop.prices], ['Mountain Path', '8,8', ['Shield A: 132,850 Gold', 'Gone: ?']]);
    assert.deepEqual(shop.relations.items.entries.map(e => [e.id, e.known]), [[9102, true], [9999, false]]);
});
