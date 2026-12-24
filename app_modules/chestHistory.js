// app_modules/chestHistory.js - specs/tasks/2026-12-chest-spawns.md
// Reads the chest alerts already posted in the Discord chest channel into chest_spawns, once per channel.
import { formatGameTime } from './core.js';
import { getObject, getRealmById, saveChestSpawn, setObject } from '../_gg_data/handler/gg_database.js';

const STATE_KEY = 'chest_history_import';
const PLACE = /^(?:(?:found|at|in)\s+)*(.+?)\s*[([]\s*(\d+)\s*,\s*(\d+)\s*[)\]]/i;

/** Unix seconds of a formatGameTime() text. The hour repeated in October is read as the latest one before the post. */
function gameTimeToSeconds(text, postedAt) {
    const [, day, month, year, h, m, s] = text.match(/^(\d\d)\/(\d\d)\/(\d{4}),? (\d\d):(\d\d):(\d\d)$/) ?? [];
    if (!day) return null;
    const utc = Date.UTC(year, month - 1, day, h, m, s) / 1000;
    return [utc, utc - 3600].find(t => formatGameTime(t) === text && t * 1000 <= postedAt + 60_000) ?? null;
}

/**
 * Reads one chest alert, in the current format or the one used until September 2025.
 * @param {{ embeds: Array<{ title?: string, description?: string }>, createdTimestamp: number }} message
 * @returns {{ foundAt: number, chest: string, realm: string, x: number, y: number }|null} Null when it is not a chest alert.
 */
export function parseChestMessage({ embeds, createdTimestamp }) {
    const embed = embeds.find(e => /^(Chest Found!|New Chest)$/.test(e.title ?? ''));
    const lines = (embed?.description ?? '').split('\n').map(line => line.trim()).filter(Boolean);
    let foundAt, chest, place;
    if (embed?.title === 'Chest Found!') {
        const after = marker => lines.find(line => line.includes(marker))?.split(marker)[1].replaceAll('**', '').trim() ?? '';
        chest = lines[0]?.match(/\*\*(.+)\*\*/)?.[1];
        foundAt = gameTimeToSeconds(lines[1]?.match(/\d\d\/\d\d\/\d{4}.*$/)?.[0] ?? '', createdTimestamp);
        place = (after(':map:') || after('🗺️')).match(PLACE);
    } else if (lines.length === 4) {
        // The old alert was posted within a minute of the find, so the post time stands in for its page text.
        foundAt = Math.floor(createdTimestamp / 1000);
        chest = lines[1];
        place = lines[3].match(PLACE);
    }
    return foundAt && chest && place ? { foundAt, chest, realm: place[1], x: +place[2], y: +place[3] } : null;
}

/**
 * Imports the channel's whole history, newest first. Progress is saved per page, so a restart continues.
 * @param {import('discord.js').Client} client Logged-in client.
 * @param {string} channelId GG_CRATES_CHANNEL_ID; empty skips the import.
 */
export async function importChestHistory(client, channelId) {
    if (!channelId) return;
    let state = await getObject(STATE_KEY, {});
    if (state.channelId !== channelId) state = { channelId, saved: 0, unread: 0 };
    if (state.done) return;
    console.log('[GoGon] Reading the chest channel history...');
    const channel = await client.channels.fetch(channelId);
    while (!state.done) {
        const page = [...(await channel.messages.fetch({ limit: 100, before: state.before })).values()];
        // Discord blanks other senders' messages, webhooks included, without this permission.
        if (page.length && page.every(m => !m.content && !m.embeds.length && !m.attachments.size)) {
            throw new Error('Discord returned empty messages: turn on "Message Content Intent" for the bot in the Discord Developer Portal, then restart GoGon');
        }
        for (const message of page) {
            const spawn = parseChestMessage(message);
            if (!spawn) {
                state.unread++;
                state.unreadExample = message.id;
                continue;
            }
            const id = spawn.realm.match(/^Realm #(\d+)$/)?.[1];
            if (id) spawn.realm = (await getRealmById(id))?.name ?? spawn.realm;
            await saveChestSpawn(spawn);
            state.saved++;
        }
        state.before = page.at(-1)?.id ?? state.before;
        state.done = page.length < 100;
        await setObject(STATE_KEY, state);
    }
    console.log(`[GoGon] ✅ Chest history read: ${state.saved} chests saved, ${state.unread} messages were not chest alerts`
        + `${state.unread ? ` (for example message ${state.unreadExample})` : ''}.`);
}
