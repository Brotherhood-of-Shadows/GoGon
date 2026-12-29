// control-plane/server.mjs - CTRL-TASK-005 / AC-CTRL-001, AC-CTRL-002, AC-CTRL-003, AC-CTRL-006
// Authenticated owner dashboard and JSON API. node:http only; no CORS is ever sent.
//   - Login: scrypt-verified GG_ADMIN_PASSWORD_HASH, bounded per-IP and global failure limits.
//   - Session: random ID in an HMAC-signed, HttpOnly, SameSite=Strict cookie; idle and absolute expiry.
//   - Every state-changing request: session + X-CSRF-Token + same-origin Origin + JSON body <= 16 KiB.
//   - Host header allow-list (DNS rebinding), CSP and other security headers on every response.
//   - Reached on loopback (SSH tunnel) and, when GG_CONTROL_PUBLIC_URL is set, through the public gateway.
//   - Settings are allow-listed by config/registry.mjs; secrets are write-only (set/unset only).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLimiter } from './limiter.mjs';
import { hmac, matchTotp, randomToken, safeEqual, verifyPassword } from './crypto.mjs';
import { VALIDATORS, CONFIG_BY_KEY, CONFIG_DEFINITIONS, SECTIONS, MODULE_INTERVAL_BOUNDS, validateSetting } from '../config/registry.mjs';
import { describeSettings, applyOverride, getSetting } from '../config/runtime.mjs';
import { CatalogError } from '../_gg_data/handler/catalogStore.js';
import { MAX_RELAY_BODY } from '../catalog/guideRelay.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const STATIC_FILES = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8', auth: true },
    '/login': { file: 'login.html', type: 'text/html; charset=utf-8', auth: false },
    '/favicon.ico': { file: '../../arena/public/favicon.ico', type: 'image/x-icon', auth: false }, // the site's
    '/assets/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8', auth: true },
    '/assets/login.js': { file: 'login.js', type: 'text/javascript; charset=utf-8', auth: false },
    '/assets/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8', auth: false },
};

export const SECURITY_HEADERS = Object.freeze({
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cache-Control': 'no-store',
});

const COOKIE = 'gg_session';
const LOGS_URL = 'http://logs:8080'; // control-plane/logReader.mjs, compose.public.yaml
const MAX_LOG_STREAMS = 6;
const MAX_BODY = 16 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex
const PRINTABLE = /^[^\u0000-\u001f\u007f]*$/;

/**
 * Reads and validates the bootstrap values from the environment (AC-CTRL-005: fail closed).
 * Error messages name variables only, never their values.
 */
export function loadControlPlaneConfig(env = process.env) {
    const errors = [];
    const setting = key => getSetting(key, env).trim();
    const need = (key, validator) => {
        const v = setting(key);
        if (!v) { errors.push(`${key} is not set`); return ''; }
        if (VALIDATORS[validator](v)) errors.push(`${key} is invalid: ${VALIDATORS[validator](v)}`);
        return v;
    };
    const cfg = {
        username: need('GG_ADMIN_USERNAME', 'username'),
        passwordHash: need('GG_ADMIN_PASSWORD_HASH', 'scrypt-hash'),
        sessionSecret: need('GG_CONTROL_SESSION_SECRET', 'min-32-chars'),
        encryptionKey: need('GG_CONTROL_ENCRYPTION_KEY', 'base64-32-bytes'),
        previousEncryptionKey: setting('GG_CONTROL_ENCRYPTION_KEY_PREVIOUS') || null,
        host: setting('GG_CONTROL_HOST'),
        port: Number(setting('GG_CONTROL_PORT')),
        cookieSecure: setting('GG_CONTROL_COOKIE_SECURE') === '1',
        publicUrl: setting('GG_CONTROL_PUBLIC_URL'),
        totpSecret: setting('GG_ADMIN_TOTP_SECRET'),
    };
    if (cfg.totpSecret && VALIDATORS['totp-secret'](cfg.totpSecret)) errors.push('GG_ADMIN_TOTP_SECRET is invalid');
    if (cfg.publicUrl && !cfg.totpSecret) errors.push('GG_CONTROL_PUBLIC_URL also needs GG_ADMIN_TOTP_SECRET (scripts/control-plane/totp-secret.mjs)');
    if (cfg.publicUrl && (VALIDATORS['site-url'](cfg.publicUrl) || new URL(cfg.publicUrl).protocol !== 'https:' || new URL(cfg.publicUrl).pathname !== '/')) errors.push('GG_CONTROL_PUBLIC_URL is invalid: must be https://<address>:<port>/');
    if (cfg.previousEncryptionKey && VALIDATORS['base64-32-bytes'](cfg.previousEncryptionKey)) errors.push('GG_CONTROL_ENCRYPTION_KEY_PREVIOUS is invalid');
    if (VALIDATORS['bind-host'](cfg.host)) errors.push('GG_CONTROL_HOST is invalid');
    if (VALIDATORS.port(String(cfg.port))) errors.push('GG_CONTROL_PORT is invalid');
    if (errors.length) throw Object.assign(new Error(`Control plane bootstrap is incomplete: ${errors.join('; ')}.`), { errors });
    return cfg;
}

class HttpError extends Error {
    constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof loadControlPlaneConfig>} opts.config
 * @param {object} opts.store - controlStore
 * @param {object} opts.engine - { getTasksStatus, setModuleEnabled, setModuleInterval, isPaused, engineEvents, listModuleIds }
 * @param {object} opts.switcher - account switcher
 * @param {(subsystem: string) => Promise<void>} [opts.rebind] - restarts a named subsystem
 * @param {() => object|Promise<object>} [opts.healthReport] - { status, ... } for /api/health
 * @param {() => object|Promise<object>} [opts.metrics] - telemetry for /api/metrics
 * @param {() => object} [opts.validation] - configValidator summary
 * @param {object} [opts.catalog] - CAT-TASK-005: { service (catalog/catalogService.js), runNow(), relay (catalog/guideRelay.js) }
 */
export function createControlPlane({ config, store, engine, switcher, rebind = async () => {}, healthReport = () => ({ status: 'ok' }), metrics = () => ({}), validation = () => null, catalog = null, notifications = null, logsUrl = LOGS_URL, now = Date.now, sessionIdleMs = 30 * 60_000, sessionMaxMs = 8 * 3600_000 }) {
    const sessions = new Map();     // id -> { csrf, createdAt, lastSeen }
    const loginFailures = createLimiter({ max: 5, windowMs: 15 * 60_000, now });
    const globalLoginFailures = createLimiter({ max: 30, windowMs: 15 * 60_000, now });
    const apiLimiter = createLimiter({ max: 600, windowMs: 60_000, now });
    const allowedHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`, `[::1]:${config.port}`]);
    const scheme = config.cookieSecure ? 'https' : 'http';
    const publicUrl = config.publicUrl ? new URL(config.publicUrl) : null;
    if (publicUrl) allowedHosts.add(publicUrl.host);
    const isPublic = req => publicUrl !== null && String(req.headers.host).toLowerCase() === publicUrl.host;
    const originOf = req => (isPublic(req) ? publicUrl.origin : `${scheme}://${req.headers.host}`);
    // Strangers can cause denials on the public address; they must not fill the audit log.
    const deniedAudits = createLimiter({ max: 200, windowMs: 3600_000, now });
    let logStreams = 0;
    let lastTotpStep = 0;
    const sseClients = new Set();
    let broadcastTimer = null;
    const staticCache = new Map();

    // --- helpers -------------------------------------------------------------------------------
    function send(res, status, body, headers = {}) {
        if (res.headersSent) return;
        const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
        res.writeHead(status, { ...SECURITY_HEADERS, ...(isJson ? { 'Content-Type': 'application/json; charset=utf-8' } : {}), ...headers });
        res.end(isJson ? JSON.stringify(body) : body);
    }

    function clientKey(req) {
        // The public gateway replaces this header, so its last address is the one the gateway saw.
        const forwarded = isPublic(req) ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
        return forwarded || req.socket.remoteAddress || 'unknown';
    }

    function signCookie(id) {
        return `${id}.${hmac(config.sessionSecret, id)}`;
    }

    function readSession(req) {
        const raw = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`));
        if (!raw) return null;
        const [id, sig] = raw.slice(COOKIE.length + 1).split('.');
        if (!id || !sig || !safeEqual(sig, hmac(config.sessionSecret, id))) return null;
        const s = sessions.get(id);
        if (!s) return null;
        const t = now();
        if (t - s.lastSeen > sessionIdleMs || t - s.createdAt > sessionMaxMs) { sessions.delete(id); return null; }
        s.lastSeen = t;
        return { id, ...s, ref: s };
    }

    /** For an open stream: the page is still there, so only the absolute limit applies. */
    function streamAllowed(id) {
        const s = sessions.get(id);
        return Boolean(s) && now() - s.createdAt <= sessionMaxMs;
    }

    function sessionCookie(req, value, maxAgeS) {
        return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${config.cookieSecure || isPublic(req) ? '; Secure' : ''}`;
    }

    function deny(req, action, reason) {
        if (deniedAudits.hit('all').limited) return;
        Promise.resolve().then(() => store.audit({ actor: 'anonymous', action, subject: req.url.split('?')[0].slice(0, 100), outcome: 'denied', detail: { reason, client: clientKey(req) } })).catch(() => { /* audit must not break denial */ });
    }

    function assertSameOrigin(req) {
        const origin = req.headers.origin;
        if (!origin || origin !== originOf(req)) {
            deny(req, 'request.origin', origin ? 'cross-origin' : 'missing origin');
            throw new HttpError(403, 'Cross-origin request denied.');
        }
    }

    async function readJson(req) {
        const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (type !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json.');
        const declared = Number(req.headers['content-length'] || 0);
        if (declared > MAX_BODY) throw new HttpError(413, 'Request body too large.');
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY) throw new HttpError(413, 'Request body too large.');
            chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw new HttpError(400, 'Malformed JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.');
        return body;
    }

    function allowOnly(body, allowed) {
        const extra = Object.keys(body).filter(k => !allowed.includes(k));
        if (extra.length) throw new HttpError(400, 'Unexpected fields.', { fields: Object.fromEntries(extra.slice(0, 5).map(k => [k.slice(0, 40), 'Not allowed.'])) });
    }

    function text(body, field, { min = 1, max = 256 } = {}) {
        const v = body[field];
        if (typeof v !== 'string' || v.length < min || v.length > max || !PRINTABLE.test(v)) {
            throw new HttpError(400, 'Invalid input.', { fields: { [field]: `Must be ${min}-${max} printable characters.` } });
        }
        return v;
    }

    function profileInput(body) {
        allowOnly(body, ['label', 'email', 'password']);
        const email = text(body, 'email', { max: 254 });
        if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'Invalid input.', { fields: { email: 'Must be an email address.' } });
        return { email, password: text(body, 'password', { max: 256 }) };
    }

    // --- catalog (CAT-TASK-005 / AC-CAT-007..AC-CAT-010) -----------------------------------------
    const CATALOG_PLAN_DENIALS = new Set(['plan_used', 'plan_expired', 'plan_stale', 'plan_confirmation']);

    /** Maps a catalog error to an HTTP error; anything else is a 500 with no detail. */
    function catalogHttp(e) {
        if (!(e instanceof CatalogError)) throw e;
        if (e.code === 'invalid') return new HttpError(400, 'Invalid input.', { fields: { [String(e.field ?? 'input').slice(0, 40)]: e.message } });
        if (e.code === 'not_found') return new HttpError(404, e.message);
        if (e.code === 'conflict' || CATALOG_PLAN_DENIALS.has(e.code)) return new HttpError(409, e.message, { code: e.code });
        return new HttpError(500, 'Catalog operation failed.');
    }

    function queryOnly(url, allowed) {
        const extra = [...url.searchParams.keys()].filter(k => !allowed.includes(k));
        if (extra.length) throw new HttpError(400, 'Unexpected query parameters.', { fields: Object.fromEntries(extra.slice(0, 5).map(k => [k.slice(0, 40), 'Not allowed.'])) });
        for (const k of allowed) if (url.searchParams.getAll(k).length > 1) throw new HttpError(400, 'Invalid input.', { fields: { [k]: 'Give it once.' } });
    }

    function intParam(url, name, fallback) {
        const v = url.searchParams.get(name);
        if (v === null) return fallback;
        if (!/^\d{1,6}$/.test(v)) throw new HttpError(400, 'Invalid input.', { fields: { [name]: 'Must be a whole number.' } });
        return Number(v);
    }

    function textParam(url, name) {
        const v = url.searchParams.get(name);
        if (v === null) return null;
        if (!v.length || v.length > 64 || !PRINTABLE.test(v)) throw new HttpError(400, 'Invalid input.', { fields: { [name]: 'Must be 1-64 printable characters.' } });
        return v;
    }

    async function catalogGet(res, url, p) {
        const svc = catalog.service;
        let match;
        try {
            if (p === '/api/catalog/manual-fields') { queryOnly(url, []); return send(res, 200, { kinds: svc.manualFields() }); }
            if (p === '/api/catalog/summary') { queryOnly(url, []); return send(res, 200, await svc.summary()); }
            if (p === '/api/catalog/item-discovery') { queryOnly(url, []); return send(res, 200, await svc.itemDiscoveryStatus()); }
            if ((match = p.match(/^\/api\/catalog\/entities\/([a-z_]{1,16})\/([^/]{1,600})\/edit$/))) {
                queryOnly(url, []);
                return send(res, 200, await svc.getEditingRecord(match[1], decodeURIComponent(match[2])));
            }
            if (p === '/api/catalog/entities') {
                queryOnly(url, ['kind', 'q', 'completeness', 'page', 'pageSize']);
                return send(res, 200, await svc.listEntities({
                    kind: url.searchParams.get('kind'), q: textParam(url, 'q'), completeness: textParam(url, 'completeness'),
                    page: intParam(url, 'page', 1), pageSize: intParam(url, 'pageSize', 25),
                }));
            }
            if ((match = p.match(/^\/api\/catalog\/entities\/([a-z_]{1,16})\/([^/]{1,600})$/))) {
                queryOnly(url, []);
                let key;
                try { key = decodeURIComponent(match[2]); } catch { throw new HttpError(400, 'Invalid input.', { fields: { key: 'Malformed key.' } }); }
                return send(res, 200, await svc.getEntity(match[1], key));
            }
            if (p === '/api/catalog/seed-sources') { queryOnly(url, []); return send(res, 200, { sources: svc.seedSources() }); }
            if (p === '/api/catalog/runs') { queryOnly(url, ['page', 'pageSize']); return send(res, 200, await svc.listRuns({ page: intParam(url, 'page', 1), pageSize: intParam(url, 'pageSize', 25) })); }
            if ((match = p.match(/^\/api\/catalog\/runs\/([0-9a-f-]{36})$/)) && UUID.test(match[1])) { queryOnly(url, []); return send(res, 200, await svc.getRun(match[1])); }
        } catch (e) {
            throw e instanceof HttpError ? e : catalogHttp(e);
        }
        throw new HttpError(404, 'Not found.');
    }

    async function catalogPost(req, res, p, actor) {
        const svc = catalog.service;
        let match;
        const audit = (action, subject, outcome = 'success', detail = null) => store.audit({ actor, action, subject: String(subject).slice(0, 100), outcome, detail });
        try {
            if (p === '/api/catalog/item-discovery' || p === '/api/catalog/item-discovery/run') {
                const body = await readJson(req);
                allowOnly(body, p.endsWith('/run') ? [] : ['enabled', 'startAfterId']);
                try {
                    if (p.endsWith('/run')) await svc.requestItemDiscovery();
                    else await svc.configureItemDiscovery(body);
                    await audit(p.endsWith('/run') ? 'catalog.items.scan' : 'catalog.items.configure', 'items');
                    broadcastSoon();
                    return send(res, 200, { ok: true, ...(p.endsWith('/run') ? {} : { state: await svc.itemDiscoveryStatus() }) });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.items.configure', 'items', 'denied', { reason: e.code });
                    throw e;
                }
            }
            if ((match = p.match(/^\/api\/catalog\/entities\/([a-z_]{1,16})\/([^/]{1,600})\/edit$/))) {
                const body = await readJson(req);
                allowOnly(body, ['record', 'version', 'fieldStates']);
                try {
                    const result = await svc.editEntity(match[1], decodeURIComponent(match[2]), body);
                    await audit('catalog.entity.edit', match[1], 'success', { runId: result.runId });
                    broadcastSoon();
                    return send(res, 200, { ok: true, ...result });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.entity.edit', match[1], 'denied', { reason: e.code });
                    throw e;
                }
            }
            if (p === '/api/catalog/manual-entries') {
                const body = await readJson(req);
                allowOnly(body, ['kind', 'record', 'fieldStates']);
                try {
                    const result = await svc.addManualEntry(body);
                    await audit('catalog.manual.create', body.kind, 'success', { runId: result.runId });
                    return send(res, 201, { ok: true, ...result });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.manual.create', typeof body.kind === 'string' ? body.kind : 'invalid', 'denied', { reason: e.code });
                    throw e;
                }
            }
            if (p === '/api/catalog/jobs') {
                const body = await readJson(req);
                allowOnly(body, ['kind', 'requestBudget', 'nextItemId']);
                if (typeof body.kind !== 'string' || !['observe_realm', 'item_frontier', 'guide_discovery'].includes(body.kind)) {
                    await audit('catalog.job.create', typeof body.kind === 'string' ? body.kind.slice(0, 32) : 'invalid', 'denied', { reason: 'operation not allowed' });
                    throw new HttpError(400, 'Invalid input.', { fields: { kind: 'Not an allowed catalog operation.' } });
                }
                try {
                    const job = await svc.createJob({ kind: body.kind, requestBudget: body.requestBudget, nextItemId: body.nextItemId });
                    await audit('catalog.job.create', body.kind, 'success', { jobId: job.id, requestBudget: job.requestBudget });
                    broadcastSoon();
                    return send(res, 201, { ok: true, job });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.job.create', body.kind, 'denied', { reason: e.code });
                    throw e;
                }
            }
            if ((match = p.match(/^\/api\/catalog\/jobs\/([0-9a-f-]{36})\/(pause|resume|cancel)$/)) && UUID.test(match[1])) {
                try {
                    const job = await svc.jobAction(match[1], match[2]);
                    await audit(`catalog.job.${match[2]}`, match[1]);
                    broadcastSoon();
                    return send(res, 200, { ok: true, job });
                } catch (e) {
                    if (e instanceof CatalogError) await audit(`catalog.job.${match[2]}`, match[1], 'denied', { reason: e.code });
                    throw e;
                }
            }
            if (p === '/api/catalog/guide-scan') {
                if (engine.isPaused()) throw new HttpError(409, 'The engine is paused (account switch); try again when it resumes.');
                const body = await readJson(req);
                allowOnly(body, []);
                await svc.requestGuideScan();
                await audit('catalog.guide.scan', 'guide');
                broadcastSoon();
                return send(res, 202, { ok: true });
            }
            if (p === '/api/catalog/sync-now') {
                if (engine.isPaused()) throw new HttpError(409, 'The engine is paused (account switch); try again when it resumes.');
                const result = await catalog.runNow();
                if (result?.skipped === 'busy') {
                    await audit('catalog.sync-now', 'catalog', 'denied', { reason: 'busy' });
                    throw new HttpError(409, 'A catalog run is already in progress.');
                }
                await audit('catalog.sync-now', 'catalog', 'success', { jobs: result?.ran?.length ?? 0 });
                broadcastSoon();
                return send(res, 200, { ok: true, ran: result?.ran ?? [] });
            }
            if ((match = p.match(/^\/api\/catalog\/runs\/([0-9a-f-]{36})\/rollback-plan$/)) && UUID.test(match[1])) {
                try {
                    const plan = await svc.planRollback(match[1]);
                    await audit('catalog.plan.create', match[1], 'success', { planId: plan.id, entities: plan.expectedCounts.entities });
                    return send(res, 201, { ok: true, plan });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.plan.create', match[1], 'denied', { reason: e.code });
                    throw e;
                }
            }
            if (p === '/api/catalog/relay-tokens') {
                const body = await readJson(req);
                allowOnly(body, ['label', 'ttlDays']);
                try {
                    const issued = await svc.issueRelayToken({ label: body.label, ttlDays: body.ttlDays });
                    await audit('catalog.relay-token.issue', issued.id, 'success', { label: issued.label, days: body.ttlDays });
                    broadcastSoon();
                    // The token is returned this once and never again; only its hash is stored.
                    return send(res, 201, { ok: true, ...issued });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.relay-token.issue', 'relay', 'denied', { reason: e.code });
                    throw e;
                }
            }
            if ((match = p.match(/^\/api\/catalog\/relay-tokens\/([0-9a-f-]{36})\/revoke$/)) && UUID.test(match[1])) {
                await svc.revokeRelayToken(match[1]);
                await audit('catalog.relay-token.revoke', match[1]);
                broadcastSoon();
                return send(res, 200, { ok: true });
            }
            if (p === '/api/catalog/seeds') {
                const body = await readJson(req);
                allowOnly(body, ['sourceKey']);
                const sourceKey = text(body, 'sourceKey', { max: 64 });
                try {
                    const staged = await svc.stageSeed(sourceKey);
                    await audit('catalog.seed.stage', sourceKey, 'success', { batchId: staged.batchId, parts: staged.parts, observations: staged.observations });
                    broadcastSoon();
                    return send(res, 201, { ok: true, staged });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.seed.stage', sourceKey, 'denied', { reason: e.code });
                    throw e;
                }
            }
            if ((match = p.match(/^\/api\/catalog\/runs\/([0-9a-f-]{36})\/(promote-plan|discard)$/)) && UUID.test(match[1])) {
                const action = match[2] === 'discard' ? 'catalog.seed.discard' : 'catalog.plan.create';
                try {
                    if (match[2] === 'discard') {
                        await svc.discardStagedRun(match[1]);
                        await audit(action, match[1]);
                        broadcastSoon();
                        return send(res, 200, { ok: true });
                    }
                    const plan = await svc.planPromotion(match[1]);
                    await audit(action, match[1], 'success', { planId: plan.id, action: 'promote', observations: plan.expectedCounts.observations });
                    return send(res, 201, { ok: true, plan });
                } catch (e) {
                    if (e instanceof CatalogError) await audit(action, match[1], 'denied', { reason: e.code });
                    throw e;
                }
            }
            if ((match = p.match(/^\/api\/catalog\/plans\/([0-9a-f-]{36})\/execute$/)) && UUID.test(match[1])) {
                const body = await readJson(req);
                allowOnly(body, ['confirmation']);
                const confirmation = text(body, 'confirmation', { max: 128 });
                try {
                    const result = await svc.executePlan(match[1], confirmation);
                    await audit('catalog.plan.execute', match[1], 'success', { runId: result.runId, action: result.action });
                    broadcastSoon();
                    return send(res, 200, { ok: true, result });
                } catch (e) {
                    if (e instanceof CatalogError) await audit('catalog.plan.execute', match[1], 'denied', { reason: e.code });
                    throw e;
                }
            }
        } catch (e) {
            throw e instanceof HttpError ? e : catalogHttp(e);
        }
        throw new HttpError(404, 'Not found.');
    }

    // --- guide relay (CAT-TASK-010 / AC-CAT-014) -----------------------------------------------
    // The only routes that accept a bearer token instead of the dashboard session. A token is
    // stage-only: it can ask for a lease and return that lease's results, nothing else. No cookie,
    // CSRF value, URL, or HTML is ever read from these requests.
    const relayLimiter = createLimiter({ max: 120, windowMs: 60_000, now });

    async function readRelayJson(req) {
        const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (type !== 'application/json') throw new HttpError(415, 'Content-Type must be application/json.');
        if (Number(req.headers['content-length'] || 0) > MAX_RELAY_BODY) throw new HttpError(413, 'Request body too large.');
        let size = 0;
        const chunks = [];
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_RELAY_BODY) throw new HttpError(413, 'Request body too large.');
            chunks.push(chunk);
        }
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'); } catch { throw new HttpError(400, 'Malformed JSON.'); }
    }

    async function handleRelay(req, res, url) {
        const relay = catalog?.relay;
        if (!relay) throw new HttpError(404, 'Not found.');
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const holder = await relay.authenticate(token);
        if (!holder) {
            deny(req, 'catalog.relay', token ? 'invalid, expired, or revoked token' : 'missing token');
            throw new HttpError(401, 'Relay token required.');
        }
        const rate = relayLimiter.hit(holder.id);
        if (rate.limited) throw new HttpError(429, 'Too many relay requests.', { retryAfterS: rate.retryAfterS });
        const actor = `relay:${holder.id.slice(0, 8)}`;
        let match;
        try {
            if (req.method === 'GET' && url.pathname === '/relay/guide/lease') {
                queryOnly(url, []);
                return send(res, 200, await relay.nextLease(holder.id));
            }
            if (req.method === 'POST' && (match = url.pathname.match(/^\/relay\/guide\/leases\/([0-9a-f-]{36})$/)) && UUID.test(match[1])) {
                const body = await readRelayJson(req);
                try {
                    const summary = await relay.submit(holder.id, match[1], body);
                    await store.audit({ actor, action: 'catalog.relay.submit', subject: match[1], detail: { requests: summary.requests, observations: summary.observations, pages: summary.pages, details: summary.details, sweepComplete: summary.sweepComplete } });
                    broadcastSoon();
                    return send(res, 200, { ok: true, ...summary });
                } catch (e) {
                    if (e instanceof CatalogError) await store.audit({ actor, action: 'catalog.relay.submit', subject: match[1], outcome: 'denied', detail: { reason: e.code } });
                    throw e;
                }
            }
        } catch (e) {
            throw e instanceof HttpError ? e : catalogHttp(e);
        }
        deny(req, 'catalog.relay', 'route not allowed for a relay token');
        throw new HttpError(404, 'Not found.');
    }

    // --- state ---------------------------------------------------------------------------------
    async function buildState() {
        const account = switcher.status();
        return {
            generatedAt: new Date(now()).toISOString(),
            engine: { paused: engine.isPaused() },
            account: { ...account, source: account.activeLabel ? 'profile' : (account.state === 'failed-closed' ? 'none' : 'env') },
            modules: engine.getTasksStatus().map(m => ({
                id: m.name, enabled: m.enabled, active: m.isActive, running: m.isRunning,
                intervalMs: m.interval, defaultIntervalMs: m.defaultInterval, lastRun: m.lastRun,
                overdue: Boolean(m.overdue), overdueMs: m.overdueMs ?? 0, // app_modules/taskHealth.js grace rule
                health: m.lastRun?.outcome === 'error' ? 'failing' : m.overdue ? 'overdue' : m.isActive ? 'ok' : m.enabled ? 'waiting' : 'disabled',
            })),
            intervalBounds: MODULE_INTERVAL_BOUNDS,
            sections: SECTIONS,
            settings: describeSettings(),
            profiles: await store.listProfiles(),
            validation: validation(),
            health: await healthReport(),
            audit: await store.listAudit(25),
            ...(catalog ? { catalog: await catalog.service.stateSummary().catch(() => null) } : {}),
        };
    }

    function broadcastSoon() {
        if (broadcastTimer || sseClients.size === 0) return;
        broadcastTimer = setTimeout(async () => {
            broadcastTimer = null;
            let payload;
            try { payload = `event: state\ndata: ${JSON.stringify(await buildState())}\n\n`; } catch { return; }
            for (const c of sseClients) {
                if (!streamAllowed(c.sessionId)) { c.res.end(); sseClients.delete(c); continue; }
                c.res.write(payload);
            }
        }, 250);
        broadcastTimer.unref?.();
    }
    const onTask = () => broadcastSoon();
    engine.engineEvents?.on('task', onTask);
    engine.engineEvents?.on('engine', onTask);
    switcher.events?.on('change', onTask);
    const heartbeat = setInterval(() => { for (const c of sseClients) c.res.write(': keep-alive\n\n'); broadcastSoon(); }, 15_000);
    heartbeat.unref?.();

    // --- handlers ------------------------------------------------------------------------------
    async function handleLogin(req, res) {
        assertSameOrigin(req);
        const key = clientKey(req);
        const door = isPublic(req) ? 'public' : 'local'; // guesses from the internet cannot lock the SSH tunnel
        const body = await readJson(req);
        const blocked = loginFailures.peek(key);
        const globalBlocked = globalLoginFailures.peek(door);
        if (blocked.limited || globalBlocked.limited) {
            deny(req, 'login', 'rate-limited');
            throw new HttpError(429, 'Too many failed logins. Try again later.', { retryAfterS: (blocked.limited ? blocked : globalBlocked).retryAfterS });
        }
        allowOnly(body, ['username', 'password', 'code']);
        // Counted before the check, so parallel guesses cannot slip past the limit.
        loginFailures.hit(key);
        globalLoginFailures.hit(door);
        const username = typeof body.username === 'string' ? body.username.slice(0, 64) : '';
        const password = typeof body.password === 'string' ? body.password.slice(0, 256) : '';
        // Always run scrypt so a wrong username costs the same as a wrong password.
        const passwordOk = await verifyPassword(password, config.passwordHash);
        // The public address also needs the authenticator code; the SSH tunnel does not, so a lost phone locks nobody out.
        const step = isPublic(req) ? matchTotp(config.totpSecret, typeof body.code === 'string' ? body.code.replace(/\s/g, '').slice(0, 6) : '', now()) : null;
        const codeOk = !isPublic(req) || (step !== null && step > lastTotpStep); // each code works once
        const ok = passwordOk && safeEqual(username, config.username) && codeOk;
        if (!ok) {
            await store.audit({ actor: 'anonymous', action: 'login', subject: 'dashboard', outcome: 'denied', detail: { client: key } });
            throw new HttpError(401, isPublic(req) ? 'Invalid username, password or code. A code works only once.' : 'Invalid username or password.');
        }
        if (step !== null) lastTotpStep = step;
        loginFailures.reset(key);
        globalLoginFailures.reset(door);
        const id = randomToken(32);
        const csrf = randomToken(32);
        sessions.set(id, { csrf, createdAt: now(), lastSeen: now() });
        await store.audit({ actor: config.username, action: 'login', subject: 'dashboard' });
        send(res, 200, { ok: true, csrf }, { 'Set-Cookie': sessionCookie(req, signCookie(id), Math.floor(sessionMaxMs / 1000)) });
    }

    /** Outbox counts and rows needing attention, with account scopes shown as profile labels. */
    async function describeNotifications() {
        const { activeScope, ...view } = await notifications.describe();
        const labels = new Map((await store.listProfiles()).map(pr => [`profile:${pr.id}`, pr.label]));
        const account = scope => (scope === 'env' ? '.env account' : labels.get(scope) ?? 'deleted profile');
        return {
            ...view,
            activeAccount: activeScope ? account(activeScope) : null,
            rows: view.rows.map(({ accountScope, ...row }) => ({ ...row, account: account(accountScope), held: row.state === 'pending' && accountScope !== activeScope })),
        };
    }

    // --- container logs (specs/tasks/2026-12-public-dashboard.md) --------------------------------
    async function logReader(path, signal) {
        const answer = await fetch(logsUrl + path, { signal }).catch(() => null);
        if (!answer) throw new HttpError(503, 'Logs are not available: the logs container is not running.');
        if (!answer.ok) throw new HttpError(answer.status === 404 ? 404 : 503, answer.status === 404 ? 'Unknown container.' : 'Docker did not answer.');
        return answer;
    }

    /** Hides every stored secret in a log line, in case something printed one. */
    function secretMask() {
        const secrets = CONFIG_DEFINITIONS.filter(d => d.sensitivity === 'secret').map(d => getSetting(d.key)).filter(value => value.length >= 6);
        return line => secrets.reduce((out, secret) => out.replaceAll(secret, '[hidden]'), line).replace(/(\/webhooks\/\d+\/)[\w-]+/g, '$1[hidden]');
    }

    /** Streams one container's log to the page: its last lines, then new ones as they come. */
    async function followLogs(req, res, session, path) {
        if (logStreams >= MAX_LOG_STREAMS) throw new HttpError(429, 'Too many open log pages. Close one first.');
        logStreams++;
        const stop = new AbortController();
        res.on('close', () => stop.abort());
        try {
            const answer = await logReader(path, stop.signal);
            const mask = secretMask();
            res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write('retry: 3000\n\n');
            let rest = '';
            const decoder = new TextDecoder();
            for await (const chunk of answer.body) {
                // A page that stopped reading must not pile up lines here.
                if (!streamAllowed(session.id) || res.writableLength > 4 * 1024 * 1024) break;
                const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
                rest = lines.pop();
                // JSON has no raw line breaks, so each line is one event; an empty one keeps the connection open.
                res.write(lines.map(line => (line ? `data: ${mask(line)}\n\n` : ': keep-alive\n\n')).join(''));
            }
        } catch (e) {
            if (!res.headersSent) throw e;
        } finally {
            logStreams--;
            stop.abort();
            if (res.headersSent) res.end();
        }
    }

    async function handleApi(req, res, url, session) {
        const actor = config.username;
        const m = req.method;
        const p = url.pathname;
        let match;

        if (m === 'GET' && p === '/api/session') return send(res, 200, { authenticated: true, username: config.username, csrf: session.csrf });
        if (m === 'GET' && p === '/api/state') return send(res, 200, await buildState());
        if (m === 'GET' && p === '/api/audit') {
            const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
            return send(res, 200, { events: await store.listAudit(limit) });
        }
        if (m === 'GET' && p === '/api/health') { const h = await healthReport(); return send(res, h.status === 'unhealthy' ? 503 : 200, h); }
        if (m === 'GET' && p === '/api/metrics') {
            try { return send(res, 200, await metrics()); } catch { return send(res, 500, { status: 'error', message: 'Metrics unavailable.' }); }
        }
        if (m === 'GET' && catalog && p.startsWith('/api/catalog/')) return catalogGet(res, url, p);
        if (m === 'GET' && notifications && p === '/api/notifications') return send(res, 200, await describeNotifications());
        if (m === 'GET' && p === '/api/events') {
            const initial = JSON.stringify(await buildState());
            res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
            res.write(`retry: 3000\nevent: state\ndata: ${initial}\n\n`);
            const client = { res, sessionId: session.id };
            sseClients.add(client);
            req.on('close', () => sseClients.delete(client));
            return;
        }

        if (m === 'GET' && p === '/api/logs') {
            const answer = await logReader('/containers', AbortSignal.timeout(5000));
            return send(res, 200, { containers: await answer.json() });
        }
        if (m === 'GET' && (match = p.match(/^\/api\/logs\/([\w-]{1,64})\/([\w-]{1,64})$/))) return followLogs(req, res, session, `/containers/${match[1]}/${match[2]}`);

        // Everything below changes state: CSRF + same-origin required.
        if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new HttpError(405, 'Method not allowed.');
        assertSameOrigin(req);
        const token = req.headers['x-csrf-token'];
        if (typeof token !== 'string' || !safeEqual(token, session.csrf)) {
            deny(req, 'request.csrf', 'missing or invalid CSRF token');
            throw new HttpError(403, 'Missing or invalid CSRF token.');
        }

        if (m === 'POST' && catalog && p.startsWith('/api/catalog/')) return catalogPost(req, res, p, actor);

        // Notification outbox owner actions: retry or discard a failed alert. Audit carries no payload.
        if (m === 'POST' && notifications && (match = p.match(/^\/api\/notifications\/([1-9][0-9]{0,15})\/(retry|discard)$/))) {
            const id = Number(match[1]);
            const ok = match[2] === 'retry' ? await notifications.retry(id) : await notifications.discard(id);
            if (!ok) throw new HttpError(404, 'No failed notification with this ID.');
            await store.audit({ actor, action: `notification.${match[2]}`, subject: String(id) });
            return send(res, 200, { ok: true });
        }

        if (m === 'POST' && p === '/api/logout') {
            sessions.delete(session.id);
            await store.audit({ actor, action: 'logout', subject: 'dashboard' });
            return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
        }

        if ((match = p.match(/^\/api\/config\/([A-Z0-9_]{1,64})$/))) {
            const key = match[1];
            const def = CONFIG_BY_KEY.get(key);
            if (!def) throw new HttpError(404, 'Unknown setting.', { fields: { key: 'Unknown setting.' } });
            if (m === 'PUT') {
                const body = await readJson(req);
                allowOnly(body, ['value']);
                const result = validateSetting(key, body.value);
                if (!result.ok) {
                    await store.audit({ actor, action: 'config.set', subject: key, outcome: 'denied', detail: { reason: 'validation' } });
                    throw new HttpError(400, 'Invalid value.', { fields: { value: result.error } });
                }
                await store.setOverride(key, result.value, actor);
                applyOverride(key, result.value);
            } else if (m === 'DELETE') {
                if (!def.editable) throw new HttpError(400, 'Invalid request.', { fields: { value: 'This setting is .env-only.' } });
                await store.clearOverride(key, actor);
                applyOverride(key, null);
            } else {
                throw new HttpError(405, 'Method not allowed.');
            }
            let applied = def.reloadMode;
            if (def.reloadMode === 'subsystem-rebind') {
                try { await rebind(def.subsystem); applied = `restarted ${def.subsystem}`; }
                catch { applied = `saved; ${def.subsystem} restart failed`; await store.audit({ actor, action: 'subsystem.rebind', subject: def.subsystem, outcome: 'failed' }); }
            }
            broadcastSoon();
            const setting = describeSettings().find(s => s.key === key);
            return send(res, 200, { ok: true, applied, setting });
        }

        if ((match = p.match(/^\/api\/modules\/([A-Za-z]{1,40})$/)) && m === 'PATCH') {
            const id = match[1];
            if (!engine.listModuleIds().includes(id)) throw new HttpError(404, 'Unknown module.');
            const body = await readJson(req);
            allowOnly(body, ['enabled', 'intervalMs']);
            const fields = {};
            if ('enabled' in body && typeof body.enabled !== 'boolean') fields.enabled = 'Must be true or false.';
            if ('intervalMs' in body && (!Number.isInteger(body.intervalMs) || body.intervalMs < MODULE_INTERVAL_BOUNDS.min || body.intervalMs > MODULE_INTERVAL_BOUNDS.max)) {
                fields.intervalMs = `Must be a whole number of milliseconds between ${MODULE_INTERVAL_BOUNDS.min} and ${MODULE_INTERVAL_BOUNDS.max}.`;
            }
            if (!('enabled' in body) && !('intervalMs' in body)) fields.body = 'Provide enabled and/or intervalMs.';
            if (Object.keys(fields).length) throw new HttpError(400, 'Invalid input.', { fields });
            const current = engine.getTasksStatus().find(t => t.name === id);
            const next = { enabled: body.enabled ?? current.enabled, intervalMs: body.intervalMs ?? current.interval };
            await store.setModulePreference(id, next, actor);
            if ('intervalMs' in body) await engine.setModuleInterval(id, next.intervalMs);
            if ('enabled' in body) await engine.setModuleEnabled(id, next.enabled);
            broadcastSoon();
            return send(res, 200, { ok: true, module: next });
        }

        if (p === '/api/profiles' && m === 'POST') {
            const body = await readJson(req);
            const label = text(body, 'label', { max: 64 });
            const creds = profileInput(body);
            try {
                const id = await store.createProfile({ label, ...creds }, actor);
                broadcastSoon();
                return send(res, 201, { ok: true, id });
            } catch (e) {
                if (e.field) throw new HttpError(400, 'Invalid input.', { fields: { [e.field]: e.message } });
                throw e;
            }
        }
        if ((match = p.match(/^\/api\/profiles\/([0-9a-f-]{36})(\/credentials|\/activate)?$/))) {
            const id = match[1];
            if (!UUID.test(id)) throw new HttpError(404, 'Unknown profile.');
            if (match[2] === '/credentials' && m === 'PUT') {
                const body = await readJson(req);
                if (!(await store.rotateProfileCredentials(id, profileInput(body), actor))) throw new HttpError(404, 'Unknown profile.');
                broadcastSoon();
                return send(res, 200, { ok: true });
            }
            if (match[2] === '/activate' && m === 'POST') {
                try {
                    const result = await switcher.switchTo(id, actor);
                    broadcastSoon();
                    return send(res, 200, { ok: true, ...result });
                } catch (e) {
                    broadcastSoon();
                    throw new HttpError(e.status || 500, e.status ? e.message : 'Account switch failed.');
                }
            }
            if (!match[2] && m === 'DELETE') {
                if (!(await store.deleteProfile(id, actor))) throw new HttpError(409, 'The active profile cannot be deleted (or it does not exist).');
                broadcastSoon();
                return send(res, 200, { ok: true });
            }
        }
        throw new HttpError(404, 'Not found.');
    }

    async function handle(req, res) {
        // DNS-rebinding guard: only loopback host names for the configured port are served.
        if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
            return send(res, 421, { error: 'Unrecognized Host.' });
        }
        const rate = apiLimiter.hit(clientKey(req));
        if (rate.limited) return send(res, 429, { error: 'Too many requests.' }, { 'Retry-After': String(rate.retryAfterS) });

        const url = new URL(req.url, originOf(req));
        if (req.method === 'OPTIONS') return send(res, 405, { error: 'Method not allowed.' });

        try {
            if (url.pathname === '/api/login') {
                if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
                return await handleLogin(req, res);
            }
            // CAT-TASK-010: the guide relay's token-authenticated routes. Never a session route.
            if (url.pathname.startsWith('/relay/')) return await handleRelay(req, res, url);
            const session = readSession(req);
            const asset = STATIC_FILES[url.pathname];
            if (asset && req.method === 'GET') {
                if (asset.auth && !session) {
                    return url.pathname === '/' ? send(res, 303, '', { Location: '/login' }) : send(res, 401, { error: 'Authentication required.' });
                }
                if (url.pathname === '/login' && session) return send(res, 303, '', { Location: '/' });
                if (!staticCache.has(asset.file)) staticCache.set(asset.file, fs.readFileSync(path.join(PUBLIC_DIR, asset.file)));
                return send(res, 200, staticCache.get(asset.file), { 'Content-Type': asset.type });
            }
            if (url.pathname.startsWith('/api/')) {
                if (!session) {
                    if (req.method !== 'GET') deny(req, 'request.auth', 'no session');
                    throw new HttpError(401, 'Authentication required.');
                }
                return await handleApi(req, res, url, session);
            }
            throw new HttpError(404, 'Not found.');
        } catch (e) {
            if (e instanceof HttpError) {
                const headers = e.retryAfterS ? { 'Retry-After': String(e.retryAfterS) } : {};
                return send(res, e.status, { error: e.message, ...(e.fields ? { fields: e.fields } : {}) }, headers);
            }
            console.error('[ControlPlane] Request failed:', e?.message || e);
            return send(res, 500, { error: 'Internal error.' });
        }
    }

    const server = http.createServer((req, res) => { handle(req, res); });
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;

    return {
        server,
        listen(port = config.port, host = config.host) {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, host, () => { server.off('error', reject); resolve(server.address()); });
            });
        },
        close() {
            clearInterval(heartbeat);
            clearTimeout(broadcastTimer);
            engine.engineEvents?.off('task', onTask);
            engine.engineEvents?.off('engine', onTask);
            switcher.events?.off('change', onTask);
            for (const c of sseClients) c.res.end();
            sseClients.clear();
            return new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
        },
        /** For tests: allow the ephemeral port chosen by listen(0). */
        allowHost(hostPort) { allowedHosts.add(hostPort); },
        broadcastSoon,
    };
}
