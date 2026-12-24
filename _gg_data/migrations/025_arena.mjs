// 025_arena.mjs - specs/tasks/2026-12-arena.md
// Crafting ranges on items, Guide page text without a field of its own on items and creatures, and the arena site's accounts, sessions, setups and results.
// Everything an account owns is deleted with it (/arena-delete).
const OPTIONS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';

/** Safe to run again after an interruption.
 * @param {{query: Function}} client Migration connection.
 * @returns {Promise<void>}
 */
export async function up(client) {
    for (const column of ['items ADD COLUMN crafting', 'items ADD COLUMN guideSections', 'creatures ADD COLUMN guideSections']) {
        try { await client.query(`ALTER TABLE ${column} LONGTEXT`); }
        catch (error) { if (error?.code !== 'ER_DUP_FIELDNAME') throw error; }
    }
    await client.query(`CREATE TABLE IF NOT EXISTS arena_accounts (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        discord_user_id VARCHAR(20) NOT NULL UNIQUE,
        username VARCHAR(32) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        created_at VARCHAR(30) NOT NULL
    ) ${OPTIONS}`);
    await client.query(`CREATE TABLE IF NOT EXISTS arena_sessions (
        token_hash CHAR(64) NOT NULL PRIMARY KEY,
        account_id BIGINT NOT NULL,
        expires_at VARCHAR(30) NOT NULL,
        FOREIGN KEY (account_id) REFERENCES arena_accounts (id) ON DELETE CASCADE
    ) ${OPTIONS}`);
    await client.query(`CREATE TABLE IF NOT EXISTS arena_setups (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        account_id BIGINT NOT NULL,
        number INT NOT NULL,
        arena VARCHAR(8) NOT NULL CHECK (arena IN ('none', 'moves')),
        name VARCHAR(90) NOT NULL,
        data TEXT NOT NULL,
        created_at VARCHAR(30) NOT NULL,
        CONSTRAINT arena_setups_number UNIQUE (account_id, number),
        FOREIGN KEY (account_id) REFERENCES arena_accounts (id) ON DELETE CASCADE
    ) ${OPTIONS}`);
    // One result per arena and account. setup_id has no cascade: a setup with history stays.
    await client.query(`CREATE TABLE IF NOT EXISTS arena_results (
        id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
        account_id BIGINT NOT NULL,
        setup_id BIGINT NOT NULL,
        arena_id BIGINT NOT NULL,
        outcome VARCHAR(8) NOT NULL CHECK (outcome IN ('pending', 'win', 'loss')),
        created_at VARCHAR(30) NOT NULL,
        updated_at VARCHAR(30) NOT NULL,
        CONSTRAINT arena_results_arena UNIQUE (account_id, arena_id),
        FOREIGN KEY (account_id) REFERENCES arena_accounts (id) ON DELETE CASCADE,
        FOREIGN KEY (setup_id) REFERENCES arena_setups (id)
    ) ${OPTIONS}`);
}
