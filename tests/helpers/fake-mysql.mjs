// tests/helpers/fake-mysql.mjs - DATA-TASK-005 / AC-DATA-008
// An in-process stand-in for the part of mysql2/promise GoGon uses (createPool, pool.query,
// pool.getConnection, connection.beginTransaction/commit/rollback/release, pool.end).
// Statements run on node:sqlite after a small, explicit MySQL -> SQLite translation. Anything the
// translation does not cover throws, naming the statement, instead of passing silently.
// tests/helpers/test-database.mjs installs it for every test process; CI also runs the data-layer
// tests against a real MySQL (GG_TEST_MYSQL_URL) so the fake cannot drift unnoticed.
// Foreign keys declared in CREATE TABLE are enforced (node:sqlite enables them). SQLite cannot add a
// foreign key to an existing table, so ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY only records
// the constraint name where information_schema.TABLE_CONSTRAINTS lookups find it; retrofitted keys
// are enforced on the real-MySQL CI run only (CAT-TASK-002).
// ALTER TABLE ... MODIFY col VARCHAR(n) is a no-op here (SQLite ignores VARCHAR widths); column
// widths are checked on the real-MySQL run.
// A named CONSTRAINT ... UNIQUE in CREATE TABLE becomes a unique index of that name, as in MySQL, so
// ALTER TABLE ... DROP INDEX name and CREATE UNIQUE INDEX behave (and fail) as they do there.
// CHECKs declared in CREATE TABLE are listed in information_schema.CHECK_CONSTRAINTS and
// TABLE_CONSTRAINTS under MySQL's generated names (<table>_chk_<n>, or the CONSTRAINT name), so
// migration 007 sees the allow-lists a fresh database has. SQLite cannot drop or add a CHECK on an
// existing table, so replacing one on an upgraded database is covered on the real-MySQL run only
// (CAT-TASK-009); a CHECK added through ALTER TABLE ... ADD COLUMN is enforced but not listed.
// Migration 023's guarded JSON_TYPE(JSON_EXTRACT(..)) = 'INTEGER'|'STRING' and JSON_VALUE forms are
// translated to SQLite's json_type/json_extract (see translateJson); other forms throw.
import { DatabaseSync } from 'node:sqlite';

/** Shared state, like one MySQL server per test process: databases survive pool.end(). */
const databases = new Map();          // database name -> DatabaseSync
export const fakeMysql = {
    statements: [],                   // every translated statement run, for "no query happened" checks
    unavailable: null,                // an error code (e.g. 'ECONNREFUSED') makes every call fail
    poolOptions: [],                  // options passed to createPool, newest last
};

/** Drops every fake database and resets the counters. */
export function resetFakeMysql() {
    for (const db of databases.values()) db.close();
    databases.clear();
    fakeMysql.statements.length = 0;
    fakeMysql.unavailable = null;
    fakeMysql.poolOptions.length = 0;
}

function database(name) {
    if (!databases.has(name)) {
        const db = new DatabaseSync(':memory:');
        db.function('CONCAT', { varargs: true }, (...values) => values.some(value => value === null) ? null : values.join(''));
        db.exec(`CREATE TABLE ${FAKE_CONSTRAINTS} (CONSTRAINT_SCHEMA TEXT NOT NULL DEFAULT 'fake', TABLE_NAME TEXT NOT NULL,
            CONSTRAINT_NAME TEXT NOT NULL, CONSTRAINT_TYPE TEXT NOT NULL DEFAULT 'FOREIGN KEY', PRIMARY KEY (TABLE_NAME, CONSTRAINT_NAME))`);
        db.exec(`CREATE TABLE ${FAKE_CHECKS} (CONSTRAINT_SCHEMA TEXT NOT NULL, CONSTRAINT_NAME TEXT NOT NULL, CHECK_CLAUSE TEXT NOT NULL)`);
        databases.set(name, db);
    }
    return databases.get(name);
}

// Stand-in for information_schema.TABLE_CONSTRAINTS (retrofitted foreign keys only).
const FAKE_CONSTRAINTS = '__fake_table_constraints';
// Stand-in for information_schema.CHECK_CONSTRAINTS (CREATE TABLE CHECKs; see the header).
const FAKE_CHECKS = '__fake_check_constraints';

/** The CHECKs in a CREATE TABLE statement, named as MySQL names them. */
function tableChecks(table, sql) {
    const checks = [];
    let generated = 0;
    const re = /\bCHECK\s*\(/gi;
    let m;
    while ((m = re.exec(sql))) {
        let depth = 1;
        let i = re.lastIndex;
        let quote = null;
        for (; i < sql.length && depth; i++) {
            const ch = sql[i];
            if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = null; }
            else if (ch === "'" || ch === '"') quote = ch;
            else if (ch === '(') depth++;
            else if (ch === ')') depth--;
        }
        const named = sql.slice(0, m.index).match(/\bCONSTRAINT\s+`?(\w+)`?\s*$/i);
        checks.push({ name: named ? named[1] : `${table}_chk_${++generated}`, clause: sql.slice(re.lastIndex, i - 1).trim() });
        re.lastIndex = i;
    }
    return checks;
}
const literal = v => `'${String(v).replace(/'/g, "''")}'`;

class FakeMysqlError extends Error {
    constructor(message, code, errno) {
        super(message);
        this.code = code;
        this.errno = errno;
    }
}

const untranslatable = (sql, what) =>
    new FakeMysqlError(`fake-mysql cannot translate ${what}: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`, 'ER_FAKE_UNSUPPORTED', 0);

/**
 * MySQL -> SQLite for the dialect GoGon's migrations and queries use.
 * @returns {string[]} one or more SQLite statements
 */
export function translate(sql) {
    let s = sql.trim().replace(/;\s*$/, '');
    // INSERT ... AS new ON DUPLICATE KEY UPDATE c = new.c  ->  SQLite upsert on any unique key.
    if (/\bON\s+DUPLICATE\s+KEY\b/i.test(s)) {
        const upsert = s.match(/^(INSERT\s+INTO\s[\s\S]*?\bVALUES\s[\s\S]*?)\s+AS\s+new\s+ON\s+DUPLICATE\s+KEY\s+UPDATE\s+([\s\S]+)$/i);
        if (!upsert) throw untranslatable(sql, 'ON DUPLICATE KEY UPDATE without the "AS new" row alias');
        s = `${upsert[1]} ON CONFLICT DO UPDATE SET ${upsert[2].replace(/\bnew\./g, 'excluded.')}`;
    }
    if (/;\s*\S/.test(s.replace(/'(?:[^'\\]|\\.)*'|`[^`]*`|"(?:[^"\\]|\\.)*"/g, ''))) {
        throw new FakeMysqlError('fake-mysql: multiple statements in one query are disabled (as in the pool).', 'ER_PARSE_ERROR', 1064);
    }

    // Databases are created on first use by createPool({ database }); nothing to run.
    if (/^(CREATE|DROP)\s+DATABASE\b/i.test(s)) return [];

    // SQLite does not enforce VARCHAR widths, so widening a VARCHAR column is exactly a no-op.
    if (/^ALTER\s+TABLE\s+`?\w+`?\s+MODIFY\s+(?:COLUMN\s+)?`?\w+`?\s+VARCHAR\(\d+\)(?:\s+NOT\s+NULL)?$/i.test(s)) return [];
    const fk = s.match(/^ALTER\s+TABLE\s+`?(\w+)`?\s+ADD\s+CONSTRAINT\s+`?(\w+)`?\s+FOREIGN\s+KEY\b/i);
    if (fk) return [`INSERT INTO ${FAKE_CONSTRAINTS} (TABLE_NAME, CONSTRAINT_NAME) VALUES ('${fk[1]}', '${fk[2]}')`];
    if (/\binformation_schema\.(TABLE|CHECK)_CONSTRAINTS\b/i.test(s)) {
        s = s.replace(/\binformation_schema\.TABLE_CONSTRAINTS\b/gi, FAKE_CONSTRAINTS)
            .replace(/\binformation_schema\.CHECK_CONSTRAINTS\b/gi, FAKE_CHECKS)
            .replace(/\bDATABASE\(\)/gi, "'fake'");
    }
    if (/\binformation_schema\b/i.test(s)) {
        throw untranslatable(sql, 'information_schema (only TABLE_CONSTRAINTS is emulated)');
    }

    const extra = [];
    if (/^CREATE\s+TABLE/i.test(s)) {
        const table = s.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i)?.[1];
        for (const c of tableChecks(table, s)) {
            extra.push(`INSERT OR IGNORE INTO ${FAKE_CONSTRAINTS} (TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE) VALUES (${literal(table)}, ${literal(c.name)}, 'CHECK')`);
            extra.push(`INSERT INTO ${FAKE_CHECKS} (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, CHECK_CLAUSE) SELECT 'fake', ${literal(c.name)}, ${literal(c.clause)} WHERE NOT EXISTS (SELECT 1 FROM ${FAKE_CHECKS} WHERE CONSTRAINT_NAME = ${literal(c.name)})`);
        }
        s = s.replace(/\)\s*((?:ENGINE|DEFAULT\s+CHARSET|CHARSET|COLLATE)\s*=?\s*\w+\s*)+$/i, ')');
        s = s.replace(/\b\w*INT\b(\s+NOT\s+NULL)?\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT');
        // Inline, non-unique INDEX name (cols) -> separate CREATE INDEX.
        s = s.replace(/,\s*(?:INDEX|KEY)\s+`?(\w+)`?\s*\(([^)]*)\)/gi, (_, name, cols) => {
            extra.push(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${cols})`);
            return '';
        });
        // Inline CONSTRAINT name UNIQUE (cols) -> a named unique index, which MySQL creates too and a
        // later ALTER TABLE ... DROP INDEX name can remove (SQLite cannot drop a table constraint).
        s = s.replace(/,\s*CONSTRAINT\s+`?(\w+)`?\s+UNIQUE\s*(?:KEY|INDEX)?\s*\(([^)]*)\)/gi, (_, name, cols) => {
            extra.push(`CREATE UNIQUE INDEX IF NOT EXISTS ${name} ON ${table} (${cols})`);
            return '';
        });
    }
    s = translateJson(s, sql);
    const dropIndex = s.match(/^ALTER\s+TABLE\s+`?\w+`?\s+DROP\s+(?:INDEX|KEY)\s+`?(\w+)`?$/i);
    if (dropIndex) return [`DROP INDEX ${dropIndex[1]}`];
    s = s.replace(/\s+FOR\s+UPDATE\s*$/i, '');
    s = s.replace(/^INSERT\s+IGNORE\b/i, 'INSERT OR IGNORE');
    if (/\b(AUTO_INCREMENT|ENGINE\s*=|UNSIGNED)\b/i.test(s)) throw untranslatable(sql, 'MySQL-only syntax');
    return [s, ...extra];
}

// MySQL JSON_TYPE names a type in capitals ('INTEGER', 'STRING'); SQLite's json_type(x, path) uses
// 'integer' and 'text'. JSON_VALUE does not exist in SQLite; on a value whose JSON type was already
// checked (migration 023 always checks first) json_extract returns the same scalar. Only these two
// guarded forms are translated; any other JSON_TYPE/JSON_VALUE use throws instead of silently
// meaning something else on SQLite (the translation emits lower-case json_type).
const JSON_PATH = String.raw`'\$(?:\.\w+)+'`;
const JSON_TYPE_CHECK = new RegExp(String.raw`\bJSON_TYPE\(JSON_EXTRACT\(([\w.]+), (${JSON_PATH})\)\) = '(INTEGER|STRING)'`, 'g');
const JSON_VALUE_CALL = new RegExp(String.raw`\bJSON_VALUE\(([\w.]+), (${JSON_PATH})(?: RETURNING SIGNED)?\)`, 'g');
function translateJson(s, sql) {
    const leftover = text => /\bJSON_VALUE\b/i.test(text) || /\bJSON_TYPE\b/.test(text);
    if (!leftover(s)) return s;
    const out = s.replace(JSON_TYPE_CHECK, (_, column, path, type) => `json_type(${column}, ${path}) = '${type === 'INTEGER' ? 'integer' : 'text'}'`)
        .replace(JSON_VALUE_CALL, (_, column, path) => `json_extract(${column}, ${path})`);
    if (leftover(out)) throw untranslatable(sql, 'a JSON_TYPE/JSON_VALUE form other than the guarded ones in migration 023');
    return out;
}

function bindable(value, sql) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'bigint' || Buffer.isBuffer(value)) return value;
    throw untranslatable(sql, `a ${typeof value} parameter`);
}

function mapError(error, sql) {
    if (error instanceof FakeMysqlError) return error;
    const m = error.message ?? '';
    const as = (code, errno) => Object.assign(new FakeMysqlError(`${m} [${sql.replace(/\s+/g, ' ').slice(0, 120)}]`, code, errno), { cause: error });
    if (/UNIQUE constraint failed/.test(m)) return as('ER_DUP_ENTRY', 1062);
    if (/duplicate column name/.test(m)) return as('ER_DUP_FIELDNAME', 1060);
    if (/FOREIGN KEY constraint failed/.test(m)) return as('ER_NO_REFERENCED_ROW_2', 1452);
    if (/CHECK constraint failed/.test(m)) return as('ER_CHECK_CONSTRAINT_VIOLATED', 3819);
    if (/NOT NULL constraint failed/.test(m)) return as('ER_BAD_NULL_ERROR', 1048);
    if (/no such table/.test(m)) return as('ER_NO_SUCH_TABLE', 1146);
    if (/index \S+ already exists/.test(m)) return as('ER_DUP_KEYNAME', 1061);
    if (/no such index/.test(m)) return as('ER_CANT_DROP_FIELD_OR_KEY', 1091);
    if (/syntax error|incomplete input|unrecognized token/.test(m)) return as('ER_PARSE_ERROR', 1064);
    return as('ER_UNKNOWN_ERROR', 1105);
}

function execute(db, sql, params = []) {
    if (fakeMysql.unavailable) {
        throw Object.assign(new Error(`connect ${fakeMysql.unavailable}`), { code: fakeMysql.unavailable });
    }
    if (!Array.isArray(params)) throw untranslatable(sql, 'non-array parameters');
    // SQLite cannot ALTER a CHECK. Rebuild the tables with a kind allow-list, preserving rows
    // and indexes, so expansion is actually enforced by the fake as well as by MySQL CI.
    const guideCheck = sql.match(/^ALTER TABLE (catalog_guide_state|catalog_guide_ids|catalog_guide_leases|catalog_field_states|catalog_guide_field_updates|catalog_observations) (?:(?:DROP CHECK `([^`]+)`, )?)ADD CONSTRAINT (\w+) CHECK \(([\s\S]+)\)$/i);
    if (guideCheck) {
        const [, table, oldName, newName, clause] = guideCheck;
        const original = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
        const old = oldName ? db.prepare(`SELECT CHECK_CLAUSE AS clause FROM ${FAKE_CHECKS} WHERE CONSTRAINT_NAME = ?`).get(oldName) : null;
        const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table);
        const temporary = `${table}_check_update`;
        let create = original.replace(/^(CREATE TABLE\s+)(?:IF NOT EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\w+)/i, `$1${temporary}`);
        if (old) create = create.replace(old.clause, clause);
        else create = create.replace(/\)\s*$/, `, CONSTRAINT ${newName} CHECK (${clause}))`);
        db.exec('PRAGMA foreign_keys = OFF'); // dropping the old copy must not cascade to its children
        db.exec('SAVEPOINT guide_check_update');
        try {
            db.exec(create);
            db.exec(`INSERT INTO ${temporary} SELECT * FROM ${table}`);
            db.exec(`DROP TABLE ${table}`);
            db.exec(`ALTER TABLE ${temporary} RENAME TO ${table}`);
            for (const index of indexes) db.exec(index.sql);
            if (oldName) {
                db.prepare(`DELETE FROM ${FAKE_CONSTRAINTS} WHERE TABLE_NAME = ? AND CONSTRAINT_NAME = ?`).run(table, oldName);
                db.prepare(`DELETE FROM ${FAKE_CHECKS} WHERE CONSTRAINT_NAME = ?`).run(oldName);
            }
            db.prepare(`INSERT INTO ${FAKE_CONSTRAINTS} (TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE) VALUES (?, ?, 'CHECK')`).run(table, newName);
            db.prepare(`INSERT INTO ${FAKE_CHECKS} (CONSTRAINT_SCHEMA, CONSTRAINT_NAME, CHECK_CLAUSE) VALUES ('fake', ?, ?)`).run(newName, clause);
            db.exec('RELEASE guide_check_update');
            return [{ affectedRows: 0, insertId: 0 }, undefined];
        } catch (error) { db.exec('ROLLBACK TO guide_check_update'); db.exec('RELEASE guide_check_update'); throw error; }
        finally { db.exec('PRAGMA foreign_keys = ON'); }
    }
    const statements = translate(sql);
    let result = statements.length ? undefined : [{ affectedRows: 0, insertId: 0 }, undefined];
    for (const [i, statement] of statements.entries()) {
        fakeMysql.statements.push(statement);
        try {
            const stmt = db.prepare(statement);
            const args = i === 0 ? params.map(v => bindable(v, sql)) : [];
            if (/^\s*(SELECT|SHOW|WITH|PRAGMA)\b/i.test(statement)) {
                result ??= [stmt.all(...args).map(row => ({ ...row })), []];
            } else {
                const info = stmt.run(...args);
                result ??= [{ affectedRows: Number(info.changes), insertId: Number(info.lastInsertRowid) }, undefined];
            }
        } catch (error) {
            throw mapError(error, sql);
        }
    }
    return result;
}

/** A promise mutex: one transaction at a time, like row locks on a single-writer database. */
function createLock() {
    let tail = Promise.resolve();
    return () => {
        let release;
        const next = new Promise(r => { release = r; });
        const acquired = tail.then(() => release);
        tail = tail.then(() => next);
        return acquired;
    };
}
const locks = new Map();

function createPool(options = {}) {
    fakeMysql.poolOptions.push({ ...options, password: options.password ? '[set]' : '' });
    const name = options.database ?? 'gogon';
    const db = database(name);
    if (!locks.has(name)) locks.set(name, createLock());
    const lock = locks.get(name);
    let ended = false;
    const guard = () => { if (ended) throw new Error('Pool is closed.'); };

    return {
        async query(sql, params) {
            guard();
            return execute(db, sql, params);
        },
        async execute(sql, params) {
            guard();
            return execute(db, sql, params);
        },
        async getConnection() {
            guard();
            if (fakeMysql.unavailable) throw Object.assign(new Error(`connect ${fakeMysql.unavailable}`), { code: fakeMysql.unavailable });
            const release = await lock();
            let inTx = false;
            let released = false;
            return {
                query: async (sql, params) => execute(db, sql, params),
                execute: async (sql, params) => execute(db, sql, params),
                async beginTransaction() { db.exec('BEGIN'); inTx = true; },
                async commit() { if (inTx) { db.exec('COMMIT'); inTx = false; } },
                async rollback() { if (inTx) { db.exec('ROLLBACK'); inTx = false; } },
                release() {
                    if (released) return;
                    released = true;
                    if (inTx) { db.exec('ROLLBACK'); inTx = false; }
                    release();
                },
            };
        },
        async end() { ended = true; },
    };
}

export const fakeMysql2 = { createPool };
export default fakeMysql2;
