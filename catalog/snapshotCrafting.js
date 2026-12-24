const STATS = ['attack', 'defense', 'armor', 'damage', 'hp'];

/** Converts the fsdatabase snapshot's crafting ranges ({ attackRange: "12 - 120" }) to the catalog shape.
 * @param {object|null|undefined} crafting Snapshot field.
 * @returns {object|null} { attack: { min, max } } for the stats a craft can raise, or null.
 */
export function snapshotCrafting(crafting) {
    const entries = STATS.flatMap(stat => {
        const range = String(crafting?.[`${stat}Range`] ?? '').match(/^(\d{1,9}) - (\d{1,9})$/);
        return range ? [[stat, { min: Number(range[1]), max: Number(range[2]) }]] : [];
    });
    return entries.length ? Object.fromEntries(entries) : null;
}
