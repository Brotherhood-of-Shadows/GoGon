"""The one browser identity GoGon shows the game, HuntedCow and the Guide.

The values are the strings browserIdentity.mjs exports, so the browser that solves a Cloudflare
challenge reports exactly the identity GoGon replays afterwards. A clearance cookie is bound to
the User-Agent that earned it, and Cloudflare scores the rest of the picture too.

These are the values the owner's own desktop capture sent (Firefox 162 on Linux X11, the
www.fallensword.com archive of 2026-12-22). ``bidi_page.PROFILE_PREFS`` applies the User-Agent and
language list to the verification browser's profile.
"""

# Desktop User-Agent of the capture. Never advertise a mobile or tablet build.
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0"

# The capture's Accept-Language header, down to the q-values. Firefox derives
# the same header from the language list in bidi_page.PROFILE_PREFS.
ACCEPT_LANGUAGE = "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7"
