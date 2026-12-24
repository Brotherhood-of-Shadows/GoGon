// scripts/requeue_guide_details.mjs - specs/tasks/2026-12-arena.md
// Before 2026-12-24 the Guide parsers lost item Defense and Damage, potion levels, creature
// descriptions and part of some stairway names, and finished pages are never read again. This queues
// the pages the fixed parsers have not read yet; stored data stays until each new read replaces it.
// CatalogSync reads them one every 3 seconds, creatures before items, so queue the items first:
//   docker compose run --rm gogon node scripts/requeue_guide_details.mjs item
//   docker compose run --rm gogon node scripts/requeue_guide_details.mjs creature realm
import { pathToFileURL } from 'node:url';
import { closeDatabase, getConnection } from '../_gg_data/handler/gg_database.js';

// guideSections is stored by every read of the fixed parsers, even when it is empty.
const UNREAD = {
    item: 'SELECT id FROM items WHERE guideSections IS NULL',
    creature: 'SELECT id FROM creatures WHERE guideSections IS NULL',
    realm: 'SELECT id, connections FROM realms',
};
const isCut = name => String(name).includes('(') && !String(name).includes(')');

/**
 * @param {{query: Function, transaction: Function}} db Migrated MySQL client.
 * @param {string} kind item, creature or realm.
 * @returns {Promise<number>} Finished pages queued for another read; safe to repeat.
 */
export async function requeueGuideDetails(db, kind) {
    if (!Object.hasOwn(UNREAD, kind)) throw new Error('Name the kinds to queue: item, creature, realm.');
    return db.transaction(async tx => {
        const rows = (await tx.query(UNREAD[kind])).filter(row => kind !== 'realm' || JSON.parse(row.connections ?? '[]').some(target => isCut(target.targetRealmName)));
        let queued = 0;
        for (let i = 0; i < rows.length; i += 500) {
            const ids = rows.slice(i, i + 500).map(row => row.id);
            queued += (await tx.query(`UPDATE catalog_guide_ids SET detail_status = 'pending', next_detail_at = ?
                WHERE entity_kind = ? AND detail_status = 'ok' AND entity_id IN (${ids.map(() => '?').join(', ')})`, [new Date().toISOString(), kind, ...ids])).affectedRows;
        }
        return queued;
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const kinds = process.argv.slice(2);
        if (!kinds.length) throw new Error('Name the kinds to queue: item, creature, realm.');
        const db = await getConnection();
        for (const kind of kinds) console.log(`${await requeueGuideDetails(db, kind)} ${kind} pages queued for another Guide read.`);
    } finally { await closeDatabase(); }
}
