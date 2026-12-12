/**
 * Per-gamemode playtime the game-server plugins report each interval.
 *
 * Mode keys belong to one game.
 */

const GAME_MODES = {
  csgo: ["kz_vanilla", "kz_simple", "kz_timer"], // gokz
  counterstrike2: ["cs2kz_vnl", "cs2kz_ckz"], // cs2kz
};
const ALL_MODES = Object.values(GAME_MODES).flat();

// Clamp per report to guard against a buggy/abusive delta.
const MAX_DELTA_SECONDS = 3600;

/**
 * @param {string} game - The server's registered game
 * @param {object} reported - The plugin's playtime_modes for one player
 * @returns {{deltas: Array<[string, number]>, foreign: string[]}}
 *   deltas: [mode, seconds] to add, only this game's modes with a positive value;
 *   foreign: known mode keys of another game that were reported.
 */
function splitModeDeltas(game, reported) {
  const own = GAME_MODES[game] ?? [];
  const deltas = [];
  for (const key of own) {
    if (!(key in reported)) continue; // only modes the plugin reported
    const raw = Number(reported[key]);
    if (!Number.isFinite(raw) || raw <= 0) continue; // no data this interval, leave any accrued value alone
    deltas.push([key, Math.min(Math.round(raw), MAX_DELTA_SECONDS)]);
  }
  const foreign = ALL_MODES.filter(
    (key) => !own.includes(key) && key in reported,
  );
  return { deltas, foreign };
}

module.exports = { GAME_MODES, splitModeDeltas };
