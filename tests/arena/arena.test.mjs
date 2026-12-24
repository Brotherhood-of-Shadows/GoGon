// tests/arena/arena.test.mjs - specs/tasks/2026-12-arena.md
// Accounts, private history and the master view over the real HTTP server, plus catalog maths.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeDatabase, getConnection } from '../../_gg_data/handler/gg_database.js';
import { createArenaStore } from '../../_gg_data/handler/arenaStore.js';
import { createArenaServer } from '../../arena/server.mjs';
import { buildArenaCatalog } from '../../arena/catalog.mjs';
import { snapshotCrafting } from '../../catalog/snapshotCrafting.js';
import { handleArenaCommand, handleArenaModal } from '../../discord_modules/arena.js';
import { requeueGuideDetails } from '../../scripts/requeue_guide_details.mjs';

const ORIGIN = 'https://203.0.113.7';
const PASSWORD = 'a long enough password';
const db = await getConnection();
const store = createArenaStore(db);
const server = createArenaServer({ store, url: `${ORIGIN}/arena/`, masterDiscordId: '900' });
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
    const page = await call('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /login\.js/);
    assert.doesNotMatch(page.text, /app\.js/);
    for (const path of ['/app.js', '/api/me', '/api/catalog', '/api/setups', '/api/results', '/api/accounts']) assert.equal((await call('GET', path)).status, 401, path);
});

test('sign in: scoped secure cookie, wrong password and cross-origin refused', async () => {
    const good = await call('POST', '/api/login', { body: { username: 'ALICE', password: PASSWORD } });
    assert.match(good.setCookie, /^gg_arena=[^;]+; Path=\/arena\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/);
    assert.match((await call('GET', '/', { cookie: good.setCookie.split(';')[0] })).text, /app\.js/);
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
    crafting: extra.crafting ?? null, setName: extra.setName ?? null, setBonuses: extra.setBonuses ?? null });

test('catalog: best craft goes on items, set bonuses stay apart, items without known stats are left out', () => {
    const bonus = JSON.stringify({ attack: 100 });
    const { items, sets, unverified } = buildArenaCatalog([
        row(1, 'Weapon', { crafting: JSON.stringify({ attack: { min: 12, max: 120 } }), setName: "Mentu\\'s Set", setBonuses: bonus }),
        row(2, 'Shield', { setName: "Mentu\\'s Set", setBonuses: bonus }),
        row(3, 'Ring', { stats: { defense: null, damage: null } }),
        row(4, 'Ring', { stats: { defense: undefined, damage: undefined } }),
    ]);
    assert.deepEqual(items.map(i => [i.id, i.att]), [[1, 4020], [2, 3900]]);
    assert.deepEqual(sets.map(s => [s.name, s.pieces, s.bonus.att]), [["Mentu's Set", [1, 2], 100]]);
    assert.equal(unverified, 2);
});

test('snapshot crafting ranges convert to the catalog shape', () => {
    assert.deepEqual(snapshotCrafting({ attackRange: '12 - 120', armorRange: null }), { attack: { min: 12, max: 120 } });
    assert.equal(snapshotCrafting(null), null);
});

test('re-queue: only finished pages the fixed parsers have not read', async () => {
    await db.query("INSERT INTO items (id, name, guideSections) VALUES (901, 'Old', NULL), (902, 'New', '[]')");
    await db.query("INSERT INTO realms (id, name, connections) VALUES (903, 'Cut', ?), (904, 'Whole', ?)", [JSON.stringify([{ targetRealmId: 1, targetRealmName: 'Grove (Outer' }]), JSON.stringify([{ targetRealmId: 1, targetRealmName: 'Grove (Outer)' }])]);
    for (const [kind, id] of [['item', 901], ['item', 902], ['realm', 903], ['realm', 904]]) await db.query("INSERT INTO catalog_guide_ids (entity_kind, entity_id, detail_status, first_seen_at, next_detail_at) VALUES (?, ?, 'ok', ?, ?)", [kind, id, '2026-01-01', '2099-01-01']);
    assert.deepEqual([await requeueGuideDetails(db, 'item'), await requeueGuideDetails(db, 'realm'), await requeueGuideDetails(db, 'item')], [1, 1, 0]);
    assert.deepEqual((await db.query("SELECT entity_id FROM catalog_guide_ids WHERE detail_status = 'pending' ORDER BY entity_id")).map(row => Number(row.entity_id)), [901, 903]);
    await assert.rejects(requeueGuideDetails(db, 'quest'));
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
    assert.match(await submit('arena-register', { login: 'Dora', password: PASSWORD }), /\*\*dora\*\* created/);
    assert.match(await submit('arena-register', { login: 'dora2', password: PASSWORD }), /already have/);
    assert.match(await submit('arena-recovery', { password: 'a brand new password' }), /New password set/);
    assert.ok(await store.signIn('dora', 'a brand new password'));
    assert.match(await submit('arena-delete', { login: 'wrong' }), /Nothing was deleted/);
    assert.match(await submit('arena-delete', { login: 'dora' }), /were deleted/);
    assert.equal(await store.accountOf('700'), null);
});
