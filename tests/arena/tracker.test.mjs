// tests/arena/tracker.test.mjs - specs/tasks/2026-12-arena-tracker.md
// The tracker from the game's answers to the site's API. Fixtures have the shape of real answers; fights and results are those of a real 8-player arena.
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';

let answers = {};      // url part -> r | Error
const asked = [];
mock.module(new URL('../../utils.js', import.meta.url).href, { namedExports: { secureFetch: async url => {
    asked.push(url);
    const key = Object.keys(answers).filter(part => url.endsWith(part)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined || answers[key] instanceof Error) throw answers[key] ?? new Error(`no fixture for ${url}`);
    return { ok: true, status: 200, json: async () => ({ s: true, r: answers[key] }) };
} } });
const coreUrl = new URL('../../app_modules/core.js', import.meta.url).href;
mock.module(coreUrl, { namedExports: { ...await import(coreUrl), sleep: async () => {}, LOG() {}, WARN() {} } });

const { checkArenas } = await import('../../app_modules/ArenaHistory.js');
const { closeDatabase, getConnection } = await import('../../_gg_data/handler/gg_database.js');
const { createArenaStore } = await import('../../_gg_data/handler/arenaStore.js');
const { createArenaServer } = await import('../../arena/server.mjs');

const ORIGIN = 'https://203.0.113.7';
const PASSWORD = 'a long enough password';
const db = await getConnection();
const store = createArenaStore(db);
const server = createArenaServer({ store, db, url: `${ORIGIN}/gogon/`, masterDiscordId: '900' });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
after(async () => { server.close(); server.closeAllConnections(); await closeDatabase(); });
await store.register('100', { login: 'alice', password: PASSWORD });
await store.register('900', { login: 'owner', password: PASSWORD });
const [alice, owner] = [await store.signIn('alice', PASSWORD), await store.signIn('owner', PASSWORD)];
async function call(method, path, body, token = alice) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, { method, body: body && JSON.stringify(body), headers: { origin: ORIGIN, cookie: `gg_arena=${token}`, ...(body ? { 'content-type': 'application/json' } : {}) } });
    return { status: res.status, json: await res.json() };
}

const NAMES = { 1: 'Ouiounon', 2: 'midooo', 3: 'SuOkWinter', 4: 'CrazyCrits', 5: 'clarechiu', 6: 'pan2oi', 7: 'Nejra', 8: 'Muabnesor' };
const player = id => ({ id, name: NAMES[id], level: 6000, image_version: 0, last_activity: 1, guild_id: 2 });
/** The eight-player bracket: 1 wins, 6 loses the final. */
const bracket = first => [[1, 2, true], [3, 4, false], [5, 6, false], [7, 8, true], [1, 4, true], [6, 7, true], [1, 6, true]].map(([a, d, win], i) => ({ id: first + i, attacker: player(a), defender: player(d), attacker_win: win }));
const arena = (id, extra = {}) => ({ id, type: 1, gold: 1, state: 2, max_players: 8, round: 0, max_rounds: 3, equip_level: 1249, specials: true, hellforge: true, epic: false, players: [], ...extra });
const fight = { combat: [{ moves: [{ info: 'A <b>hit</b>.', hp: 109, move: 2, extra: 'x' }, { info: 'B hit.', hp: 0, move: 10 }], fatigue: false }], attacker_hp: 110, defender_hp: 4630, judge: false };

test('stores finished standard arenas once, complete or not at all', async () => {
    answers = { 'subcmd=completed': { arenas: [arena(12, { specials: false, epic: true, equip_level: 50 }), arena(11), arena(13), arena(14, { type: 0, max_players: 4 }), arena(15, { state: 1 })] },
        'pvp_id=11': bracket(100), 'pvp_id=12': bracket(200), 'pvp_id=13': bracket(300).slice(0, 5) };
    await checkArenas();
    assert.deepEqual(asked.slice(1).map(url => url.match(/pvp_id=(\d+)/)[1]), ['11', '12', '13'], 'oldest first; no novice or running arena');
    assert.deepEqual((await call('GET', 'arenas')).json.map(a => [a.id, a.winner.name]), [[12, 'Ouiounon'], [11, 'Ouiounon']], 'an incomplete result is not stored');
    asked.length = 0;
    answers['pvp_id=13'] = bracket(300);
    await checkArenas();
    assert.deepEqual(asked.slice(1).map(url => url.match(/pvp_id=(\d+)/)[1]), ['13'], 'only what is new');
});

test('three failures in a row end the run; an aborted run asks nothing more', async () => {
    const before = answers;
    answers = { 'subcmd=completed': { arenas: [21, 22, 23, 24].map(id => arena(id)) } };
    asked.length = 0;
    await assert.rejects(checkArenas(), /3 arena requests failed/);
    assert.equal(asked.length, 4);
    asked.length = 0;
    await checkArenas({ signal: AbortSignal.abort() });
    assert.equal(asked.length, 1);
    answers = before;
});

test('records of every player, by arena type', async () => {
    const all = Object.fromEntries((await call('GET', 'players')).json.map(({ id, ...p }) => [p.name, p]));
    assert.deepEqual(all.Ouiounon, { name: 'Ouiounon', wins: 9, losses: 0, arenas: 3, arenasWon: 3 });
    assert.deepEqual(all.pan2oi, { name: 'pan2oi', wins: 6, losses: 3, arenas: 3, arenasWon: 0 });
    assert.equal(Object.keys(all).length, 8);
    const count = async query => (await call('GET', `arenas?${query}`)).json.map(a => a.id);
    assert.deepEqual([await count('specials=1'), await count('specials=0&epic=1'), await count('min=51&max=1249'), await count('players=16')], [[13, 11], [12], [13, 11], []]);
    assert.equal((await call('GET', 'players?epic=1')).json.find(p => p.id === 1).wins, 3);
    for (const query of ['players=x', 'epic=2', 'min=-1']) assert.equal((await call('GET', `arenas?${query}`)).status, 400, query);
    const { newest, ...total } = (await call('GET', 'players/6?specials=1')).json;
    assert.deepEqual([total, newest.map(a => [a.id, a.wins, a.losses])], [{ wins: 4, losses: 2, arenas: 2, arenasWon: 0 }, [[13, 2, 1], [11, 2, 1]]]);
    assert.deepEqual((await call('GET', 'players/999')).json, { wins: 0, losses: 0, arenas: 0, arenasWon: 0, newest: [] });
    assert.equal((await call('GET', 'arenas', null, 'nobody')).status, 401);
});

test('fights are read turn by turn only for players with an account, and given up after five failures', async () => {
    assert.equal((await call('PUT', 'me', { playerId: 4 })).status, 200);
    assert.equal((await call('GET', 'me')).json.playerId, 4);
    for (const playerId of ['4', 0, 1.5, undefined]) assert.equal((await call('PUT', 'me', { playerId })).status, 400);
    answers['id=104&pvp_id=11'] = answers['id=101&pvp_id=11'] = fight;
    asked.length = 0;
    const quiet = () => checkArenas().catch(() => {});
    for (let i = 0; i < 12; i++) await quiet();
    const tries = asked.filter(url => url.includes('viewcombat')).map(url => Number(url.match(/&id=(\d+)/)[1]));
    assert.deepEqual([101, 104, 201, 204, 301, 304].map(id => tries.filter(t => t === id).length), [1, 1, 5, 5, 5, 5]);
    assert.equal(new Set(tries).size, 6, 'only the fights of player 4');

    const { combats } = (await call('GET', 'arenas/11')).json;
    assert.deepEqual(combats.map(c => c.hasLog), [false, true, false, false, true, false, false]);
    const log = (await call('GET', 'combats/101')).json;
    assert.deepEqual(log.combat[0].moves, [{ info: 'A <b>hit</b>.', hp: 109, move: 2 }, { info: 'B hit.', hp: 0, move: 10 }]);
    assert.deepEqual([(await call('GET', 'combats/100')).status, (await call('GET', 'arenas/99')).status], [404, 404]);
});

test('the setup worn is chosen by its owner; the result comes from the arena', async () => {
    const [setup] = await store.addSetups((await store.accountOf('100')).id, [{ name: 'Mine', arena: 'moves', data: { sets: [] } }]);
    const outcome = async () => (await call('GET', 'results')).json.map(r => [r.arenaId, r.setup.name, r.outcome, r.arena && [r.arena.wins, r.arena.losses]]);
    assert.equal((await call('PUT', 'arenas/11', { setupId: setup.id })).status, 200);
    assert.deepEqual(await outcome(), [[11, 'Mine', 'loss', [1, 1]]]);
    await call('PUT', 'me', { playerId: 1 });
    await call('PUT', 'arenas/11', { setupId: setup.id });
    assert.deepEqual(await outcome(), [[11, 'Mine', 'win', [3, 0]]]);
    assert.equal((await call('PUT', 'arenas/11', { setupId: setup.id }, owner)).status, 404, 'not their setup');
    assert.equal((await call('PUT', 'arenas/99', { setupId: setup.id })).status, 404);
    await call('PUT', 'me', { playerId: 999 });
    assert.equal((await call('PUT', 'arenas/11', { setupId: setup.id })).status, 404, 'their player was not there');
    assert.deepEqual(await outcome(), [[11, 'Mine', 'win', null]], 'kept, but not counted for another player');
    assert.equal((await call('PUT', 'arenas/11', { setupId: null })).status, 200);
    assert.deepEqual(await outcome(), []);
});

test('only the master user sees accounts and changes their player', async () => {
    const { id } = await store.accountOf('100');
    assert.equal((await call('PUT', `accounts/${id}`, { playerId: 5 })).status, 403);
    assert.equal((await call('PUT', `accounts/${id}`, { playerId: 5 }, owner)).status, 200);
    assert.deepEqual((await call('GET', 'accounts', null, owner)).json.map(a => [a.username, a.playerId, a.player]), [['alice', 5, 'clarechiu'], ['owner', null, null]]);
    await call('PUT', `accounts/${id}`, { playerId: null }, owner);
    assert.equal((await call('GET', 'me')).json.playerId, null);
    assert.equal((await call('PUT', 'accounts/12345', { playerId: 5 }, owner)).status, 404);
});
