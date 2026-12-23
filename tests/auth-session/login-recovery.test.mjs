// tests/auth-session/login-recovery.test.mjs - AUTH-TASK-002 / AC-AUTH-001..AC-AUTH-005
// A fake fetch plays the game and the HuntedCow SSO; no real network call is made and .env is never read.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { installFakeFetch, formOf } from '../helpers/fake-fetch.mjs';

const EMAIL = 'owner@example.test';
const PASSWORD = 'correct-horse-fixture';
const GAME = 'https://www.fallensword.com';
const SSO = 'https://huntedcow.com';

for (const k of ['GG_BASE', 'SWS_BASE', 'FS_BASE', 'GG_SSO_URL', 'GG_LOGIN_DEBUG', 'SWS_LOGIN_DEBUG']) delete process.env[k];
for (const k of ['EMAIL', 'PASSWORD']) for (const p of ['SWS_', 'FS_']) delete process.env[p + k];
process.env.GG_EMAIL = EMAIL;          // ensureLogin() inside secureFetch reads the configured credentials
process.env.GG_PASSWORD = PASSWORD;
process.env.GG_UA = 'gogon-test-ua';

const fake = installFakeFetch();
const session = await import('../../session.mjs');
const utils = await import('../../utils.js');
const { SsoClearanceError } = await import('../../ssoClearance.mjs');
const { loginBeforeDelivery } = await import('../../bootLogin.mjs');
const { RETRY_DELAY } = await import('../../webhooks.js');

const tmp = mkdtempSync(path.join(tmpdir(), 'gg-auth-'));
after(() => { fake.restore(); rmSync(tmp, { recursive: true, force: true }); });

// --- Fake game + SSO -------------------------------------------------------------------------------
let validSession;       // the cookie value the game currently accepts
let ssoDown;            // 'unreachable' | 503 | undefined
let apiScript;          // queue of responses for /fetchdata/api.php; falls back to { s: true }

function cookieOf(req, name) {
    const m = (req.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    return m ? m[1] : undefined;
}
const loggedInPage = '<html><body><div id="pCC">Welcome</div></body></html>';
const loggedOutPage = '<html><body><a id="hc-account-link" href="/sso">Log in</a></body></html>';

function route(req) {
    const u = new URL(req.url);
    if (u.origin === SSO) {
        if (ssoDown === 'unreachable') throw new TypeError('fetch failed');
        if (ssoDown) return { status: ssoDown, body: 'Service Unavailable' };
        if (u.pathname === '/auth' && req.method === 'GET') {
            return { body: `<form method="post" action="/login"><input type="email" name="email"><input type="password" name="password"><input type="hidden" name="csrf" value="c1"></form>` };
        }
        if (u.pathname === '/login' && req.method === 'POST') {
            const f = formOf(req);
            if (f.email === EMAIL && f.password === PASSWORD && f.csrf === 'c1') {
                return { body: `<form method="post" action="${GAME}/sso/relay"><input type="hidden" name="ticket" value="t-ok"><input type="submit"></form>` };
            }
            return { body: '<p>Invalid login</p><form method="post" action="/login"><input type="email" name="email"><input type="password" name="password"></form>' };
        }
    }
    if (u.origin === GAME) {
        if (u.pathname === '/sso/relay' && formOf(req).ticket === 't-ok') {
            validSession = `s${Date.now()}${Math.random()}`.replace('.', '');
            return { headers: { 'set-cookie': `sess=${validSession}; Path=/` }, body: loggedInPage };
        }
        const authed = validSession && cookieOf(req, 'sess') === validSession;
        if (u.pathname === '/index.php') return { body: authed ? loggedInPage : loggedOutPage };
        if (u.pathname === '/fetchdata/api.php') {
            const next = apiScript.length ? apiScript.shift() : { json: { s: true, r: [] } };
            return typeof next === 'function' ? next(req) : next;
        }
    }
    if (u.origin === 'https://discord.com') return { json: { ok: true } };
    return { status: 404, body: 'no route' };
}

beforeEach(() => {
    ssoDown = undefined;
    apiScript = [];
    fake.calls.length = 0;
    fake.setHandler(route);
});

/** Captures console output so tests can assert that secrets never reach logs. */
async function captureConsole(fn) {
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    const lines = [];
    for (const k of Object.keys(saved)) console[k] = (...a) => lines.push(a.map(x => (x instanceof Error ? x.stack : String(x))).join(' '));
    try { return { value: await fn(), lines }; } catch (error) { return { error, lines }; } finally { Object.assign(console, saved); }
}

/** Runs fn while fast-forwarding setTimeout, so RETRY_DELAY sleeps do not slow the suite. */
async function withFakeTimers(t, fn) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let done = false;
    const p = fn().finally(() => { done = true; });
    while (!done) {
        await new Promise(r => setImmediate(r));
        t.mock.timers.tick(RETRY_DELAY);
    }
    t.mock.timers.reset();
    return p;
}

const expireSession = () => { validSession = undefined; };

// --- AC-AUTH-001 -------------------------------------------------------------------------------------

test('AC-AUTH-001: login completes the SSO form and relay, then confirms #pCC', async () => {
    expireSession();
    const { value, error } = await captureConsole(() => session.login(EMAIL, PASSWORD));
    assert.equal(error, undefined);
    assert.equal(value, true);
    assert.equal(await session.isLoggedIn(), true);
    const post = fake.calls.find(c => c.url === `${SSO}/login`);
    assert.equal(post.method, 'POST');
    assert.equal(formOf(post).csrf, 'c1', 'hidden SSO fields are submitted');
    assert.ok(fake.calls.some(c => c.url === `${GAME}/sso/relay`), 'relay form is followed back to the game');
});

test('Cloudflare-challenged SSO renews browser clearance and follows the current JSON redirect', async () => {
    expireSession();
    await session.resetSession();
    let renewalCount = 0;
    let gameSession = false;
    let providerAuthenticated = false;
    fake.setHandler(req => {
        const url = new URL(req.url);
        if (url.origin === GAME && url.pathname === '/index.php') {
            return { body: gameSession ? loggedInPage : loggedOutPage };
        }
        if (url.origin === SSO && url.pathname === '/auth' && req.method === 'GET') {
            if (!cookieOf(req, 'cf_clearance')) {
                return { status: 403, headers: { 'cf-mitigated': 'challenge' }, body: '<p>Just a moment...</p>' };
            }
            assert.equal(cookieOf(req, 'cf_clearance'), 'clearance-fixture');
            assert.equal(cookieOf(req, 'hcs_session_key'), 'session-fixture');
            assert.equal(req.headers.get('user-agent'), 'gogon-test-ua', 'the identity of the page is the one GoGon sends');
            return { url: `${SSO}/account?session=fixture`, body: '<form id="m-login-form" action="/auth" method="post"><input type="email" name="email"><input type="password" name="password"><input type="checkbox" name="rememberlogin" value="1" checked></form>' };
        }
        if (url.origin === SSO && url.pathname === '/auth' && req.method === 'POST') {
            assert.equal(req.headers.get('accept'), 'application/json');
            assert.equal(req.headers.get('x-requested-with'), 'XMLHttpRequest');
            assert.equal(req.headers.get('origin'), SSO);
            assert.equal(req.rawBody?.get('email'), EMAIL);
            assert.equal(req.rawBody?.get('password'), PASSWORD);
            assert.equal(req.rawBody?.get('rememberlogin'), '1');
            providerAuthenticated = true;
            return { json: { success: true, redirect: '/account' } };
        }
        if (url.origin === SSO && url.pathname === '/account') return { body: '<p>Signed in to HuntedCow</p>' };
        if (url.origin === SSO && url.pathname === '/redirect/fallen-sword') {
            if (!providerAuthenticated) return { body: '<p>Sign in required</p>' };
            gameSession = true;
            return { body: '<p>Redirected to game token endpoint</p>' };
        }
        return { status: 404, body: 'no route' };
    });

    const { value, error } = await captureConsole(() => session.login(EMAIL, PASSWORD, {
        renewClearance: async () => {
            renewalCount++;
            return { userAgent: 'Chromium fixture', cookies: [
                { name: 'cf_clearance', value: 'clearance-fixture', domain: '.huntedcow.com', path: '/', secure: true },
                { name: 'hcs_session_key', value: 'session-fixture', domain: 'huntedcow.com', path: '/', secure: true },
            ] };
        },
    }));
    assert.equal(error, undefined);
    assert.equal(value, true);
    assert.equal(renewalCount, 1);
    assert.equal(await session.isLoggedIn(), true);
    assert.ok(fake.calls.some(call => call.url === `${SSO}/redirect/fallen-sword`));
    await session.resetSession();
});

test('the HuntedCow session resumed after verification can launch the game without another password POST', async () => {
    expireSession();
    await session.resetSession();
    fake.setHandler(req => {
        const url = new URL(req.url);
        if (url.origin === GAME && url.pathname === '/index.php') {
            return { body: cookieOf(req, 'sess') === 'signed-in-fixture' ? loggedInPage : loggedOutPage };
        }
        if (url.origin === GAME && url.pathname === '/token.php') {
            return { status: 302, headers: { location: '/index.php', 'set-cookie': 'sess=signed-in-fixture; Path=/; Secure' } };
        }
        if (url.origin === SSO && url.pathname === '/auth' && req.method === 'GET') {
            if (!cookieOf(req, 'cf_clearance')) {
                return { status: 403, headers: { 'cf-mitigated': 'challenge' }, body: 'Just a moment' };
            }
            return { url: `${SSO}/account?session=fixture`, body: '<form id="m-login-form" action="/auth"><input type="email" name="email"><input type="password" name="password"></form>' };
        }
        if (url.origin === SSO && url.pathname === '/redirect/fallen-sword') {
            return { status: 302, headers: { location: `${GAME}/token.php?token=fixture` } };
        }
        if (url.origin === SSO && url.pathname === '/auth' && req.method === 'POST') {
            throw new Error('Password POST was unnecessary');
        }
        return { status: 404, body: 'no route' };
    });
    const { value, error } = await captureConsole(() => session.login(EMAIL, PASSWORD, {
        renewClearance: async () => ({ userAgent: 'Chromium fixture', cookies: [
            { name: 'cf_clearance', value: 'clearance-fixture', domain: '.huntedcow.com', path: '/', secure: true },
        ] }),
    }));
    assert.equal(error, undefined);
    assert.equal(value, true);
    assert.equal(fake.calls.filter(call => call.method === 'POST').length, 0);
    assert.equal(await session.isLoggedIn(), true);
    await session.resetSession();
});

test('AC-AUTH-001: rejected credentials throw a descriptive error without the password', async () => {
    expireSession();
    const { error, lines } = await captureConsole(() => session.login(EMAIL, 'wrong-password-fixture'));
    assert.match(error?.message ?? '', /Authentication failed/);
    assert.ok(!`${error.stack}\n${lines.join('\n')}`.includes('wrong-password-fixture'));
});

test('AC-AUTH-001: login without credentials fails before any request', async () => {
    await assert.rejects(session.login('', ''), /Credentials missing/);
    assert.equal(fake.calls.length, 0);
});

for (const failure of ['unreachable', 503]) {
    test(`AC-AUTH-001: SSO ${failure === 503 ? 'returning 5xx' : 'unreachable'} throws a connection failure without the password`, async () => {
        expireSession();
        ssoDown = failure;
        const { error, lines } = await captureConsole(() => session.login(EMAIL, PASSWORD));
        assert.match(error?.message ?? '', /Connection failure/);
        assert.match(error.message, /huntedcow\.com/);
        assert.ok(!`${error.stack}\n${lines.join('\n')}`.includes(PASSWORD));
    });
}

test('AC-AUTH-001: a failed login makes the boot sequence exit with code 1', async () => {
    const { readFile } = await import('node:fs/promises');
    const src = await readFile(new URL('../../app.mjs', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('// 4. Login Sequence'), src.indexOf('// 5. Engine Initialization'));
    assert.match(block, /await loginBeforeDelivery\(\{ email, password: pass, login, ensureLogin,/);
    assert.match(block, /catch \(e\) \{[\s\S]*process\.exit\(1\)/);
    // Outbox O3: pending alerts are replayed only by loginBeforeDelivery, after the login is validated.
    assert.doesNotMatch(src.slice(src.indexOf('async function main'), src.indexOf('// 4. Login Sequence')), /startNotificationOutbox\(|setAccountScope\(/);
});

// --- AC-AUTH-002 -------------------------------------------------------------------------------------

test('AC-AUTH-002: ensureLogin with a valid session does one GET /index.php and no SSO', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    fake.calls.length = 0;
    await captureConsole(() => session.ensureLogin(EMAIL, PASSWORD));
    assert.deepEqual(fake.calls.map(c => `${c.method} ${c.url}`), [`GET ${GAME}/index.php`]);
});

test('AC-AUTH-002: ensureLogin re-authenticates an expired session and logs it', async () => {
    expireSession();
    const { error, lines } = await captureConsole(() => session.ensureLogin(EMAIL, PASSWORD));
    assert.equal(error, undefined);
    assert.ok(fake.calls.some(c => c.url === `${SSO}/login`), 'SSO login was performed');
    assert.ok(lines.some(l => /re-authenticat/i.test(l)));
    assert.equal(await session.isLoggedIn(), true);
});

// --- AC-AUTH-003 -------------------------------------------------------------------------------------

const API = `${GAME}/fetchdata/api.php?a=profile`;
const apiCalls = () => fake.calls.filter(c => c.url.startsWith(`${GAME}/fetchdata/api.php`));

test('AC-AUTH-003: 5xx responses are retried after RETRY_DELAY until one succeeds', async (t) => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    apiScript = [{ status: 500 }, { status: 502 }, { status: 503 }, { json: { s: true, r: 'ok' } }];
    const { value: res } = await captureConsole(() => withFakeTimers(t, () => utils.secureFetch(API)));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { s: true, r: 'ok' });
    assert.equal(apiCalls().length, 4, 'one attempt plus the default three retries');
});

test('AC-AUTH-003: after the retry limit the last 5xx response is returned', async (t) => {
    apiScript = [{ status: 504 }, { status: 504 }, { status: 504 }, { status: 504 }, { json: { s: true } }];
    const { value: res } = await captureConsole(() => withFakeTimers(t, () => utils.secureFetch(API)));
    assert.equal(res.status, 504);
    assert.equal(apiCalls().length, 4);
});

test('AC-AUTH-003: a "Not logged in" JSON answer triggers one re-login and a retry', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    apiScript = [
        (req) => { expireSession(); return { json: { s: false, e: { message: 'Not logged in' } } }; },
        (req) => (cookieOf(req, 'sess') === validSession ? { json: { s: true, r: 'fresh' } } : { json: { s: false, e: { message: 'Not logged in' } } }),
    ];
    const { value: res, error } = await captureConsole(() => utils.secureFetch(API));
    assert.equal(error, undefined);
    assert.deepEqual(await res.json(), { s: true, r: 'fresh' });
    assert.equal(fake.calls.filter(c => c.url === `${SSO}/login`).length, 1);
});

test('AC-AUTH-003: an HTML login page also triggers re-login, and later logouts still recover', async () => {
    // Regression: a process-wide flag used to make every logout after the first one fatal.
    for (let round = 0; round < 2; round++) {
        apiScript = [
            () => { expireSession(); return { body: loggedOutPage }; },
            { json: { s: true, r: round } },
        ];
        const { value: res, error } = await captureConsole(() => utils.secureFetch(API));
        assert.equal(error, undefined, `round ${round}`);
        assert.deepEqual(await res.json(), { s: true, r: round });
    }
});

test('AC-AUTH-002: secureFetch sends only the requested call while the session is valid', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    fake.calls.length = 0;
    await captureConsole(() => utils.secureFetch(API));
    assert.deepEqual(fake.calls.map(c => c.url), [API]);
});

test('AC-AUTH-003: the public landing page of an expired session triggers re-login; a game page never does', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    fake.calls.length = 0;
    apiScript = [
        () => { expireSession(); return { body: '<body class="outer"><div id="outer-signup"></div></body>' }; },
        { body: '<div id="pCC">groups</div><div id="outer-signup"></div>' },
    ];
    const { value: res, error } = await captureConsole(() => utils.secureFetch(API));
    assert.equal(error, undefined);
    assert.match(await res.text(), /groups/);
    assert.equal(fake.calls.filter(c => c.url === `${SSO}/login`).length, 1);
});

test('AC-AUTH-003: a session still invalid after re-login fails without further retries', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    apiScript = Array.from({ length: 6 }, () => ({ json: { s: false, e: { message: 'Not logged in' } } }));
    const { error } = await captureConsole(() => utils.secureFetch(API));
    assert.match(error?.message ?? '', /still invalid/);
    assert.equal(apiCalls().length, 2, 'original request plus exactly one post-login retry');
});

// --- AC-AUTH-004 -------------------------------------------------------------------------------------

test('AC-AUTH-004: bootstrap cookies are loaded into the jar and verified before SSO', async () => {
    validSession = 'bootstrap-fixture';
    const file = path.join(tmp, 'cookies.bootstrap.json');
    writeFileSync(file, JSON.stringify([{ name: 'sess', value: 'bootstrap-fixture', domain: 'www.fallensword.com', path: '/' }]));
    assert.equal(await session.loadCookieBootstrap(file), true);
    fake.calls.length = 0;
    assert.equal(await session.isLoggedIn(), true);
    assert.equal(fake.calls.some(c => c.url.startsWith(SSO)), false);
});

test('AC-AUTH-004: a missing or invalid bootstrap file is ignored', async () => {
    assert.equal(await session.loadCookieBootstrap(path.join(tmp, 'absent.json')), false);
    const bad = path.join(tmp, 'bad.json');
    writeFileSync(bad, '{not json');
    assert.equal(await session.loadCookieBootstrap(bad), false);
    writeFileSync(bad, '{"not":"a list"}');
    assert.equal(await session.loadCookieBootstrap(bad), false);
});

// --- AC-AUTH-006 -------------------------------------------------------------------------------------

/** An in-memory session store; null when nothing is saved. */
function memoryStore(saved = null) {
    const store = { saved, saves: 0, load: async () => store.saved, save: async value => { store.saved = value; store.saves++; } };
    return store;
}
const ssoCalls = () => fake.calls.filter(c => c.url.startsWith(SSO)).length;
const challenged = req => (new URL(req.url).origin === SSO
    ? { status: 403, headers: { 'cf-mitigated': 'challenge' }, body: 'Just a moment' } : route(req));

test('AC-AUTH-006: a restart resumes the saved session without contacting HuntedCow', async t => {
    t.after(() => session.setSessionStore(null));
    const store = memoryStore();
    session.setSessionStore(store);
    expireSession();
    await session.resetSession();
    await captureConsole(() => session.login(EMAIL, PASSWORD));
    assert.equal(store.saved.email, EMAIL);
    assert.deepEqual(store.saved.cookies.map(c => [c.name, c.value]), [['sess', validSession]]);
    await captureConsole(() => session.ensureLogin(EMAIL, PASSWORD));
    assert.equal(store.saves, 1, 'unchanged cookies are not written again');

    await session.resetSession(); // a new process starts with an empty jar
    fake.calls.length = 0;
    const { value } = await captureConsole(() => session.login(EMAIL, PASSWORD));
    assert.equal(value, true);
    assert.equal(ssoCalls(), 0);
});

test('AC-AUTH-006: an expired, foreign or unreadable saved session falls back to a normal sign-in', async t => {
    t.after(() => session.setSessionStore(null));
    const cookies = [{ name: 'sess', value: 'old', domain: 'www.fallensword.com', path: '/' }];
    for (const [store, sent] of [
        [memoryStore({ email: EMAIL, cookies }), true],
        [memoryStore({ email: 'other@example.test', cookies }), false],
        [{ ...memoryStore(), load: async () => { throw new Error('secret-detail'); }, save: async () => { throw new Error('secret-detail'); } }, false],
    ]) {
        expireSession();
        await session.resetSession();
        fake.calls.length = 0;
        session.setSessionStore(store);
        const { value, lines } = await captureConsole(() => session.login(EMAIL, PASSWORD));
        assert.equal(value, true);
        assert.ok(ssoCalls() > 0);
        assert.equal(fake.calls.some(c => cookieOf(c, 'sess') === 'old'), sent);
        assert.ok(!lines.join().includes('secret-detail'));
    }
});

test('AC-AUTH-007: a failed browser verification pauses sign-in, lengthens each time, and clears on reset', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    expireSession();
    await session.resetSession();
    fake.setHandler(challenged);
    let browsers = 0;
    const attempt = async () => (await captureConsole(() => session.login(EMAIL, PASSWORD, {
        renewClearance: async () => { browsers++; throw new SsoClearanceError('not completed'); },
    }))).error;
    assert.equal((await attempt()).retryAt, Date.now() + 15 * 60_000);
    const before = ssoCalls();
    assert.equal((await attempt()).code, 'SSO_PAUSED');
    assert.equal(browsers, 1);
    assert.equal(ssoCalls(), before, 'HuntedCow is not contacted during the pause');
    t.mock.timers.tick(15 * 60_000);
    assert.equal((await attempt()).retryAt, Date.now() + 30 * 60_000);
    assert.equal(browsers, 2);
    await session.resetSession();
    await attempt();
    assert.equal(browsers, 3, 'an account switch may try at once');
    await session.resetSession();
});

test('AC-AUTH-007: concurrent requests share one re-login', async () => {
    expireSession();
    await session.resetSession();
    await captureConsole(() => Promise.all([1, 2, 3].map(() => session.ensureLogin(EMAIL, PASSWORD))));
    assert.equal(fake.calls.filter(c => c.url === `${SSO}/login`).length, 1);
});

test('AC-AUTH-007: boot waits out a failed verification instead of exiting; other failures still exit', async () => {
    const waits = [];
    const started = [];
    let tries = 0;
    const boot = login => loginBeforeDelivery({ email: EMAIL, password: PASSWORD, login, ensureLogin: async () => {},
        startOutbox: async () => { started.push(tries); }, log: () => {}, wait: async ms => { waits.push(ms); } });
    await boot(async () => {
        if (++tries < 3) throw Object.assign(new SsoClearanceError('challenge'), { retryAt: Date.now() + 60_000 });
        return true;
    });
    assert.deepEqual(started, [3]);
    assert.equal(waits.length, 2);
    assert.ok(waits.every(ms => ms > 50_000 && ms <= 60_000));
    await assert.rejects(boot(async () => { throw new Error('Authentication failed'); }), /Authentication failed/);
});

// --- AC-AUTH-005 -------------------------------------------------------------------------------------

test('AC-AUTH-005: game requests carry User-Agent, game Origin, and the last good Referer', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    await captureConsole(() => utils.secureFetch(`${GAME}/index.php?cmd=profile`));
    fake.calls.length = 0;
    await captureConsole(() => utils.secureFetch(API));
    const req = apiCalls()[0];
    assert.equal(req.headers.get('user-agent'), 'gogon-test-ua');
    assert.equal(req.headers.get('origin'), 'https://www.fallensword.com');
    assert.equal(req.headers.get('referer'), `${GAME}/index.php?cmd=profile`);
    assert.match(req.headers.get('cookie') || '', /sess=/);
});

test('AC-AUTH-005: external hosts get no game cookies, Origin, Referer, or login check', async () => {
    await session.login(EMAIL, PASSWORD).catch(() => {});
    fake.calls.length = 0;
    await captureConsole(() => utils.secureFetch('https://discord.com/api/fixture'));
    await captureConsole(() => utils.secureFetchExternal('https://discord.com/api/fixture'));
    assert.equal(fake.calls.length, 2, 'no proactive /index.php login check for external hosts');
    for (const req of fake.calls) {
        assert.equal(new URL(req.url).host, 'discord.com');
        assert.equal(req.headers.get('cookie'), null);
        assert.equal(req.headers.get('origin'), null);
        assert.equal(req.headers.get('referer'), null);
    }
});
