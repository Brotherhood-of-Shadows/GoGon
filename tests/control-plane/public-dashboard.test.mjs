// tests/control-plane/public-dashboard.test.mjs - specs/tasks/2026-12-public-dashboard.md
// The dashboard behind the public gateway, and container logs read from a fake Docker socket.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { freshClient, closeClients } from '../helpers/db-client.mjs';
import { createControlStore } from '../../_gg_data/handler/controlStore.js';
import { createKeyring, hashPassword, totpCode } from '../../control-plane/crypto.mjs';
import { createControlPlane, loadControlPlaneConfig } from '../../control-plane/server.mjs';
import { createLogReader, lineSplitter } from '../../control-plane/logReader.mjs';

const PASSWORD = 'dashboard-password-fixture';
const PUBLIC = '203.0.113.7:8443';
const TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238's test key
const code = () => totpCode(TOTP, Math.floor(clock / 30_000));
const HOOK = 'https://discord.com/api/webhooks/123456789012345678/log-fixture-secret-token-000';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gogon-logs-'));
let cp, port, store, docker, reader, clock = Date.now();

const frame = (stream, text) => { const body = Buffer.from(text); const head = Buffer.alloc(8); head[0] = stream; head.writeUInt32BE(body.length, 4); return Buffer.concat([head, body]); };
const container = (id, project, service) => ({ Id: id, State: 'running', Status: 'Up 2 hours', Labels: { 'com.docker.compose.project': project, 'com.docker.compose.service': service } });

before(async () => {
    docker = http.createServer((req, res) => {
        if (req.url.startsWith('/containers/json')) return res.end(JSON.stringify([container('aaa', 'gogon', 'gogon'), container('bbb', 'gateway', 'caddy'), container('ccc', 'imob', 'web')]));
        assert.match(req.url, /^\/containers\/aaa\/logs\?follow=1/);
        res.write(frame(1, '2026-12-28T10:00:00.1Z first\n2026-12-28T10:00:01Z posting to '));
        res.write(frame(1, `${HOOK}\n`));
        return undefined; // the container keeps running
    });
    await new Promise(resolve => { docker.listen(path.join(dir, 'docker.sock'), resolve); });
    reader = createLogReader(path.join(dir, 'docker.sock'));
    await new Promise(resolve => { reader.listen(0, '127.0.0.1', resolve); });

    store = createControlStore(await freshClient(), createKeyring(crypto.randomBytes(32).toString('base64')));
    cp = createControlPlane({
        config: { username: 'owner', passwordHash: hashPassword(PASSWORD), sessionSecret: 'x'.repeat(48), host: '127.0.0.1', port: 0, cookieSecure: false, publicUrl: `https://${PUBLIC}/`, totpSecret: TOTP },
        store, engine: { isPaused: () => false, listModuleIds: () => [], getTasksStatus: () => [], engineEvents: new EventEmitter() },
        switcher: { events: new EventEmitter(), status: () => ({ state: 'idle', activeLabel: null }) }, logsUrl: `http://127.0.0.1:${reader.address().port}`, now: () => clock,
    });
    ({ port } = await cp.listen(0, '127.0.0.1'));
    cp.allowHost(`127.0.0.1:${port}`);
});
after(async () => {
    await cp.close();
    for (const server of [reader, docker]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(dir, { recursive: true });
    await closeClients();
});

/** fetch() cannot choose the Host header, so requests go through node:http. */
function open(method, url, { host = PUBLIC, ip = '198.51.100.1', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { Host: host, Origin: `https://${host}`, 'X-Forwarded-For': ip, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, resolve);
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
    });
}
async function call(...args) {
    const res = await open(...args);
    return { status: res.statusCode, headers: res.headers, text: Buffer.concat(await res.toArray()).toString('utf8') };
}
const login = (password, { code: typed = code(), ...options } = {}) => call('POST', '/api/login', { ...options, body: { username: 'owner', password, code: typed } });
const cookieOf = answer => answer.headers['set-cookie'][0].split(';')[0];

test('the public address serves the login page, and nothing else without a session', async () => {
    assert.equal((await call('GET', '/login')).status, 200);
    assert.equal((await call('GET', '/favicon.ico')).headers['content-type'], 'image/x-icon');
    assert.equal((await call('GET', '/login', { host: '203.0.113.7' })).status, 421, 'only the exact address');
    for (const url of ['/api/state', '/api/logs', '/api/logs/gogon/gogon', '/assets/app.js']) assert.equal((await call('GET', url)).status, 401, url);
});

test('a public session has a Secure cookie, and other origins are refused', async () => {
    const refused = await login(PASSWORD, { headers: { Origin: 'https://203.0.113.7' } });
    assert.equal(refused.status, 403, 'the sites on port 443 are another origin');
    const answer = await login(PASSWORD);
    assert.equal(answer.status, 200, answer.text);
    assert.match(answer.headers['set-cookie'][0], /HttpOnly; SameSite=Strict; .*; Secure$/);
});

test('the public address needs the authenticator code, once each', async () => {
    assert.deepEqual([1, 37037036].map(step => totpCode(TOTP, step)), ['287082', '081804'], 'RFC 6238 vectors');
    clock += 3600_000;
    const used = code();
    for (const typed of ['', '000000', totpCode(TOTP, Math.floor(clock / 30_000) - 2)]) assert.equal((await login(PASSWORD, { code: typed })).status, 401, typed);
    assert.equal((await login(PASSWORD, { code: `${used.slice(0, 3)} ${used.slice(3)}` })).status, 200, 'typed with a space');
    assert.equal((await login(PASSWORD, { code: used })).status, 401, 'a seen code is useless');
    clock += 30_000;
    assert.equal((await login(PASSWORD)).status, 200);
});

test('failed logins are limited per visitor and in total, and never lock the SSH tunnel', async () => {
    clock += 3600_000;
    for (let i = 0; i < 5; i++) assert.equal((await login('wrong')).status, 401);
    assert.equal((await login(PASSWORD)).status, 429);
    assert.equal((await login(PASSWORD, { ip: '198.51.100.2' })).status, 200, 'another visitor');
    const guesses = await Promise.all(Array.from({ length: 40 }, (_, i) => login('wrong', { ip: `198.51.100.${10 + i}` })));
    assert.equal(guesses.filter(({ status }) => status === 401).length, 30, 'also when sent all at once');
    const local = `127.0.0.1:${port}`;
    assert.equal((await login(PASSWORD, { host: local, code: '', headers: { Origin: `http://${local}` } })).status, 200, 'and it asks for no code');
});

test('logs: only our containers, live lines, and stored secrets hidden', async () => {
    clock += 3600_000;
    const Cookie = cookieOf(await login(PASSWORD));
    const list = JSON.parse((await call('GET', '/api/logs', { headers: { Cookie } })).text).containers;
    assert.deepEqual(list.map(c => `${c.project}/${c.service}`), ['gogon/gogon', 'gateway/caddy']);
    assert.equal((await call('GET', '/api/logs/imob/web', { headers: { Cookie } })).status, 404);

    const stream = await open('GET', '/api/logs/gogon/gogon', { headers: { Cookie } });
    assert.equal(stream.headers['content-type'], 'text/event-stream; charset=utf-8');
    let text = '';
    for await (const chunk of stream) { text += chunk; if (text.includes('posting')) break; }
    const lines = [...text.matchAll(/^data: (.*)$/gm)].map(([, json]) => JSON.parse(json));
    assert.deepEqual(lines, [{ at: '2026-12-28T10:00:00.1Z', text: 'first' }, { at: '2026-12-28T10:00:01Z', text: 'posting to https://discord.com/api/webhooks/123456789012345678/[hidden]' }]);
});

test('log lines survive being cut anywhere, letters of two bytes included', () => {
    const lines = [];
    const push = lineSplitter(line => lines.push(line.text));
    const bytes = Buffer.concat([frame(1, 't olá'), frame(2, 't other\n'), frame(1, ' mundo\n')]);
    for (const byte of bytes) push(Buffer.from([byte]));
    assert.deepEqual(lines, ['other', 'olá mundo']);
});

test('GG_CONTROL_PUBLIC_URL must be an https address without a path', () => {
    const errors = (url, totp = '') => { try { loadControlPlaneConfig({ GG_CONTROL_PUBLIC_URL: url, GG_ADMIN_TOTP_SECRET: totp }); return []; } catch (e) { return e.errors.filter(x => x.includes('PUBLIC_URL')); } };
    assert.deepEqual(errors(''), []);
    assert.match(errors('https://203.0.113.7:8443/').join(), /^GG_CONTROL_PUBLIC_URL also needs GG_ADMIN_TOTP_SECRET/);
    assert.deepEqual(errors('https://203.0.113.7:8443/', TOTP), []);
    for (const bad of ['http://localhost/', 'https://203.0.113.7/gogon/', '203.0.113.7:8443']) assert.equal(errors(bad, TOTP).length, 1, bad);
});

test('only the log reader gets the Docker socket, and it publishes no port', () => {
    const text = fs.readFileSync(new URL('../../compose.public.yaml', import.meta.url), 'utf8').replace(/#.*$/gm, '');
    const services = Object.fromEntries([...text.split(/^networks:/m)[0].matchAll(/^ {2}([\w-]+):\n((?: {4}.*\n|\s*\n)+)/gm)].map(([, name, body]) => [name, body]));
    assert.match(services.logs, /docker\.sock/);
    assert.match(services.logs, /networks:\n\s+- logs\n/);
    assert.equal(text.match(/^\s+- .*docker\.sock/gm).length, 1, 'one mount');
    assert.doesNotMatch(text, /^\s+ports:/m);
    assert.match(text, /^networks:\n {2}logs:\n {4}internal: true/m);
});
