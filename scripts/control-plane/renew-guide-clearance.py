"""Issue a fresh guide clearance in a headed Firefox session on the worker's network."""

import asyncio
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from bidi_page import FirefoxSession, find_browser, user_agent
from challenge_browser import all_cookies, verify_until
from guide_browser_environment import prepare_browser_environment


GUIDE_URL = "https://guide.fallensword.com/index.php?cmd=items&index=0"
GUIDE_LINK = re.compile(r'<a\b[^>]*href=["\'][^"\']*index\.php\?cmd=', re.I)
CLEARANCE = re.compile(r"^[A-Za-z0-9._-]{1,4096}$")
PROXY = re.compile(r"^socks5://127\.0\.0\.1:\d{1,5}$")
# Polling budget for the shared checkbox loop; the Guide shows the same widget as HuntedCow.
VERIFICATION_SECONDS = 70


async def guide_is_loaded(tab) -> bool:
    """Whether the Guide has issued its clearance: only the resolved challenge ever does."""
    cookies = await all_cookies(tab)
    return any(cookie["name"] == "cf_clearance" for cookie in cookies)


async def renew():
    browser_path = os.environ.get("GG_GUIDE_FIREFOX_PATH") or find_browser()
    proxy = os.environ.get("GG_GUIDE_BROWSER_PROXY")
    if proxy and not PROXY.fullmatch(proxy):
        raise ValueError("GG_GUIDE_BROWSER_PROXY must be a local SOCKS5 endpoint")

    profile_directory = Path(tempfile.mkdtemp(prefix="gogon-guide-clearance-"))
    prepare_browser_environment(profile_directory)
    browser = None
    try:
        browser = await asyncio.to_thread(
            FirefoxSession(browser_path, profile_directory, proxy=proxy).start, GUIDE_URL)
        tab = browser
        await verify_until(tab, profile_directory, lambda: guide_is_loaded(tab), VERIFICATION_SECONDS,
                           not_reached="Guide verification did not reach guide content")

        cookies = await all_cookies(tab)
        clearance = next((cookie["value"] for cookie in cookies if cookie["name"] == "cf_clearance"
                          and cookie["domain"].lstrip(".") in ("fallensword.com", "guide.fallensword.com")), None)
        identity = user_agent()
        if not clearance or not CLEARANCE.fullmatch(clearance):
            raise ValueError("Guide verification produced no usable clearance")
        if not isinstance(identity, str) or not 1 <= len(identity) <= 300 \
                or any(ord(character) < 32 or ord(character) == 127 for character in identity):
            raise ValueError("Guide browser produced an invalid user agent")
        print(json.dumps({"clearance": clearance, "userAgent": identity}), flush=True)
    finally:
        if browser is not None:
            await asyncio.to_thread(browser.stop)
        await asyncio.sleep(1)
        for attempt in range(5):
            try:
                shutil.rmtree(profile_directory)
                break
            except PermissionError:
                if attempt == 4:
                    raise
                await asyncio.sleep(1)


if __name__ == "__main__":
    asyncio.run(asyncio.wait_for(renew(), timeout=90))