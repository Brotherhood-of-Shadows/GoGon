# GoGon deployment (Docker Compose)

This guide covers the private container deployment defined by `control-plane-v1` (CTRL-TASK-006,
AC-CTRL-005) and `data-storage-v1` 2.0.0 (DATA-TASK-008). GoGon runs as a non-root user on Node 22
with a read-only root filesystem. Its database is the bundled `mysql` service (MySQL 8.4), which
publishes no port and keeps its data in the named volume `gogon-mysql`. The owner dashboard is
published on `127.0.0.1` only.

## 1. Prepare `.env`

Copy `.env.example` to `.env` and fill in the game, Discord, and webhook values. Then add the four
control-plane bootstrap values. Never commit `.env` or paste it into tickets or chats.

```sh
node scripts/control-plane/generate-secrets.mjs      # prints GG_CONTROL_SESSION_SECRET and GG_CONTROL_ENCRYPTION_KEY
node scripts/control-plane/hash-password.mjs         # prompts for the dashboard password; prints GG_ADMIN_PASSWORD_HASH
```

```dotenv
GG_ADMIN_USERNAME=owner
GG_ADMIN_PASSWORD_HASH=scrypt$32768$8$1$...          # never the plaintext password
GG_CONTROL_SESSION_SECRET=...
GG_CONTROL_ENCRYPTION_KEY=...                        # back this up: stored account profiles need it
GG_CONTROL_PORT=8787
```

Also set the MySQL account. The `mysql` service creates it on its first start, and GoGon connects with
it. Compose refuses to start while `GG_MYSQL_PASSWORD` is empty.

```dotenv
GG_MYSQL_USER=gogon
GG_MYSQL_PASSWORD=...                                # a long random value; never reused elsewhere
GG_MYSQL_DATABASE=gogon
```

If any of these values is missing or invalid, or MySQL cannot be reached, the container exits before
the game login and never opens the dashboard port. It "fails closed".
`GG_CONTROL_ENCRYPTION_KEY_PREVIOUS` is only for key rotation. Keep an existing encryption key rather
than generating a replacement for an already configured database. Guide clearance can be entered later
in the dashboard Settings tab; it is not a bootstrap `.env` requirement.

When HuntedCow challenges game SSO, the container uses the same temporary VPS Firefox verification
environment as Guide discovery. The browser presents the one identity GoGon uses everywhere (see
`scripts/control-plane/browser_identity.py`); GoGon keeps the resulting HuntedCow cookies and that
identity only in the running process, then submits the account form and follows the game redirect. A
verification failure is logged as a HuntedCow browser error; it does not mean the account password was rejected.
Sign-in then pauses for 15 minutes, doubling to at most 4 hours while it keeps failing. Boot waits in the
same process (the dashboard and bot start once signed in); restarting the container tries again at once.

The game session itself is kept across restarts: after each validated login its game cookies are saved in
MySQL (`game_session`), encrypted with `GG_CONTROL_ENCRYPTION_KEY` and tied to the account. Boot resumes
them when the game still accepts them (the game issues them for 7 days, owner capture 2026-12-22) and only otherwise signs in through HuntedCow.

To supply a session yourself, sign in to the game in a browser **with the same account as the active GoGon
profile** (GoGon does not check whose session it is) and put its `fsId` and `fsSessionKey` cookies in
`cookies.bootstrap.json` next to `compose.yaml`:
`[{"name": "fsId", "value": "...", "domain": ".fallensword.com", "secure": true}, {"name": "fsSessionKey", "value": "...", "domain": ".fallensword.com", "secure": true}]`.
Do not log out in that browser afterwards. Treat the file like a password. Mount it with a `compose.override.yaml`, readable by the container's user (UID 1000):

```yaml
services:
  gogon:
    volumes:
      - ./cookies.bootstrap.json:/app/cookies.bootstrap.json:ro
```

Once GoGon has signed in, the saved session replaces it; remove both files.
Timeout errors include the last browser stage (startup, navigation, verification, account-form wait,
or result extraction) and the last recognized page category when available. These labels contain no
cookies, credentials, page content or token-bearing URLs. A successful manual login elsewhere makes a
general outage less likely but does not establish that the VPS browser can complete verification.
Browser recovery also streams `[GoGon_SSO_DEBUG]` lines with elapsed milliseconds and `start`,
`done`, `interrupted`, or `observed` events. These cover screenshot capture/read, image matching,
clicks, page reads, navigation and cleanup. The last `start` without a `done`, or
the first interrupted inner operation, locates a stalled call. Page observations carry their own
timestamps and can precede a stall; they are not a screenshot of the page at timeout. When reporting
a failure, include the debug lines from that login attempt and its final error. No debug flag is needed.
HuntedCow and the Guide show the same light-themed Cloudflare widget. It first shows
"Verifying..." (more than 12 seconds on the VPS) before its checkbox appears; it may also pass
without a click. For up to 70 seconds both browser helpers poll every 1.5 seconds through the
shared `challenge_browser.verify_until`: it returns as soon as the account form (or Guide content) loads, otherwise it
screenshots the page and clicks the checkbox once an image template matches (at most twice). It
never searches the page or its frames by label text, which used to stall while the widget was
still verifying (`browser_lookup_timeout`). `sso-checkbox-template.png` is cut from an
earlier container Chromium rendering of the widget: its fonts differ from a desktop browser, and the
dark Guide template never matches the light widget. A visible checkbox scores 1.0 and the
verifying spinner about 0.6, against a 0.75 threshold. `checkbox_missing` now means no checkbox
appeared within 70 seconds; `account_page_timeout` means clicks did not lead to the account form.
If Cloudflare changes the widget, replace the template with a crop of the new rendering, centred on
the checkbox. A Guide renewal that finds no checkbox fails the same way and its lease backs off.
On a failed SSO attempt, the latest verification screenshot is retained as
`/var/lib/gogon-sso-debug/last-failure.png`. Compose mounts a private named volume at this path so
the latest PNG survives container restarts; browser profiles and cookies remain temporary. The
image is the last poll before the failure, not necessarily the page at timeout. Only the latest bounded PNG is kept,
with owner-only file permissions; failures to save it never replace the original login error.
Captures are PNG. The diagnostic saver
still detects the actual bytes and converts a JPEG copy into a real PNG after failure. The original capture used by the helper is preserved. Save-result logs distinguish a
missing source, unsupported/undecodable image, size limit, permission problem, read-only directory,
and other file I/O failures.
After the log says `failure screenshot saved`, copy it from the VPS project directory:

```sh
docker compose run --rm --no-deps -T --entrypoint cat gogon \
  /var/lib/gogon-sso-debug/last-failure.png > sso-last-failure.png
```

This uses a short-lived file-copy container to read the volume during the main container's restart
loop. Inspect that image to see what the browser displayed at its last poll. A successfully
completed screenshot or image-match operation does not establish that a verification control was
found or that the browser completed verification.

## 2. Build and start

```sh
docker compose build
docker compose up -d
docker compose ps          # both services should become "healthy"; gogon waits for mysql
docker compose logs -f gogon
```

GoGon applies its schema migrations on start. The database starts empty.

## 3. Load the game reference data

Items, creatures, realms, and relics are not copied from the old SQLite database. Load them once
after the first start, and again whenever the game updates them:

```sh
docker compose run --rm gogon node scripts/populate_db.mjs
```

This replaces only the reference tables. Dedupe history, settings, account profiles, and the audit
log are kept. Until it runs, alerts show IDs where they would show item, creature, or realm names.

Once the catalog has projected anything (section 6), `populate_db.mjs` refuses to run unless you pass
`--discard-catalog-projections`, because a full replace would throw that work away. After that point,
prefer the Catalog tab's staged seed, which changes rows only through confirmed, reversible promotions.

What `compose.yaml` enforces:

| Control | Setting |
| --- | --- |
| Dashboard only on the host's loopback | `ports: "127.0.0.1:${GG_CONTROL_PORT}:${GG_CONTROL_PORT}"` |
| Non-root user | `user: node` (the image also ends with `USER node`) |
| Read-only root filesystem | `read_only: true`, with `/tmp` as a 64 MB tmpfs |
| Persistent state | MySQL named volume `gogon-mysql`; gogon itself has no writable app path |
| Private database | `mysql` has no `ports:` and joins only the `internal: true` network `db` |
| No Linux capabilities | `cap_drop: [ALL]`, `no-new-privileges:true` (mysql: `no-new-privileges:true`) |
| Health check | loopback probe `http://127.0.0.1:3000/health` inside the container (not published) |

## 4. Open the dashboard

On the Docker host itself, open `http://127.0.0.1:8787/`.

From another machine, use an SSH tunnel. Do not change the port mapping to `0.0.0.0`:

```sh
ssh -N -L 8787:127.0.0.1:8787 you@docker-host
# then open http://localhost:8787/ on your machine
```

The dashboard only answers to the host names `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>`,
so keep the same port number on both ends of the tunnel. If you put it behind your own HTTPS proxy or VPN, set
`GG_CONTROL_COOKIE_SECURE=1`.

### Without a tunnel: the public address and the Logs tab

The public gateway can also serve the dashboard at `https://<public address>:8443/`, (`https://<public address>/gogon/admin`
leads there), with the same login plus a 6-digit code from Google Authenticator. Whoever
signs in controls the game account, so use a long password that you use nowhere else (a new one:
`docker compose run --rm --no-deps gogon node scripts/control-plane/hash-password.mjs`, then replace `GG_ADMIN_PASSWORD_HASH` in `.env`).
It needs `compose.public.yaml` and the default `GG_CONTROL_PORT` (8787).

Build the image and make a key for the app (`docker compose build gogon`, then
`docker compose run --rm --no-deps gogon node scripts/control-plane/totp-secret.mjs`). In Google Authenticator choose
**+**, **Enter a setup key**, type the key and keep "Time based". Add to `.env`:

```dotenv
GG_CONTROL_PUBLIC_URL=https://<public address>:8443/
GG_ADMIN_TOTP_SECRET=<the key>
```

```sh
docker compose up -d --build                             # gogon joins the gateway's network; starts the logs container
cd gateway && docker compose up -d --build caddy         # opens port 8443; the sites are down for some seconds
```

If the address does not open, allow TCP port 8443 in the VPS provider's firewall. To close it, remove the line and
run `docker compose up -d`: the address then answers "Unrecognized Host". The SSH tunnel works either way
and asks for no code, so it is the way back in after losing the phone: make a new key and replace it in `.env`.

The **Logs** tab shows the containers of GoGon and the gateway live. A separate `logs` container reads them,
because access to Docker's socket is access to the whole server; the dashboard only receives the lines, with stored secrets hidden.

## 5. Operating notes

- **Settings.** Every supported setting appears on the Settings tab with its source (`override`, `env`,
  or `default`) and reload mode. Hot settings apply on the next task run. Discord settings restart only the
  Discord client. `bootstrap` settings are `.env`-only: change them in `.env`, then run `docker compose up -d`.
- **Account profiles.** Credentials are encrypted with `GG_CONTROL_ENCRYPTION_KEY` (AES-256-GCM) and are never shown
  again. A switch pauses every module and flushes queued Discord messages, then signs in to the selected profile.
  Modules resume only after the sign-in is verified. If the sign-in fails, modules stay paused and no account
  is active until you retry or pick another profile.
- **Key rotation.** Stop GoGon. In `.env`, set `GG_CONTROL_ENCRYPTION_KEY_PREVIOUS` to the old key and
  `GG_CONTROL_ENCRYPTION_KEY` to a new one. Then run
  `docker compose run --rm gogon node scripts/control-plane/rotate-key.mjs`. It re-seals every secret in
  one MySQL transaction; if anything fails, nothing changes. Finally, remove the previous key and start
  GoGon again.
- **Backups.** No backup schedule is set up yet (an open decision). The database holds only ciphertext for
  credentials, tokens, and webhook URLs, so a dump is safe to store. Keep `GG_CONTROL_ENCRYPTION_KEY` in a
  separate safe place: a backup without the key cannot restore account profiles, and a key without the
  backup reveals nothing.
- **Audit log.** The Activity tab lists logins, denials, setting changes, and account switches. It records
  labels and keys only, never secret values.

### Discord `/guide`

`/guide item|creature|realm|master-realm|relic|quest|shop name:` looks entries up in GoGon's own MySQL
catalog; it never contacts guide.fallensword.com or the game. Typing in `name` autocompletes up to 25
matches. Replies are visible only to the person who asked: menus open related entries (drops, realms,
creatures, quests, relics, stairways, set pieces) in the same message, quests have stage buttons, and
**Share** posts the whole card to the channel without mentions: its menus and quest stage buttons
stay, so anyone can page through every stage or follow a link. Using them on the shared post opens a
private card for that person; the shared post itself never changes. A quest stage is laid out as
Requirements, Story and Reward; the parts are recovered from the stored stage text at display time,
so no re-scan is needed. Entries the catalog marks
incomplete carry a badge with the same reason wording as the Catalog tab. Menus keep working after a
restart. A database outage produces an ephemeral "Guide data is unavailable right now" and one
`[guide]` error line; slow or failed autocomplete logs a `[guide]` warning without the typed text.

`/guide browse item|creature|realm|master-realm|relic|quest|shop` lists catalog entries 10 per page,
lowest level first (relics and shops by realm) unless `sort` says otherwise. All filters are optional:

| Kind | Filters | `sort` (besides `Name`) |
| --- | --- | --- |
| item | `rarity`, `type`, `min-level`, `max-level` | level and every stat |
| creature | `class`, `type` (Champion, Elite, Titan...), `min-level`, `max-level` | level, XP, gold and every stat (highest value of the range) |
| realm | `master-realm`, `min-level`, `max-level` | level |
| master-realm | `min-level`, `max-level` | level |
| relic | `realm` | realm and every stat |
| quest | `realm`, `min-level`, `max-level` | level, XP reward, gold reward (summed over the stages) |
| shop | `realm` | realm |

Every kind also has `text`, which finds words anywhere in the stored page (an enhancement, a potion skill,
a drop, a quest reward, an item a shop sells), and `order`. Stats start highest first. `min-value` and
`max-value` limit the stat chosen in `sort`: `/guide browse creature min-level:6000 sort:XP min-value:100000`.

Rarity, type and class autocomplete from the values stored in the catalog; realm filters
autocomplete realm names. The list is private: ◀ ▶ page through it, the menu opens an entry as a new
private card, and **Share** posts the page to the channel with working paging and menu (used there,
they answer privately and leave the post unchanged). Incomplete entries are marked "⚠️ Incomplete";
the card shows why. Item type and level and creature class and level come from indexed columns that
migration 023 derives from the stored stats, so no re-scan is needed. Slow list clicks log
`Slow page item…` / `Slow share item…` warnings like the ones below; failures log
`Browse failed for <kind>` without the filters.

A button or menu that stays on its loading dots can be traced with the `[guide]` warnings:
`Slow stage quest: reached GoGon 2600 ms after the click, catalog read 12 ms, Discord answered in 180 ms…`
splits the wait into Discord delivering the click (or GoGon being busy), the MySQL read, and Discord
accepting the reply. A read still running 2 s after the click is acknowledged early ("acknowledged
early") so the click cannot fail; `Discord rejected the … response (10062 …)` means Discord had
already given up on it. If a click looks frozen and no warning appears, GoGon answered within 1.5 s and
the delay was in Discord or the Discord app.

### Discord `/about`

`/about` replies privately with GoGon's version and its license (GNU AGPL-3.0-or-later), with buttons
linking the source repository, the Terms of Use, the Privacy Policy and the license text. It is the
license's network-use source offer for Discord users, so keep the repository public and current with
what the VPS runs.

### GoGon site and `/gogon-register`, `/gogon-recovery`, `/gogon-delete`

The public site (`arena`, `chests` and `guide` pages, one login) is the `arena` service in `compose.public.yaml`. It publishes no port: the
public gateway (below) serves it at `/gogon/` over the shared `imob_proxy` network, and it receives only the
MySQL account and its own settings. Add to `.env`:

```dotenv
COMPOSE_FILE=compose.yaml:compose.public.yaml
GG_SITE_URL=https://<public address>/gogon/          # with the final slash
GG_ARENA_MASTER_DISCORD_ID=<your Discord user ID>    # this account sees everyone's history
```

If `.env` still has `GG_ARENA_URL`, replace that line: it is now `GG_SITE_URL`, and its path is `/gogon/`. After a
change to `gateway/`, rebuild the entrance with `cd gateway && docker compose up -d --build caddy`; the sites are
down for some seconds. Accounts are kept, and everyone signs in once more because the address changed.

Then start GoGon (it applies the migrations) and queue the items for a new Guide read:

```sh
docker network inspect imob_proxy >/dev/null 2>&1 || docker network create --internal imob_proxy
docker compose up -d --build
docker compose run --rm gogon node scripts/requeue_guide_details.mjs item
```

The fsdatabase snapshot and Guide reads made before 2026-12-24 have no Defense or Damage for any item, so
every item is read again: about 16,500 pages, one every 3 seconds, at least 14 hours. Until an item is read
the arena leaves it out, with its set, and shows how many are missing. When the items are done, run the
script again with `creature realm relic quest` (about 15,000 pages or more, over 12 hours) for creature
descriptions and spawn rates, realm maps, relic stats and quest rewards, which sorting needs. Shops are found by the
normal daily scan. To count the items left:

```sh
docker compose exec mysql sh -c 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u "$MYSQL_USER" "$MYSQL_DATABASE" -e "SELECT COUNT(*) AS items, SUM(COALESCE(JSON_TYPE(JSON_EXTRACT(stats, \"$.defense\")), \"NULL\") = \"NULL\") AS unread FROM items WHERE stat_type IN (\"Helmet\", \"Armor\", \"Gloves\", \"Boots\", \"Weapon\", \"Shield\", \"Ring\", \"Amulet\", \"Rune\")"'
```

### Public gateway

`gateway/` is the VPS's HTTPS entrance: Caddy on ports 80 and 443 routes `/imob/` and `/gogon/` (and on 8443 GoGon's dashboard, section 4), sends
old `/arena/` links to `/gogon/arena`, answers 404 to everything else, and certbot renews the certificate for the public IP. It is its own Compose
project, so updating GoGon or IMOB does not restart it. IMOB stays in its own project and must run with its
`compose.public.yaml`.

It took over from the cookbook project and keeps using cookbook's certificate volumes,
`cookbook_certbot_state` and `cookbook_ip_certificates`. **Never delete those two volumes.**

Prepare it while cookbook is still serving (nothing changes yet). Adjust the paths to your checkouts:

```sh
cd ~/GoGon/gateway
grep -E '^(PUBLIC_HOSTNAME|ACME_EMAIL)=' ~/cookbook/cookbook-deployment/.env > .env && chmod 600 .env
docker compose build
```

Switch. The sites are down between the two commands, normally for seconds. Cookbook itself goes offline;
its database and images are kept:

```sh
docker compose --project-directory ~/cookbook/cookbook-deployment stop caddy certbot
docker compose up -d
docker compose ps                                   # caddy turns healthy within about a minute
curl -fsS https://<public address>/imob/api/health
curl -fsS https://<public address>/gogon/api/health
```

To go back: `docker compose down`, then
`docker compose --project-directory ~/cookbook/cookbook-deployment start caddy certbot`. The two stacks must
never run together: they use the same ports and the same certificate state.

Check the certificate with `docker compose exec certbot cookbook-certbot status`, and rehearse a renewal
without touching it with `docker compose exec certbot cookbook-certbot dry-run`. If the VPS gets a new
address, certbot stops renewing; stop the gateway, change `PUBLIC_HOSTNAME`, replace the two certificate
volumes with empty ones of the same names and start it again. On a new server, create the two volumes and
the `imob_proxy` network first.

## 6. Catalog (`catalog-sync-v1`)

The Catalog tab keeps items, creatures, realms, and master realms current. It records where each value
came from, and every change it makes to the tables Discord reads can be rolled back.

- **Browse.** Search by kind and name. Each item and creature shows `complete` or `incomplete` with
  the reasons. Complete means its guide page was read and every drop it lists is in the catalog. It
  never means no other drop exists.
- **Item releases.** Save a Discord webhook for `#upcoming` in Settings → Webhooks → **Upcoming
  items (#upcoming)** (`GG_UPCOMING_WEBHOOK`), enable *CatalogSync* in Modules, and open Catalog →
  *Item releases*. Discovery starts after the highest catalog item ID unless you choose a starting
  ID. **Scan now** schedules a batch on the next CatalogSync tick; subsequent completed passes are
  due every 24 hours. It reads the game's `fetchitem.php` tooltips serially, three seconds apart,
  in batches of at most 50 requests. Gaps do not stop the scan: it continues through the last valid
  item ID plus ten, extending that boundary for each discovery. The next daily pass revisits the
  previously empty IDs after the last valid item. Progress survives restarts.

  Names, types, rarity, bonuses, enhancements, level, durability, set pieces and image URLs enter
  Catalog provisionally as **Incomplete**. Later Guide details can complete them; protected owner
  fields retain their values. Each new ID queues a Discord embed containing the collected data and
  item image in the same transaction as its catalog entry and cursor. Saved discovery IDs prevent
  repeated announcements on rewinds, after delivered notifications are pruned, or after account
  changes. Discord retries use the existing Notifications outbox. Transient errors, unknown HTML,
  login pages and challenges preserve progress; only a successful `Invalid Request` response means
  an unused ID. Known-item checks before and after a pass detect game maintenance.
  Modern and compact tooltips share type/stat handling with the Guide extractor. Resources, quest
  items, potions, recipes, components, containers, fragment stashes and equipment need no rarity
  field. Missing fields remain unknown; usage, recipe, ingredient, container and stash text, including
  compact detail tables up to two levels deep (potion buff lists), is retained in item details. A compact Min Level becomes the
  item level; the account-specific Recipe Known flag is dropped.

  An unrecognized tooltip keeps the cursor and shows its parser code in *Last response*. When the
  response holds several distinct `item-tip` tables (`multiple_item_tables`) or nested ones
  (`nested_item_tables`), it also shows each table's name, type, enclosing elements and preceding
  label. With the game's equipment comparison preference on, tooltips for the nine equippable item
  types come back as one table holding an `Item Details` section (the requested item) and an
  `Equipped Details` section (the character's equipped item of that slot). Discovery reads the
  `Item Details` item and ignores the equipped one; other item types are never compared.
  Long enhancement lists arrive as a two-column table nested inside the item's own table; both
  columns are read. A nested table with its own item header is still rejected.
  Identical repeated copies are accepted as one; any other multi-item layout is rejected rather
  than guessed. The latest unrecognized response is saved, with scripts, forms, links and
  non-layout attributes removed, as an owner-only file in the private debug volume:

  ```sh
  docker compose run --rm --no-deps -T --entrypoint cat gogon \
    /var/lib/gogon-sso-debug/last-item-tooltip.html > item-tooltip.html
  ```
  Recent discoveries lists newly queued releases; the known-item validation probe is excluded.
  The **Last response** line records the exact item ID and whether it was a known-item check or
  exploration, plus HTTP status, response category, byte count and a specific parser rejection code.
  This metadata survives restarts (migration 022); it contains no HTML, cookies or token-bearing
  URLs. Failed reads also produce `[Catalog Items]` log lines. A browser's rendered item HTML may
  differ from the worker's response, so use this line to identify the actual failing ID and phase.
- **Seed (optional, recommended first).** *Stage fsdatabase* downloads the same snapshot `populate_db.mjs`
  uses and records it without touching the serving tables. Promote each part in order: *Preview promotion*
  shows the exact row changes, and you type the phrase it shows to apply it. Promoted parts can be rolled
  back from *History & delete*.
- **Guide discovery.** Create a `guide_discovery` job in *Sync* and enable *CatalogSync* on the Modules
  tab. The server obtains guide clearance through its own Firefox on the VPS (DEC-CAT-026,
  `docs/huntedcow-automation-allowance.md`) whenever no clearance is available or a guide request
  is challenged: a real browser under Xvfb answers the Cloudflare check with real pointer
  motion, since HuntedCow does not exempt the VPS IP. It retries the interrupted page with the
  browser's clearance and the browser identity it reports. No workstation tunnel, extension, or
  owner click is part of scheduled operation.
  A saved guide clearance is used only when it belongs to the identity GoGon currently shows; otherwise
  the worker renews it. Renewed values live only in the worker process and never appear in logs or the dashboard.

  The server uses the existing guide lease planner and parsers: one page at a time, 3 s apart, at most
  50 per lease, with no daily request cap. One configurable schedule covers every kind: by default,
  every 24 hours it scans every index page until the guide repeats its final page and fills only new
  or incomplete details. Every ID is checked against required stored fields and completeness, even
  when the ID is old, its detail was read before, or it reappears on an existing page. This applies
  to creatures, items, realms/maps, master realms, relics and quests. A parsed detail alone is not
  enough to mark missing data complete. Fulfilled detail pages are skipped. Incomplete creature details take
  priority over remaining indexes so short-lived event entries can be saved promptly. Saved records
  remain when an entry disappears from the Guide. Existing snapshot item and creature IDs without
  verified Guide details are pending and due at once, like new IDs.

  Migration 016 extends Guide state to relics/quests and retains their existing realm/name serving
  identities while tracking Guide IDs separately. Their recognized detail sections are stored as
  structured text. Unknown layouts stay incomplete. These parsers are fixture-tested; live layout
  verification is pending because public Guide detail requests returned HTTP 403.

  Set **Guide scan interval (hours)** under Settings → Guide catalog (`GG_GUIDE_SCAN_INTERVAL_HOURS`,
  1–720 whole hours, default 24). Changes apply to the existing worker without restarting. **Scan Guide
  now** in Catalog → Sync schedules all index kinds immediately and preserves any active sweep and
  lease. The CatalogSync module must be enabled and the guide_discovery job resumed. The module's
  interval controls when the worker takes its next batch; the Guide scan interval controls when a
  completed index scan becomes due again. Scan duration depends on page counts, incomplete data,
  configured module interval, and Guide availability; scans run serially without overlap.
  The Guide table reports each kind's last scan result and last completed **index** scan; pending
  or failed detail pages remain incomplete even when an index is checked. Detail counts update
  through the dashboard state stream. A separate worker message shows the current challenge retry
  time: failed browser renewal waits five minutes (including when no initial clearance exists),
  while another challenge response after renewal uses the normal partial retry interval. A stored
  challenged row is the last recorded result for that kind, not proof of a continuous site outage.

  If browser verification fails after a
  challenged request, the lease stops without moving the successful checkpoint and the worker retries
  in five minutes. A page that remains challenged after verification retains the one-hour partial retry.
  A successful renewal continues the same leased page, so pending details can advance automatically.

  The earlier Tampermonkey relay and its stage-only tokens remain available for manual recovery; the
  scheduled server reader does not need an extension or a relay token.
  Manual relays should use the regenerated userscript version 1.0.8 for relic/quest detail and item crafting support.

  Relic and quest details follow the live Guide layouts (captured 2026-11-03). A relic stores its
  location, label/value statistics and Enhancements; a quest stores one section per stage with its
  minimum level, location, required item/kills and story, using the lowest stage level and the first
  stage's realm. Very long quest stories are shortened to the 12,000-byte record budget. Earlier
  versions rejected every live relic and quest page, so those IDs showed as failed or pending; they
  are read again at the next daily scan (failed) or when their retry backoff ends (pending).
- **Game jobs.** `observe_realm` needs one captured `fetchLocation` response before it can be enabled
  (DEC-CAT-019), so it is shown disabled with that reason. The legacy JSON `item_frontier` job remains
  unverified; daily *Item releases* uses the owner-supplied HTML tooltip contract independently.
  The *CatalogSync* module on the Modules tab is off by default.
- **History & delete.** Every run can be previewed for rollback. The preview is valid for 10 minutes,
  can be used once, and needs its exact phrase. Rollback restores the previous values, or removes rows
  the run created. Rolling back a guide run marks the guide details it read as unverified; the relay
  reads them again at their normal refresh, a week later, not at once.
