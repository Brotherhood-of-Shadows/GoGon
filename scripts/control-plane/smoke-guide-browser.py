"""Verify Firefox starts under Xvfb and receives a real click, without network access."""

import asyncio
import tempfile
from pathlib import Path

import cv2
from bidi_page import FirefoxSession, find_browser
from guide_browser_environment import prepare_browser_environment

POINT = (213, 437)
PAGE = """<title>guide-browser-ready</title><body style="height:90vh">
<script>addEventListener('click', e => { document.title = `clicked ${e.screenX},${e.screenY}` })</script>"""


async def wait_for_title(browser, expected):
    title = ""
    for _ in range(60):
        title = await browser.title()
        if title.startswith(expected):
            return
        await asyncio.sleep(0.5)
    raise RuntimeError(f"Expected window title {expected!r}, last saw {title!r}")


async def main():
    if cv2.imread(str(Path(__file__).with_name("sso-checkbox-template.png"))) is None:
        raise FileNotFoundError("Checkbox template is unavailable")
    with tempfile.TemporaryDirectory(prefix="gogon-guide-smoke-", ignore_cleanup_errors=True) as directory:
        profile = Path(directory)
        prepare_browser_environment(profile)
        page = profile / "smoke.html"
        page.write_text(PAGE)
        browser = FirefoxSession(find_browser(), profile)
        try:
            browser.start(page.as_uri())
            await wait_for_title(browser, "guide-browser-ready")
            capture = profile / "smoke.png"
            await browser.save_screenshot(str(capture))
            if cv2.imread(str(capture)) is None:
                raise RuntimeError("Window capture is unreadable")
            await browser.move(*POINT, 0)
            await browser.press(*POINT)
            await wait_for_title(browser, "clicked %d,%d" % POINT)
        finally:
            browser.stop()


if __name__ == "__main__":
    asyncio.run(main())
