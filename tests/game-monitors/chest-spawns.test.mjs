// tests/game-monitors/chest-spawns.test.mjs - specs/tasks/2026-12-chest-spawns.md
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import { configureTestWebhooks, storedAlerts } from '../helpers/outbox-alerts.mjs';

let archive;
mock.module(new URL('../../utils.js', import.meta.url).href, {
    namedExports: { secureFetch: async () => ({ ok: true, json: async () => archive }) },
});
configureTestWebhooks();
const db = await import('../../_gg_data/handler/gg_database.js');
const { checkForCratesFound } = await import('../../app_modules/Crates.js');
const { importChestHistory, parseChestMessage } = await import('../../app_modules/chestHistory.js');
after(() => db.closeDatabase());

const CHANNEL = '100000000000000001';
const rows = async () => (await db.getConnection()).query('SELECT * FROM chest_spawns ORDER BY found_at');
const message = (id, embed, createdTimestamp) => ({ id: String(id), content: '', embeds: embed ? [embed] : [], attachments: new Map(), createdTimestamp });
const oldAlert = (id, posted) => message(id, { title: 'New Chest', description: `10:00 01/Mar/2025\nOld Chest\nSomeone\nDark Cave ${id}` }, posted);
function clientWith(messages) { // newest first, like Discord
    const calls = [];
    return { calls, channels: { fetch: async () => ({ messages: { fetch: async ({ limit, before }) => {
        calls.push(before);
        const from = before ? messages.findIndex(m => m.id === before) + 1 : 0;
        return new Map(messages.slice(from, from + limit).map(m => [m.id, m]));
    } } }) } };
}

test('AC-1, AC-3, AC-4: a live chest is stored, and its own Discord alert adds no second row', async t => {
    for (const k of ['log', 'warn']) t.mock.method(console, k, () => {});
    const found = Date.UTC(2026, 6, 1, 12, 0, 5) / 1000; // British Summer Time
    archive = { s: true, t: `0.5 ${found + 30}`, r: [{ id: 1, name: 'Gold Chest', time: 30, items: [], player: { name: 'Finder' }, realm: { realm: 77, x: 3, y: 0 } }] };
    await checkForCratesFound();
    const expected = [{ found_at: '2026-07-01T12:00:05.000Z', chest_name: 'Gold Chest', realm_name: 'Realm #77', x: 3, y: 0 }];
    assert.deepEqual((await rows()).map(r => ({ ...r })), expected);

    const [{ payload }] = await storedAlerts(db);
    await importChestHistory(clientWith([message(9, payload.embeds[0], (found + 40) * 1000)]), CHANNEL);
    assert.deepEqual((await rows()).map(r => ({ ...r })), expected);
});

test('the hour repeated in October is read from the post time', () => {
    const at = posted => parseChestMessage(message(1, { title: 'Chest Found!', description:
        '<:chest:1> **Chest**\n:calendar_spiral: 25/10/2026, 01:30:00\n:person_running: Found by: **A**\n:map: at **Realm (Upper)** (1, 2)' }, posted));
    const second = Date.UTC(2026, 9, 25, 1, 30);
    assert.deepEqual(at(second + 5000), { foundAt: second / 1000, chest: 'Chest', realm: 'Realm (Upper)', x: 1, y: 2 });
    assert.equal(at(second - 3600_000 + 5000).foundAt, second / 1000 - 3600);
});

test("the owner's real alerts from 2023 and 2026 are read", () => {
    const read = (title, description, posted) => parseChestMessage(message(1, { title, description }, posted));
    assert.deepEqual(read('New Chest', '03:50 04/Dec/2023\nBlack Iron Chest\nAdda10\nMephitic Marsh (Gas Bog)', Date.UTC(2023, 11, 4, 3, 59)),
        { foundAt: Date.UTC(2023, 11, 4, 3, 50) / 1000, chest: 'Black Iron Chest', realm: 'Mephitic Marsh (Gas Bog)', x: -1, y: -1 });
    assert.deepEqual(read('Chest Found!', ':chest: **Mystic Loyalty Crate**\n:calendar_spiral: 22/11/2026, 17:53:04\n:person_running: Found by: **kakaaaaa**\n'
        + ':map: at **KIRMOOR HILLS (RIDGE)** (4, 12)\n:gift: Contains: Nothing of value', Date.UTC(2026, 10, 22, 17, 54)),
        { foundAt: Date.UTC(2026, 10, 22, 17, 53, 4) / 1000, chest: 'Mystic Loyalty Crate', realm: 'KIRMOOR HILLS (RIDGE)', x: 4, y: 12 });
    assert.deepEqual(read('New Chest', 'unreadable\nIron Chest\nSomeone\nDark Cave', 5000), { foundAt: 5, chest: 'Iron Chest', realm: 'Dark Cave', x: -1, y: -1 });
    assert.equal(read('New Chest', '03:50 04/Dec/2023\nIron Chest\nSomeone', 5000), null, 'no realm');
});

test('AC-2: the import pages through old alerts, resumes after a failure and runs once', async t => {
    for (const k of ['log', 'warn']) t.mock.method(console, k, () => {});
    await (await db.getConnection()).query('DELETE FROM chest_spawns');
    const messages = Array.from({ length: 150 }, (_, i) => oldAlert(1000 - i, Date.UTC(2025, 2, 1, 10, 9)));
    messages[120] = { ...message(880), content: 'nice chest!' };
    const broken = clientWith(messages);
    const { fetch } = (await broken.channels.fetch()).messages;
    broken.channels.fetch = async () => ({ messages: { fetch: async o => { if (o.before) throw new Error('offline'); return fetch(o); } } });
    const other = '100000000000000002';
    await assert.rejects(importChestHistory(broken, other), /offline/);
    assert.equal((await rows()).length, 100);

    const client = clientWith(messages);
    await importChestHistory(client, other);
    await importChestHistory(client, other);
    assert.deepEqual(client.calls, ['901']);
    assert.equal((await rows()).length, 149);
});

test('messages blanked by Discord stop the import instead of finishing it', async t => {
    t.mock.method(console, 'log', () => {});
    await assert.rejects(importChestHistory(clientWith([message(5)]), '100000000000000003'), /Message Content Intent/);
});

test('AC-5, AC-7: /chests lists the realms of a chest with their level, and the chests of a realm', async () => {
    const { handleChestsAutocomplete, handleChestsCommand } = await import('../../discord_modules/chests.js');
    const client = await db.getConnection();
    await client.query('DELETE FROM chest_spawns');
    await client.query("INSERT INTO realms (id, name, min_level) VALUES (501, 'SPREAD', 300), (502, 'CAVE', 40)");
    const finds = [['Gold Chest', 'SPREAD', 1, 1], ['Gold Chest', 'SPREAD', 2, 2], ['Gold Chest', 'SPREAD', 3, 3], ['Gold Chest', 'SPREAD', 4, 4],
        ['Gold Chest', 'CAVE', 5, 6], ['Gold Chest', 'CAVE', 5, 6], ['Gold Chest', 'Cave', -1, -1], ['Gold Chest', 'Old Marsh', -1, -1], ['Iron Chest', 'CAVE', 9, 9]];
    for (const [i, [chest, realm, x, y]] of finds.entries()) await db.saveChestSpawn({ foundAt: 1_700_000_000 + i, chest, realm, x, y });

    const suggest = async (name, value) => {
        let choices;
        await handleChestsAutocomplete({ options: { getFocused: () => ({ name, value }) }, respond: async list => { choices = list.map(c => c.value); } });
        return choices;
    };
    assert.deepEqual(await suggest('name', 'CHEST'), ['Gold Chest', 'Iron Chest']);
    assert.deepEqual(await suggest('realm', 'cav'), ['CAVE'], 'one suggestion for both spellings');

    const ask = async options => {
        let reply;
        await handleChestsCommand({ options: { getString: name => options[name] ?? null }, deferReply: async () => {}, editReply: async body => { reply = body; } });
        return reply.embeds?.[0] ?? reply;
    };
    const byChest = await ask({ name: 'gold chest' });
    assert.equal(byChest.title, 'Gold Chest');
    assert.equal(byChest.description, 'Realm levels **40–300**\n\n**1.** SPREAD • Level 300 • 4 found • (1, 1) (2, 2) (3, 3) +1\n'
        + '**2.** CAVE • Level 40 • 3 found • (5, 6) ×2\n**3.** Old Marsh • Level ? • 1 found');
    assert.equal(byChest.footer.text, '8 found, 3 realms');

    const byRealm = await ask({ realm: 'cave' });
    assert.equal(byRealm.title, 'CAVE • Level 40');
    assert.equal(byRealm.description, '**1.** Gold Chest • 3 found • (5, 6) ×2\n**2.** Iron Chest • 1 found • (9, 9)');
    assert.equal(byRealm.footer.text, '4 found, 2 kinds of chest');

    assert.equal((await ask({ name: 'gold chest', realm: 'cave' })).footer.text, '3 found, 1 realm');
    assert.match(await ask({ name: 'nope' }), /Nothing recorded/);
    assert.match(await ask({}), /Choose a chest name/);

    for (let i = 0; i < 40; i++) await db.saveChestSpawn({ foundAt: i, chest: 'Long Chest', realm: `${i} ${'R'.repeat(185)}`, x: 1, y: 1 });
    const long = await ask({ name: 'long chest' });
    assert.ok(long.description.length <= 4096);
    assert.match(long.footer.text, /^40 found, 40 realms; top \d+ shown$/);
});
