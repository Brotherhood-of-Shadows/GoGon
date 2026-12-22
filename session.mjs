// session.mjs — SSO robusto + cookie bootstrap + logs opcionais
// Node 20/22 ESM
import { LOG } from './app_modules/core.js';
import { ENV_ALIASES } from './app_modules/constants.js';
import { getSetting, getBooleanSetting } from './config/runtime.mjs';
import { CookieJar } from 'tough-cookie';
import * as fetchCookieNS from 'fetch-cookie';
const fetchCookie = fetchCookieNS.default ?? fetchCookieNS;

import { parseHTML } from 'linkedom';
import { renewSsoClearance, SsoClearanceError } from './ssoClearance.mjs';
import {
  BROWSER_USER_AGENT, BROWSER_LANGUAGE, BROWSER_ACCEPT, BROWSER_PRIVACY, navigationHeaders,
} from './browserIdentity.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

// ---------- Config ----------
/**
 * Reads a GG_ setting, falling back to its legacy SWS_/FS_ names (ENV_ALIASES). AUTH-TASK-001
 * Empty or whitespace-only values are treated as unset.
 */
export function readEnv(name, defaultValue = undefined, env = process.env) {
  for (const key of ENV_ALIASES[name] || [name]) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return defaultValue;
}

// Exported so consumers that only need the defaults (control plane, item discovery, guide) and
// the tests share one identity instead of repeating it.
export const DEFAULT_UA = BROWSER_USER_AGENT;
export const DEFAULT_LANG = BROWSER_LANGUAGE;

const BASE = readEnv('GG_BASE', 'https://www.fallensword.com');
export const GG_BASE = BASE;
export const FS_BASE = BASE;
export const SSO_ENTRY = readEnv('GG_SSO_URL', 'https://huntedcow.com/auth?game=6');

// AC-AUTH-001 / constraints: each SSO step is bounded so a network partition cannot hang boot.
export const LOGIN_STEP_TIMEOUT_MS = 15000;

// Hot registry settings (CTRL-TASK-001): read per request so dashboard changes apply immediately.
const isLoginDebug = () => getBooleanSetting('GG_LOGIN_DEBUG');
const userAgent = () => getSetting('GG_UA') || DEFAULT_UA;
const isOverridden = key => Boolean(getSetting(key) || process.env[key]);

/**
 * The headers one navigation carries, taken from browserIdentity.mjs. GG_UA replaces the whole
 * identity, and a bare product token cannot be completed with the rest of the picture, so an
 * override drops the Sec-GPC signal only a full browser sends.
 * @param {{ site?: string, referer?: string, accept?: string }} target
 */
export function browserHeaders({ site = 'none', referer, accept = BROWSER_ACCEPT } = {}) {
  const headers = navigationHeaders({ site, user: userAgent(), referer, accept });
  if (isOverridden('GG_UA')) delete headers['sec-gpc'];
  else headers['sec-gpc'] = BROWSER_PRIVACY;
  if (isOverridden('GG_LANG')) headers['accept-language'] = getSetting('GG_LANG');
  return headers;
}
const DEBUG_DIR = readEnv('GG_DEBUG_DIR', path.resolve(process.cwd(), 'DEBUG'));

// ---------- Credentials (CTRL-TASK-004) ----------
// The active account's credentials come from a provider: .env by default, or the selected
// encrypted account profile once the control plane switches accounts. A null provider fails
// closed: every login attempt reports missing credentials until a switch succeeds.
const envCredentials = () => ({ email: readEnv('GG_EMAIL'), password: readEnv('GG_PASSWORD') });
let credentialProvider = envCredentials;

export function setCredentialProvider(provider) {
  credentialProvider = provider === undefined ? envCredentials : provider;
}

export function currentCredentials() {
  return credentialProvider ? (credentialProvider() || {}) : {};
}

// ---------- Cookie jar ----------
const jar = new CookieJar();
// After a failed HuntedCow verification, sign-in pauses so tasks and boot retries do not keep
// requesting new challenges.
const SSO_PAUSE_MS = [15, 30, 60, 120, 240].map(minutes => minutes * 60_000);
let ssoFailures = 0;
let ssoRetryAt = 0;
export const nativeFetch = globalThis.fetch;
export const authedFetch = fetchCookie(nativeFetch, jar);

/** Drops every game cookie, so the next request is anonymous (account switch, AC-CTRL-004). */
export async function resetSession() {
  await jar.removeAllCookies();
  ssoFailures = 0;
  ssoRetryAt = 0;
}

// ---------- Saved session (AC-AUTH-006) ----------
let sessionStore = null;
let lastSaved = null;

/** @param {{ load: Function, save: Function }|null} store - Encrypted storage; null keeps the session in memory only. */
export function setSessionStore(store) {
  sessionStore = store;
  lastSaved = null;
}

async function addCookies(cookies) {
  let set = 0;
  for (const c of cookies) {
    if (!c || !c.name) continue;
    const cookieStr = `${c.name}=${c.value}; Domain=${c.domain || 'www.fallensword.com'}; Path=${c.path || '/'}${c.secure ? '; Secure' : ''}`;
    await jar.setCookie(cookieStr, BASE);
    set++;
  }
  return set;
}

// Only game cookies are saved; HuntedCow cookies stay in this process. Storage trouble never fails a login.
async function saveSession(email) {
  if (!sessionStore || !email) return;
  try {
    const cookies = (await jar.getCookies(BASE)).map(c => ({ name: c.key, value: c.value, domain: c.domain, path: c.path, secure: c.secure }));
    const snapshot = JSON.stringify({ email, cookies });
    if (snapshot === lastSaved) return;
    await sessionStore.save({ email, cookies });
    lastSaved = snapshot;
  } catch (e) {
    console.warn(`[GoGon] The game session could not be saved: ${e?.code || e?.name || 'error'}.`);
  }
}

/** Resumes this account's saved session into an empty jar; an expired one is discarded. */
async function resumeSavedSession(email) {
  if (!sessionStore || (await jar.getCookies(BASE)).length) return false;
  let saved;
  try { saved = await sessionStore.load(); } catch {
    console.warn('[GoGon] The saved game session could not be read; signing in instead.');
    return false;
  }
  if (saved?.email !== email || !(await addCookies(saved.cookies))) return false;
  if (await isLoggedIn()) {
    console.log('[GoGon] Resumed the saved game session.');
    return true;
  }
  await jar.removeAllCookies();
  console.log('[GoGon] The saved game session has expired; signing in.');
  return false;
}

// ---------- Utils ----------
function abs(u, base = BASE) {
  try { return new URL(u, base).toString(); } catch { return String(u); }
}

function safeUrl(url) {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`;
}

function hasGamePage(html) {
  return /id\s*=\s*['"]pCC['"]/.test(html);
}

function isCloudflareChallenge(res, html) {
  return res.headers.get('cf-mitigated') === 'challenge'
    || (res.status === 403 && /(?:cf-chl|challenge-platform|Just a moment|Cloudflare)/i.test(html));
}

function nowTag() {
  const d = new Date();
  const t = d.getTime();
  return `${t}`;
}

async function dbgDump(name, html) {
  if (!isLoginDebug()) return;
  try {
    await fs.mkdir(DEBUG_DIR, { recursive: true });
    const file = path.join(DEBUG_DIR, `${nowTag()}-${name}.html`);
    await fs.writeFile(file, html, 'utf8');
    console.warn(`[login-debug] Snapshot salvo em ${file} (len=${html.length})`);
  } catch {}
}

/**
 * Runs one login HTTP step. Network failures, timeouts, and 5xx answers become a connection
 * error that names only the step and URL, never the submitted form. AC-AUTH-001
 */
async function loginStep(url, init, tag) {
  let res;
  try {
    res = await authedFetch(url, { signal: AbortSignal.timeout(LOGIN_STEP_TIMEOUT_MS), ...init });
  } catch (e) {
    const reason = e?.name === 'TimeoutError' ? `timed out after ${LOGIN_STEP_TIMEOUT_MS}ms` : (e?.cause?.code || 'network error');
    throw new Error(`Connection failure during ${tag} (${new URL(url).host}): ${reason}`);
  }
  if (res.status >= 500) {
    throw new Error(`Connection failure during ${tag} (${new URL(url).host}): HTTP ${res.status}`);
  }
  return res;
}

function pickLoginForm(document) {
  // Form com password + (email|user|login)
  const forms = [...document.querySelectorAll('form')];
  for (const f of forms) {
    const hasPwd = !!f.querySelector('input[type="password"], input[name*="pass"]');
    if (!hasPwd) continue;
    const hasUser = !!f.querySelector('input[name*="email"], input[type="email"], input[name*="user"], input[name*="login"]');
    if (hasUser) return f;
  }
  return null;
}

function pickHiddenRelayForm(document) {
  // Form intermediário pós-login (só hidden/submit, method=post)
  const forms = [...document.querySelectorAll('form')];
  for (const f of forms) {
    const method = (f.getAttribute('method') || 'get').toLowerCase();
    if (method !== 'post') continue;
    const inputs = [...f.querySelectorAll('input')];
    if (inputs.length === 0) continue;
    const hasPwd = inputs.some(i => (i.getAttribute('type') || '').toLowerCase() === 'password');
    if (hasPwd) continue;
    const allHiddenOrButton = inputs.every(i => {
      const t = (i.getAttribute('type') || '').toLowerCase();
      return t === 'hidden' || t === 'submit' || t === '';
    });
    if (allHiddenOrButton) return f;
  }
  return null;
}

/**
 * GET one document as a browser navigation. `site` is the Sec-Fetch-Site relative to the document
 * that opened it: 'none' for the first request, 'cross-site' when arriving from HuntedCow, and
 * 'same-origin' for a link inside the game.
 */
async function getHtml(url, { site = 'none', headers: overrides = {}, ...options } = {}, tag = 'step') {
  const headers = {
    ...browserHeaders({ site }),
    ...(overrides ? {} : { 'cache-control': 'no-cache', pragma: 'no-cache' }),
    ...overrides,
  };
  const res = await loginStep(url, { redirect: 'follow', credentials: 'include', ...options, headers }, tag);
  const html = await res.text();
  if (isLoginDebug()) console.warn(`[login-debug] GET ${safeUrl(url)} -> ${res.status}`);
  await dbgDump(tag, html);
  return { res, html };
}

async function postForm(url, body, { site = 'same-origin', headers: overrides = {}, ...options } = {}, tag = 'post') {
  const headers = {
    ...browserHeaders({ site }),
    'content-type': 'application/x-www-form-urlencoded',
    ...(overrides ? {} : { 'cache-control': 'no-cache', pragma: 'no-cache' }),
    ...overrides,
  };
  const res = await loginStep(url, { method: 'POST', body, redirect: 'follow', credentials: 'include', ...options, headers }, tag);
  const html = await res.text();
  if (isLoginDebug()) console.warn(`[login-debug] POST ${safeUrl(url)} -> ${res.status}`);
  await dbgDump(tag, html);
  return { res, html };
}

async function postModernSsoForm(url, form, email, password) {
  const data = new FormData();
  const userInput = form.querySelector('input[name*="email"], input[type="email"], input[name*="user"], input[name*="login"]');
  const passInput = form.querySelector('input[type="password"], input[name*="pass"]');
  data.set(userInput.getAttribute('name') || 'email', email);
  data.set(passInput.getAttribute('name') || 'password', password);
  // Pre-ticked boxes ("Remember me") are sent as a browser would.
  for (const input of form.querySelectorAll('input[type="hidden"], input[type="checkbox"][checked]')) {
    const name = input.getAttribute('name');
    if (name) data.set(name, input.getAttribute('value') || '');
  }
  const headers = browserHeaders({ site: 'cross-site', accept: 'application/json' });
  headers['x-requested-with'] = 'XMLHttpRequest';
  headers['origin'] = new URL(url).origin;
  const res = await loginStep(url, { method: 'POST', body: data, redirect: 'follow', credentials: 'include', headers }, 'sso-post');
  const html = await res.text();
  if (isCloudflareChallenge(res, html)) throw new SsoClearanceError('HuntedCow challenged the login submission after browser verification.');
  await dbgDump('sso-post', html);
  return { res, html };
}

async function applySsoBrowserCookies(credentials) {
  for (const cookie of credentials.cookies) {
    const domain = cookie.domain.replace(/^\./, '');
    await jar.setCookie(`${cookie.name}=${cookie.value}; Domain=${cookie.domain}; Path=${cookie.path}${cookie.secure ? '; Secure' : ''}`,
      `https://${domain}/`);
  }
}

async function getSsoEntry(url, renewClearance) {
  if (Date.now() < ssoRetryAt) {
    throw new SsoClearanceError(`HuntedCow sign-in is paused until ${new Date(ssoRetryAt).toISOString()} after a failed browser verification.`, 'SSO_PAUSED');
  }
  // The game links to the provider, so the entry is a cross-site navigation from the game.
  const options = { site: 'cross-site', headers: { referer: abs('/index.php') } };
  let entry = await getHtml(url, options, 'sso-entry');
  if (!isCloudflareChallenge(entry.res, entry.html)) return entry;
  const credentials = await renewClearance({ entryUrl: url });
  await applySsoBrowserCookies(credentials);
  entry = await getHtml(url, options, 'sso-entry-retry');
  if (isCloudflareChallenge(entry.res, entry.html)) {
    throw new SsoClearanceError('HuntedCow still presents a challenge after browser verification.');
  }
  return entry;
}

function trustedSsoRedirect(raw, base) {
  let url;
  try { url = new URL(raw, base); } catch {
    throw new Error('Authentication failed: HuntedCow returned an invalid redirect.');
  }
  if (url.protocol !== 'https:' || !['huntedcow.com', 'account.huntedcow.com', 'www.fallensword.com'].includes(url.hostname)) {
    throw new Error('Authentication failed: HuntedCow returned an untrusted redirect.');
  }
  return url.toString();
}

// ---------- Cookie bootstrap (opcional) ----------
export async function loadCookieBootstrap(file = path.resolve(process.cwd(), 'cookies.bootstrap.json')) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return false;
    const set = await addCookies(arr);
    if (set > 0 && isLoginDebug()) console.warn(`[login-debug] Bootstrap de ${set} cookies aplicado do arquivo ${file}`);
    return set > 0;
  } catch (e) {
    return false;
  }
}

export async function dumpDomainCookies(domainLike = 'fallensword.com') {
  const all = await jar.getCookies(BASE);
  return all.filter(c => (c.domain || '').includes(domainLike)).map(c => ({
    key: c.key, value: c.value, domain: c.domain, path: c.path, expires: c.expires
  }));
}

// ---------- API ----------
export async function isLoggedIn() {
  const { html } = await getHtml(abs('/index.php'), { site: 'same-origin' }, 'isLoggedIn');
  return hasGamePage(html);
}

/**
 * @param {object} [opts] - useBootstrap: false skips cookies.bootstrap.json (an account switch
 *   must never resume the previous account from that file).
 */
export async function login(email = currentCredentials().email,
                            password = currentCredentials().password,
                            { useBootstrap = true, renewClearance = renewSsoClearance } = {}) {
  if (!email || !password) throw new Error('Credentials missing: define GG_EMAIL and GG_PASSWORD in .env or activate an account profile');
  try {
    const ok = (useBootstrap && await resumeSavedSession(email)) || await signIn(email, password, { useBootstrap, renewClearance });
    ssoFailures = 0;
    ssoRetryAt = 0;
    await saveSession(email);
    return ok;
  } catch (e) {
    if (e instanceof SsoClearanceError) {
      if (e.code !== 'SSO_PAUSED') ssoRetryAt = Date.now() + SSO_PAUSE_MS[Math.min(ssoFailures++, SSO_PAUSE_MS.length - 1)];
      e.retryAt = ssoRetryAt;
    }
    throw e;
  }
}

async function signIn(email, password, { useBootstrap, renewClearance }) {
  // 0) Tenta bootstrap de cookies (se existir)
  if (useBootstrap) await loadCookieBootstrap().catch(() => {});
  if (await isLoggedIn()) {
    console.log('Account logged in');
    return true; // ✅ ADD THIS RETURN
  }

  // 1) Abre a home
  let curUrl = abs('/index.php');
  let got = await getHtml(curUrl, { site: 'same-origin' }, 'home');
  if (hasGamePage(got.html)) return true;

  let doc = parseHTML(got.html).document;

  // 1a) Tenta formulário local
  let form = pickLoginForm(doc);
  if (form) {
    const action = abs(form.getAttribute('action') || curUrl, curUrl);
    const method = (form.getAttribute('method') || 'post').toLowerCase();
    const data = new URLSearchParams();
    const userInput = form.querySelector('input[name*="email"], input[type="email"], input[name*="user"], input[name*="login"]');
    const passInput = form.querySelector('input[type="password"], input[name*="pass"]');
    if (userInput && passInput) {
      data.set(userInput.getAttribute('name') || 'email', email);
      data.set(passInput.getAttribute('name') || 'password', password);
      [...form.querySelectorAll('input[type="hidden"]')].forEach(i => {
        const n = i.getAttribute('name'); if (n) data.set(n, i.getAttribute('value') || '');
      });
      const posted = await postForm(action, data, {}, 'post-local');
      if (hasGamePage(posted.html)) return true;
      doc = parseHTML(posted.html).document;
      const relay = pickHiddenRelayForm(doc);
      if (relay) {
        const relayAct = abs(relay.getAttribute('action') || curUrl, curUrl);
        const relayData = new URLSearchParams();
        [...relay.querySelectorAll('input')].forEach(i => {
          const n = i.getAttribute('name'); if (n) relayData.set(n, i.getAttribute('value') || '');
        });
        const fin = await postForm(relayAct, relayData, {}, 'relay-local');
        if (hasGamePage(fin.html)) return true;
      }
    }
  }

  // 1b) Segue link para o provedor SSO (HuntedCow)
  const ssoUrl = SSO_ENTRY;
  // Referer aponta para a home do jogo, como faria um navegador
  let sso = await getSsoEntry(ssoUrl, renewClearance);
  const providerUrl = sso.res.url || ssoUrl;
  if (new URL(providerUrl).pathname === '/account') {
    // The current account page calls GET /auth before presenting or submitting its sign-in
    // panel. The captured response refreshes hcs_session_key and returns to /account.
    const warm = await getHtml(trustedSsoRedirect('/auth', providerUrl),
      { site: 'cross-site', headers: { referer: providerUrl } }, 'sso-warm-session');
    if (isCloudflareChallenge(warm.res, warm.html)) {
      throw new SsoClearanceError('HuntedCow challenged the account session after browser verification.');
    }
    // The captured flow can resume an existing HuntedCow session after the challenge without
    // submitting credentials again. Its game handoff sets fsId/fsSessionKey via /token.php.
    const launch = trustedSsoRedirect('/redirect/fallen-sword', providerUrl);
    const resumed = await getHtml(launch, { site: 'cross-site', headers: { referer: providerUrl } }, 'sso-resume');
    if (hasGamePage(resumed.html) || await isLoggedIn()) return true;
  }
  let d2 = parseHTML(sso.html).document;

  // form de login no provedor
  let f2 = pickLoginForm(d2);
  if (f2) {
    const action = abs(f2.getAttribute('action') || providerUrl, providerUrl);
    if (!['huntedcow.com', 'account.huntedcow.com'].includes(new URL(action).hostname)
        || new URL(action).protocol !== 'https:') {
      throw new Error('Authentication failed: HuntedCow returned an untrusted login form.');
    }
    const data = new URLSearchParams();
    const userInput = f2.querySelector('input[name*="email"], input[type="email"], input[name*="user"], input[name*="login"]');
    const passInput = f2.querySelector('input[type="password"], input[name*="pass"]');
    if (userInput) data.set(userInput.getAttribute('name') || 'email', email);
    if (passInput) data.set(passInput.getAttribute('name') || 'password', password);
    [...f2.querySelectorAll('input[type="hidden"]')].forEach(i => {
      const n = i.getAttribute('name'); if (n) data.set(n, i.getAttribute('value') || '');
    });

    const modernForm = f2.id === 'm-login-form';
    const posted = modernForm
      ? await postModernSsoForm(action, f2, email, password)
      : await postForm(action, data, { site: 'cross-site', headers: { referer: providerUrl, origin: new URL(action).origin } }, 'sso-post');

    if (modernForm && (/application\/json/i.test(posted.res.headers.get('content-type') || '')
        || posted.html.trimStart().startsWith('{'))) {
      let result;
      try { result = JSON.parse(posted.html); } catch {
        throw new Error('Authentication failed: HuntedCow returned invalid login JSON.');
      }
      if (result?.auth_required === true) throw new Error('Authentication requires HuntedCow two-factor verification.');
      if (result?.success !== true) throw new Error('Authentication failed: HuntedCow did not accept the login.');
      let redirect = null;
      if (typeof result.redirect === 'string') {
        redirect = trustedSsoRedirect(result.redirect, posted.res.url || action);
        const fin = await getHtml(redirect, { site: 'cross-site', headers: { referer: providerUrl } }, 'sso-redirect');
        if (hasGamePage(fin.html) || await isLoggedIn()) return true;
      }
      // The current account site can redirect to /account after signing in. Its game launch
      // endpoint is the HAR-observed handoff through /token.php to a game session.
      const launch = trustedSsoRedirect('/redirect/fallen-sword', providerUrl);
      if (redirect !== launch) {
        const fin = await getHtml(launch, { site: 'cross-site', headers: { referer: providerUrl } }, 'sso-game-launch');
        if (hasGamePage(fin.html) || await isLoggedIn()) return true;
      }
    }

    let d3 = parseHTML(posted.html).document;
    // relay de volta ao jogo
    let relay = pickHiddenRelayForm(d3);
    if (relay) {
      const relayAct = abs(relay.getAttribute('action') || posted.res.url || action, posted.res.url || action);
      const relayData = new URLSearchParams();
      [...relay.querySelectorAll('input')].forEach(i => {
        const n = i.getAttribute('name'); if (n) relayData.set(n, i.getAttribute('value') || '');
      });
      const fin = await postForm(relayAct, relayData, {
        site: 'cross-site', headers: { referer: providerUrl }
      }, 'sso-relay');
      if (hasGamePage(fin.html)) return true;
    }
    if (await isLoggedIn()) {
      console.log('login successful');
      return true; // ✅ ADD THIS RETURN
    }
  }
  // A completed SSO sequence without #pCC has not established a game session.
  throw new Error('Authentication failed: no game session (#pCC) after SSO.');
}

let signingIn = null; // concurrent requests share one re-login instead of each opening a browser

export async function ensureLogin(
  email = currentCredentials().email,
  password = currentCredentials().password
) {
  const ok = await isLoggedIn();
  if (ok) {
    await saveSession(email); // the game may have refreshed its cookies
    return LOG('login', `Account logged in`);
  }
  LOG('login', 'Session expired or invalid; re-authenticating'); // AC-AUTH-002
  signingIn ??= login(email, password).finally(() => { signingIn = null; });
  return await signingIn;
}
