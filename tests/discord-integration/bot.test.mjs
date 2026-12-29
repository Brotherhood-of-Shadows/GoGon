// tests/discord-integration/bot.test.mjs - DISC-TASK-006 / AC-DISC-001
// Slash command registration and routing in discordBot.mjs. discord.js Client and REST are replaced
// with fakes (no gateway login, no REST call) and the command handlers are stubbed.
// app.mjs is never executed; its credential gate is checked statically. .env is never read.
// Requires --experimental-test-module-mocks (set in the npm test script).
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

// Named exports only: Node 26 defines the mocks on the default export, whose properties are locked
const { default: _default, 'module.exports': _cjs, ...realDiscord } = await import('discord.js');

const rest = { token: null, puts: [], fail: null };
const logins = [];
let lastClient = null;

class FakeREST {
    constructor(options) { this.options = options; }
    setToken(token) { rest.token = token; return this; }
    async put(route, { body }) {
        if (rest.fail) throw rest.fail;
        rest.puts.push({ route, body });
    }
}
class FakeClient extends EventEmitter {
    constructor(options) { super(); this.options = options; this.user = { tag: 'GoGon#0001' }; lastClient = this; }
    async login(token) { logins.push(token); return token; }
}
mock.module('discord.js', {
    namedExports: { ...realDiscord, Client: FakeClient, REST: FakeREST },
});

const calls = [];
const handler = name => async interaction => {
    calls.push({ name, interaction });
    if (interaction.fail) throw new Error('handler failed');
};
mock.module(new URL('../../discord_modules/buffs.js', import.meta.url).href, {
    namedExports: {
        handleBuffInteraction: handler('buff'),
        handleBeBuffInteraction: handler('bebuff'),
        handleCheckBuffsInteraction: handler('checkbuffs'),
    },
});
mock.module(new URL('../../discord_modules/gvg.js', import.meta.url).href, {
    namedExports: { handleGvgCooldownInteraction: handler('gvgcooldown') },
});
const { guideCommand } = await import('../../discord_modules/guide.js');
mock.module(new URL('../../discord_modules/guide.js', import.meta.url).href, {
    namedExports: {
        guideCommand,
        handleGuideAutocomplete: handler('guide:autocomplete'),
        handleGuideCommand: handler('guide'),
        handleGuideComponent: handler('guide:component'),
    },
});
const { aboutCommand } = await import('../../discord_modules/about.js');
mock.module(new URL('../../discord_modules/about.js', import.meta.url).href, {
    namedExports: { aboutCommand, handleAboutCommand: handler('about') },
});

const { chestsCommand } = await import('../../discord_modules/chests.js');
mock.module(new URL('../../discord_modules/chests.js', import.meta.url).href, {
    namedExports: { chestsCommand, handleChestsAutocomplete: handler('chests:autocomplete'), handleChestsCommand: handler('chests') },
});

const { setupDiscord } = await import('../../discordBot.mjs');
const { Events, Routes } = realDiscord;

const TOKEN = 'fixture-token';
const APP_ID = '100000000000000001';
const GUILD_ID = '200000000000000002';

function chatInput(commandName, extra = {}) {
    const replies = [];
    return {
        commandName, replies, deferred: false, replied: false,
        isChatInputCommand: () => true,
        reply: async msg => { replies.push({ reply: msg }); },
        editReply: async msg => { replies.push({ editReply: msg }); },
        ...extra,
    };
}
// Emits an interaction and waits for the async listener to finish.
async function dispatch(interaction) {
    const [listener] = lastClient.listeners(Events.InteractionCreate);
    await listener(interaction);
}

beforeEach(() => {
    rest.token = null; rest.puts.length = 0; rest.fail = null;
    logins.length = calls.length = 0;
    lastClient = null;
});

test('AC-DISC-001: registers /buff, /bebuff, /checkbuffs, /gvgcooldown, /guide and /about on the guild route and logs in', async () => {
    const client = await setupDiscord(TOKEN, APP_ID, GUILD_ID);
    assert.equal(client, lastClient);
    assert.equal(rest.token, TOKEN);
    assert.deepEqual(logins, [TOKEN]);
    assert.equal(rest.puts.length, 1);

    const [{ route, body }] = rest.puts;
    assert.equal(route, Routes.applicationGuildCommands(APP_ID, GUILD_ID));
    assert.deepEqual(body.map(c => c.name), ['buff', 'bebuff', 'checkbuffs', 'gvgcooldown', 'guide', 'about', 'chests', 'gogon-register', 'gogon-recovery', 'gogon-delete']);
    const options = Object.fromEntries(body.map(c => [c.name, (c.options ?? []).map(o => [o.name, o.required])]));
    assert.deepEqual(options, {
        buff: [['target', true], ['buffs', true]],
        bebuff: [['target', true], ['buffs', true]],
        checkbuffs: [['username', true]],
        gvgcooldown: [],
        guide: [...['item', 'creature', 'realm', 'master-realm', 'relic', 'quest', 'shop'].map(name => [name, undefined]), ['browse', undefined]],
        about: [],
        chests: [['name', false], ['realm', false]],
        'gogon-register': [], 'gogon-recovery': [], 'gogon-delete': [],
    });
    const guide = body.find(c => c.name === 'guide');
    const [browse] = guide.options.filter(sub => sub.name === 'browse');
    assert.ok(guide.options.filter(sub => sub !== browse).every(sub => sub.options.length === 1 && sub.options[0].name === 'name' && sub.options[0].required && sub.options[0].autocomplete));
    assert.deepEqual(browse.options.map(sub => sub.name), ['item', 'creature', 'realm', 'master-realm', 'relic', 'quest', 'shop'], 'AC-DISC-008: browse group');
});

test('AC-DISC-001: the client binds one interaction listener and one error listener', async () => {
    await setupDiscord(TOKEN, APP_ID, GUILD_ID);
    assert.equal(lastClient.listenerCount(Events.InteractionCreate), 1);
    assert.equal(lastClient.listenerCount(Events.Error), 1);
});

test('AC-DISC-001: each slash command routes to its own handler', async () => {
    await setupDiscord(TOKEN, APP_ID, GUILD_ID);
    for (const name of ['buff', 'bebuff', 'checkbuffs', 'gvgcooldown', 'guide', 'about', 'chests']) {
        const interaction = chatInput(name);
        await dispatch(interaction);
        assert.equal(calls.at(-1).name, name);
        assert.equal(calls.at(-1).interaction, interaction);
    }
    assert.equal(calls.length, 7);
});

test('AC-DISC-007: /guide autocomplete and guide: components reach the guide; other components and unknown commands reach nothing', async () => {
    await setupDiscord(TOKEN, APP_ID, GUILD_ID);
    await dispatch({ isAutocomplete: () => true, commandName: 'guide', isChatInputCommand: () => false });
    await dispatch({ isAutocomplete: () => true, commandName: 'chests', isChatInputCommand: () => false });
    await dispatch({ isAutocomplete: () => true, commandName: 'buff', isChatInputCommand: () => false });
    await dispatch({ isChatInputCommand: () => false, customId: 'guide:go:0' });
    await dispatch({ isChatInputCommand: () => false, customId: 'checkbuffs:next' });
    await dispatch(chatInput('unknown'));
    assert.deepEqual(calls.map(call => call.name), ['guide:autocomplete', 'chests:autocomplete', 'guide:component']);
});

test('AC-DISC-001: a failing handler gets an ephemeral reply, or an edited reply once deferred', async () => {
    await setupDiscord(TOKEN, APP_ID, GUILD_ID);
    const message = '❌ An error occurred while processing your command. Please try again.';

    const fresh = chatInput('buff', { fail: true });
    await dispatch(fresh);
    assert.deepEqual(fresh.replies, [{ reply: { content: message, ephemeral: true } }]);

    const deferred = chatInput('gvgcooldown', { fail: true, deferred: true });
    await dispatch(deferred);
    assert.deepEqual(deferred.replies, [{ editReply: message }]);
});

test('AC-DISC-001: a failed registration rejects setupDiscord before logging in', async () => {
    rest.fail = Object.assign(new Error('401: Unauthorized'), { status: 401 });
    await assert.rejects(setupDiscord(TOKEN, APP_ID, GUILD_ID), /401/);
    assert.equal(logins.length, 0);
});

test('AC-DISC-001: app.mjs skips the bot without credentials and starts the engine first', () => {
    const app = readFileSync(new URL('../../app.mjs', import.meta.url), 'utf8');
    const gate = app.match(/if \(token && appId && guildId\) \{([\s\S]*?)\} else \{([\s\S]*?)\}/);
    assert.ok(gate, 'setupDiscord is gated on all three Discord settings');
    assert.match(gate[1], /await setupDiscord\(token, appId, guildId\)/);
    assert.match(gate[2], /console\.warn\([^)]*Discord credentials not found/);
    assert.equal(app.match(/setupDiscord\(/g).length, 1, 'no ungated setupDiscord call');
    assert.ok(app.indexOf('initEngine();') < app.indexOf('await setupDiscord('), 'engine starts before the bot');
});
