# Arena History tracker

Status: implemented (pending review)
Related: specs/tasks/2026-12-arena.md, specs/game-monitors.spec.yaml
Target files: app_modules/ArenaHistory.js, _gg_data/handler/arenaTrackerStore.js, _gg_data/migrations/029_arena_tracker.mjs,
arena/server.mjs, arena/public/history.html, arena/public/history.js, tests/arena/tracker.test.mjs

## Owner decisions (2026-12-31)

- A fourth part next to No Moves, With Moves and PvP: Arena History. It replaces typing results in.
- Every player in standard arenas is tracked, registered on the site or not. Novice arenas (game type 0, 4 players) are not.
- An arena type is its players (8 or 16), specials (moves), Hell Forge, epics and max equip level.
- Per fight: combat ID, attacker and defender (ID and name), attacker won or not. The last combat ID is the final.
- Fights are stored turn by turn only for players whose ID is entered in a site account, together with the arena.
- The account's owner enters the player ID at any time; the master user can edit anyone's.
- Which saved setup was worn is chosen per arena; the result comes from the arena. Entries recorded before are kept.

## Acceptance criteria

- AC-1: Every 10 minutes the list of finished arenas is read (the game gives the last 200) and only arenas not stored yet are fetched, oldest first.
- AC-2: An arena is stored whole or not at all: players minus one fights, each valid. Otherwise it is tried again in the next run.
- AC-3: At most 60 requests per run after the list, 2 seconds apart. Three failures in a row end the run. An account switch or shutdown stops it.
- AC-4: A fight that cannot be read turn by turn is given up after 5 tries.
- AC-5: Any signed-in user sees every player's record, filtered by arena type, the newest 500 arenas and the stored fights.
- AC-6: Setups worn and account data stay private to the account and the master user.

## Known limits

- If the bot is off while more than 200 arenas end, the ones that left the game's list are lost.
- Entering a player ID also reads that player's stored arenas from before, as long as the game still gives the fights.
- The ranking adds up all fights on each request: 3.3 s with 700,000 fights on MySQL 8.4 on the dev machine.
