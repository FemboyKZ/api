/**
 * Cross-server chat relay.
 *
 * In-game plugins POST every chat line to /chat/messages. This module:
 *   - resolves the origin server (ip:port) to its alias/game/region from
 *     config/servers.json,
 *   - assigns a monotonic relay cursor id and keeps the last N messages in a
 *     ring buffer,
 *   - persists each message to the chat_messages table (best effort),
 *   - wakes any parked long-poll readers (GET /chat/stream) so other servers
 *     receive the message near-instantly,
 *   - mirrors the message to Socket.IO subscribers (web).
 *
 * The cursor is in-memory only and resets when the API restarts;
 * plugins re-sync via the `after=-1` handshake, so a restart just drops backlog,
 * never breaks the stream.
 */

const fs = require("fs");
const path = require("path");
const pool = require("../../db");
const logger = require("../../utils/logger");
const {
  sanitizePlayerName,
  convertToSteamID64,
} = require("../../utils/validators");
const { parsePlayersList } = require("../../utils/playersList");
const { emitChatMessage } = require("./websocket");

const RING_CAPACITY = 300; // messages kept in memory for late readers
const MAX_STREAM_BATCH = 25; // Messages per /chat/stream response.
// Byte budgets, not code-point counts
const MAX_MESSAGE_BYTES = 512;
const MAX_NAME_BYTES = 64;
const RETENTION_DAYS = 30; // chat_messages older than this are pruned

// ip:port -> { alias, game, region, hidden }
let serverLookup = new Map();

// Ring buffer of recent messages; each entry is the full internal record.
const ring = [];
let nextId = 1;

// Parked long-poll readers: Set of { after, excludeKey, resolve, timer }.
const waiters = new Set();

/**
 * (Re)load the ip:port -> metadata map from config/servers.json.
 * Mirrors the path used by services/servers/updateLoop.js (relative to the process cwd).
 */
function loadServerLookup() {
  try {
    const file = path.join(process.cwd(), "config", "servers.json");
    const servers = JSON.parse(fs.readFileSync(file, "utf8"));
    const map = new Map();
    for (const s of servers) {
      if (!s.ip || !s.port || !s.alias) continue;
      map.set(`${s.ip}:${s.port}`, {
        alias: s.alias,
        game: s.game || "unknown",
        region: s.region || null,
        hidden: !!s.hidden,
      });
    }
    serverLookup = map;
    logger.info(`Cross-chat: loaded ${map.size} server aliases`);
  } catch (error) {
    logger.error(`Cross-chat: failed to load server aliases: ${error.message}`);
  }
}

/**
 * Cap a string at `maxBytes` of UTF-8 without splitting a code point.
 */
function truncateBytes(text, maxBytes) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let used = 0;
  let out = "";
  for (const ch of text) {
    // iterates by code point, so a surrogate pair is kept or dropped whole
    const size = Buffer.byteLength(ch);
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return out;
}

/**
 * Strip in-game color/control codes, collapse whitespace, cap length.
 * Keeps visible Unicode (emoji, hearts, non-latin text).
 */
function sanitizeMessage(text) {
  if (!text || typeof text !== "string") return "";
  let cleaned = text.replace(/[\x00-\x1F\x7F]/g, ""); // color codes / control
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  return truncateBytes(cleaned, MAX_MESSAGE_BYTES);
}

function headId() {
  return nextId - 1;
}

/**
 * Messages newer than `after`, excluding those originating from `excludeKey`
 * (the caller's own server already showed them locally).
 */
function getSince(after, excludeKey) {
  const readerGame = serverLookup.get(excludeKey)?.game;
  const out = [];
  for (const m of ring) {
    if (m.id > after && m.serverKey !== excludeKey) {
      out.push(toWire(m, readerGame));
    }
  }
  return out;
}

/**
 * One capped batch plus the cursor to send next.
 * A truncated batch reports its own last id, not the ring head, so the remainder isn't skipped.
 */
function batchSince(after, excludeKey) {
  const messages = getSince(after, excludeKey);
  if (messages.length > MAX_STREAM_BATCH) {
    const batch = messages.slice(0, MAX_STREAM_BATCH);
    return { cursor: batch[batch.length - 1].id, messages: batch };
  }
  return { cursor: headId(), messages };
}

// Lean shape sent to the game servers.
// `muted` also covers a sender who hides only the reader's game.
function toWire(m, readerGame) {
  return {
    id: m.id,
    alias: m.alias,
    game: m.game,
    steamid: m.steamid,
    name: m.name,
    message: m.message,
    team: m.team,
    muted: m.muted || m.hiddenGames.includes(readerGame),
  };
}

function cleanPlayerName(name) {
  return truncateBytes(sanitizePlayerName(name) || "Unknown", MAX_NAME_BYTES);
}

/** Online servers for the plugins' mute menus. Players without a SteamID can't be muted, so they are left out. */
async function listServers(excludeKey) {
  const [rows] = await pool.query(
    "SELECT ip, port, map, players_list FROM servers WHERE status = 1",
  );
  const online = new Map(rows.map((row) => [`${row.ip}:${row.port}`, row]));

  const servers = [];
  for (const [key, cfg] of serverLookup) {
    const row = online.get(key);
    if (!row || cfg.hidden || key === excludeKey) continue;

    servers.push({
      alias: cfg.alias,
      game: cfg.game,
      region: cfg.region,
      map: row.map || "",
      players: parsePlayersList(row)
        .map((p) => ({
          steamid: convertToSteamID64(p.steamid),
          name: cleanPlayerName(p.name),
        }))
        .filter((p) => p.steamid),
    });
  }
  return servers;
}

function removeWaiter(w) {
  if (waiters.has(w)) {
    clearTimeout(w.timer);
    waiters.delete(w);
  }
}

/**
 * Ingest a chat line. Returns the stored record, or null when the message is
 * unusable, or { error } when the origin server is unknown.
 */
function addMessage({
  ip,
  port,
  steamid,
  name,
  message,
  team,
  muted,
  hiddenGames,
}) {
  const serverKey = `${ip}:${port}`;
  const cfg = serverLookup.get(serverKey);
  if (!cfg) return { error: "Server not registered" };

  const cleanMsg = sanitizeMessage(message);
  if (!cleanMsg) return null; // empty after sanitization, nothing to relay

  const record = {
    id: nextId++,
    serverKey,
    ip,
    port,
    alias: cfg.alias,
    game: cfg.game,
    region: cfg.region,
    steamid: convertToSteamID64(steamid) || null,
    name: cleanPlayerName(name),
    message: cleanMsg,
    team: team ? 1 : 0,
    muted: !!muted,
    hiddenGames: Array.isArray(hiddenGames) ? hiddenGames : [],
    ts: Date.now(),
  };

  ring.push(record);
  if (ring.length > RING_CAPACITY) ring.shift();

  persist(record);
  wakeWaiters();

  emitChatMessage({
    alias: record.alias,
    game: record.game,
    region: record.region,
    name: record.name,
    message: record.message,
    team: record.team,
    muted: record.muted,
  });

  return record;
}

function persist(record) {
  pool
    .query(
      `INSERT INTO chat_messages
       (server_ip, server_port, alias, game, region, steamid, name, message, team)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.ip,
        record.port,
        record.alias,
        record.game,
        record.region,
        record.steamid,
        record.name,
        record.message,
        record.team,
      ],
    )
    .catch((error) =>
      logger.error(`Cross-chat persist failed: ${error.message}`),
    );
}

function wakeWaiters() {
  for (const w of [...waiters]) {
    const batch = batchSince(w.after, w.excludeKey);
    if (batch.messages.length > 0) {
      removeWaiter(w);
      w.resolve({ ...batch, aborted: false });
    }
  }
}

/**
 * Long-poll read. Resolves immediately if backlog exists, otherwise parks until
 * a new message arrives or timeoutMs elapses.
 *
 * Returns { promise, cancel }. The router awaits `promise` and must call
 * `cancel()` if the client disconnects first (so the waiter/timer is freed).
 * Resolved value: { cursor, messages, aborted } `aborted` true means the
 * client went away and no response should be written.
 */
function wait(after, excludeKey, timeoutMs) {
  // Handshake: a fresh reader (after < 0) or one whose cursor is ahead of
  // ours because the API restarted and the in-memory cursor reset (after > head)
  // just syncs to the current cursor with no backlog, so a server never
  // replays old chat and never gets stuck waiting for an id we'll never reach.
  if (after < 0 || after > headId()) {
    return {
      promise: Promise.resolve({
        cursor: headId(),
        messages: [],
        aborted: false,
      }),
      cancel: () => {},
    };
  }

  const backlog = batchSince(after, excludeKey);
  if (backlog.messages.length > 0) {
    return {
      promise: Promise.resolve({ ...backlog, aborted: false }),
      cancel: () => {},
    };
  }

  let waiter;
  const promise = new Promise((resolve) => {
    waiter = { after, excludeKey, resolve };
    waiter.timer = setTimeout(() => {
      removeWaiter(waiter);
      resolve({ cursor: headId(), messages: [], aborted: false });
    }, timeoutMs);
    waiters.add(waiter);
  });

  const cancel = () => {
    if (waiters.has(waiter)) {
      removeWaiter(waiter);
      waiter.resolve({ cursor: headId(), messages: [], aborted: true });
    }
  };

  return { promise, cancel };
}

/** Delete chat_messages older than the retention window. */
async function purgeOldMessages() {
  try {
    const [result] = await pool.query(
      `DELETE FROM chat_messages WHERE created_at < (NOW() - INTERVAL ${RETENTION_DAYS} DAY)`,
    );
    if (result.affectedRows > 0) {
      logger.info(
        `Cross-chat: pruned ${result.affectedRows} message(s) older than ${RETENTION_DAYS}d`,
      );
    }
  } catch (error) {
    logger.error(`Cross-chat prune failed: ${error.message}`);
  }
}

/**
 * Start the retention job: prune once now, then on a fixed interval.
 * @param {number} intervalMs - how often to prune (default: daily)
 */
let chatCleanupTimer = null;

function startChatCleanupJob(intervalMs = 24 * 60 * 60 * 1000) {
  purgeOldMessages();
  chatCleanupTimer = setInterval(purgeOldMessages, intervalMs);
  logger.info(
    `Cross-chat retention job started (${RETENTION_DAYS}d, every ${intervalMs / 1000 / 60 / 60}h)`,
  );
}

function stopChatCleanupJob() {
  clearInterval(chatCleanupTimer);
  chatCleanupTimer = null;
}

module.exports = {
  loadServerLookup,
  startChatCleanupJob,
  stopChatCleanupJob,
  addMessage,
  listServers,
  wait,
  headId,
  // exposed for tests
  sanitizeMessage,
  _ring: ring,
};
