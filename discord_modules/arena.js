// discord_modules/arena.js - specs/tasks/2026-12-arena.md
// /gogon-register, /gogon-recovery and /gogon-delete manage accounts of the GoGon site. Logins and
// passwords are typed into a private modal, never as command options, which Discord shows in chat.
import { MessageFlags, ModalBuilder, ActionRowBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { getConnection } from '../_gg_data/handler/gg_database.js';
import { ArenaError, createArenaStore } from '../_gg_data/handler/arenaStore.js';
import { getSetting } from '../config/runtime.mjs';

const field = (id, label, min, max, placeholder) => new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short)
    .setRequired(true).setMinLength(min).setMaxLength(max).setPlaceholder(placeholder);
const login = () => field('login', 'Login', 3, 32, 'Letters, digits, - and _');
const password = label => field('password', label, 12, 128, 'At least 12 characters. Do not reuse your game password.');

const COMMANDS = {
    'gogon-register': {
        description: 'Create your account for the GoGon site: arena, chests and guide.', title: 'Create GoGon account',
        fields: () => [login(), password('Password')],
        async submit(store, userId, value) { return `✅ Account **${await store.register(userId, { login: value('login'), password: value('password') })}** created.`; },
    },
    'gogon-recovery': {
        description: 'Lost your GoGon site password? Set a new one.', title: 'New GoGon password',
        fields: () => [password('New password')],
        async submit(store, userId, value) { return `✅ New password set for **${await store.resetPassword(userId, value('password'))}**. You were signed out everywhere.`; },
    },
    'gogon-delete': {
        description: 'Delete your GoGon site account, setups and history.', title: 'Delete GoGon account',
        fields: () => [field('login', 'Type your login to delete everything', 3, 32, 'This cannot be undone')],
        async submit(store, userId, value) {
            await store.deleteAccount(userId, value('login'));
            return '🗑️ Your GoGon account, setups and history were deleted.';
        },
    },
};

export const arenaCommands = Object.entries(COMMANDS).map(([name, { description }]) => new SlashCommandBuilder().setName(name).setDescription(description));

/** Opens the command's modal. @param {object} interaction Slash command. @returns {Promise<void>} */
export async function handleArenaCommand(interaction) {
    const { title, fields } = COMMANDS[interaction.commandName];
    await interaction.showModal(new ModalBuilder().setCustomId(`arena:${interaction.commandName}`).setTitle(title)
        .addComponents(...fields().map(input => new ActionRowBuilder().addComponents(input))));
}

/** Runs a submitted modal and answers privately. @param {object} interaction Modal submit. @returns {Promise<void>} */
export async function handleArenaModal(interaction) {
    const command = COMMANDS[interaction.customId.slice('arena:'.length)];
    if (!command) return;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        const done = await command.submit(createArenaStore(await getConnection()), interaction.user.id, name => interaction.fields.getTextInputValue(name));
        const url = getSetting('GG_SITE_URL').trim();
        await interaction.editReply(url && !interaction.customId.endsWith('gogon-delete') ? `${done}\nSign in at ${url}` : done);
    } catch (error) {
        if (!(error instanceof ArenaError)) console.error('[GoGon] ❌ Arena account command failed:', error?.code ?? error?.name ?? 'error');
        await interaction.editReply(`❌ ${error instanceof ArenaError ? error.message : 'Something went wrong. Please try again.'}`);
    }
}
