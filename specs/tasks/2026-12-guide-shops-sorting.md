# Collect shops and sort every Guide list by any stored number

Status: implemented (pending review)
Project: specs/project.yaml
Related domains: specs/catalog-sync.spec.yaml, specs/discord-integration.spec.yaml, specs/data-storage.spec.yaml
Target files: _gg_data/migrations/026_guide_shops.mjs, catalog/, discord_modules/guide.js, scripts/requeue_guide_details.mjs, control-plane/public/

Owner request, 2026-12-24: collect shops, collect everything the Guide shows, and be able to list, for
example, creatures of level 6000 and above sorted by experience.

- AC-1: `shop` is a Guide kind like the others (index scan, details, completeness, dashboard, `/guide`).
- AC-2: `/guide browse creature min-level:6000 sort:XP` lists the highest XP first; entries without the
  value are last. This replaces the fixed sort of specs/tasks/2026-11-guide-browse.md.
- AC-3: every stored number of a kind is a sort choice; `min-value` and `max-value` bound the sorted number.
- AC-4: `text` finds any words stored from the page; `type` filters creatures by the rank in their name.
- AC-5: realm map places, relic stats, quest prerequisites and rewards, and drop locations are stored.
- AC-6: list buttons made before this change keep working.

Not included: the control-plane Browse tab keeps its name search; sorting is on Discord.
