# Keep every chest found and where it spawned

Status: implemented (pending review)
Project: specs/project.yaml
Related domains: specs/game-monitors.spec.yaml, specs/discord-integration.spec.yaml, specs/data-storage.spec.yaml
Target files: _gg_data/migrations/027_chest_spawns.sql, app_modules/chestHistory.js, app_modules/Crates.js, discordBot.mjs, discord_modules/chests.js, config/registry.mjs

Owner request, 2026-12-24: the Guide does not say where chests spawn, so learn it from the chests found.

- AC-1: every new chest is stored with its realm, coordinates and time, without a limit. The 100-ID list only prevents repeated alerts.
- AC-2: the history of `GG_CRATES_CHANNEL_ID` is read once per channel, and continues where it stopped after a restart.
- AC-3: a chest seen both in Discord and in the game is stored once.
- AC-4: the player who found the chest is not stored.
- AC-5: `/chests name:` suggests recorded chests and lists the realms, with their coordinates, where that chest was found most.
- AC-6: alerts before September 2025 name the realm but no coordinates; they count for the realm only.
- AC-7: `/chests` shows each realm's level and the level range of a chest's finds; `/chests realm:` lists the chests found in a realm.

Not included: a dashboard page that shows the spawns.
