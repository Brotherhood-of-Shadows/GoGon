import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { BROWSER_USER_AGENT } from '../../browserIdentity.mjs';

test('Python helper keeps stage/page diagnostics out of cookie stdout and preserves timeout cleanup', () => {
  // Browser dependencies are doubles: this exercises the helper itself without launching Firefox,
  // interacting with verification, submitting credentials or making any network request.
  const script = `
import asyncio, importlib.util, json, os, sys, tempfile, types
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, 'scripts/control-plane')
os.environ['GG_GUIDE_FIREFOX_PATH'] = '/fixture/firefox'
import bidi_page
mode = 'success'
stopped = []
class Session:
    def __init__(self, *args, **kwargs):
        pass
    def start(self, url):
        return self
    def cookies(self):
        return [dict(name='cf_clearance', value='private-cookie-fixture', domain='.huntedcow.com', path='/', secure=True)] if mode == 'success' else []
    async def title(self):
        return 'Hunted Cow Games' if mode == 'success' else 'Just a moment... - Mozilla Firefox'
    async def save_screenshot(self, path):
        Path(path).write_bytes(b'\\x89PNG\\r\\n\\x1a\\nfixture image')
    def stop(self):
        stopped.append(mode)
bidi_page.FirefoxSession = Session
async def verification(tab, profile, *, report):
    (profile / 'challenge.png').write_bytes(b'\\x89PNG\\r\\n\\x1a\\nfixture image')
    (profile / 'cookies.json').write_text('private-cookie-fixture')
    return False
sys.modules['cv2'] = types.SimpleNamespace()
import challenge_browser
challenge_browser.click_checkbox_image = verification
challenge_browser.POLL_SECONDS = 0.01
sys.modules['guide_browser_environment'] = types.SimpleNamespace(prepare_browser_environment=lambda profile: None)
spec = importlib.util.spec_from_file_location('sso_fixture', 'scripts/control-plane/renew-sso-clearance.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
async def run():
    global mode
    await helper.renew('https://huntedcow.com/auth?game=6')
    mode = 'cancelled'
    print('CASE:cancelled', file=sys.stderr)
    try:
        await asyncio.wait_for(helper.renew('https://huntedcow.com/auth?game=6'), timeout=0.1)
    except TimeoutError:
        pass
    else:
        raise AssertionError('outer timeout was swallowed')
    mode = 'verification'
    print('CASE:verification', file=sys.stderr)
    helper.VERIFICATION_SECONDS = 0.05
    try:
        await helper.renew('https://huntedcow.com/auth?game=6')
    except TimeoutError as error:
        assert str(error) == 'Verification checkbox did not appear', error
    else:
        raise AssertionError('verification timeout was swallowed')
    assert stopped == ['success', 'cancelled', 'verification'], stopped
with tempfile.TemporaryDirectory() as directory:
    helper.FAILURE_IMAGE_DIRECTORY = Path(directory) / 'snapshots'
    asyncio.run(run())
    saved = helper.FAILURE_IMAGE_DIRECTORY / 'last-failure.png'
    assert saved.read_bytes() == b'\\x89PNG\\r\\n\\x1a\\nfixture image'
    assert saved.stat().st_mode & 0o777 == 0o600
    assert [path.name for path in helper.FAILURE_IMAGE_DIRECTORY.iterdir()] == ['last-failure.png']
    # A missing/unwritable output directory must never replace the actual browser failure.
    source = Path(directory) / 'source'
    source.mkdir()
    (source / 'challenge.png').write_bytes(saved.read_bytes())
    helper.FAILURE_IMAGE_DIRECTORY = saved
    events = []
    helper.preserve_failure_image(source, lambda operation, event: events.append((operation, event)))
    assert events == [('failure_image_io_error', 'observed')], events
    # A JPEG capture is still saved as a real PNG.
    helper.FAILURE_IMAGE_DIRECTORY = Path(directory) / 'jpeg-snapshots'
    (source / 'challenge.png').write_bytes(b'\\xff\\xd8\\xfffixture jpeg')
    original = (source / 'challenge.png').read_bytes()
    png = b'\\x89PNG\\r\\n\\x1a\\nconverted fixture'
    sys.modules['cv2'] = types.SimpleNamespace(IMREAD_UNCHANGED=-1, error=RuntimeError,
        imread=lambda path, mode: object(), imencode=lambda extension, image: (True, types.SimpleNamespace(tobytes=lambda: png)))
    events.clear()
    helper.preserve_failure_image(source, lambda operation, event: events.append((operation, event)))
    assert events == [('failure_image_saved', 'observed')], events
    assert (helper.FAILURE_IMAGE_DIRECTORY / 'last-failure.png').read_bytes() == png
    assert (source / 'challenge.png').read_bytes() == original
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
  const result = JSON.parse(actual.stdout);
  assert.equal(result.cookies[0].value, 'private-cookie-fixture');
  assert.doesNotMatch(actual.stderr, /private-cookie-fixture|private-page-content/);
  assert.match(actual.stderr, /SSO_PAGE:account_form/);
  const cancelled = actual.stderr.split('CASE:cancelled')[1].split('CASE:verification')[0];
  assert.match(cancelled, /SSO_PAGE:challenge/);
  assert.match(cancelled, /SSO_DEBUG:browser_stop:done:/);
  const verification = actual.stderr.split('CASE:verification')[1];
  assert.match(verification, /SSO_STAGE:verification/);
  assert.match(verification, /SSO_PAGE:challenge/);
  assert.match(verification, /SSO_DEBUG:failure_image_saved:observed:/);
});

test('shared checkbox step reports interruptions, travels a random path to the matched centre and never searches page text', () => {
  const script = `
import asyncio, sys, types
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, 'scripts/control-plane')
events, moves = [], []
state = {'mode': 'screenshot', 'score': 0.1}
image = types.SimpleNamespace(shape=(40, 80))
sys.modules['cv2'] = types.SimpleNamespace(IMREAD_GRAYSCALE=0, TM_CCOEFF_NORMED=0,
    imread=lambda path, mode: None if state['mode'] == 'missing' else image, matchTemplate=lambda *args: None,
    minMaxLoc=lambda matches: (0, state['score'], None, (100, 300)))
import challenge_browser
challenge_browser.APPROACH_EASE_MIN = 0.3
challenge_browser.APPROACH_EASE_MAX = 0.75
challenge_browser.APPROACH_SETTLE_SECONDS = (0.0, 0.0)
def report(operation, event):
    events.append((operation, event))
class Tab:
    async def save_screenshot(self, path):
        if state['mode'] == 'screenshot':
            await asyncio.Future()
    async def viewport_size(self):
        return 1280, 900
    async def move(self, x, y, duration_ms):
        moves.append(('move', x, y))
    async def press(self, x, y):
        moves.append(('press', x, y))
async def run():
    try:
        await asyncio.wait_for(challenge_browser.click_checkbox_image(Tab(), Path('/tmp'), report=report), timeout=0.02)
    except TimeoutError:
        pass
    else:
        raise AssertionError('timeout was swallowed')
    assert events[-2:] == [('screenshot', 'start'), ('screenshot', 'interrupted')], events
    state['mode'] = 'missing'
    try:
        await challenge_browser.click_checkbox_image(Tab(), Path('/tmp'))
    except FileNotFoundError as error:
        assert str(error) == 'Challenge image is unavailable'
    else:
        raise AssertionError('missing image was ignored')
    state['mode'] = 'ready'
    assert await challenge_browser.click_checkbox_image(Tab(), Path('/tmp')) is False
    assert moves == []
    state['score'] = 0.99
    events.clear()
    paths = []
    for _ in range(2):
        moves.clear()
        assert await challenge_browser.click_checkbox_image(Tab(), Path('/tmp'), report=report) is True
        # The travel starts away from the checkbox, ends on its centre, and only then presses.
        assert [event for event, *_ in moves] == ['move'] * (len(moves) - 1) + ['press'], moves
        assert moves[0][1:] != (140, 320), moves[0]
        assert [(round(x, 6), round(y, 6)) for _, x, y in moves[-2:]] == [(140, 320)] * 2, moves[-2:]
        assert len(moves) > 8, moves
        paths.append(tuple(moves))
    assert paths[0] != paths[1], 'every click must take its own path'
    assert ('image_click', 'done') in events, events
asyncio.run(run())
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
  assert.equal(actual.stdout, '');
});

test('shared verification loop waits through "Verifying...", clicks only a visible checkbox and names the failure', () => {
  // Doubles only: each scenario says on which poll the page loads and on which look the checkbox shows.
  const script = `
import asyncio, sys, types
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, 'scripts/control-plane')
sys.modules['cv2'] = types.SimpleNamespace()
import challenge_browser
async def _shape(tab, profile, *, report):
    return {'pixels': 1, 'cookies': 0, 'clearance': False}
challenge_browser.page_shape = _shape
state = {}
async def loaded():
    state['polls'] += 1
    return state['polls'] >= state['loaded_at']
async def click(tab, profile, *, report):
    state['looks'] += 1
    if state['looks'] >= state['checkbox_at']:
        state['clicks'] += 1
        return True
    return False
challenge_browser.click_checkbox_image = click
challenge_browser.POLL_SECONDS = 0
challenge_browser.AFTER_CLICK_SECONDS = 0.01
async def scenario(loaded_at, checkbox_at, seconds=0.05):
    state.update(polls=0, looks=0, clicks=0, loaded_at=loaded_at, checkbox_at=checkbox_at)
    stages, reports = [], []
    try:
        result = await challenge_browser.verify_until(None, Path('/tmp'), loaded, seconds, not_reached='fixture page not reached', stage=stages.append,
                                                      report=lambda operation, event: reports.append((operation, event)))
    except TimeoutError as error:
        result = str(error)
    return result, state['clicks'], stages, reports
async def run():
    never = 10**9
    assert (await scenario(loaded_at=4, checkbox_at=never))[:2] == (True, 0), 'passes on its own after verifying'
    result, clicks, stages, reports = await scenario(loaded_at=4, checkbox_at=2)
    assert (result, clicks) == (True, 1), 'clicks once the checkbox appears, then the page loads'
    assert stages == ['verification', 'verification', 'account_wait_after_verification'], stages
    # Every poll before success reports the page shape, so a stuck challenge is visible in the log.
    assert [operation for operation, *_ in reports].count('page_shape') == 2, reports
    assert '"clearance": false' in next(event for operation, event in reports if operation == 'page_shape'), reports
    result, clicks, stages, _ = await scenario(loaded_at=never, checkbox_at=1, seconds=3)
    assert (result, clicks) == ('fixture page not reached', 2), 'at most two clicks'
    assert (await scenario(loaded_at=never, checkbox_at=never))[:2] == ('Verification checkbox did not appear', 0)
asyncio.run(run())
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
});

test('Guide renewal uses the shared checkbox loop and returns only its clearance', () => {
  const script = `
import asyncio, importlib.util, json, os, sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, 'scripts/control-plane')
os.environ['GG_GUIDE_FIREFOX_PATH'] = '/fixture/firefox'
state = {'clicked': False, 'stopped': 0}
import bidi_page
class Session:
    def __init__(self, *args, **kwargs):
        pass
    def start(self, url):
        return self
    def cookies(self):
        return [dict(name='cf_clearance', value='guide.clearance-1', domain='.guide.fallensword.com')] if state['clicked'] else []
    async def save_screenshot(self, path):
        pass
    def stop(self):
        state['stopped'] += 1
bidi_page.FirefoxSession = Session
sys.modules['cv2'] = types.SimpleNamespace()
sys.modules['guide_browser_environment'] = types.SimpleNamespace(prepare_browser_environment=lambda profile: None)
import challenge_browser
async def click(tab, profile, *, report):
    state['clicked'] = True
    return True
challenge_browser.click_checkbox_image = click
challenge_browser.POLL_SECONDS = 0
spec = importlib.util.spec_from_file_location('guide_fixture', 'scripts/control-plane/renew-guide-clearance.py')
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)
helper.asyncio = types.SimpleNamespace(sleep=lambda seconds: asyncio.sleep(0), to_thread=asyncio.to_thread)
asyncio.run(helper.renew())
assert state == {'clicked': True, 'stopped': 1}, state
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
  // The browser reports the same identity the GoGon headers replay, and the helper returns it.
  assert.deepEqual(JSON.parse(actual.stdout), { clearance: 'guide.clearance-1', userAgent: BROWSER_USER_AGENT });
});

test('Firefox driver moves the pointer to absolute screen coordinates and writes proxy prefs', () => {
  const script = `
import sys, types
sys.dont_write_bytecode = True
sys.path.insert(0, 'scripts/control-plane')
import bidi_page
warps = []
client = object()
class Root:
    def translate_coords(self, source, x, y):
        assert source is client
        return types.SimpleNamespace(x=50 + x, y=70 + y)
    def warp_pointer(self, x, y):
        warps.append((x, y))
root = Root()
# The display double has no warp_pointer: python-xlib's Display.warp_pointer is relative.
window = object.__new__(bidi_page._XWindow)
window._x = types.SimpleNamespace(screen=lambda: types.SimpleNamespace(root=root), flush=lambda: None)
window.client_window = lambda: client
window.move(100, 200, 0)
window.move(100, 200, 0)
assert warps == [(150, 270)] * 2, warps
assert bidi_page._proxy_prefs(None) == ()
prefs = bidi_page._proxy_prefs('socks5://127.0.0.1:1080')
assert 'user_pref("network.proxy.socks", "127.0.0.1");' in prefs, prefs
assert 'user_pref("network.proxy.socks_port", 1080);' in prefs, prefs
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 5000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
});

const hasOpenCv = spawnSync('python3', ['-c', 'import cv2'], { encoding: 'utf8' }).status === 0;

test('real HuntedCow widget captures: light template finds the checkbox and ignores the verifying spinner', { skip: !hasOpenCv && 'OpenCV is only installed in the container image' }, () => {
  // Frames from the production image's Chromium: a visible checkbox and the VPS "Verifying..." state.
  const script = `
import asyncio, shutil, sys, tempfile
from pathlib import Path
sys.path.insert(0, 'scripts/control-plane')
import challenge_browser
class Tab:
    def __init__(self, frame): self.frame = frame
    async def save_screenshot(self, path, format='jpeg'): shutil.copyfile(self.frame, path)
async def run():
    with tempfile.TemporaryDirectory() as directory:
        found = await challenge_browser.locate_checkbox(Tab('tests/auth-session/fixtures/sso-widget-checkbox.png'), Path(directory))
        assert found and abs(found[0] - 213) <= 3 and abs(found[1] - 337) <= 3, found
        assert await challenge_browser.locate_checkbox(Tab('tests/auth-session/fixtures/sso-widget-verifying.png'), Path(directory)) is None
asyncio.run(run())
`;
  const actual = spawnSync('python3', ['-c', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(actual.status, 0, actual.stderr || actual.error?.message);
});
