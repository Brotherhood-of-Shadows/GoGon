"""Shared Cloudflare checkbox verification for the Guide and HuntedCow browsers.

Both helpers drive the same headed Firefox, and nothing here knows how it was launched: the
``tab`` every function takes is a ``bidi_page.FirefoxSession``. The driver has no page channel,
so a poll reads the window through the display — a screenshot for the checkbox and the challenge
state, the profile's cookie store for the cookies it has earned.

The press goes through the display's own input stack (X11 via python-xlib) because Cloudflare
scores a synthesized pointer event as a remote agent however human-like its trajectory; a real
X pointer press is indistinguishable from the owner's hand.
"""

import asyncio
import json
import random
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

import cv2
from browser_debug import Reporter, debug_step, quiet_report


# Each template is centred on the checkbox. The light one is cut from an earlier container
# Chromium rendering of the widget, which the Guide and HuntedCow share (its fonts differ from
# desktop browsers); the dark one is the original Guide capture. Inverted contrast never
# correlates, so both are tried.
CHECKBOX_TEMPLATES = (
    Path(__file__).with_name("sso-checkbox-template.png"),
    Path(__file__).with_name("guide-checkbox-template.png"),
)
# A visible checkbox scores 1.0 against the light template; the "Verifying..." spinner ~0.6.
MATCH_THRESHOLD = 0.75
# The widget first shows "Verifying..." (over 12 s on the VPS) before its checkbox appears, and
# may also pass on its own, so poll both instead of judging one early screenshot. Never search
# page or frame text: that lookup stalled while the widget was still verifying.
POLL_SECONDS = 1.5
MAX_CLICKS = 2
AFTER_CLICK_SECONDS = 20
# The pointer travel, so no two verification clicks share a path: Cloudflare scores how the
# pointer reached the checkbox, and a fixed straight-line move repeated on every retry is itself
# a signal. The last move always lands on the checkbox centre, since the click is dispatched at
# those coordinates and a human pressing at a stray point would miss the box.
APPROACH_MOVES = (9, 18)
APPROACH_SPREAD = 420
# The pointer eases into the checkbox with a slow, near-settling final approach, the way a hand
# corrects its aim; a constant-speed glide straight onto the box reads as scripted.
APPROACH_EASE_MIN = 0.3
APPROACH_EASE_MAX = 0.75
APPROACH_SETTLE_SECONDS = (0.06, 0.16)
CLICK_PAUSE_SECONDS = (0.10, 0.28)
PRESS_SECONDS = (0.05, 0.13)
# Each travel step warps the pointer once. The XTEST warp carries no travel curve of its own, so
# the per-step dwell is what gives the trajectory its cadence; it varies per event, so no two
# verification approaches share a tempo.
MOVE_DURATION_MS = 8


def _no_stage(stage: str) -> None:
    """Callers without stage reporting stay quiet."""


INPUT_CLOCK = None


def _stamp() -> float:
    """Seconds since the epoch, never going backwards within one browser run.

    The display carries no per-event timestamp, so the clock only orders our own dispatches: two
    clicks never share a millisecond, and the log shows the hand's tempo.
    """
    global INPUT_CLOCK
    now = time.time()
    INPUT_CLOCK = now if INPUT_CLOCK is None else max(now, INPUT_CLOCK)
    return INPUT_CLOCK


def _approach(target: tuple[float, float], viewport: tuple[float, float], rng: random.Random):
    """A random walk that ends on ``target``: the pointer drifts, then settles on the checkbox.

    Every leg interpolates from where the pointer already is, so no two verification clicks
    replay the same coordinates. The last point is the checkbox centre: the press is dispatched
    there, and a human pressing at a stray point would miss the box.
    """
    width, height = viewport
    start = (rng.uniform(0.05, 0.95) * width, rng.uniform(0.05, 0.95) * height)
    # One random side point keeps the travel off a straight line before the final approach.
    mid = (min(max(rng.gauss(target[0], APPROACH_SPREAD), 0.0), width),
           min(max(rng.gauss(target[1], APPROACH_SPREAD / 2), 0.0), height))
    return (start, mid, target)


async def _move_along(tab, path, rng: random.Random) -> None:
    """Travel ``path`` in randomized segments, each leg ending exactly on the next point.

    The inter-event dwell varies per event and the final leg slows as it nears the checkbox:
    hands decelerate onto their target, and a perfectly even cadence reads as a metronome.
    """
    cursor = path[0]
    legs = list(path[1:])
    for leg, point in enumerate(legs):
        origin = cursor
        steps = rng.randint(*APPROACH_MOVES)
        final = leg == len(legs) - 1
        # One ease exponent per leg: the whole leg decelerates coherently into its point. An
        # exponent of exactly 0 would flatten the curve to nothing, so ease into every leg.
        ease = rng.uniform(APPROACH_EASE_MIN, APPROACH_EASE_MAX) if final else rng.uniform(0.05, 0.25)
        for step in range(1, steps + 1):
            eased = 1 - (1 - step / steps) ** ease
            cursor = (origin[0] + (point[0] - origin[0]) * eased,
                      origin[1] + (point[1] - origin[1]) * eased)
            await tab.move(cursor[0], cursor[1], MOVE_DURATION_MS)
            if final:
                # The last stretch before the pause crawls, like a hand settling on the target.
                tail = (steps - step) / steps
                await asyncio.sleep(rng.uniform(0.012, 0.030) + tail * rng.uniform(0.03, 0.08))
            else:
                await asyncio.sleep(rng.uniform(0.008, 0.032))
        if final:
            await asyncio.sleep(rng.uniform(*APPROACH_SETTLE_SECONDS))


async def click_checkbox_image(tab, profile_directory: Path, *, report: Reporter = quiet_report) -> bool:
    """Click the checkbox when a template matches; return whether a click happened."""
    point = await locate_checkbox(tab, profile_directory, report=report)
    if point is None:
        return False
    with debug_step("image_click", report):
        # The match point is already in window pixels, which is the space the display pointer
        # works in, so no pixel ratio is applied.
        # Travel from a random place to the checkbox, pause, press, release. A click with no
        # movement, or one that repeats the same path every retry, reads as automation.
        rng = random.Random()
        await _move_along(tab, _approach(point, await _viewport(tab), rng), rng)
        await asyncio.sleep(rng.uniform(*CLICK_PAUSE_SECONDS))
        await tab.press(point[0], point[1])
    return True


async def _viewport(tab) -> tuple[float, float]:
    """The window's own size, so a failed read never loses the click."""
    try:
        width, height = await tab.viewport_size()
        if width > 0 and height > 0:
            return float(width), float(height)
    except Exception:
        pass
    # The launch window is 1280x900, so a failed read still keeps the approach inside the page.
    return 1280.0, 900.0


async def page_capture(tab, profile_directory: Path, *, report: Reporter = quiet_report) -> Path:
    """Capture the window to ``challenge.png`` in the profile and return its path."""
    screenshot_path = profile_directory / "challenge.png"
    with debug_step("screenshot", report):
        await tab.save_screenshot(str(screenshot_path))
    return screenshot_path


async def locate_checkbox(tab, profile_directory: Path, *, report: Reporter = quiet_report):
    """Return the window-space centre of a visible verification checkbox, or None while absent.

    The latest screenshot stays at ``challenge.png`` in the profile for failure diagnostics.
    """
    screenshot_path = await page_capture(tab, profile_directory, report=report)
    with debug_step("screenshot_read", report):
        screenshot = cv2.imread(str(screenshot_path), cv2.IMREAD_GRAYSCALE)
    with debug_step("template_read", report):
        templates = [cv2.imread(str(path), cv2.IMREAD_GRAYSCALE) for path in CHECKBOX_TEMPLATES]
    if screenshot is None or any(template is None for template in templates):
        raise FileNotFoundError("Challenge image is unavailable")
    best = None
    with debug_step("image_match", report):
        for template in templates:
            if template.shape[0] > screenshot.shape[0] or template.shape[1] > screenshot.shape[1]:
                continue
            matches = cv2.matchTemplate(screenshot, template, cv2.TM_CCOEFF_NORMED)
            _, score, _, position = cv2.minMaxLoc(matches)
            if score >= MATCH_THRESHOLD and (best is None or score > best[0]):
                best = (score, position[0] + template.shape[1] // 2, position[1] + template.shape[0] // 2)
    return None if best is None else best[1:]


async def page_shape(tab, profile_directory: Path, *, report: Reporter = quiet_report) -> dict:
    """What one captured frame says about the challenge, the only view the driver has.

    With no page channel the frame image carries the state: its size tells whether the window
    rendered at all, and the cookie store tells whether the clearance has already been earned. A
    failing read is a shape of zeros, never an error.
    """
    shape = {"pixels": 0, "cookies": 0, "clearance": False}
    try:
        screenshot_path = await page_capture(tab, profile_directory, report=report)
        with debug_step("screenshot_read", report):
            image = cv2.imread(screenshot_path, cv2.IMREAD_GRAYSCALE)
        if image is not None:
            shape["pixels"] = image.shape[0] * image.shape[1]
    except Exception:
        pass
    try:
        cookies = await all_cookies(tab)
        shape["cookies"] = len(cookies)
        shape["clearance"] = any(cookie["name"] == "cf_clearance" for cookie in cookies)
    except Exception:
        pass
    return shape


async def verify_until(tab, profile_directory: Path, is_loaded: Callable[[], Awaitable[bool]], seconds: float, *,
                       not_reached: str, report: Reporter = quiet_report,
                       stage: Callable[[str], None] = _no_stage) -> bool:
    """Wait until ``is_loaded`` holds, clicking the checkbox by image whenever it is visible.

    Raises TimeoutError("Verification checkbox did not appear") when no checkbox was ever
    clicked, or TimeoutError(not_reached) when clicks did not lead to the protected page.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + seconds
    clicks = 0
    while True:
        if await is_loaded():
            return True
        if loop.time() >= deadline:
            break
        shape = await page_shape(tab, profile_directory, report=report)
        if shape:
            report("page_shape", json.dumps(shape, ensure_ascii=False, sort_keys=True))
        if clicks < MAX_CLICKS:
            stage("verification")
            with debug_step("verification", report):
                clicked = await click_checkbox_image(tab, profile_directory, report=report)
            if clicked:
                clicks += 1
                stage("account_wait_after_verification")
                settle = loop.time() + max(2.0, min(AFTER_CLICK_SECONDS, deadline - loop.time()))
                while loop.time() < settle:
                    await asyncio.sleep(POLL_SECONDS)
                    if await is_loaded():
                        return True
                stage("account_wait")
                continue
        await asyncio.sleep(POLL_SECONDS)
    if clicks:
        raise TimeoutError(not_reached)
    raise TimeoutError("Verification checkbox did not appear")


async def all_cookies(tab) -> list[dict]:
    """The browser's cookies as plain dicts (name, value, domain, path, secure, httpOnly).

    The driver reads the profile's whole store; callers filter the names and domains they need.
    An empty read is an empty list, never an error: a page that has not set its cookies yet is a
    normal state, not a failure.
    """
    try:
        return [dict(cookie) for cookie in await asyncio.to_thread(tab.cookies)]
    except Exception:
        return []