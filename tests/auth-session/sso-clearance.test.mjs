import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { renewSsoClearance, SsoClearanceError } from '../../ssoClearance.mjs';
import { BROWSER_USER_AGENT } from '../../browserIdentity.mjs';

const credentials = { userAgent: BROWSER_USER_AGENT, cookies: [
  { name: 'cf_clearance', value: 'clearance.fixture', domain: '.huntedcow.com', path: '/', secure: true },
  { name: 'hcs_session_key', value: 'session-fixture', domain: 'huntedcow.com', path: '/', secure: true },
] };

test('SSO clearance uses the Guide browser environment and validates returned cookies', async () => {
  const actual = await renewSsoClearance({ execFileFn: async (command, args, options) => {
    assert.equal(command, 'xvfb-run');
    assert.ok(args.includes('/app/scripts/control-plane/renew-sso-clearance.py'));
    assert.ok(args.includes('https://huntedcow.com/auth?game=6'));
    assert.equal(options.timeout, 100_000);
    return { stdout: JSON.stringify(credentials) };
  } });
  assert.deepEqual(actual, credentials);
});

test('SSO clearance rejects an identity the browser does not report', async () => {
  // The clearance is worth what the browser that earned it can replay: a pair whose reported
  // identity differs from what GoGon shows is refused instead of presented to Cloudflare.
  await assert.rejects(renewSsoClearance({ execFileFn: async () => ({ stdout: JSON.stringify({
    ...credentials, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
  }) }) }), SsoClearanceError);
  await assert.rejects(renewSsoClearance({ browserIdentity: 'another browser', execFileFn: async () => ({ stdout: JSON.stringify(credentials) }) }),
    SsoClearanceError);
});

test('SSO clearance rejects malformed and non-HuntedCow credentials without leaking subprocess output', async () => {
  await assert.rejects(renewSsoClearance({ entryUrl: 'https://elsewhere.example/auth', execFileFn: async () => {
    throw new Error('should not run');
  } }), SsoClearanceError);
  await assert.rejects(renewSsoClearance({ execFileFn: async () => ({ stdout: JSON.stringify({
    ...credentials, cookies: [{ ...credentials.cookies[0], domain: 'elsewhere.example' }],
  }) }) }), SsoClearanceError);
  await assert.rejects(renewSsoClearance({ execFileFn: async () => {
    throw new Error('private-cookie-value');
  } }), error => error instanceof SsoClearanceError && !error.message.includes('private-cookie-value'));
});

test('SSO browser failures identify safe actionable reasons without exposing cookies or subprocess output', async () => {
  const secret = 'private-cookie-or-proxy-value';
  const failures = [
    [{ code: 'ENOENT' }, 'SSO_LAUNCHER_MISSING'],
    [{ code: 1, stderr: 'FileNotFoundError: Firefox is unavailable' }, 'SSO_FIREFOX_MISSING'],
    [{ code: 1, stderr: "ModuleNotFoundError: No module named 'Xlib'" }, 'SSO_BROWSER_DEPENDENCY_MISSING'],
    [{ code: 1, stderr: 'bidi_page.FirefoxError: Firefox exited with code 11' }, 'SSO_BROWSER_CRASHED'],
    [{ code: 1, stderr: 'bidi_page.FirefoxError: Firefox window did not appear' }, 'SSO_WINDOW_MISSING'],
    [{ code: 1, stderr: `${'[SSO_DEBUG:cookies:start:1]\n'.repeat(1000)}TimeoutError: Verification checkbox did not appear` }, 'SSO_CHECKBOX_MISSING'],
    [{ code: 1, stderr: 'xvfb-run: error: Xvfb failed to start' }, 'SSO_DISPLAY_FAILED'],
    [{ code: 1, stderr: 'TimeoutError: Verification checkbox did not appear' }, 'SSO_CHECKBOX_MISSING'],
    [{ code: 1, stderr: 'TimeoutError: HuntedCow verification did not reach the account form' }, 'SSO_ACCOUNT_PAGE_TIMEOUT'],
    [{ code: 1, stderr: 'ValueError: HuntedCow verification produced no usable clearance' }, 'SSO_CLEARANCE_MISSING'],
    [{ code: 1, stderr: 'GG_GUIDE_BROWSER_PROXY must be a local SOCKS5 endpoint' }, 'SSO_PROXY_INVALID'],
    [{ code: 1, stderr: 'FileNotFoundError: Challenge image is unavailable' }, 'SSO_CHALLENGE_IMAGE_MISSING'],
    [{ code: 1, stderr: 'cv2.error: invalid screenshot' }, 'SSO_VERIFICATION_IMAGE_FAILED'],
    [{ code: 127, stderr: '/usr/bin/xvfb-run: /opt/gogon-guide-python/bin/python: not found' }, 'SSO_PYTHON_MISSING'],
    [{ code: 1, stderr: 'asyncio.exceptions.TimeoutError' }, 'SSO_BROWSER_TIMEOUT'],
    [{ killed: true, signal: 'SIGTERM' }, 'SSO_PROCESS_TIMEOUT'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'SSO_OUTPUT_LIMIT'],
    [{ signal: 'SIGKILL' }, 'SSO_BROWSER_TERMINATED'],
    [{ name: 'AbortError' }, 'SSO_CANCELLED'],
    [{ code: 1 }, 'SSO_HELPER_FAILED'],
    [{}, 'SSO_HELPER_FAILED'],
  ];
  for (const [failure, code] of failures) {
    const childError = Object.assign(new Error(secret), failure, { stdout: secret, stderr: `${failure.stderr ?? ''}\n${secret}` });
    await assert.rejects(renewSsoClearance({ execFileFn: async () => { throw childError; } }), error => {
      assert.equal(error.code, code);
      assert.ok(error instanceof SsoClearanceError);
      assert.match(error.message, /HuntedCow browser verification did not complete/);
      assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, new RegExp(secret));
      assert.equal(error.cause, undefined);
      return true;
    }, code);
  }
});

test('SSO timeout identifies the latest browser stage and page using only allow-listed labels', async () => {
  const secret = 'private-cookie-or-url-value';
  const stderr = `[SSO_STAGE:browser_start]\n[SSO_STAGE:navigation]\n[SSO_STAGE:account_wait]\n[SSO_PAGE:challenge]\n[SSO_STAGE:verification]\nasyncio.exceptions.TimeoutError\n${secret}`;
  await assert.rejects(renewSsoClearance({ execFileFn: async () => { throw Object.assign(new Error(secret), { stderr, stdout: secret }); } }), error => {
    assert.equal(error.code, 'SSO_BROWSER_TIMEOUT');
    assert.match(error.message, /Last stage: the browser verification interaction/);
    assert.match(error.message, /Last observed page: Cloudflare challenge/);
    assert.doesNotMatch(error.message, /starting Firefox|private-cookie-or-url-value/);
    return true;
  });
  await assert.rejects(renewSsoClearance({ execFileFn: async () => { throw Object.assign(new Error(secret), { stderr: `[SSO_STAGE:${secret}]\n[SSO_PAGE:${secret}]\nTimeoutError` }); } }), error => {
    assert.equal(error.code, 'SSO_BROWSER_TIMEOUT');
    assert.doesNotMatch(error.message, /Last stage|Last observed page|private-cookie-or-url-value/);
    return true;
  });
});

test('SSO streams only safe operation lines and preserves the inner interrupted call after cleanup', async () => {
  const lines = [], stderr = new EventEmitter();
  const secret = 'private-cookie-page-or-url-value';
  const trace = `[SSO_DEBUG:verification:start:8000]\n[SSO_DEBUG:screenshot:start:8001]\n${secret}\n[SSO_DEBUG:screenshot:interrupted:90000]\n[SSO_DEBUG:verification:interrupted:90001]\n[SSO_DEBUG:browser_stop:start:90002]\n[SSO_DEBUG:browser_stop:done:90003]\n[SSO_DEBUG:${secret}:done:1]\nTimeoutError\n`;
  const execFileFn = () => {
    const pending = new Promise((resolve, reject) => queueMicrotask(() => {
      stderr.emit('data', trace.slice(0, 35));
      stderr.emit('data', trace.slice(35));
      reject(Object.assign(new Error(secret), { stderr: trace, stdout: secret }));
    }));
    pending.child = { stderr };
    return pending;
  };
  await assert.rejects(renewSsoClearance({ execFileFn, log: line => lines.push(line) }), error => {
    assert.equal(error.code, 'SSO_BROWSER_TIMEOUT');
    assert.match(error.message, /Interrupted operation: taking screenshot \(\+90000 ms\)/);
    assert.doesNotMatch(error.message, /Interrupted operation: browser shutdown/);
    assert.doesNotMatch(error.message, new RegExp(secret));
    return true;
  });
  assert.equal(stderr.listenerCount('data'), 0);
  assert.equal(lines.length, 6);
  assert.equal(lines[1], '[GoGon_SSO_DEBUG] +8001ms taking screenshot: start');
  assert.doesNotMatch(lines.join('\n'), new RegExp(secret));
});

test('hard-killed helpers identify the unmatched operation; successful helpers still stream diagnostics and validate cookies', async () => {
  const logs = [];
  await assert.rejects(renewSsoClearance({ log: line => logs.push(line), execFileFn: async () => {
    throw Object.assign(new Error('fixture process timeout'), { killed: true, signal: 'SIGTERM', stderr: '[SSO_DEBUG:verification:start:8000]\n[SSO_DEBUG:image_click:start:8002]\n' });
  } }), error => error.code === 'SSO_PROCESS_TIMEOUT' && /Interrupted operation: image-based click \(\+8002 ms\)/.test(error.message));
  const result = await renewSsoClearance({ log: line => logs.push(line), execFileFn: async () => ({ stdout: JSON.stringify(credentials), stderr: '[SSO_DEBUG:browser_identity:done:25000]\nprivate-cookie-value\n' }) });
  assert.deepEqual(result, credentials);
  assert.equal(logs.at(-1), '[GoGon_SSO_DEBUG] +25000ms reading browser identity: done');
  assert.doesNotMatch(logs.join('\n'), /private-cookie-value|clearance.fixture|session-fixture/);
});
