// 026_guide_shops.mjs - specs/tasks/2026-12-guide-shops-sorting.md
// Shops become a catalog kind: their table, and 'shop' in every entity_kind allow-list.
// Its applied_at is also the cutoff scripts/requeue_guide_details.mjs uses for pages read by the
// older parsers.
const KINDS = ['item', 'creature', 'realm', 'master_realm', 'relic', 'quest', 'shop'];
const TABLES = {
    catalog_guide_state: KINDS, catalog_guide_ids: KINDS, catalog_guide_leases: KINDS,
    catalog_field_states: KINDS, catalog_guide_field_updates: KINDS, catalog_observations: [...KINDS, 'relation'],
};

/** Safe to run again after an interruption.
 * @param {{query: Function}} client Migration connection.
 * @returns {Promise<void>}
 */
export async function up(client) {
    await client.query(`CREATE TABLE IF NOT EXISTS shops (
        id BIGINT NOT NULL PRIMARY KEY,
        name TEXT,
        imageUrl TEXT,
        realm_id BIGINT,
        location VARCHAR(32),
        items LONGTEXT,
        FOREIGN KEY (realm_id) REFERENCES realms (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
    for (const [table, kinds] of Object.entries(TABLES)) {
        const checks = await client.query(
            `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause FROM information_schema.TABLE_CONSTRAINTS tc
             JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
             WHERE tc.CONSTRAINT_SCHEMA = DATABASE() AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`, [table]);
        const current = checks.find(row => /entity_kind/.test(String(row.clause)));
        if (current && /shop/.test(String(current.clause))) continue;
        const drop = current ? `DROP CHECK \`${current.name}\`, ` : '';
        await client.query(`ALTER TABLE ${table} ${drop}ADD CONSTRAINT ${table}_shop_kind_chk CHECK (entity_kind IN (${kinds.map(kind => `'${kind}'`).join(', ')}))`);
    }
    await client.query('INSERT IGNORE INTO catalog_guide_state (entity_kind, updated_at) VALUES (?, ?)', ['shop', '1970-01-01T00:00:00.000Z']);
}
