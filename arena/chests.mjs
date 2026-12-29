// arena/chests.mjs - specs/tasks/2026-12-gogon-site.md
// Every chest found, joined with the Guide's realms, for the chests page.

import { canonicalImageUrl } from '../_gg_data/handler/mediaUrl.js';

/**
 * @param {{query: Function}} db Migrated MySQL client.
 * @returns {Promise<Array<{chest: string, key: string|null, realm: string, realmId: number|null, level: number|null, found: number, last: string, spots: Array<[number, number, number]>}>>}
 *   One row per chest and realm. key opens the chest. last is the newest find; spots are [x, y, times], most found first, without finds whose coordinates are unknown.
 */
export async function chestIndex(db) {
    const realms = new Map((await db.query('SELECT id, name, min_level FROM realms WHERE name IS NOT NULL')).map(row => [row.name.toLowerCase(), row]));
    const keys = new Map();
    for (const { name, guideSections } of await db.query(`SELECT name, guideSections FROM items WHERE guideSections LIKE '%"Can Open"%'`)) {
        const opens = list(guideSections).find(section => section?.heading === 'Can Open')?.text ?? '';
        for (const chest of opens.split('\n')) if (chest.trim()) keys.set(chest.trim().toLowerCase(), name);
    }
    const pairs = new Map(); // old and new alerts may write a realm in different case
    for (const { chest_name: chest, realm_name: realm, x, y, times, last } of await db.query(
        `SELECT chest_name, realm_name, x, y, COUNT(*) AS times, MAX(found_at) AS last FROM chest_spawns
         GROUP BY chest_name, realm_name, x, y ORDER BY times DESC, x, y`)) {
        const key = `${chest}\n${realm.toLowerCase()}`;
        const known = realms.get(realm.toLowerCase());
        const pair = pairs.get(key) ?? { chest, key: keys.get(chest.toLowerCase()) ?? null, realm: known?.name ?? realm, realmId: known ? Number(known.id) : null, level: known?.min_level ?? null, found: 0, last, spots: [] };
        pair.found += Number(times);
        if (last > pair.last) pair.last = last;
        if (x >= 0) pair.spots.push([Number(x), Number(y), Number(times)]);
        pairs.set(key, pair);
    }
    return [...pairs.values()];
}

// Old records miss the last ")" of an exit's name: "Fortress of Elya (Hall"
const exitName = name => String(name).toLowerCase().replace(/\)$/, '').trim();

/** Where each exit is on a realm's map. @returns {Array<[number, number]|null>} In the order of exits; null when the Guide page had no position. */
function exitSpots({ connections, map_objects: places }, exits) {
    const spots = new Map(list(places).filter(place => /^Stairway to /i.test(place?.name) && Number.isInteger(place.x) && Number.isInteger(place.y))
        .map(({ name, x, y }) => [exitName(name.slice(12)), [x, y]]));
    const names = new Map(list(connections).map(exit => [Number(exit?.targetRealmId), exitName(exit?.targetRealmName)]));
    return exits.map(id => spots.get(names.get(id)) ?? null);
}

const list = json => { try { const value = JSON.parse(json); return Array.isArray(value) ? value : []; } catch { return []; } };

/**
 * The Guide's map for planning a route: teleport areas (master realms) with the realms they open into, and every realm with its exits.
 * @param {{query: Function}} db Migrated MySQL client.
 * @returns {Promise<{areas: Array<{name: string, level: number, entries: number[], image: string|null}>, realms: Array<[number, string, number|null, number[], Array<[number, number]|null>]>}>}
 *   realms are [id, name, level, exits, where each exit is], short because there are thousands.
 */
export async function chestMap(db) {
    const areas = await db.query('SELECT name, min_level, connected_realms, imageUrl FROM master_realms WHERE name IS NOT NULL ORDER BY id');
    const realms = await db.query('SELECT id, name, min_level, connections, map_objects FROM realms WHERE name IS NOT NULL ORDER BY id');
    const ids = (json, key) => [...new Set(list(json).map(entry => Number(entry?.[key])).filter(Number.isSafeInteger))];
    const levels = new Map(realms.map(row => [Number(row.id), row.min_level]));
    return {
        // The Guide rarely gives an area's own level, so its lowest entry realm stands in; an area without entries cannot be used.
        areas: areas.map(row => ({ row, entries: ids(row.connected_realms, 'realmId').filter(id => (levels.get(id) ?? null) !== null) })).filter(({ entries }) => entries.length)
            .map(({ row, entries }) => ({ name: row.name, level: Number(row.min_level ?? Math.min(...entries.map(id => levels.get(id)))), entries, image: canonicalImageUrl(row.imageUrl) })),
        realms: realms.map(row => {
            const exits = ids(row.connections, 'targetRealmId');
            return [Number(row.id), row.name, row.min_level === null ? null : Number(row.min_level), exits, exitSpots(row, exits)];
        }),
    };
}
