-- 028_chest_routes.sql - specs/tasks/2026-12-gogon-site.md
-- Chest routes an account started, and the chests it found in each realm it checked.
CREATE TABLE IF NOT EXISTS chest_routes (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    account_id BIGINT NOT NULL,
    name VARCHAR(100) NOT NULL,
    realms INT NOT NULL,
    stops LONGTEXT NOT NULL,
    created_at VARCHAR(30) NOT NULL,
    FOREIGN KEY (account_id) REFERENCES arena_accounts (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS chest_route_visits (
    route_id BIGINT NOT NULL,
    realm_id BIGINT NOT NULL,
    found INT NOT NULL,
    PRIMARY KEY (route_id, realm_id),
    FOREIGN KEY (route_id) REFERENCES chest_routes (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
