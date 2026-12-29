# One GoGon site: arena, chests and guide

Status: implemented (pending review)
Project: specs/project.yaml
Related domains: specs/catalog-sync.spec.yaml, specs/discord-integration.spec.yaml
Target files: arena/, catalog/catalogReader.js, gateway/, compose.public.yaml, discord_modules/, config/registry.mjs

Owner decisions, 2026-12-24: everything lives under `/gogon`, behind the account made on Discord. The rule for
every page is to keep it simple: its users are not technical.

- AC-1: `/gogon/arena`, `/gogon/chests` and `/gogon/guide` share one sign-in; `/arena/` links redirect.
- AC-2: `/gogon-register`, `/gogon-recovery` and `/gogon-delete` replace the `/arena-` commands; accounts are kept.
- AC-3: the chests page answers in words where to look for a chest and what a realm gives, with levels from the Guide.
- AC-4: the guide page filters and sorts every kind by any stored stat, type, enhancement (own or set bonus) or related name, with lists to pick from except for names and numbers, highest first unless changed.
- AC-5: a list is read from MySQL at most every 10 minutes and filtered in the browser.
- AC-6: view preferences stay in the browser's local storage; they can be lost without harm.
- AC-7: the chests page plans a route: teleport to an area, walk up to 8 connected realms, return and repeat, ranked by past finds within the typed levels, showing each realm's level and the way from the realm before it, for normal chests (default), normal and event chests, event chests only, or one chest.
- AC-8: a started route is kept in the account (at most 200): realms are ticked, chests counted per realm, and routes compared by chests per 100 realms checked.
- AC-9: item names use the game's rarity colours; creatures are coloured by rank, and chests by the key that opens them (the key's "Can Open" section in the Guide).
