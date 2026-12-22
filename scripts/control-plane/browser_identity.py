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
# navigator.userAgent and the request header; --accept-lang and --lang cover navigator.language
# and the Accept-Language header. The list is exactly the capture's header, so the two browsers
# agree down to the q-values.
ACCEPT_LANGUAGE = "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7"
BROWSER_ARGS = [
    f"--user-agent={USER_AGENT}",
    f"--accept-lang={ACCEPT_LANGUAGE}",
    "--lang=en-US",
]


# The picture a page can still read that the switches do not cover. navigator.webdriver is the
# loudest automation tell (CDP alone does not set it; --enable-automation does, and nodriver
# never passes it), and the plugin/mimeType picture of a real desktop Firefox is what the
# capture's widget scored against.
INIT_SCRIPT = """
(() => {
    if (!navigator.webdriver) Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    const define = (name, value) => { try { Object.defineProperty(navigator, name, { get: () => value }); } catch {} };
    define('hardwareConcurrency', 8);
    define('deviceMemory', 8);
    define('maxTouchPoints', 0);
    define('doNotTrack', 'unspecified');
    define('language', 'en-US');
    define('languages', ['en-US', 'en']);
    if (navigator.plugins && navigator.plugins.length >= 3) return;
    const plugin = (name, filename, count) => Object.assign(
        [name + ' Plugin', 'application/x-' + name.toLowerCase()], {
            name, filename, description: '', length: count,
            item: (index) => index < count ? { type: 'application/x-' + name.toLowerCase() } : null,
        });
    const plugins = [
        plugin('PDF Viewer', 'internal-pdf-viewer', 5),
        plugin('Chrome PDF Viewer', 'internal-pdf-viewer', 5),
        plugin('Chromium PDF Viewer', 'internal-pdf-viewer', 5),
        plugin('Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 5),
        plugin('WebKit built-in PDF', 'internal-pdf-viewer', 5),
    ];
    define('plugins', plugins);
    const mime = (type, suffixes, description) => Object.assign(
        [type + ' ' + suffixes, '.' + suffixes.split(',')[0]],
        { type, suffixes, description, enabledPlugin: plugins[0] });
    define('mimeTypes', [
        mime('application/pdf', 'pdf', 'Portable Document Format'),
        mime('text/pdf', 'pdf', 'Portable Document Format'),
        mime('text/webviewhtml', 'html', 'HTML Document'),
    ]);
})();
"""


def browser_args():
    """The identity switches for a nodriver launch, so every browser starts as the same one."""
    return list(BROWSER_ARGS)


def identity_init_script():
    """The page-side identity patch, applied to every new document before its own scripts run."""
    return INIT_SCRIPT