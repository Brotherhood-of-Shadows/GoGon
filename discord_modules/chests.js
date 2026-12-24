// discord_modules/chests.js - specs/tasks/2026-12-chest-spawns.md
// /chests: the realms where a chest was found, or the chests found in a realm, most found first.
import { SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getConnection } from '../_gg_data/handler/gg_database.js';
import { getSetting } from '../config/runtime.mjs';

const MAX_ROWS = 25;
const MAX_SPOTS = 3;
const MAX_LENGTH = 3800; // Discord refuses descriptions over 4096 characters
const COLUMNS = { name: 'chest_name', realm: 'realm_name' };

/** The /chests slash command. */
export const chestsCommand = new SlashCommandBuilder()
    .setName('chests')
    .setDescription('Where a chest was found, or which chests were found in a realm.')
    .addStringOption(o => o.setName('name').setDescription('Chest name').setAutocomplete(true).setMaxLength(100))
    .addStringOption(o => o.setName('realm').setDescription('Realm name').setAutocomplete(true).setMaxLength(100));

const query = async (sql, params) => (await getConnection()).query(sql, params);

/** Suggests recorded chests or realms containing the typed text, most found first. @returns {Promise<void>} */
export async function handleChestsAutocomplete(interaction) {
    const { name: option, value } = interaction.options.getFocused(true);
    const typed = value.trim().toLowerCase();
    const rows = await query(`SELECT ${COLUMNS[option]} AS name, COUNT(*) AS times FROM chest_spawns GROUP BY ${COLUMNS[option]} ORDER BY times DESC, name`);
    const names = new Map(); // old and new alerts may write a realm in different case
    for (const { name } of rows) {
        const key = name.toLowerCase();
        if (key.includes(typed) && name.length <= 100 && !names.has(key)) names.set(key, name);
    }
    await interaction.respond([...names.values()].slice(0, 25).map(name => ({ name, value: name })));
}

/** Answers /chests. @returns {Promise<void>} */
export async function handleChestsCommand(interaction) {
    await interaction.deferReply();
    const [chest, realm] = ['name', 'realm'].map(option => interaction.options.getString(option)?.trim().toLowerCase());
    if (!chest && !realm) {
        await interaction.editReply('❌ Choose a chest name, a realm, or both.');
        return;
    }
    const filters = [chest && 'LOWER(chest_name) = ?', realm && 'LOWER(realm_name) = ?'].filter(Boolean).join(' AND ');
    const spots = await query(`SELECT chest_name, realm_name, x, y, COUNT(*) AS times FROM chest_spawns WHERE ${filters}
        GROUP BY chest_name, realm_name, x, y ORDER BY times DESC, x, y`, [chest, realm].filter(Boolean));
    if (!spots.length) {
        await interaction.editReply('❌ Nothing recorded for that. Pick from the suggestions.');
        return;
    }
    const levels = new Map((await query('SELECT name, min_level FROM realms WHERE name IS NOT NULL AND min_level IS NOT NULL'))
        .map(row => [row.name.toLowerCase(), Number(row.min_level)]));
    const levelOf = name => levels.get(name.toLowerCase());

    const groups = new Map();
    for (const { x, y, ...spot } of spots) {
        const name = chest ? spot.realm_name : spot.chest_name;
        const key = name.toLowerCase();
        const group = groups.get(key) ?? { name, times: 0, spots: [], level: chest ? levelOf(name) : undefined };
        group.times += Number(spot.times);
        if (x >= 0) group.spots.push(`(${x}, ${y})${spot.times > 1 ? ` ×${spot.times}` : ''}`); // -1: an old alert without coordinates
        groups.set(key, group);
    }
    const ranked = [...groups.values()].sort((a, b) => b.times - a.times || (a.level ?? Infinity) - (b.level ?? Infinity) || a.name.localeCompare(b.name, 'en'));
    const total = ranked.reduce((sum, group) => sum + group.times, 0);

    const lines = [];
    if (chest) {
        const found = ranked.flatMap(group => (group.level === undefined ? [] : Array(group.times).fill(group.level))).sort((a, b) => a - b);
        const at = part => found[Math.floor((found.length - 1) * part)];
        if (found.length) lines.push(`Realm levels **${at(0)}–${at(1)}**${found.length >= 8 ? `, half of the finds in **${at(0.25)}–${at(0.75)}**` : ''}`, '');
    }
    const header = lines.length;
    for (const [i, group] of ranked.slice(0, MAX_ROWS).entries()) {
        const places = group.spots.slice(0, MAX_SPOTS).join(' ') + (group.spots.length > MAX_SPOTS ? ` +${group.spots.length - MAX_SPOTS}` : '');
        const line = [`**${i + 1}.** ${escapeMarkdown(group.name)}`, chest && `Level ${group.level ?? '?'}`, `${group.times} found`, places].filter(Boolean).join(' • ');
        if (lines.join('\n').length + line.length > MAX_LENGTH) break;
        lines.push(line);
    }
    const shown = lines.length - header;
    const site = getSetting('GG_SITE_URL').trim();
    if (site) lines.push('', `[Open on the GoGon site](${site}chests?${chest ? 'chest' : 'realm'}=${encodeURIComponent(chest ? spots[0].chest_name : spots[0].realm_name).replace(/[()]/g, c => (c === '(' ? '%28' : '%29'))})`);
    const title = chest ? spots[0].chest_name : `${spots[0].realm_name} • Level ${levelOf(spots[0].realm_name) ?? '?'}`;
    const [one, many] = chest ? ['realm', 'realms'] : ['kind of chest', 'kinds of chest'];
    const count = `${ranked.length} ${ranked.length === 1 ? one : many}`;
    await interaction.editReply({ embeds: [{
        title: escapeMarkdown(title),
        color: 15466240,
        description: lines.join('\n'),
        footer: { text: `${total} found, ${count}${shown < ranked.length ? `; top ${shown} shown` : ''}` },
    }] });
}
