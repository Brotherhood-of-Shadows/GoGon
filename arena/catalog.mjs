// arena/catalog.mjs - specs/tasks/2026-12-arena.md
// Turns catalog item rows into what the arena page needs: every equippable item with its perfect
// craft (the maximum of each crafting range) added, and the sets with their bonuses kept apart,
// because neither craft nor Hell Forge applies to a set bonus.

export const SLOTS = Object.freeze(['Helmet', 'Armor', 'Gloves', 'Boots', 'Weapon', 'Shield', 'Ring', 'Amulet', 'Rune']);
const STATS = Object.freeze({ att: 'attack', def: 'defense', arm: 'armor', dam: 'damage', hp: 'hp' });

// Staff items with about ten times normal stats and no drop, recipe or quest: nobody can own them.
const UNOBTAINABLE_SETS = new Set(['Blessings of the Cow Gods']);

// The enhancements that change a PvP fight, in the order of ENHANCEMENTS in public/pvp.js
const ENHANCEMENTS = ['Piercing Strike', 'Critical Hit', 'Dodge', 'Nullify', 'Reinforced Armor', 'First Strike', 'Duelist'];

const parse = json => { try { return JSON.parse(json) ?? {}; } catch { return {}; } };
const mapStats = value => Object.fromEntries(Object.entries(STATS).map(([short, long]) => [short, value(long)]));
// The fsdatabase snapshot escapes some apostrophes: Mentu\'s Set.
const cleanName = name => name.replaceAll("\\'", "'");
/** { enh: [% of each of ENHANCEMENTS] }, or {} without any, which keeps the list small. */
function enhOf(list) {
    const enh = ENHANCEMENTS.map(name => whole(Array.isArray(list) ? list.find(entry => entry?.name === name)?.value : 0));
    return enh.some(Boolean) ? { enh } : {};
}
const whole = value => (Number.isSafeInteger(value) ? value : 0);

// "Crystalline (Non-Repairable)" is Crystalline. The snapshot gives Super Elite pieces no rarity, and
// populate_db stores that as Common; no set is really Common.
const rarityOf = ({ rarity, setName }) => {
    const name = String(rarity ?? 'Common').replace(/ \(.*\)$/, '');
    return setName && name === 'Common' ? 'Super Elite' : name;
};

/**
 * @param {object[]} rows items rows: id, name, rarity, stats, enhancements, crafting, setId, setName, setBonuses.
 * @returns {{slots: string[], items: object[], sets: object[], unverified: number}} unverified counts items left out,
 *   with their sets, because their Defense or Damage is unknown: the fsdatabase snapshot lacks both, as do Guide reads before 2026-12-24.
 */
export function buildArenaCatalog(rows) {
    const items = [];
    const groups = new Map();
    let unverified = 0;
    for (const row of rows) {
        const stats = parse(row.stats);
        const slot = SLOTS.indexOf(stats.type);
        if (slot < 0 || !row.name || UNOBTAINABLE_SETS.has(row.setName) || !Number.isSafeInteger(stats.level)) continue;
        const crafting = parse(row.crafting);
        const known = Number.isSafeInteger(stats.defense) && Number.isSafeInteger(stats.damage);
        const craft = mapStats(stat => whole(crafting[stat]?.max));
        const item = { id: Number(row.id), name: cleanName(row.name), rarity: rarityOf(row), slot: SLOTS[slot], level: stats.level,
            ...mapStats(stat => whole(stats[stat]) + whole(crafting[stat]?.max)), ...enhOf(parse(row.enhancements)),
            ...(Object.values(craft).some(Boolean) ? { craft } : {}) }; // already in the stats; Epic Craft needs it apart
        if (known) items.push(item); else unverified++;
        if (!row.setName) continue;
        // Grouped by name: seeded rows have a set name but no set ID.
        if (!groups.has(row.setName)) groups.set(row.setName, []);
        groups.get(row.setName).push({ item, slot, known, bonuses: parse(row.setBonuses) });
    }
    const sets = [];
    for (const [name, pieces] of groups) {
        const mask = pieces.reduce((bits, piece) => bits | 1 << piece.slot, 0);
        // Two pieces for one slot means two sets share the name; one piece alone has no bonus.
        if (pieces.length < 2 || new Set(pieces.map(p => p.slot)).size !== pieces.length || !pieces.every(p => p.known)) continue;
        pieces.sort((a, b) => a.slot - b.slot);
        sets.push({ name: cleanName(name), level: Math.max(...pieces.map(p => p.item.level)), rarity: pieces[0].item.rarity, mask,
            slots: pieces.map(p => p.item.slot), pieces: pieces.map(p => p.item.id), bonus: mapStats(stat => whole(pieces[0].bonuses[stat])), ...enhOf(pieces[0].bonuses.enhancements) });
    }
    sets.sort((a, b) => a.level - b.level || a.name.localeCompare(b.name, 'en'));
    return { slots: [...SLOTS], items, sets: sets.map((set, id) => ({ id, ...set })), unverified };
}

/** The highest level of each buff on any potion. @param {Array<{guideSections: string}>} rows @returns {Object<string, number>} */
export function potionLevels(rows) {
    const levels = {};
    for (const row of rows) {
        const skills = parse(row.guideSections);
        const text = Array.isArray(skills) ? skills.find(section => section?.heading === 'Skills')?.text ?? '' : '';
        for (const [, name, level] of text.matchAll(/^(.+?) \(level (\d+)/gm)) levels[name] = Math.max(levels[name] ?? 0, Number(level));
    }
    return levels;
}
