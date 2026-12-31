// arena/server.mjs - specs/tasks/2026-12-arena.md, specs/tasks/2026-12-gogon-site.md
// The public GoGon site (arena, chests, guide), in its own container: it can reach MySQL but holds no
// game, Discord or dashboard credentials. The public Caddy terminates HTTPS and strips the /gogon/
// prefix, so every link in public/ is relative; pages have no final slash, so they share one base. Accounts are created only through the Discord commands.
//   - Everything except the login page needs a session (HttpOnly, SameSite=Strict cookie).
//   - Writes also need a same-origin Origin header and a bounded JSON body.
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createArenaTrackerStore } from '../_gg_data/handler/arenaTrackerStore.js';
import { ArenaError, MAX_SETUPS, SESSION_MS, createArenaStore } from '../_gg_data/handler/arenaStore.js';
import { createMysqlClient } from '../_gg_data/handler/mysqlClient.js';
import { createLimiter } from '../control-plane/limiter.mjs';
import { VALIDATORS } from '../config/registry.mjs';
import { getSetting } from '../config/runtime.mjs';
import { MEDIA_BASE } from '../_gg_data/handler/mediaUrl.js';
import { BROWSE_KINDS, createCatalogReader } from '../catalog/catalogReader.js';
import { buildArenaCatalog, potionLevels } from './catalog.mjs';
import { chestIndex, chestMap } from './chests.mjs';

const PORT = 8080; // inside the container
const COOKIE = 'gg_arena';
const MAX_BODY = 512 * 1024;
const MAX_SETUP_DATA = 8 * 1024;
const CATALOG_MS = 10 * 60_000;
const WINDOW_MS = 15 * 60_000;
const STATUS = { invalid: 400, missing: 404, conflict: 409 };

const asset = (name, type) => ({ body: fs.readFileSync(new URL(`./public/${name}`, import.meta.url)), type: `${type}; charset=utf-8` });
const binary = (name, type) => ({ body: fs.readFileSync(new URL(`./public/${name}`, import.meta.url)), type });
const PAGES = { '/': asset('home.html', 'text/html'), '/arena': asset('index.html', 'text/html'), '/history': asset('history.html', 'text/html'), '/chests': asset('chests.html', 'text/html'), '/guide': asset('guide.html', 'text/html') };
const LOGIN_PAGE = asset('login.html', 'text/html');
const PUBLIC_ASSETS = { '/login.js': asset('login.js', 'text/javascript'), '/styles.css': asset('styles.css', 'text/css'), '/favicon.ico': binary('favicon.ico', 'image/x-icon'),
    '/crest.webp': binary('crest.webp', 'image/webp'), '/icons.webp': binary('icons.webp', 'image/webp'), '/cinzel.woff2': binary('cinzel.woff2', 'font/woff2') };
const APP_ASSETS = Object.fromEntries(['mode.js', 'moves.js', 'engine.js', 'pvp.js', 'app.js', 'arena-core.js', 'tab-optimizer.js', 'tab-builder.js', 'tab-pvp.js', 'tab-saved.js', 'tab-tournament.js', 'tab-explorer.js', 'history.js', 'site.js', 'route.js', 'chest-route.js', 'chests.js', 'guide.js'].map(name => [`/${name}`, asset(name, 'text/javascript')]));

// Buff name -> skill ID, which names its picture on the game's image server
const BUFF_IDS = JSON.parse(fs.readFileSync(new URL('../discord_modules/buff_data.json', import.meta.url), 'utf8'));

const HEADERS = Object.freeze({
    // The page sets widths and spacing through style attributes; scripts stay limited to these files.
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' ${MEDIA_BASE}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
});

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveId = (value, label) => {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1e12) throw new HttpError(400, `${label} must be a positive whole number.`);
    return value;
};

function setupOf(value) {
    const name = typeof value?.name === 'string' ? value.name.trim() : '';
    if (!name || name.length > 90) throw new HttpError(400, 'A setup needs a name of at most 90 characters.');
    if (!['none', 'moves'].includes(value.arena)) throw new HttpError(400, 'Unknown arena type.');
    if (!isObject(value.data) || Buffer.byteLength(JSON.stringify(value.data)) > MAX_SETUP_DATA) throw new HttpError(400, 'Invalid setup.');
    return { name, arena: value.arena, data: value.data };
}

function routeOf({ name, stops }) {
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 100) throw new HttpError(400, 'A route needs a name of at most 100 characters.');
    const valid = stop => typeof stop?.area === 'string' && stop.area.length <= 191 && Number.isSafeInteger(stop.level)
        && Array.isArray(stop.path) && stop.path.length > 0 && stop.path.length <= 50 && stop.path.every(id => Number.isSafeInteger(id) && id > 0);
    if (!Array.isArray(stops) || !stops.length || stops.length > 5000 || !stops.every(valid)) throw new HttpError(400, 'Invalid route.');
    return { name: label, stops: stops.map(({ area, level, path }) => ({ area, level, path })) };
}
const playerIdOf = value => (value === null ? null : positiveId(value, 'The player ID'));
/** The arena type asked for: only what the address names, so an empty filter means any. */
function typeOf(query) {
    const numbers = { players: 16, specials: 1, hellforge: 1, epic: 1, min: 1e9, max: 1e9 };
    return Object.fromEntries(Object.entries(numbers).filter(([name]) => query.get(name)).map(([name, most]) => {
        const value = Number(query.get(name));
        if (!Number.isSafeInteger(value) || value < 0 || value > most) throw new HttpError(400, 'Invalid filter.');
        return [name, value];
    }));
}
const foundOf = value => {
    if (value !== null && !(Number.isSafeInteger(value) && value >= 0 && value <= 999)) throw new HttpError(400, 'Chests found must be a whole number up to 999.');
    return value;
};

async function readJson(req) {
    if ((req.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/json') throw new HttpError(415, 'Send JSON.');
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw new HttpError(413, 'Too much data at once.');
        chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Malformed JSON.'); }
    if (!isObject(body)) throw new HttpError(400, 'Send a JSON object.');
    return body;
}

/**
 * @param {{store: object, db: {query: Function}, url: string, masterDiscordId?: string, now?: () => number}} options
 *   store: createArenaStore(); db: migrated MySQL client, for the read-only lists; url: GG_SITE_URL, which decides the cookie's path and Secure flag.
 * @returns {http.Server} Not listening yet.
 */
export function createArenaServer({ store, db, url, masterDiscordId = '', now = Date.now }) {
    const site = new URL(url);
    const requests = createLimiter({ max: 300, windowMs: 60_000, now });
    const failuresByIp = createLimiter({ max: 20, windowMs: WINDOW_MS, now });
    const failuresByLogin = createLimiter({ max: 10, windowMs: WINDOW_MS, now });
    const reader = createCatalogReader({ db });
    const tracker = createArenaTrackerStore(db);
    const lists = new Map();
    /** The JSON text of a list everyone shares, rebuilt at most every CATALOG_MS and once at a time. */
    function sharedList(name, build) {
        const cached = lists.get(name);
        if (cached && now() - cached.at <= CATALOG_MS) return cached.json;
        const json = build().then(JSON.stringify);
        lists.set(name, { at: now(), json });
        json.catch(() => lists.delete(name));
        return json;
    }

    const cookie = (value, maxAgeS) => `${COOKIE}=${value}; Path=${site.pathname}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${site.protocol === 'https:' ? '; Secure' : ''}`;
    const tokenOf = req => (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || null;
    // Only the public Caddy and loopback reach this port, so the last forwarded address is the one Caddy saw.
    const clientOf = req => String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() || req.socket.remoteAddress || 'unknown';

    function send(res, status, body, headers = {}) {
        res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers });
        res.end(JSON.stringify(body));
    }
    async function sendList(res, name, build) {
        const json = await sharedList(name, build);
        res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, max-age=600' });
        res.end(json);
    }
    function sendAsset(res, { body, type }) {
        res.writeHead(200, { ...HEADERS, 'Content-Type': type });
        res.end(body);
    }

    async function login(req, res) {
        const { username, password } = await readJson(req);
        if (typeof username !== 'string' || typeof password !== 'string' || username.length > 64 || password.length > 128) throw new HttpError(400, 'Enter your login and password.');
        const ip = clientOf(req);
        const loginKey = username.trim().toLowerCase();
        if (failuresByIp.peek(ip).limited || failuresByLogin.peek(loginKey).limited) throw new HttpError(429, 'Too many failed logins. Try again in 15 minutes.');
        // Counted before the check, so parallel guesses cannot slip past the limit.
        failuresByIp.hit(ip);
        failuresByLogin.hit(loginKey);
        const token = await store.signIn(username, password);
        if (!token) throw new HttpError(401, 'Wrong login or password.');
        failuresByIp.reset(ip);
        failuresByLogin.reset(loginKey);
        send(res, 200, { ok: true }, { 'Set-Cookie': cookie(token, SESSION_MS / 1000) });
    }

    /** An account's noted arenas; `arena` is null for the ones that are not tracked for its player. */
    async function resultsOf(accountId) {
        const tracked = new Map((await tracker.noted(accountId)).map(arena => [arena.id, arena]));
        return (await store.results(accountId)).map(r => ({ ...r, arena: tracked.get(r.arenaId) ?? null }));
    }

    async function api(req, res, path, account, token, query) {
        const isMaster = Boolean(masterDiscordId) && account.discordUserId === masterDiscordId;
        const route = `${req.method} ${path.replace(/\/\d+$/, '/:id')}`;
        const id = Number(path.match(/\/(\d+)$/)?.[1]);
        const [, kind, entryId] = (req.method === 'GET' && path.match(/^\/api\/guide\/([a-z_]+)(?:\/(\d{1,15}))?$/)) || [];
        if (BROWSE_KINDS.includes(kind)) {
            if (!entryId) return sendList(res, kind, () => reader.index(kind));
            const card = id ? await reader.card(kind, id) : null;
            if (!card) throw new HttpError(404, 'Not found.');
            return send(res, 200, card);
        }
        switch (route) {
            case 'GET /api/me': return send(res, 200, { username: account.username, master: isMaster, playerId: account.playerId });
            case 'PUT /api/me':
                await store.setPlayer(account.id, playerIdOf((await readJson(req)).playerId));
                return send(res, 200, { ok: true });
            case 'POST /api/logout':
                await store.signOut(token);
                return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
            case 'GET /api/catalog': return sendList(res, 'arena', async () => ({ ...buildArenaCatalog(await store.catalogRows()), potions: potionLevels(await store.potionRows()), buffIds: BUFF_IDS }));
            case 'GET /api/chests': return sendList(res, 'chests', () => chestIndex(db));
            case 'GET /api/chest-map': return sendList(res, 'chest-map', () => chestMap(db));
            case 'GET /api/setups': return send(res, 200, await store.setups(account.id));
            case 'POST /api/setups': {
                const { setups } = await readJson(req);
                if (!Array.isArray(setups) || !setups.length || setups.length > MAX_SETUPS) throw new HttpError(400, `Save 1-${MAX_SETUPS} setups at a time.`);
                return send(res, 201, await store.addSetups(account.id, setups.map(setupOf)));
            }
            case 'DELETE /api/setups/:id':
                await store.deleteSetup(account.id, id);
                return send(res, 200, { ok: true });
            case 'GET /api/results': return send(res, 200, await resultsOf(account.id));
            case 'DELETE /api/results/:id':
                await store.deleteResult(account.id, id);
                return send(res, 200, { ok: true });
            case 'GET /api/players': return send(res, 200, await tracker.ranking(typeOf(query)));
            case 'GET /api/arenas': return send(res, 200, await tracker.arenas(typeOf(query)));
            case 'GET /api/players/:id': return send(res, 200, await tracker.player(id, typeOf(query)));
            case 'GET /api/arenas/:id': {
                const arena = await tracker.arena(id);
                if (!arena) throw new HttpError(404, 'This arena is not stored.');
                return send(res, 200, arena);
            }
            case 'PUT /api/arenas/:id': {
                const { setupId } = await readJson(req);
                await store.chooseSetup(account.id, id, setupId === null ? null : positiveId(setupId, 'The setup'));
                return send(res, 200, { ok: true });
            }
            case 'GET /api/combats/:id': {
                const log = await tracker.log(id);
                if (!log) throw new HttpError(404, 'This fight is not stored turn by turn.');
                return send(res, 200, log);
            }
            case 'GET /api/routes': return send(res, 200, await store.routes(account.id));
            case 'POST /api/routes': return send(res, 201, await store.addRoute(account.id, routeOf(await readJson(req))));
            case 'GET /api/routes/:id': return send(res, 200, await store.route(account.id, id));
            case 'PUT /api/routes/:id': {
                const body = await readJson(req);
                await store.visitRealm(account.id, id, positiveId(body.realmId, 'The realm'), foundOf(body.found));
                return send(res, 200, { ok: true });
            }
            case 'DELETE /api/routes/:id':
                await store.deleteRoute(account.id, id);
                return send(res, 200, { ok: true });
            case 'GET /api/accounts':
            case 'GET /api/accounts/:id':
            case 'PUT /api/accounts/:id':
                if (!isMaster) throw new HttpError(403, 'Only the master user can see other accounts.');
                if (req.method === 'PUT') {
                    await store.setPlayer(id, playerIdOf((await readJson(req)).playerId));
                    return send(res, 200, { ok: true });
                }
                return send(res, 200, id ? await resultsOf(id) : await store.accounts());
            default: throw new HttpError(404, 'Not found.');
        }
    }

    async function handle(req, res) {
        const { pathname: path, search, searchParams } = new URL(req.url, 'http://arena');
        if (requests.hit(clientOf(req)).limited) throw new HttpError(429, 'Too many requests. Wait a minute.');
        if (req.method === 'GET' && path === '/api/health') {
            await store.accountOf(''); // fails until gogon has applied the migrations
            return send(res, 200, { status: 'ok' });
        }
        if (req.method === 'GET' && PUBLIC_ASSETS[path]) return sendAsset(res, PUBLIC_ASSETS[path]);
        if (req.method !== 'GET' && req.headers.origin !== site.origin) throw new HttpError(403, 'Cross-origin request denied.');
        if (req.method === 'POST' && path === '/api/login') return login(req, res);

        if (req.method === 'GET' && path !== '/' && PAGES[path.replace(/\/$/, '')] && path.endsWith('/')) {
            res.writeHead(308, { ...HEADERS, Location: `${site.pathname}${path.slice(1, -1)}${search}` });
            return res.end();
        }

        const token = tokenOf(req);
        const account = token ? await store.session(token) : null;
        if (req.method === 'GET' && PAGES[path]) return sendAsset(res, account ? PAGES[path] : LOGIN_PAGE);
        if (!account) throw new HttpError(401, 'Sign in first.');
        if (req.method === 'GET' && APP_ASSETS[path]) return sendAsset(res, APP_ASSETS[path]);
        return api(req, res, path, account, token, searchParams);
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch(error => {
            const status = error instanceof HttpError ? error.status : error instanceof ArenaError ? STATUS[error.code] : undefined;
            if (!status) console.error('[Arena] Request failed:', error?.code ?? error?.message);
            send(res, status ?? 500, { error: status ? error.message : 'Something went wrong. Try again.' });
        });
    });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const url = getSetting('GG_SITE_URL').trim();
    const invalid = url ? VALIDATORS['site-url'](url) : 'It is not set.';
    if (invalid) {
        console.error(`[Arena] GG_SITE_URL: ${invalid}`);
        process.exit(1);
    }
    // No migrations here: the gogon container applies them, and two migrating processes could collide.
    const db = createMysqlClient();
    createArenaServer({ store: createArenaStore(db), db, url, masterDiscordId: getSetting('GG_ARENA_MASTER_DISCORD_ID').trim() })
        .listen(PORT, '0.0.0.0', () => console.log(`[Arena] Serving ${url}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}
