-- Restore the globalInfo columns on maps used by services/kz/mapGlobalInfoSync.js.
-- The original migration was deleted in "nuke old migrations" without folding the
-- columns into schema.sql, so databases created after that never got them.
-- Run: mysql -u user -p database < db/migrations/add_map_global_info.sql

ALTER TABLE maps
ADD COLUMN IF NOT EXISTS globalInfo JSON DEFAULT NULL COMMENT 'GOKZ/CS2KZ API data: workshop_url, difficulty, filesize',
ADD COLUMN IF NOT EXISTS globalInfo_updated_at TIMESTAMP NULL DEFAULT NULL COMMENT 'Last time globalInfo was fetched from GOKZ/CS2KZ API',
ADD INDEX IF NOT EXISTS idx_globalInfo_updated (globalInfo_updated_at);
