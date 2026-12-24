-- 027_chest_spawns.sql - specs/tasks/2026-12-chest-spawns.md
-- Every chest found, kept forever. The key makes a chest read from Discord and from the game one row.
-- x and y are -1 when unknown: alerts before September 2025 named only the realm, and a key cannot hold NULL.
CREATE TABLE IF NOT EXISTS chest_spawns (
    found_at VARCHAR(30) NOT NULL,
    chest_name VARCHAR(100) NOT NULL,
    realm_name VARCHAR(191) NOT NULL,
    x INT NOT NULL,
    y INT NOT NULL,
    PRIMARY KEY (found_at, chest_name, realm_name, x, y),
    INDEX idx_chest_spawns_place (chest_name, realm_name, x, y)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
