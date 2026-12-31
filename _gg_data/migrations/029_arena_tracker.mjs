// 029_arena_tracker.mjs - specs/tasks/2026-12-arena-tracker.md
// Finished standard arenas with every fight, the players in them (most have no GoGon account), and each account's own game player.
const OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';

/** Safe to run again after an interruption.
 * @param {{query: Function}} client Migration connection.
 * @returns {Promise<void>}
 */
export async function up(client) {
    try { await client.query('ALTER TABLE arena_accounts ADD COLUMN player_id BIGINT'); }
    catch (error) { if (error?.code !== 'ER_DUP_FIELDNAME') throw error; }
    await client.query(`CREATE TABLE IF NOT EXISTS arena_players (
        id BIGINT NOT NULL PRIMARY KEY,
        name VARCHAR(64) NOT NULL
    ) ${OPTIONS}`);
    // The game's own arena and combat IDs
    await client.query(`CREATE TABLE IF NOT EXISTS arena_tournaments (
        id BIGINT NOT NULL PRIMARY KEY,
        max_players INT NOT NULL,
        specials INT NOT NULL,
        hellforge INT NOT NULL,
        epic INT NOT NULL,
        equip_level INT NOT NULL,
        winner_id BIGINT NOT NULL,
        tracked_at VARCHAR(30) NOT NULL,
        FOREIGN KEY (winner_id) REFERENCES arena_players (id)
    ) ${OPTIONS}`);
    // log: the fight turn by turn, only for players with an account; log_tries: failed reads of it
    await client.query(`CREATE TABLE IF NOT EXISTS arena_combats (
        id BIGINT NOT NULL PRIMARY KEY,
        arena_id BIGINT NOT NULL,
        attacker_id BIGINT NOT NULL,
        defender_id BIGINT NOT NULL,
        attacker_win INT NOT NULL,
        log MEDIUMTEXT,
        log_tries INT NOT NULL DEFAULT 0,
        FOREIGN KEY (arena_id) REFERENCES arena_tournaments (id) ON DELETE CASCADE,
        FOREIGN KEY (attacker_id) REFERENCES arena_players (id),
        FOREIGN KEY (defender_id) REFERENCES arena_players (id)
    ) ${OPTIONS}`);
}
