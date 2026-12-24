// arena/chests.mjs - specs/tasks/2026-12-gogon-site.md
// Every chest found, joined with the Guide's realms, for the chests page.

/**
 * @param {{query: Function}} db Migrated MySQL client.
 * @returns {Promise<Array<{chest: string, realm: string, realmId: number|null, level: number|null, found: number, last: string, spots: Array<[number, number, number]>}>>}
 *   One row per chest and realm. last is the newest find; spots are [x, y, times], most found first, without finds whose coordinates are unknown.
 */
export async function chestIndex(db) {
    const realms = new Map((await db.query('SELECT id, name, min_level FROM realms WHERE name IS NOT NULL')).map(row => [row.name.toLowerCase(), row]));
    const pairs = new Map(); // old and new alerts may write a realm in different case
    for (const { chest_name: chest, realm_name: realm, x, y, times, last } of await db.query(
        `SELECT chest_name, realm_name, x, y, COUNT(*) AS times, MAX(found_at) AS last FROM chest_spawns
         GROUP BY chest_name, realm_name, x, y ORDER BY times DESC, x, y`)) {
        const key = `${chest}\n${realm.toLowerCase()}`;
        const known = realms.get(realm.toLowerCase());
        const pair = pairs.get(key) ?? { chest, realm: known?.name ?? realm, realmId: known ? Number(known.id) : null, level: known?.min_level ?? null, found: 0, last, spots: [] };
        pair.found += Number(times);
        if (last > pair.last) pair.last = last;
        if (x >= 0) pair.spots.push([Number(x), Number(y), Number(times)]);
        pairs.set(key, pair);
    }
    return [...pairs.values()];
}
