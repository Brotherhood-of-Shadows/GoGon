-- 024_game_session.sql - AC-AUTH-006
-- The last validated game session, so a restart resumes it instead of signing in again. One row:
-- only one account is ever signed in. The account email and cookies are AES-256-GCM ciphertext.
CREATE TABLE IF NOT EXISTS game_session (
    id TINYINT NOT NULL PRIMARY KEY CHECK (id = 1),
    ciphertext TEXT NOT NULL,
    updated_at VARCHAR(30) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
