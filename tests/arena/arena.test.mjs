// tests/arena/arena.test.mjs - specs/tasks/2026-12-arena.md
// Accounts, private history and the master view over the real HTTP server, plus catalog maths.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDatabase, getConnection } from '../../_gg_data/handler/gg_database.js';
import { createArenaStore } from '../../_gg_data/handler/arenaStore.js';
import { createArenaServer } from '../../arena/server.mjs';
import { buildArenaCatalog, potionLevels } from '../../arena/catalog.mjs';
import { snapshotCrafting } from '../../catalog/snapshotCrafting.js';
import { handleArenaCommand, handleArenaModal } from '../../discord_modules/arena.js';
import { requeueGuideDetails } from '../../scripts/requeue_guide_details.mjs';

const ORIGIN = 'https://203.0.113.7';
const PASSWORD = 'a long enough password';
const db = await getConnection();
const store = createArenaStore(db);
const server = createArenaServer({ store, db, url: `${ORIGIN}/gogon/`, masterDiscordId: '900' });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
after(async () => { server.close(); server.closeAllConnections(); await closeDatabase(); });

async function call(method, path, { body, cookie, headers = {} } = {}) {
    const res = await fetch(base + path, { method, body: body && JSON.stringify(body),
        headers: { origin: ORIGIN, ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') };
}
const signIn = async username => (await call('POST', '/api/login', { body: { username, password: PASSWORD } })).setCookie.split(';')[0];
const setup = (name, extra = {}) => ({ name, arena: 'none', data: { sets: [] }, ...extra });

await store.register('100', { login: 'Alice', password: PASSWORD });
await store.register('200', { login: 'bob', password: PASSWORD });
await store.register('900', { login: 'owner', password: PASSWORD });

test('registration: one account per Discord user, unique logins, no weak passwords', async () => {
    await assert.rejects(store.register('100', { login: 'other', password: PASSWORD }), { code: 'exists' });
    await assert.rejects(store.register('300', { login: 'ALICE', password: PASSWORD }), { code: 'taken' });
    await assert.rejects(store.register('300', { login: 'carol', password: 'short' }), { code: 'invalid' });
    await assert.rejects(store.register('300', { login: '<b>', password: PASSWORD }), { code: 'invalid' });
});

test('without a session only the login page is served', async () => {
    for (const path of ['/', '/arena', '/chests', '/guide']) {
        const page = await call('GET', path);
        assert.equal(page.status, 200);
        assert.match(page.text, /login\.js/);
        assert.doesNotMatch(page.text, /(app|site)\.js/);
    }
    assert.deepEqual([(await call('GET', '/favicon.ico')).status], [200], 'the login page has the icon too');
    for (const path of ['/styles.css', '/crest.webp', '/icons.webp', '/cinzel.woff2']) assert.equal((await call('GET', path)).status, 200, path);
    for (const path of ['/app.js', '/guide.js', '/api/me', '/api/catalog', '/api/chests', '/api/guide/item', '/api/guide/item/1', '/api/setups', '/api/results', '/api/accounts']) assert.equal((await call('GET', path)).status, 401, path);
});

test('sign in: scoped secure cookie, wrong password and cross-origin refused', async () => {
    const good = await call('POST', '/api/login', { body: { username: 'ALICE', password: PASSWORD } });
    assert.match(good.setCookie, /^gg_arena=[^;]+; Path=\/gogon\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    assert.match((await call('GET', '/arena', { cookie: good.setCookie.split(';')[0] })).text, /app\.js/);
    assert.equal((await call('POST', '/api/login', { body: { username: 'alice', password: 'wrong password!' } })).status, 401);
    assert.equal((await call('POST', '/api/login', { body: { username: 'nobody', password: PASSWORD } })).status, 401);
    assert.equal((await call('POST', '/api/login', { body: { username: 'alice', password: PASSWORD }, headers: { origin: 'https://evil.example' } })).status, 403);
});

test('repeated wrong passwords lock the login, whatever address they come from', async () => {
    let last;
    for (let i = 0; i < 11; i++) last = await call('POST', '/api/login', { body: { username: 'victim', password: 'wrong password!' }, headers: { 'x-forwarded-for': `198.51.100.${i}` } });
    assert.equal(last.status, 429);
});

test('history: wins and losses per setup, private to the account, visible to the master', async () => {
    const [alice, bob, owner] = [await signIn('alice'), await signIn('bob'), await signIn('owner')];
    const saved = (await call('POST', '/api/setups', { cookie: alice, body: { setups: [setup('First'), setup('Second')] } })).json;
    assert.deepEqual(saved.map(s => [s.number, s.name]), [[1, 'First'], [2, 'Second']]);
    const setupId = saved[0].id;

    assert.equal((await call('POST', '/api/results', { cookie: alice, body: { arenaId: 1177796, setupId, outcome: 'loss' } })).status, 201);
    assert.equal((await call('POST', '/api/results', { cookie: alice, body: { arenaId: 1177884, setupId, outcome: 'pending' } })).status, 201);
    assert.equal((await call('POST', '/api/results', { cookie: alice, body: { arenaId: 1177884, setupId, outcome: 'win' } })).status, 409, 'one result per arena');
    const [pending] = (await call('GET', '/api/results', { cookie: alice })).json;
    assert.equal((await call('PATCH', `/api/results/${pending.id}`, { cookie: alice, body: { outcome: 'win' } })).status, 200);
    assert.deepEqual((await call('GET', '/api/results', { cookie: alice })).json.map(r => [r.arenaId, r.setup.number, r.outcome]), [[1177884, 1, 'win'], [1177796, 1, 'loss']]);
    assert.equal((await call('DELETE', `/api/setups/${setupId}`, { cookie: alice })).status, 409, 'a setup with history stays');

    // Bob can neither see nor touch Alice's data.
    assert.deepEqual((await call('GET', '/api/results', { cookie: bob })).json, []);
    assert.deepEqual((await call('GET', '/api/setups', { cookie: bob })).json, []);
    assert.equal((await call('POST', '/api/results', { cookie: bob, body: { arenaId: 5, setupId, outcome: 'win' } })).status, 404);
    assert.equal((await call('PATCH', `/api/results/${pending.id}`, { cookie: bob, body: { outcome: 'loss' } })).status, 404);
    assert.equal((await call('DELETE', `/api/results/${pending.id}`, { cookie: bob })).status, 404);
    assert.equal((await call('DELETE', `/api/setups/${saved[1].id}`, { cookie: bob })).status, 404);
    assert.equal((await call('GET', '/api/accounts', { cookie: bob })).status, 403);

    const accounts = (await call('GET', '/api/accounts', { cookie: owner })).json;
    assert.deepEqual(accounts.map(a => [a.username, a.setups, a.wins, a.losses, a.pending]), [['alice', 2, 1, 1, 0], ['bob', 0, 0, 0, 0], ['owner', 0, 0, 0, 0]]);
    assert.equal((await call('GET', `/api/accounts/${accounts[0].id}`, { cookie: owner })).json.length, 2);
    assert.equal((await call('GET', `/api/accounts/${accounts[0].id}`, { cookie: bob })).status, 403);
});

test('pages: a final slash redirects, so relative links keep working', async () => {
    const res = await fetch(`${base}/arena/?arena=moves`, { redirect: 'manual' });
    assert.deepEqual([res.status, res.headers.get('location')], [308, '/gogon/arena?arena=moves']);
});

test('chests: one row per chest and realm, joined with the realm, unknown coordinates left out', async () => {
    await db.query("INSERT INTO realms (id, name, min_level) VALUES (71, 'DARK CAVE', 40)");
    for (const [at, realm, x, y] of [['2023-01-01', 'Dark Cave', -1, -1], ['2026-01-02', 'DARK CAVE', 1, 2], ['2026-01-03', 'DARK CAVE', 1, 2], ['2026-01-01', 'Lost Place', 3, 4]]) {
        await db.query('INSERT INTO chest_spawns (found_at, chest_name, realm_name, x, y) VALUES (?, ?, ?, ?, ?)', [at, 'Gold Chest', realm, x, y]);
    }
    await db.query("INSERT INTO items (id, name, guideSections) VALUES (8547, 'Gold Key', ?)", [JSON.stringify([{ heading: 'Notes', text: 'Bound' }, { heading: 'Can Open', text: 'Steel Chest\nGold Chest' }])]);
    const { status, json } = await call('GET', '/api/chests', { cookie: await signIn('bob') });
    assert.equal(status, 200);
    assert.deepEqual(json.sort((a, b) => b.found - a.found), [
        { chest: 'Gold Chest', key: 'Gold Key', realm: 'DARK CAVE', realmId: 71, level: 40, found: 3, last: '2026-01-03', spots: [[1, 2, 2]] },
        { chest: 'Gold Chest', key: 'Gold Key', realm: 'Lost Place', realmId: null, level: null, found: 1, last: '2026-01-01', spots: [[3, 4, 1]] },
    ]);
});

test('chest map: teleport areas with their entry realms, and every realm with its exits and where they are', async () => {
    await db.query("INSERT INTO master_realms (id, name, min_level, connected_realms) VALUES (61, 'Test Isle', NULL, ?), (62, 'No Way In', 40, '[]')", [JSON.stringify([{ realmId: 72, realmName: 'BEACH', minLevel: 40 }])]);
    await db.query("INSERT INTO realms (id, name, min_level, connections, map_objects) VALUES (72, 'BEACH', 40, ?, ?)", [JSON.stringify([{ targetRealmId: 71, targetRealmName: 'Dark Cave (Hall' }, { targetRealmId: 73, targetRealmName: 'Nowhere' }]),
        JSON.stringify([{ x: 1, y: 1, name: 'Dark Cave (Hall)' }, { x: 4, y: 0, name: 'Stairway to Dark Cave (Hall)' }])]);
    const { json } = await call('GET', '/api/chest-map', { cookie: await signIn('bob') });
    assert.deepEqual(json.areas, [{ name: 'Test Isle', level: 40, entries: [72], image: null }]);
    assert.deepEqual(json.realms.filter(([id]) => id === 71 || id === 72), [[71, 'DARK CAVE', 40, [], []], [72, 'BEACH', 40, [71, 73], [[4, 0], null]]]);
    assert.equal((await call('GET', '/api/chest-map')).status, 401);
});

test('chest routes: checked realms and chests found, private to the account', async () => {
    const [alice, bob] = [await signIn('alice'), await signIn('bob')];
    const stops = [{ area: 'Isle', level: 5, path: [1, 2, 1] }, { area: 'Coast', level: 9, path: [3] }];
    const { id } = (await call('POST', '/api/routes', { cookie: alice, body: { name: 'Normal chests', stops } })).json;
    const visit = (realmId, found, cookie = alice) => call('PUT', `/api/routes/${id}`, { cookie, body: { realmId, found } });
    for (const [realmId, found] of [[1, 0], [2, 1], [2, 3], [3, 1], [3, null]]) assert.equal((await visit(realmId, found)).status, 200);
    const [{ createdAt, ...summary }] = (await call('GET', '/api/routes', { cookie: alice })).json;
    assert.deepEqual(summary, { id, name: 'Normal chests', realms: 3, visited: 2, found: 3 });
    assert.deepEqual((await call('GET', `/api/routes/${id}`, { cookie: alice })).json, { id, name: 'Normal chests', stops, visits: [[1, 0], [2, 3]] });

    for (const [realmId, found] of [[9, 1], [1, -1], [1, 1.5], [1, '1'], ['1', 1]]) assert.equal((await visit(realmId, found)).status, 400);
    for (const body of [{ name: '', stops }, { name: 'x', stops: [] }, { name: 'x', stops: [{ area: 'a', level: 1, path: ['1'] }] }]) assert.equal((await call('POST', '/api/routes', { cookie: alice, body })).status, 400);
    assert.deepEqual((await call('GET', '/api/routes', { cookie: bob })).json, []);
    assert.equal((await visit(1, 5, bob)).status, 404);
    for (const method of ['GET', 'DELETE']) assert.equal((await call(method, `/api/routes/${id}`, { cookie: bob })).status, 404);
    assert.equal((await call('DELETE', `/api/routes/${id}`, { cookie: alice })).status, 200);
    assert.deepEqual((await call('GET', '/api/routes', { cookie: alice })).json, []);
});

test('guide: compact lists with stats, ranks and drops, and one entry in full', async () => {
    const cookie = await signIn('bob');
    await db.query("INSERT INTO items (id, name, rarity, stats, enhancements, setBonuses) VALUES (81, ?, 'Rare', ?, ?, ?)",
        ["Mentu\\'s Ore", JSON.stringify({ type: 'Ring', level: 5, attack: 7 }), JSON.stringify([{ name: 'Find Item', value: 3 }, { name: 'Enhancement #58', value: 9 }]), JSON.stringify({ attack: 1, enhancements: [{ name: 'Soulless', value: 40 }] })]);
    await db.query("INSERT INTO creatures (id, name, stats, enhancements, imageUrl) VALUES (91, 'Ore Bat (Elite)', ?, ?, 'https://cdn2.fallensword.com/creatures/91.jpg')",
        [JSON.stringify({ class: 'Beast', level: 9, xp: { min: 10, max: 20 } }), JSON.stringify(['Dodge:45% - 50%', 'Piercing Strike:8%\u00a0-\u00a010%', 'Crushing Blow 20%'])]);
    await db.query('INSERT INTO creature_drops (creature_id, item_id) VALUES (91, 81)');

    const items = (await call('GET', '/api/guide/item', { cookie })).json;
    assert.deepEqual(items.groups, ['Type', 'Rarity', 'Set']);
    const ore = items.entries.find(([id]) => id === 81);
    assert.deepEqual([ore[1], ore[2], ore[3], ore[4][items.numbers.indexOf('Attack')], ore[4][items.numbers.indexOf('Defense')], ore[5], ore[6]],
        ["Mentu's Ore", 5, ['Ring', 'Rare', null], 7, null, ['Ore Bat (Elite)'], { 'Find Item': 3, 'Soulless (set bonus)': 40 }]);
    const creatures = (await call('GET', '/api/guide/creature', { cookie })).json;
    const bat = creatures.entries.find(([id]) => id === 91);
    assert.deepEqual([bat[3], bat[4][creatures.numbers.indexOf('XP')], creatures.related, bat[5], bat[6]], [['Beast', 'Elite'], 20, 'Drops', ["Mentu's Ore"], { Dodge: 50, 'Piercing Strike': 10, 'Crushing Blow': 20 }]);

    for (const kind of ['realm', 'master_realm', 'relic', 'quest', 'shop']) assert.equal((await call('GET', `/api/guide/${kind}`, { cookie })).status, 200, kind);
    const card = (await call('GET', '/api/guide/creature/91', { cookie })).json;
    assert.deepEqual([card.name, card.imageUrl, card.relations.drops.total], ['Ore Bat (Elite)', 'https://cdn2.fallensword.com/creatures/91.jpg', 1]);
    for (const path of ['/api/guide/creature/999', '/api/guide/creature/0', '/api/guide/spoon']) assert.equal((await call('GET', path, { cookie })).status, 404, path);
});

test('invalid input is refused', async () => {
    const bob = await signIn('bob');
    for (const body of [{ setups: [] }, { setups: [setup('')] }, { setups: [setup('x', { arena: 'other' })] }, { setups: [setup('x', { data: { a: 'y'.repeat(9000) } })] }]) {
        assert.equal((await call('POST', '/api/setups', { cookie: bob, body })).status, 400);
    }
    for (const arenaId of [0, -1, 1.5, '7', null]) assert.equal((await call('POST', '/api/results', { cookie: bob, body: { arenaId, setupId: 1, outcome: 'win' } })).status, 400);
});

test('recovery signs out every session; delete needs the login and erases everything', async () => {
    const alice = await signIn('alice');
    await store.resetPassword('100', 'another long password');
    assert.equal((await call('GET', '/api/me', { cookie: alice })).status, 401);
    assert.equal(await store.signIn('alice', PASSWORD), null);
    await assert.rejects(store.deleteAccount('100', 'bob'), { code: 'invalid' });
    await store.deleteAccount('100', 'alice');
    for (const table of ['arena_setups', 'arena_results']) assert.equal(Number((await db.query(`SELECT COUNT(*) AS n FROM ${table}`))[0].n), 0, table);
    await assert.rejects(store.resetPassword('100', PASSWORD), { code: 'missing' });
});

const row = (id, type, extra = {}) => ({ id, name: `Item ${id}`, rarity: 'Rare', stats: JSON.stringify({ type, level: 10, attack: 3900, defense: 5, armor: 0, damage: 1, hp: 0, ...extra.stats }),
    enhancements: extra.enhancements ?? null, crafting: extra.crafting ?? null, setName: extra.setName ?? null, setBonuses: extra.setBonuses ?? null });

test('catalog: best craft goes on items, set bonuses stay apart, items without known stats are left out', () => {
    const bonus = JSON.stringify({ attack: 100 });
    const { items, sets, unverified } = buildArenaCatalog([
        row(1, 'Weapon', { crafting: JSON.stringify({ attack: { min: 12, max: 120 } }), setName: "Mentu\\'s Set", setBonuses: bonus }),
        row(2, 'Shield', { enhancements: JSON.stringify([{ name: 'Dodge', value: 30 }, { name: 'Elite Hunter', value: 50 }]), setName: "Mentu\\'s Set", setBonuses: bonus }),
        row(3, 'Ring', { stats: { defense: null, damage: null } }),
        row(4, 'Ring', { stats: { defense: undefined, damage: undefined } }),
    ]);
    assert.deepEqual(items.map(i => [i.id, i.att]), [[1, 4020], [2, 3900]]);
    assert.deepEqual(sets.map(s => [s.name, s.pieces, s.bonus.att]), [["Mentu's Set", [1, 2], 100]]);
    assert.equal(unverified, 2);
    assert.deepEqual(items.map(i => i.craft?.att), [120, undefined]);
    assert.deepEqual(items.map(i => i.enh), [undefined, [0, 0, 30, 0, 0, 0, 0]]);
});

test('potion levels: the highest of each buff, from the Guide text', () => {
    const potion = text => ({ guideSections: JSON.stringify([{ heading: 'Notes', text: 'Bound' }, { heading: 'Skills', text }]) });
    assert.deepEqual(potionLevels([potion('Flinch (level 300, 60 mins): -0.1%\nSide Step (level 500, 120 mins): +0.2%'), potion('Flinch (level 450, 90 mins): -0.1%'), { guideSections: null }]), { Flinch: 450, 'Side Step': 500 });
});

test('snapshot crafting ranges convert to the catalog shape', () => {
    assert.deepEqual(snapshotCrafting({ attackRange: '12 - 120', armorRange: null }), { attack: { min: 12, max: 120 } });
    assert.equal(snapshotCrafting(null), null);
});

test('re-queue: only finished pages last read before the parsers were fixed', async () => {
    for (const [id, status, checked] of [[901, 'ok', '2026-01-01T00:00:00.000Z'], [902, 'ok', '2099-01-01T00:00:00.000Z'], [903, 'missing', '2026-01-01T00:00:00.000Z']]) {
        await db.query("INSERT INTO catalog_guide_ids (entity_kind, entity_id, detail_status, detail_checked_at, first_seen_at, next_detail_at) VALUES ('item', ?, ?, ?, ?, ?)", [id, status, checked, '2026-01-01', '2099-01-01']);
    }
    assert.deepEqual([await requeueGuideDetails(db, 'item'), await requeueGuideDetails(db, 'item'), await requeueGuideDetails(db, 'realm')], [1, 0, 0]);
    assert.deepEqual((await db.query("SELECT entity_id FROM catalog_guide_ids WHERE detail_status = 'pending'")).map(row => Number(row.entity_id)), [901]);
    await assert.rejects(requeueGuideDetails(db, 'spoon'));
});

test('Discord: register, recover and delete through private modals', async () => {
    const submit = async (command, fields) => {
        const replies = [];
        let modal;
        await handleArenaCommand({ commandName: command, showModal: async m => { modal = m.toJSON(); } });
        assert.deepEqual(modal.components.map(row => row.components[0].custom_id), Object.keys(fields));
        await handleArenaModal({ customId: modal.custom_id, user: { id: '700' }, fields: { getTextInputValue: name => fields[name] },
            deferReply: async options => replies.push(options.flags), editReply: async text => replies.push(text) });
        assert.equal(replies[0], 64, 'only the user sees the answer');
        return replies[1];
    };
    assert.match(await submit('gogon-register', { login: 'Dora', password: PASSWORD }), /\*\*dora\*\* created/);
    assert.match(await submit('gogon-register', { login: 'dora2', password: PASSWORD }), /already have/);
    assert.match(await submit('gogon-recovery', { password: 'a brand new password' }), /New password set/);
    assert.ok(await store.signIn('dora', 'a brand new password'));
    assert.match(await submit('gogon-delete', { login: 'wrong' }), /Nothing was deleted/);
    assert.match(await submit('gogon-delete', { login: 'dora' }), /were deleted/);
    assert.equal(await store.accountOf('700'), null);
});
