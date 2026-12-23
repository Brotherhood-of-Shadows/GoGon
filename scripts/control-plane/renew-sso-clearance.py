"""Clear a HuntedCow SSO challenge in the worker's headed Firefox, returning short-lived cookies."""

import asyncio
import errno
import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse
from typing import Literal

from bidi_page import FirefoxSession, find_browser, user_agent
from challenge_browser import all_cookies, verify_until
from guide_browser_environment import prepare_browser_environment
from browser_debug import Reporter, debug_step, quiet_report


CLEARANCE = re.compile(r"^[A-Za-z0-9._-]{1,4096}$")
PROXY = re.compile(r"^socks5://127\.0\.0\.1:\d{1,5}$")
COOKIE_NAMES = {"cf_clearance", "hcs_session_key"}
COOKIE_DOMAINS = {"huntedcow.com", ".huntedcow.com", "account.huntedcow.com"}
CHALLENGE_PAGE = re.compile(r"^\s*Just a moment", re.I)  # matched against the window title
FAILURE_IMAGE_DIRECTORY = Path('/var/lib/gogon-sso-debug')
# Polling budget for the shared checkbox loop (challenge_browser.verify_until).
VERIFICATION_SECONDS = 70


def preserve_failure_image(profile_directory: Path, report: Reporter) -> None:
    """Retain the existing pre-interaction image as PNG without replacing the original login error."""
    temporary_path = None
    try:
        source = profile_directory / 'challenge.png'
        if not source.is_file():
            report('failure_image_source_missing', 'observed')
            return
        if not 8 <= source.stat().st_size <= 5 * 1024 * 1024:
            report('failure_image_size_invalid', 'observed')
            return
        data = source.read_bytes()
        # The capture is already PNG; the bytes check stays for a
        # diagnostic copy that arrived as JPEG from an older capture.
        if data.startswith(b'\xff\xd8\xff'):
            try:
                import cv2
            except ImportError:
                report('failure_image_decode_failed', 'observed')
                return
            try:
                image = cv2.imread(str(source), cv2.IMREAD_UNCHANGED)
                if image is None:
                    report('failure_image_decode_failed', 'observed')
                    return
                encoded, buffer = cv2.imencode('.png', image)
                if not encoded:
                    report('failure_image_decode_failed', 'observed')
                    return
                data = buffer.tobytes()
            except cv2.error:
                report('failure_image_decode_failed', 'observed')
                return
        if not data.startswith(b'\x89PNG\r\n\x1a\n'):
            report('failure_image_format_invalid', 'observed')
            return
        if len(data) > 5 * 1024 * 1024:
            report('failure_image_size_invalid', 'observed')
            return
        FAILURE_IMAGE_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=FAILURE_IMAGE_DIRECTORY, prefix='.failure-', delete=False) as target:
            temporary_path = Path(target.name)
            target.write(data)
        temporary_path.replace(FAILURE_IMAGE_DIRECTORY / 'last-failure.png')
        temporary_path = None
        report('failure_image_saved', 'observed')
    except PermissionError:
        report('failure_image_permission_denied', 'observed')
    except OSError as error:
        report('failure_image_read_only' if error.errno == errno.EROFS else 'failure_image_io_error', 'observed')
    finally:
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass


def report_stage(stage: Literal["browser_start", "navigation", "account_wait", "verification",
                                "account_wait_after_verification", "cookies", "browser_identity"]) -> None:
    """Write a code-owned stage to stderr; stdout remains reserved for secret result data."""
    print(f"[SSO_STAGE:{stage}]", file=sys.stderr, flush=True)


async def account_is_loaded(tab, report: Reporter = quiet_report) -> bool:
    """Return whether the browser has reached the HuntedCow account form.

    The driver has no page channel, so arrival is read from what the display and the profile
    carry: a clearance cookie is only ever issued once the challenge resolved, and the window
    title is the challenge's own while it is still stuck.
    """
    with debug_step("cookies", report):
        cookies = await all_cookies(tab)
    cleared = any(cookie["name"] == "cf_clearance" and cookie["domain"] in COOKIE_DOMAINS
                  for cookie in cookies)
    with debug_step("page_content", report):
        title = await tab.title()
    challenge = bool(CHALLENGE_PAGE.search(title))
    page = "account_form" if cleared and not challenge else "challenge" if challenge else "other"
    report(f"page_{page}", "observed")
    # The shape the two visible signals give: whether clearance landed and the title the window
    # reports. A managed challenge and an interactive widget look identical in the URL, and only
    # these tell the log which one is stuck.
    report("page_shape", json.dumps({
        "title": title[:80],
        "clearance": cleared,
        "cookies": len(cookies),
    }, sort_keys=True))
    print(f"[SSO_PAGE:{page}]", file=sys.stderr, flush=True)
    return cleared


async def verify_until_account(tab, profile_directory: Path, seconds: float,
                               report: Reporter = quiet_report) -> bool:
    """Reach the HuntedCow account form through the shared checkbox polling loop."""
    return await verify_until(tab, profile_directory, lambda: account_is_loaded(tab, report), seconds,
                              not_reached="HuntedCow verification did not reach the account form",
                              report=report, stage=report_stage)


async def renew(entry_url: str) -> None:
    """Run verification, outputting only validated HuntedCow cookies and browser User-Agent."""
    started_at = time.monotonic()

    def report(operation: str, event: str) -> None:
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        print(f"[SSO_DEBUG:{operation}:{event}:{elapsed_ms}]", file=sys.stderr, flush=True)

    parsed = urlparse(entry_url)
    if parsed.scheme != "https" or parsed.hostname not in ("huntedcow.com", "account.huntedcow.com") \
            or parsed.path != "/auth":
        raise ValueError("Invalid HuntedCow SSO entry URL")

    browser_path = os.environ.get("GG_GUIDE_FIREFOX_PATH") or find_browser()
    proxy = os.environ.get("GG_GUIDE_BROWSER_PROXY")
    if proxy and not PROXY.fullmatch(proxy):
        raise ValueError("GG_GUIDE_BROWSER_PROXY must be a local SOCKS5 endpoint")

    profile_directory = Path(tempfile.mkdtemp(prefix="gogon-sso-clearance-"))
    prepare_browser_environment(profile_directory)
    browser = None
    completed = False
    try:
        report_stage("browser_start")
        with debug_step("browser_start", report):
            browser = await asyncio.to_thread(
                FirefoxSession(browser_path, profile_directory, proxy=proxy).start, entry_url)
        report_stage("navigation")
        with debug_step("navigation", report):
            tab = browser
        report_stage("account_wait")
        await verify_until_account(tab, profile_directory, VERIFICATION_SECONDS, report)

        report_stage("cookies")
        with debug_step("cookies", report):
            cookies = await all_cookies(tab)
        selected = [{"name": cookie["name"], "value": cookie["value"], "domain": cookie["domain"],
                     "path": cookie["path"], "secure": cookie["secure"]}
                    for cookie in cookies
                    if cookie["name"] in COOKIE_NAMES and cookie["domain"] in COOKIE_DOMAINS]
        if not any(cookie["name"] == "cf_clearance" for cookie in selected) \
                or any(not CLEARANCE.fullmatch(cookie["value"]) for cookie in selected):
            raise ValueError("HuntedCow verification produced no usable clearance")
        report_stage("browser_identity")
        with debug_step("browser_identity", report):
            identity = user_agent()
        if not isinstance(identity, str) or not 1 <= len(identity) <= 300 \
                or any(ord(character) < 32 or ord(character) == 127 for character in identity):
            raise ValueError("HuntedCow browser produced an invalid user agent")
        print(json.dumps({"cookies": selected, "userAgent": identity}), flush=True)
        completed = True
    finally:
        if not completed:
            preserve_failure_image(profile_directory, report)
        if browser is not None:
            with debug_step("browser_stop", report):
                await asyncio.to_thread(browser.stop)
        await asyncio.sleep(1)
        for attempt in range(5):
            try:
                with debug_step("profile_cleanup", report):
                    shutil.rmtree(profile_directory)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                await asyncio.sleep(1)


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(renew(sys.argv[1]), timeout=float(os.environ.get("GG_GUIDE_BUDGET_SECONDS") or 80)))