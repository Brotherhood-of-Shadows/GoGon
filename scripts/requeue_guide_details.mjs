// scripts/requeue_guide_details.mjs - specs/tasks/2026-12-guide-shops-sorting.md
// Before migration 026 the Guide parsers lost item Defense and Damage, potion levels, creature
// descriptions, realm maps, relic stats and quest rewards, and finished pages are never read again.
// This queues the pages last read before that; stored data stays until each new read replaces it.
// CatalogSync reads one page every 3 seconds, creatures before items, so queue the items first:
//   docker compose run --rm gogon node scripts/requeue_guide_details.mjs item
//   docker compose run --rm gogon node scripts/requeue_guide_details.mjs creature realm relic quest
import { pathToFileURL } from 'node:url';
import { closeDatabase, getConnection } from '../_gg_data/handler/gg_database.js';

const KINDS = ['item', 'creature', 'realm', 'relic', 'quest'];

/**
 * @param {{query: Function}} db Migrated MySQL client.
 * @param {string} kind One of KINDS.
 * @returns {Promise<number>} Finished pages queued for another read; safe to repeat.
 */
export async function requeueGuideDetails(db, kind) {
    if (!KINDS.includes(kind)) throw new Error(`Name the kinds to queue: ${KINDS.join(', ')}.`);
    const [{ applied_at: cutoff }] = await db.query("SELECT applied_at FROM schema_migrations WHERE version = '026_guide_shops.mjs'");
    return (await db.query(`UPDATE catalog_guide_ids SET detail_status = 'pending', next_detail_at = ?
        WHERE entity_kind = ? AND detail_status = 'ok' AND detail_checked_at < ?`, [new Date().toISOString(), kind, cutoff])).affectedRows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const kinds = process.argv.slice(2);
        if (!kinds.length) throw new Error(`Name the kinds to queue: ${KINDS.join(', ')}.`);
        const db = await getConnection();
        for (const kind of kinds) console.log(`${await requeueGuideDetails(db, kind)} ${kind} pages queued for another Guide read.`);
    } finally { await closeDatabase(); }
}
