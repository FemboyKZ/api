-- refresh_worldrecords_cache copied r.steamid64 from kz_records_partitioned, which is
-- NULL on some rows in older databases, and kz_worldrecords_cache.steamid64 is NOT NULL.
-- Take it from the joined kz_players row instead: NOT NULL UNIQUE there and canonical.
-- Run: mysql -u user -p kz_records < db/migrations/fix_worldrecords_cache_null_steamid64.sql

DELIMITER $$

DROP PROCEDURE IF EXISTS refresh_worldrecords_cache$$
CREATE PROCEDURE refresh_worldrecords_cache()
BEGIN
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
  -- Rollback on error
  ROLLBACK;
  RESIGNAL;
  END;

  START TRANSACTION;

  -- Use REPLACE INTO instead of TRUNCATE+INSERT to handle duplicates
  -- This avoids race conditions when multiple processes call the procedure
  -- Find best time from non-banned players only
  REPLACE INTO kz_worldrecords_cache (map_id, mode, stage, teleports, player_id, steamid64, time, points, server_id, created_on)
  SELECT 
  r.map_id,
  r.mode,
  r.stage,
  CASE WHEN r.teleports = 0 THEN 0 ELSE 1 END as teleports,
  r.player_id,
  p.steamid64,
  r.time,
  r.points,
  r.server_id,
  r.created_on
  FROM kz_records_partitioned r
  INNER JOIN kz_players p ON r.player_id = p.id
  INNER JOIN (
  -- Only consider records from non-banned players when finding best times
  SELECT 
    rp.map_id, 
    rp.mode, 
    rp.stage,
    CASE WHEN rp.teleports = 0 THEN 0 ELSE 1 END as tp_group,
    MIN(rp.time) as best_time
  FROM kz_records_partitioned rp
  INNER JOIN kz_players pl ON rp.player_id = pl.id
  WHERE rp.player_id IS NOT NULL
    AND (pl.is_banned IS NULL OR pl.is_banned = FALSE)
  GROUP BY rp.map_id, rp.mode, rp.stage, tp_group
  ) best ON r.map_id = best.map_id 
  AND r.mode = best.mode 
  AND r.stage = best.stage
  AND CASE WHEN r.teleports = 0 THEN 0 ELSE 1 END = best.tp_group
  AND r.time = best.best_time
  -- Ensure the record holder is not banned
  WHERE (p.is_banned IS NULL OR p.is_banned = FALSE);

  COMMIT;
END$$

DELIMITER ;

CALL refresh_worldrecords_cache();
