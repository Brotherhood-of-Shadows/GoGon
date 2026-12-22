"""Shared Cloudflare checkbox verification for the Guide and HuntedCow browsers."""

import asyncio
import random
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

import cv2
from browser_debug import Reporter, debug_step, quiet_report


# Each template is centred on the checkbox. The light one is cut from this container's own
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


def _no_stage(stage: str) -> None:
    """Callers without stage reporting stay quiet."""


def _raw_input():
    """The CDP mouse-event builder, or None when this environment has no nodriver to build one.

    Resolved on first use, not at import: a caller may install its own nodriver double after
    this module is already imported.
    """
    try:
        from nodriver.cdp import input_
    except ImportError:
        return None
    return input_


MOUSE_INPUT = None
POINTER_TYPES = None
# Every dispatched event carries a real, non-decreasing timestamp. Without one the browser
# stamps each move and the press with the same instant, so the widget sees input too fast and
# too regular to be a hand — and the challenge reads it as automation.
INPUT_CLOCK = None


def _stamp() -> float:
    """Seconds since the epoch, never going backwards within one browser run."""
    global INPUT_CLOCK
    now = time.time()
    INPUT_CLOCK = now if INPUT_CLOCK is None else max(now, INPUT_CLOCK)
    return INPUT_CLOCK


def _pointer_type_name(input_) -> str | None:
    """The CDP pointer_type keyword name, or None when a double does not take one."""
    try:
        import inspect
        parameters = inspect.signature(input_.dispatch_mouse_event).parameters
    except (TypeError, ValueError):
        return None
    return "pointer_type" if "pointer_type" in parameters else None


async def _dispatch(tab, type_: str, point: tuple[float, float], **params) -> None:
    """Send one CDP mouse event, falling back to nodriver's own call when raw input is absent.

    Every event carries a real timestamp, a mouse pointer type and coordinates the page can
    read: the widget scores how the pointer arrived and the press landed, and events without
    timing read as machine input.
    """
    global MOUSE_INPUT
    if MOUSE_INPUT is None:
        MOUSE_INPUT = _raw_input() or False
    if MOUSE_INPUT:
        try:
            global POINTER_TYPES
            if POINTER_TYPES is None:
                POINTER_TYPES = _pointer_type_name(MOUSE_INPUT) or False
            kwargs = dict(params)
            if POINTER_TYPES:
                kwargs[POINTER_TYPES] = "mouse"
            if hasattr(MOUSE_INPUT, "TimeSinceEpoch"):
                kwargs["timestamp"] = MOUSE_INPUT.TimeSinceEpoch(_stamp())
            await tab.send(MOUSE_INPUT.dispatch_mouse_event(type_, x=point[0], y=point[1], **kwargs))
            return
        except (AttributeError, TypeError, ValueError):
            # A tab that will not take raw input: keep the click working through the helpers.
            pass
    if type_ == "mousePressed":
        await tab.mouse_click(*point)
    else:
        await tab.mouse_move(*point)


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
            await _dispatch(tab, "mouseMoved", cursor)
            if final:
                # The last stretch before the pause crawls, like a hand settling on the target.
                tail = (steps - step) / steps
                await asyncio.sleep(rng.uniform(0.012, 0.030) + tail * rng.uniform(0.03, 0.08))
            else:
                await asyncio.sleep(rng.uniform(0.008, 0.032))
        if final:
            await asyncio.sleep(rng.uniform(*APPROACH_SETTLE_SECONDS))


async def _device_pixel_ratio(tab) -> float:
    """The page's device pixel ratio, so an image-space point maps to CSS pointer coordinates.

    ``tab.save_screenshot`` captures physical pixels while CDP mouse coordinates are CSS
    pixels, so on a HiDPI display the matched point must be divided by the ratio or the press
    lands past the checkbox. Falls back to 1.0 when the read fails.
    """
    try:
        from nodriver.cdp import runtime
        response = await tab.send(runtime.evaluate("window.devicePixelRatio", return_by_value=True))
        value = response[0] if isinstance(response, tuple) else response
        value = getattr(value, "value", value)
        if isinstance(value, dict):
            value = value["result"]["value"]
        ratio = float(value)
        if ratio >= 1.0:
            return ratio
    except Exception:
        pass
    return 1.0


async def click_checkbox_image(tab, profile_directory: Path, *, report: Reporter = quiet_report) -> bool:
    """Click the checkbox when a template matches; return whether a click happened."""
    point = await locate_checkbox(tab, profile_directory, report=report)
    if point is None:
        return False
    with debug_step("image_click", report):
        # The match point is in screenshot pixels; convert to the CSS pixel space CDP input
        # expects before travelling, so the press lands on the checkbox at any pixel ratio.
        ratio = await _device_pixel_ratio(tab)
        point = (point[0] / ratio, point[1] / ratio)
        # Travel from a random place to the checkbox, pause, press, release. A click with no
        # movement, or one that repeats the same path every retry, reads as automation.
        rng = random.Random()
        await _move_along(tab, _approach(point, await _viewport(tab), rng), rng)
        await asyncio.sleep(rng.uniform(*CLICK_PAUSE_SECONDS))
        await _dispatch(tab, "mousePressed", point, button="left", buttons=1, click_count=1)
        await asyncio.sleep(rng.uniform(*PRESS_SECONDS))
        await _dispatch(tab, "mouseReleased", point, button="left", buttons=0, click_count=1)
    return True


async def _viewport(tab) -> tuple[float, float]:
    """The page viewport the pointer coordinates live in, so a failed read never loses the click."""
    try:
        result = await tab.evaluate("({ width: window.innerWidth, height: window.innerHeight })")
        value = result[0].get("value") if isinstance(result, list) else result
        if isinstance(value, dict):
            width = float(value["width"])
            height = float(value["height"])
            if width > 0 and height > 0:
                return width, height
    except Exception:
        pass
    # The launch window is 1280x900, so a failed read still keeps the approach inside the page.
    return 1280, 900


async def locate_checkbox(tab, profile_directory: Path, *, report: Reporter = quiet_report):
    """Return the screen centre of a visible verification checkbox, or None while it is absent.

    The latest screenshot stays at ``challenge.png`` in the profile for failure diagnostics.
    """
    screenshot_path = profile_directory / "challenge.png"
    with debug_step("screenshot", report):
        await tab.save_screenshot(str(screenshot_path), format="png")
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
