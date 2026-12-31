// _gg_data/handler/arenaStore.js - specs/tasks/2026-12-arena.md
// Accounts, sessions, setups and results of the arena site. The Discord bot writes accounts and the
// arena container serves the rest, so every session check reads the database: a deleted account or a
// new password takes effect at once. Every query on a setup or result is bound to its account.
import crypto from 'node:crypto';
import { hashPassword, randomToken, verifyPassword } from '../../control-plane/crypto.mjs';
import { SLOTS } from '../../arena/catalog.mjs';

export const SESSION_MS = 14 * 24 * 3600_000;
export const MAX_SETUPS = 300;
const MAX_ROUTES = 200;
const USERNAME = /^[a-z0-9_-]{3,32}$/;

/** A safe message for the user; code is invalid | exists | taken | missing | conflict. */
export class ArenaError extends Error {
    constructor(code, message) { super(message); this.name = 'ArenaError'; this.code = code; }
}

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const isDuplicate = error => error?.code === 'ER_DUP_ENTRY';
const username = value => {
    const name = String(value ?? '').trim().toLowerCase();
    if (!USERNAME.test(name)) throw new ArenaError('invalid', 'The login must be 3-32 letters, digits, dashes or underscores.');
    return name;
};
const passwordHash = value => {
    if (typeof value !== 'string' || value.length < 12 || value.length > 128) throw new ArenaError('invalid', 'The password must be 12-128 characters.');
    return hashPassword(value);
};
// Compared when the login does not exist, so both failures take the same time.
const NO_ACCOUNT_HASH = hashPassword(randomToken());

/**
 * @param {{query: Function, transaction: Function}} db Migrated MySQL client.
 * @param {{now?: () => number}} [options] Clock seam.
 * @returns {object} Arena persistence API.
 */
export function createArenaStore(db, { now = Date.now } = {}) {
    const iso = (t = now()) => new Date(t).toISOString();
    const accountOf = async discordUserId => (await db.query('SELECT id, username FROM arena_accounts WHERE discord_user_id = ?', [discordUserId]))[0] ?? null;
    const setupRow = ({ id, number, arena, name, data, created_at }) => ({ id: Number(id), number: Number(number), arena, name, data: JSON.parse(data), createdAt: created_at });

    return {
        accountOf,

        /** Creates the one account a Discord user may have. @returns {Promise<string>} The login. */
        async register(discordUserId, { login, password }) {
            const name = username(login);
            if (await accountOf(discordUserId)) throw new ArenaError('exists', 'You already have a GoGon account.');
            const hash = passwordHash(password);
            try {
                await db.query('INSERT INTO arena_accounts (discord_user_id, username, password_hash, created_at) VALUES (?, ?, ?, ?)', [discordUserId, name, hash, iso()]);
            } catch (error) {
                if (isDuplicate(error)) throw new ArenaError('taken', 'That login is already in use.');
                throw error;
            }
            return name;
        },

        /** Sets a new password and signs out every session. @returns {Promise<string>} The login. */
        async resetPassword(discordUserId, password) {
            const hash = passwordHash(password);
            const account = await accountOf(discordUserId);
            if (!account) throw new ArenaError('missing', 'You have no GoGon account. Use /gogon-register.');
            await db.transaction(async tx => {
                await tx.query('UPDATE arena_accounts SET password_hash = ? WHERE id = ?', [hash, account.id]);
                await tx.query('DELETE FROM arena_sessions WHERE account_id = ?', [account.id]);
            });
            return account.username;
        },

        /** Deletes the account and everything it owns; `confirmation` must be its login. */
        async deleteAccount(discordUserId, confirmation) {
            const account = await accountOf(discordUserId);
            if (!account) throw new ArenaError('missing', 'You have no GoGon account.');
            if (String(confirmation ?? '').trim().toLowerCase() !== account.username) throw new ArenaError('invalid', 'That is not your login. Nothing was deleted.');
            await db.transaction(async tx => {
                // Results first: their setup reference has no cascade.
                await tx.query('DELETE FROM arena_results WHERE account_id = ?', [account.id]);
                await tx.query('DELETE FROM arena_accounts WHERE id = ?', [account.id]);
            });
        },

        /** @returns {Promise<string|null>} A session token, or null when the login or password is wrong. */
        async signIn(login, password) {
            const [account] = await db.query('SELECT id, password_hash FROM arena_accounts WHERE username = ?', [String(login).trim().toLowerCase()]);
            const ok = await verifyPassword(password, account?.password_hash ?? NO_ACCOUNT_HASH);
            if (!account || !ok) return null;
            const token = randomToken();
            await db.query('DELETE FROM arena_sessions WHERE expires_at <= ?', [iso()]);
            await db.query('INSERT INTO arena_sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)', [sha256(token), account.id, iso(now() + SESSION_MS)]);
            return token;
        },
        async session(token) {
            const [row] = await db.query(`SELECT a.id, a.username, a.discord_user_id, a.player_id FROM arena_sessions s JOIN arena_accounts a ON a.id = s.account_id
                WHERE s.token_hash = ? AND s.expires_at > ?`, [sha256(token), iso()]);
            return row ? { id: Number(row.id), username: row.username, discordUserId: row.discord_user_id, playerId: row.player_id === null ? null : Number(row.player_id) } : null;
        },
        signOut: token => db.query('DELETE FROM arena_sessions WHERE token_hash = ?', [sha256(token)]),

        /** Links an account to a game player, whose fights are then stored turn by turn; null unlinks. */
        async setPlayer(accountId, playerId) {
            const [account] = await db.query('SELECT id FROM arena_accounts WHERE id = ?', [accountId]);
            if (!account) throw new ArenaError('missing', 'Account not found.');
            await db.query('UPDATE arena_accounts SET player_id = ? WHERE id = ?', [playerId, accountId]);
        },

        async setups(accountId) {
            return (await db.query('SELECT id, number, arena, name, data, created_at FROM arena_setups WHERE account_id = ? ORDER BY number DESC', [accountId])).map(setupRow);
        },
        /** Saves setups in order, numbering them per account. @returns {Promise<object[]>} The saved setups. */
        async addSetups(accountId, setups) {
            return db.transaction(async tx => {
                await tx.query('SELECT id FROM arena_accounts WHERE id = ? FOR UPDATE', [accountId]);
                const [{ last, n }] = await tx.query('SELECT MAX(number) AS last, COUNT(*) AS n FROM arena_setups WHERE account_id = ?', [accountId]);
                if (Number(n) + setups.length > MAX_SETUPS) throw new ArenaError('conflict', `You can save at most ${MAX_SETUPS} setups. Delete some first.`);
                const saved = [];
                for (const { arena, name, data } of setups) {
                    const row = { number: Number(last ?? 0) + saved.length + 1, arena, name, data: JSON.stringify(data), created_at: iso() };
                    const { insertId } = await tx.query('INSERT INTO arena_setups (account_id, number, arena, name, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                        [accountId, row.number, row.arena, row.name, row.data, row.created_at]);
                    saved.push(setupRow({ id: insertId, ...row }));
                }
                return saved;
            });
        },
        async deleteSetup(accountId, id) {
            const [used] = await db.query('SELECT 1 AS present FROM arena_results WHERE account_id = ? AND setup_id = ? LIMIT 1', [accountId, id]);
            if (used) throw new ArenaError('conflict', 'This setup is in your arena history. Delete those entries first.');
            const { affectedRows } = await db.query('DELETE FROM arena_setups WHERE account_id = ? AND id = ?', [accountId, id]);
            if (!affectedRows) throw new ArenaError('missing', 'Setup not found.');
        },

        async results(accountId) {
            return (await db.query(`SELECT r.id, r.arena_id, r.outcome, r.created_at, r.setup_id, s.number, s.name, s.arena, s.data
                FROM arena_results r JOIN arena_setups s ON s.id = r.setup_id WHERE r.account_id = ? ORDER BY r.id DESC`, [accountId]))
                .map(r => ({ id: Number(r.id), arenaId: Number(r.arena_id), outcome: r.outcome, createdAt: r.created_at,
                    setup: { id: Number(r.setup_id), number: Number(r.number), name: r.name, arena: r.arena, data: JSON.parse(r.data) } }));
        },
        /** Notes which setup an account wore in a tracked arena of its player; the result comes from the arena. setupId null removes it. */
        async chooseSetup(accountId, arenaId, setupId) {
            if (setupId === null) return void await db.query('DELETE FROM arena_results WHERE account_id = ? AND arena_id = ?', [accountId, arenaId]);
            const [setup] = await db.query('SELECT id FROM arena_setups WHERE account_id = ? AND id = ?', [accountId, setupId]);
            if (!setup) throw new ArenaError('missing', 'Setup not found.');
            const [arena] = await db.query(`SELECT t.winner_id, a.player_id FROM arena_accounts a JOIN arena_tournaments t ON t.id = ?
                WHERE a.id = ? AND EXISTS (SELECT 1 FROM arena_combats c WHERE c.arena_id = t.id AND (c.attacker_id = a.player_id OR c.defender_id = a.player_id))`, [arenaId, accountId]);
            if (!arena) throw new ArenaError('missing', 'Your player was not in that arena.');
            await db.query(`INSERT INTO arena_results (account_id, setup_id, arena_id, outcome, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) AS new
                ON DUPLICATE KEY UPDATE setup_id = new.setup_id, outcome = new.outcome, updated_at = new.updated_at`,
                [accountId, setupId, arenaId, Number(arena.winner_id) === Number(arena.player_id) ? 'win' : 'loss', iso(), iso()]);
        },
        async deleteResult(accountId, id) {
            const { affectedRows } = await db.query('DELETE FROM arena_results WHERE account_id = ? AND id = ?', [accountId, id]);
            if (!affectedRows) throw new ArenaError('missing', 'Entry not found.');
        },

        // --- Chest routes: stops are [{ area, level, path: [realm id] }]; visits are the realms checked, with the chests found there ---
        async routes(accountId) {
            return (await db.query(`SELECT r.id, r.name, r.realms, r.created_at, COUNT(v.realm_id) AS visited, COALESCE(SUM(v.found), 0) AS found
                FROM chest_routes r LEFT JOIN chest_route_visits v ON v.route_id = r.id WHERE r.account_id = ?
                GROUP BY r.id, r.name, r.realms, r.created_at ORDER BY r.id DESC`, [accountId]))
                .map(r => ({ id: Number(r.id), name: r.name, realms: Number(r.realms), createdAt: r.created_at, visited: Number(r.visited), found: Number(r.found) }));
        },
        async route(accountId, id) {
            const [row] = await db.query('SELECT id, name, stops FROM chest_routes WHERE account_id = ? AND id = ?', [accountId, id]);
            if (!row) throw new ArenaError('missing', 'Route not found.');
            const visits = await db.query('SELECT realm_id, found FROM chest_route_visits WHERE route_id = ?', [id]);
            return { id: Number(row.id), name: row.name, stops: JSON.parse(row.stops), visits: visits.map(v => [Number(v.realm_id), Number(v.found)]) };
        },
        async addRoute(accountId, { name, stops }) {
            // shortcut: two starts at the same moment can pass the limit by one; lock the account row if that ever matters.
            const [{ n }] = await db.query('SELECT COUNT(*) AS n FROM chest_routes WHERE account_id = ?', [accountId]);
            if (Number(n) >= MAX_ROUTES) throw new ArenaError('conflict', `You can keep at most ${MAX_ROUTES} routes. Delete some first.`);
            const realms = new Set(stops.flatMap(stop => stop.path)).size;
            const { insertId } = await db.query('INSERT INTO chest_routes (account_id, name, realms, stops, created_at) VALUES (?, ?, ?, ?, ?)', [accountId, name, realms, JSON.stringify(stops), iso()]);
            return { id: Number(insertId) };
        },
        /** Checks a realm of a route with the chests found there; found null unchecks it. */
        async visitRealm(accountId, id, realmId, found) {
            const { stops } = await this.route(accountId, id);
            if (!stops.some(stop => stop.path.includes(realmId))) throw new ArenaError('invalid', 'That realm is not on this route.');
            if (found === null) await db.query('DELETE FROM chest_route_visits WHERE route_id = ? AND realm_id = ?', [id, realmId]);
            else await db.query('INSERT INTO chest_route_visits (route_id, realm_id, found) VALUES (?, ?, ?) AS new ON DUPLICATE KEY UPDATE found = new.found', [id, realmId, found]);
        },
        async deleteRoute(accountId, id) {
            const { affectedRows } = await db.query('DELETE FROM chest_routes WHERE account_id = ? AND id = ?', [accountId, id]);
            if (!affectedRows) throw new ArenaError('missing', 'Route not found.');
        },

        /** Every registered account, for the master user. */
        async accounts() {
            return (await db.query(`SELECT a.id, a.username, a.discord_user_id, a.created_at, a.player_id, p.name AS player,
                    (SELECT COUNT(*) FROM arena_setups s WHERE s.account_id = a.id) AS setups
                FROM arena_accounts a LEFT JOIN arena_players p ON p.id = a.player_id ORDER BY a.username`))
                .map(r => ({ id: Number(r.id), username: r.username, discordUserId: r.discord_user_id, createdAt: r.created_at, setups: Number(r.setups),
                    playerId: r.player_id === null ? null : Number(r.player_id), player: r.player }));
        },

        /** Equippable catalog rows for buildArenaCatalog(). */
        potionRows: () => db.query("SELECT guideSections FROM items WHERE stat_type = 'Potion' AND guideSections IS NOT NULL"),
        catalogRows: () => db.query(`SELECT id, name, rarity, stats, enhancements, crafting, setId, setName, setBonuses FROM items
            WHERE stat_type IN (${SLOTS.map(() => '?').join(', ')}) ORDER BY id`, SLOTS),
    };
}
