// discord_modules/chests.js - specs/tasks/2026-12-chest-spawns.md
// /chests: the realms and coordinates where a chest was found most often.
import { SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getConnection } from '../_gg_data/handler/gg_database.js';

const MAX_REALMS = 10;
const MAX_SPOTS = 5;

/** The /chests slash command. */
export const chestsCommand = new SlashCommandBuilder()
    .setName('chests')
    .setDescription('Where a chest was found most often.')
    .addStringOption(o => o.setName('name').setDescription('Chest name').setRequired(true).setAutocomplete(true).setMaxLength(100));

const chestNames = async () => (await (await getConnection()).query(
    'SELECT chest_name, COUNT(*) AS times FROM chest_spawns GROUP BY chest_name ORDER BY times DESC, chest_name')).map(row => row.chest_name);

/** Suggests stored chests containing the typed text, most found first. @returns {Promise<void>} */
export async function handleChestsAutocomplete(interaction) {
    const typed = interaction.options.getFocused().trim().toLowerCase();
    const names = (await chestNames()).filter(name => name.toLowerCase().includes(typed));
    await interaction.respond(names.slice(0, 25).map(name => ({ name, value: name })));
}

/** Answers /chests. @returns {Promise<void>} */
export async function handleChestsCommand(interaction) {
    await interaction.deferReply();
    const typed = interaction.options.getString('name', true).trim().toLowerCase();
    const chest = (await chestNames()).find(name => name.toLowerCase() === typed);
    if (!chest) {
        await interaction.editReply('❌ No chest with that name has been recorded. Pick one from the suggestions.');
        return;
    }
    const spots = await (await getConnection()).query(
        'SELECT realm_name, x, y, COUNT(*) AS times FROM chest_spawns WHERE chest_name = ? GROUP BY realm_name, x, y ORDER BY times DESC, realm_name, x, y', [chest]);
    const realms = new Map();
    for (const { realm_name: name, x, y, times } of spots) {
        const key = name.toLowerCase(); // old and new alerts may write a realm in different case
        const realm = realms.get(key) ?? { name, times: 0, spots: [] };
        realm.times += Number(times);
        if (x >= 0) realm.spots.push(`(${x}, ${y}) ×${times}`); // -1: an old alert without coordinates
        realms.set(key, realm);
    }
    const ranked = [...realms.values()].sort((a, b) => b.times - a.times);
    const total = ranked.reduce((sum, realm) => sum + realm.times, 0);
    const more = (count, max) => (count > max ? ` +${count - max} more` : '');
    await interaction.editReply({ embeds: [{
        title: escapeMarkdown(chest),
        color: 15466240,
        description: ranked.slice(0, MAX_REALMS).map((realm, i) =>
            `**${i + 1}. ${escapeMarkdown(realm.name)}**: ${realm.times} found\n${realm.spots.slice(0, MAX_SPOTS).join(' · ') || 'Coordinates not recorded'}${more(realm.spots.length, MAX_SPOTS)}`).join('\n'),
        footer: { text: `${total} found in ${ranked.length} realm${ranked.length === 1 ? '' : 's'}${ranked.length > MAX_REALMS ? `; top ${MAX_REALMS} shown` : ''}` },
    }] });
}
