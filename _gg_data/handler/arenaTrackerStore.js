// _gg_data/handler/arenaTrackerStore.js - specs/tasks/2026-12-arena-tracker.md
// Finished standard arenas and their fights. The bot writes them (app_modules/ArenaHistory.js), the arena container reads them.

const MAX_LOG_TRIES = 5;
const MAX_ARENAS = 500;

const marks = list => list.map(() => '?').join(', ');

/** The WHERE part for an arena type. Every filter is optional: { players, specials, hellforge, epic, min, max }. */
function ofType({ players, specials, hellforge, epic, min, max } = {}) {
    const rules = [['t.max_players = ?', players], ['t.specials = ?', specials], ['t.hellforge = ?', hellforge], ['t.epic = ?', epic], ['t.equip_level >= ?', min], ['t.equip_level <= ?', max]]
        .filter(([, value]) => value !== undefined);
    return { sql: ['1 = 1', ...rules.map(([sql]) => sql)].join(' AND '), values: rules.map(([, value]) => value) };
}

const arenaRow = r => ({ id: Number(r.id), players: Number(r.max_players), specials: Boolean(Number(r.specials)), hellforge: Boolean(Number(r.hellforge)), epic: Boolean(Number(r.epic)),
    level: Number(r.equip_level), trackedAt: r.tracked_at, winner: { id: Number(r.winner_id), name: r.winner } });
const playedRow = r => ({ ...arenaRow(r), wins: Number(r.wins), losses: Number(r.fights) - Number(r.wins) });

/**
 * @param {{query: Function, transaction: Function}} db Migrated MySQL client.
 * @param {{now?: () => number}} [options] Clock seam.
 * @returns {object} Arena tracker persistence API.
 */
export function createArenaTrackerStore(db, { now = Date.now } = {}) {
    return {
        /** Which of these arenas are stored already. @returns {Promise<Set<number>>} */
        async known(ids) {
            if (!ids.length) return new Set();
            return new Set((await db.query(`SELECT id FROM arena_tournaments WHERE id IN (${marks(ids)})`, ids)).map(row => Number(row.id)));
        },

        /**
         * Stores a finished arena with all its fights at once, so a stored arena is always complete.
         * @param {{id: number, players: number, specials: boolean, hellforge: boolean, epic: boolean, level: number}} arena
         * @param {Array<{id: number, attacker: {id: number, name: string}, defender: {id: number, name: string}, attackerWin: boolean}>} combats The last one is the final.
         */
        async saveArena(arena, combats) {
            const players = new Map(combats.flatMap(c => [c.attacker, c.defender]).map(p => [p.id, p.name]));
            const final = combats.reduce((last, c) => (c.id > last.id ? c : last));
            await db.transaction(async tx => {
                for (const [id, name] of players) await tx.query('INSERT INTO arena_players (id, name) VALUES (?, ?) AS new ON DUPLICATE KEY UPDATE name = new.name', [id, name]);
                await tx.query('INSERT INTO arena_tournaments (id, max_players, specials, hellforge, epic, equip_level, winner_id, tracked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                    [arena.id, arena.players, Number(arena.specials), Number(arena.hellforge), Number(arena.epic), arena.level, (final.attackerWin ? final.attacker : final.defender).id, new Date(now()).toISOString()]);
                for (const c of combats) await tx.query('INSERT INTO arena_combats (id, arena_id, attacker_id, defender_id, attacker_win) VALUES (?, ?, ?, ?, ?)', [c.id, arena.id, c.attacker.id, c.defender.id, Number(c.attackerWin)]);
            });
        },

        /** Fights of players with an account whose turns are not stored yet, newest first. */
        async missingLogs(limit) {
            const linked = 'SELECT player_id FROM arena_accounts WHERE player_id IS NOT NULL';
            return (await db.query(`SELECT id, arena_id FROM arena_combats WHERE log IS NULL AND log_tries < ${MAX_LOG_TRIES}
                AND (attacker_id IN (${linked}) OR defender_id IN (${linked})) ORDER BY id DESC LIMIT ${Number(limit)}`)).map(r => ({ id: Number(r.id), arenaId: Number(r.arena_id) }));
        },
        saveLog: (id, log) => db.query('UPDATE arena_combats SET log = ? WHERE id = ?', [JSON.stringify(log), id]),
        logFailed: id => db.query('UPDATE arena_combats SET log_tries = log_tries + 1 WHERE id = ?', [id]),

        /**
         * Every player's record in one arena type. One lost fight ends an arena, so arenas won = arenas without a loss.
         * shortcut: adds up every fight on each call; 3 s measured at 700,000 fights. Keep totals per player and type when that is too slow.
         */
        async ranking(type) {
            const { sql, values } = ofType(type);
            const side = (player, won) => `SELECT c.arena_id, c.${player} AS player_id, ${won} AS won FROM arena_combats c JOIN arena_tournaments t ON t.id = c.arena_id WHERE ${sql}`;
            return (await db.query(`SELECT p.id, p.name, COUNT(*) AS fights, SUM(f.won) AS wins, COUNT(DISTINCT f.arena_id) AS arenas
                FROM (${side('attacker_id', 'c.attacker_win')} UNION ALL ${side('defender_id', '1 - c.attacker_win')}) f
                JOIN arena_players p ON p.id = f.player_id GROUP BY p.id, p.name`, [...values, ...values]))
                .map(r => ({ id: Number(r.id), name: r.name, wins: Number(r.wins), losses: Number(r.fights) - Number(r.wins), arenas: Number(r.arenas), arenasWon: Number(r.arenas) - (Number(r.fights) - Number(r.wins)) }));
        },

        /** The newest arenas of a type. */
        async arenas(type) {
            const { sql, values } = ofType(type);
            return (await db.query(`SELECT t.*, w.name AS winner FROM arena_tournaments t JOIN arena_players w ON w.id = t.winner_id WHERE ${sql} ORDER BY t.id DESC LIMIT ${MAX_ARENAS}`, values)).map(arenaRow);
        },

        /** A player's record in an arena type, over every arena, and the newest of those arenas. */
        async player(playerId, type) {
            const { sql, values } = ofType(type);
            const played = `FROM (SELECT arena_id, COUNT(*) AS fights, SUM(CASE WHEN attacker_id = ? THEN attacker_win ELSE 1 - attacker_win END) AS wins
                    FROM arena_combats WHERE attacker_id = ? OR defender_id = ? GROUP BY arena_id) f
                JOIN arena_tournaments t ON t.id = f.arena_id JOIN arena_players w ON w.id = t.winner_id WHERE ${sql}`;
            const params = [playerId, playerId, playerId, ...values];
            const [total] = await db.query(`SELECT COUNT(*) AS arenas, COALESCE(SUM(f.fights), 0) AS fights, COALESCE(SUM(f.wins), 0) AS wins ${played}`, params);
            const [arenas, fights, wins] = [total.arenas, total.fights, total.wins].map(Number);
            return { wins, losses: fights - wins, arenas, arenasWon: arenas - (fights - wins),
                newest: (await db.query(`SELECT t.*, w.name AS winner, f.fights, f.wins ${played} ORDER BY t.id DESC LIMIT ${MAX_ARENAS}`, params)).map(playedRow) };
        },

        /** The tracked arenas for which an account noted its setup, with its player's fights won and lost. */
        async noted(accountId) {
            return (await db.query(`SELECT t.*, w.name AS winner, f.fights, f.wins FROM (
                    SELECT c.arena_id, COUNT(*) AS fights, SUM(CASE WHEN c.attacker_id = a.player_id THEN c.attacker_win ELSE 1 - c.attacker_win END) AS wins
                    FROM arena_results r JOIN arena_accounts a ON a.id = r.account_id
                    JOIN arena_combats c ON c.arena_id = r.arena_id AND (c.attacker_id = a.player_id OR c.defender_id = a.player_id)
                    WHERE r.account_id = ? GROUP BY c.arena_id) f
                JOIN arena_tournaments t ON t.id = f.arena_id JOIN arena_players w ON w.id = t.winner_id`, [accountId])).map(playedRow);
        },

        /** One arena with its fights in order, or null. */
        async arena(id) {
            const [row] = await db.query('SELECT t.*, w.name AS winner FROM arena_tournaments t JOIN arena_players w ON w.id = t.winner_id WHERE t.id = ?', [id]);
            if (!row) return null;
            const combats = await db.query(`SELECT c.id, c.attacker_win, c.attacker_id, a.name AS attacker, c.defender_id, d.name AS defender, CASE WHEN c.log IS NULL THEN 0 ELSE 1 END AS has_log
                FROM arena_combats c JOIN arena_players a ON a.id = c.attacker_id JOIN arena_players d ON d.id = c.defender_id WHERE c.arena_id = ? ORDER BY c.id`, [id]);
            return { ...arenaRow(row), combats: combats.map(c => ({ id: Number(c.id), attacker: { id: Number(c.attacker_id), name: c.attacker }, defender: { id: Number(c.defender_id), name: c.defender },
                attackerWin: Boolean(Number(c.attacker_win)), hasLog: Boolean(Number(c.has_log)) })) };
        },

        /** The turns of a fight as the game gave them, or null. */
        async log(id) {
            const [row] = await db.query('SELECT log FROM arena_combats WHERE id = ?', [id]);
            return row?.log ? JSON.parse(row.log) : null;
        },
    };
}
