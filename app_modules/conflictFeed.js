// app_modules/conflictFeed.js - The guild's active conflicts, read once for GuildConflicts and AutoGearSwap.

import { secureFetch } from '../utils.js';
import { apiEndpoints } from '../game_modules/API.js';
import { bindAccount, isCurrentAccount } from '../config/accountScope.mjs';

const REUSE_MS = 60_000;
let latest = null; // { conflicts, at, account } from the last successful fetch

/** Fetches the active conflicts. Throws when the game gives no valid answer: unknown is not "none". */
export async function fetchConflicts() {
    const account = bindAccount();
    const response = await secureFetch(apiEndpoints.guild.conflicts);
    if (!response.ok) throw new Error(`Failed to fetch guild conflicts. Status: ${response.status}`);
    const data = await response.json();
    if (!data?.s) throw new Error(`Guild conflicts fetch failed: ${data?.e?.message || 'Unknown error'}`);
    const conflicts = data.r?.conflicts || [];
    latest = { conflicts, at: Date.now(), account };
    return conflicts;
}

/** The last answer while it is under a minute old and from the same account; otherwise a new fetch. */
export async function recentConflicts() {
    if (latest && Date.now() - latest.at < REUSE_MS && isCurrentAccount(latest.account)) return latest.conflicts;
    return fetchConflicts();
}
