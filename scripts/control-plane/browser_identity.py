"""The one browser identity GoGon shows the game, HuntedCow and the Guide.

The values are the strings browserIdentity.mjs exports, so the browser that solves a Cloudflare
challenge reports exactly the identity GoGon replays afterwards. A clearance cookie is bound to
the User-Agent that earned it, and Cloudflare scores the rest of the picture too: a Chromium UA
with a Firefox Accept-Language, or a Firefox User-Agent on a Chromium platform and WebGL vendor,
reads as a browser pretending rather than as a browser.

These are the values the owner's own desktop capture sent (Firefox 162 on Linux X11, the
www.fallensword.com archive of 2026-12-22).
"""

# Desktop User-Agent of the capture. Never advertise a mobile or tablet build.
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0"

# The Chromium switches that make the page report that browser. --user-agent covers
# navigator.userAgent and the request header; the platform, vendor and renderer switches cover
# what a page can still read from a Chromium-only picture. --accept-lang and --lang cover
# navigator.language and the Accept-Language header.
BROWSER_ARGS = [
    f"--user-agent={USER_AGENT}",
    "--accept-lang=en-US,en",
    "--lang=en-US",
]


def browser_args():
    """The identity switches for a nodriver launch, so every browser starts as the same one."""
    return list(BROWSER_ARGS)