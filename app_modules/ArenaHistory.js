// app_modules/ArenaHistory.js - specs/tasks/2026-12-arena-tracker.md
// Stores every finished standard arena with its fights, for the Arena History page of the GoGon site. Read-only: it never joins an arena.
import { LOG, WARN, sleep } from './core.js';
import { secureFetch } from '../utils.js';
import { apiEndpoints } from '../game_modules/API.js';
import { getConnection } from '../_gg_data/handler/gg_database.js';
import { createArenaTrackerStore } from '../_gg_data/handler/arenaTrackerStore.js';

const STANDARD = 1;             // type 0 is novice: 4 players
const FINISHED = 2;
const MAX_REQUESTS = 60;        // per run, after the list; the game lists the last 200 arenas, so the rest waits for the next run
const SPACING_MS = 2000;
const MAX_FAILURES = 3;         // in a row: the game or the session has a problem, so the run ends

async function read(url) {
    const response = await secureFetch(url);
    if (!response.ok) throw new Error(`The game answered ${response.status}.`);
    const data = await response.json();
    if (!data?.s) throw new Error(data?.e?.message || 'The game refused the request.');
    return data.r;
}

const isId = value => Number.isSafeInteger(value) && value > 0;
const playerOf = p => {
    if (!isId(p?.id) || typeof p.name !== 'string' || !p.name) throw new Error('A fight has no valid player.');
    return { id: p.id, name: p.name.slice(0, 64) };
};

/** The fights of a finished arena. One fight sends one player home, so all but the winner lose once; anything else is not a complete result. */
export function fightsOf(results, players) {
    if (!Array.isArray(results) || results.length !== players - 1) throw new Error(`Expected ${players - 1} fights, got ${results?.length ?? 'none'}.`);
    return results.map(c => {
        if (!isId(c?.id) || typeof c.attacker_win !== 'boolean') throw new Error('A fight has no valid ID or result.');
        return { id: c.id, attacker: playerOf(c.attacker), defender: playerOf(c.defender), attackerWin: c.attacker_win };
    });
}

/** Only what the page draws. */
export function logOf(r) {
    if (!Array.isArray(r?.combat)) throw new Error('A fight has no turns.');
    return { attacker_hp: r.attacker_hp, defender_hp: r.defender_hp, judge: Boolean(r.judge),
        combat: r.combat.map(({ moves, fatigue }) => ({ fatigue: Boolean(fatigue), moves: (moves ?? []).map(({ info, hp, move }) => ({ info, hp, move })) })) };
}

/** Engine task: new finished arenas first, then the turns of fights of players with an account. */
export async function checkArenas({ signal } = {}) {
    const store = createArenaTrackerStore(await getConnection());
    const { arenas } = await read(apiEndpoints.game.arenaCompleted);
    if (!Array.isArray(arenas)) throw new Error('The list of finished arenas is not valid.');
    const standard = arenas.filter(a => a?.type === STANDARD && a.state === FINISHED && isId(a.id));
    const known = await store.known(standard.map(a => a.id));
    const fresh = standard.filter(a => !known.has(a.id)).sort((a, b) => a.id - b.id); // oldest first: those leave the game's list first

    let requests = 0;
    let failures = 0;
    /** Runs one request, spaced and counted. False when it failed. */
    async function attempt(label, work) {
        await sleep(SPACING_MS);
        if (signal?.aborted) return false;
        requests++;
        try {
            await work();
            failures = 0;
            return true;
        } catch (error) {
            WARN('arenas', `${label} not stored: ${error.message}`);
            if (++failures >= MAX_FAILURES) throw new Error(`${MAX_FAILURES} arena requests failed in a row. Last: ${error.message}`);
            return false;
        }
    }
    const goOn = () => !signal?.aborted && requests < MAX_REQUESTS;

    let stored = 0;
    for (const a of fresh) {
        if (!goOn()) break;
        stored += await attempt(`Arena ${a.id}`, async () => {
            const fights = fightsOf(await read(apiEndpoints.game.arenaResults(a.id)), a.max_players);
            await store.saveArena({ id: a.id, players: a.max_players, specials: a.specials, hellforge: a.hellforge, epic: a.epic, level: a.equip_level }, fights);
        });
    }
    let logs = 0;
    for (const { id, arenaId } of goOn() ? await store.missingLogs(MAX_REQUESTS - requests) : []) {
        if (!goOn()) break;
        logs += await attempt(`Fight ${id}`, async () => {
            try { await store.saveLog(id, logOf(await read(apiEndpoints.game.arenaCombat(id, arenaId)))); }
            catch (error) { await store.logFailed(id); throw error; }
        });
    }
    LOG('arenas', `Stored ${stored} of ${fresh.length} new arenas and the turns of ${logs} fights.`);
}
