// browserIdentity.mjs - The one browser identity GoGon shows the game, HuntedCow and the Guide.
// Cloudflare scores a request by the whole picture, not the User-Agent alone: a Chrome UA with no
// Client Hints, no Sec-Fetch-* and no Sec-GPC reads as a script. These values come from the owner's
// own desktop capture (Firefox 162 on Linux, www.fallensword.com archive of 2026-12-22) so the
// headers, the language list and the browser's reported identity always agree.
// The Python helpers in scripts/control-plane send exactly these strings to the page they solve.

/** Desktop User-Agent of the capture. Never advertise a mobile or tablet build. */
export const BROWSER_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0';

/**
 * The Firefox 162 default set, unchanged from the capture. Sec-Fetch-Site, Sec-Fetch-User,
 * Priority, Origin, Referer and TE differ per request, so each caller supplies them.
 */
export const BROWSER_LANGUAGE = 'en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7';
export const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
export const BROWSER_UPGRADE_INSECURE_REQUESTS = '1';
export const BROWSER_PRIVACY = '1';           // Sec-GPC: the capture sends it on every request

/**
 * The browser headers one navigation carries. `site` is the Sec-Fetch-Site of the request
 * (none | same-site | same-origin | cross-site) relative to the document that opened it.
 *
 * A navigation is a request whose target is a document: a direct open, a link, a form post or a
 * redirect, so it is a navigation whether or not it stayed on its own origin. The capture carries
 * `sec-fetch-user: ?1` on every one of them (a direct open with `sec-fetch-site: none`, the
 * cross-site SSO redirect, the same-origin login post) and on no other request, so the header
 * belongs on the navigation and not on the same origin.
 * @param {{ site: string, user?: string, referer?: string, accept?: string }} target
 */
export function navigationHeaders({ site, user = BROWSER_USER_AGENT, referer, accept = BROWSER_ACCEPT } = {}) {
  const headers = {
    'user-agent': user,
    'accept': accept,
    'accept-language': BROWSER_LANGUAGE,
    'upgrade-insecure-requests': BROWSER_UPGRADE_INSECURE_REQUESTS,
    'sec-gpc': BROWSER_PRIVACY,
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-site': site,
    'sec-fetch-user': '?1',
  };
  if (referer) headers.referer = referer;
  return headers;
}