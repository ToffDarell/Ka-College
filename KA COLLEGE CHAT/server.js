require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json({ limit: "16kb" }));
const server = http.createServer(app);

// Comma-separated list of origins allowed to open a socket connection.
// Defaults to local dev; set ALLOWED_ORIGINS in Render to the real deployed
// URL(s) (e.g. https://ka-college.onrender.com) once you know it.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

const io = new Server(server, {
  cors: { origin: allowedOrigins }
});

// Server-only admin client — verifies session tokens and writes reports
// with full access, bypassing RLS. SUPABASE_SERVICE_ROLE_KEY must never be
// sent to the browser or added to the /supabase-config.js route below.
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

// Rejects the connection before any handler runs unless the client proves,
// via a live Supabase access token, that it's a signed-in user (any Google account).
io.use(async (socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;

  if (!token) {
    return next(new Error("Authentication required"));
  }

  const { data, error } = await supabaseAdmin.auth.getUser(token);

  if (error || !data?.user) {
    return next(new Error("Invalid or expired session"));
  }

  const email = data.user.email || "";

  // Fail open on infrastructure errors (a Supabase hiccup shouldn't lock
  // everyone out) — only an explicit is_banned = true blocks the connection.
  const { data: profile, error: profileError } = await supabaseAdmin
    .from("profiles")
    .select("is_banned")
    .eq("id", data.user.id)
    .maybeSingle();

  if (profileError) {
    console.error("Profile lookup error:", profileError.message);
  } else if (profile?.is_banned) {
    return next(new Error("Your account has been banned"));
  }

  socket.data.user = { id: data.user.id, email };
  next();
});

// Serve the Supabase + public Turnstile config from env vars instead of committing keys to source.
app.get("/supabase-config.js", (_req, res) => {
  res.type("application/javascript").send(
    `const SUPABASE_URL = ${JSON.stringify(process.env.SUPABASE_URL || "")};\n` +
    `const SUPABASE_ANON_KEY = ${JSON.stringify(process.env.SUPABASE_ANON_KEY || "")};\n` +
    `const TURNSTILE_SITE_KEY = ${JSON.stringify((process.env.TURNSTILE_SITE_KEY || "").trim())};\n` +
    `const supabaseClient = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);\n`
  );
});

const TURNSTILE_SECRET_KEY = (process.env.TURNSTILE_SECRET_KEY || "").trim();
const TURNSTILE_VERIFY_TIMEOUT_MS = 5000;

app.post("/verify-turnstile", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (!TURNSTILE_SECRET_KEY) {
    return res.json({ ok: true, skipped: true });
  }

  const token = typeof req.body?.token === "string" ? req.body.token.trim() : "";
  if (!token || token.length > 4096) {
    return res.status(400).json({ ok: false, error: "Please complete the human verification check." });
  }

  const forwarded = req.headers["x-forwarded-for"];
  const remoteip = typeof forwarded === "string"
    ? forwarded.split(",")[0].trim()
    : req.socket?.remoteAddress || "";

  try {
    const params = new URLSearchParams({
      secret: TURNSTILE_SECRET_KEY,
      response: token
    });
    if (remoteip) params.set("remoteip", remoteip);

    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString(),
      signal: AbortSignal.timeout(TURNSTILE_VERIFY_TIMEOUT_MS)
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();

    if (!data?.success) {
      console.warn("Turnstile verification failed:", data?.["error-codes"] || "unknown");
      return res.status(400).json({ ok: false, error: "Verification failed. Please try again." });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Turnstile verify error:", err.name === "TimeoutError" ? "timed out" : err.message);
    res.status(502).json({ ok: false, error: "Could not reach verification service. Please try again." });
  }
});

// ---------- Active users ----------
// How many unique signed-in people are connected right now. Multiple tabs from the same
// Google account count as one person so the live counter stays accurate.
function activeUserCount() {
  const uniqueUsers = new Set();
  for (const sock of io.sockets.sockets.values()) {
    const uid = sock.data?.user?.id;
    uniqueUsers.add(uid || sock.id);
  }
  return uniqueUsers.size;
}

// The login page has no signed-in socket, so it listens on this small public namespace instead. It
// carries only this number: no login, no handlers for anything a client sends, and its sockets are
// not part of the count.
const onlineNamespace = io.of("/online");
onlineNamespace.on("connection", (socket) => {
  socket.emit("active-users-count", activeUserCount());
});

// Tells everyone, signed in or not, the current number.
function broadcastActiveUsers() {
  const count = activeUserCount();
  io.emit("active-users-count", count);
  onlineNamespace.emit("active-users-count", count);
}

// Plain HTTP as well: the first number for the login page, and a fallback if sockets are blocked.
// It returns only a number.
app.get("/active-users-count", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ count: activeUserCount() });
});

// Lightweight health check for Render and uptime monitors.
app.get("/health", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, activeUsers: activeUserCount() });
});

// ---------- TURN relay credentials (Metered) ----------
// METERED_API_KEY stays on the server. The browser only ever receives the temporary ICE
// server list that Metered generates from it.
const METERED_HOST = (process.env.METERED_DOMAIN || "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const METERED_API_KEY = (process.env.METERED_API_KEY || "").trim();
const METERED_TIMEOUT_MS = 4000;

app.get("/ice-servers", async (req, res) => {
  res.set("Cache-Control", "no-store");

  // Same gate as the socket: only a signed-in user gets relay credentials, so nobody
  // else can spend the TURN quota.
  const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Authentication required" });

  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) {
    return res.status(401).json({ error: "Invalid or expired session" });
  }

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("profiles")
    .select("is_banned")
    .eq("id", data.user.id)
    .maybeSingle();

  if (profileError) {
    console.error("Profile lookup error (/ice-servers):", profileError.message);
  } else if (profile?.is_banned) {
    return res.status(403).json({ error: "Your account has been banned" });
  }

  if (!METERED_HOST || !METERED_API_KEY) {
    return res.status(503).json({ error: "TURN service is not configured" });
  }

  try {
    // GET https://<app>.metered.live/api/v1/turn/credentials?apiKey=<key>
    // returns [{ urls }, { urls, username, credential }, ...]
    const response = await fetch(
      `https://${METERED_HOST}/api/v1/turn/credentials?apiKey=${encodeURIComponent(METERED_API_KEY)}`,
      { signal: AbortSignal.timeout(METERED_TIMEOUT_MS) }
    );
    if (!response.ok) throw new Error(`Metered answered ${response.status}`);

    const list = await response.json();
    if (!Array.isArray(list) || list.length === 0) throw new Error("Metered returned no servers");

    // Pass on only the fields WebRTC needs.
    res.json(
      list.map(({ urls, username, credential }) =>
        username ? { urls, username, credential } : { urls }
      )
    );
  } catch (err) {
    // Log the reason only. The request URL contains the API key, so it is never logged.
    console.error("ICE server fetch failed:", err.name === "TimeoutError" ? "timed out" : err.message);
    res.status(502).json({ error: "Could not get relay credentials" });
  }
});

// `extensions: ["html"]` serves /privacy and /terms from privacy.html and terms.html.
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

const SCHOOL_MAX_LENGTH = 80;
const YEAR_MAX_LENGTH = 20;
const PROGRAM_MAX_LENGTH = 60;
const CHAT_MODES = ["video", "text"];

// Message reactions: a small fixed set (heart, laugh, thumbs up, wow, sad).
const REACTIONS = ["\u2764\uFE0F", "\uD83D\uDE02", "\uD83D\uDC4D", "\uD83D\uDE2E", "\uD83D\uDE22"];
const MESSAGE_ID_MAX_LENGTH = 64;
const REPLY_SNIPPET_MAX_LENGTH = 100;

// Interests: up to 5 short lines of text per person, only ever shown to their match.
const MAX_INTERESTS = 5;
const INTEREST_MAX_LENGTH = 30;

// In-memory waiting queue. Holds { socketId, school, year, program, matchSameSchool, mode, interests }.
let waitingQueue = [];

// Tracks which room each socket currently belongs to.
const socketRooms = new Map();

// Remembers the user IDs paired in each room for a few minutes after the room ends,
// so reporting an offender still captures their user ID even if they hit Next or close the tab first.
const ROOM_HISTORY_TTL_MS = 5 * 60 * 1000;
const roomParticipants = new Map(); // roomId -> Map<socketId, userId>
const reportedSessions = new Set(); // `${reporterUserId}:${roomId}` to prevent duplicate report spam
const BLOCK_SELF_MATCH = process.env.RENDER === "true" || process.env.NODE_ENV === "production";

function cleanProfileText(value, maxLength) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}

// ---------- Not the same stranger twice in a row ----------
// After two people part, they are not paired with each other again for a short while, so pressing
// Next never puts you straight back with the person you just left. Anyone else who is compatible
// always goes first. If those two are still the only ones waiting when the window ends, they are
// paired after all (see matchWaitingPairs), so nobody is left waiting for ever.
// Make the number bigger for a longer wait, smaller for a shorter one.
const RECENT_PARTNER_AVOID_MS = 8000;

// socket.id -> { partnerId, until }: who this socket last chatted with, and when the window ends.
const recentPartners = new Map();

// ---------- Rate limiting ----------
const CHAT_RATE_LIMIT_MAX = 5;
const CHAT_RATE_LIMIT_WINDOW_MS = 3000;
const CHAT_MESSAGE_MAX_LENGTH = 500;
const FIND_MATCH_COOLDOWN_MS = 1000;
const REACTION_RATE_LIMIT_MAX = 10;
const REACTION_RATE_LIMIT_WINDOW_MS = 3000;

// socket.id -> array of message timestamps within the current window.
const chatMessageTimestamps = new Map();
// socket.id -> array of reaction timestamps within the current window.
const reactionTimestamps = new Map();
// socket.id -> timestamp of the last accepted "find-match" emit.
const lastFindMatchAt = new Map();

function isChatRateLimited(socketId) {
  const now = Date.now();
  const timestamps = (chatMessageTimestamps.get(socketId) || []).filter(
    (t) => now - t < CHAT_RATE_LIMIT_WINDOW_MS
  );

  if (timestamps.length >= CHAT_RATE_LIMIT_MAX) {
    chatMessageTimestamps.set(socketId, timestamps);
    return true;
  }

  timestamps.push(now);
  chatMessageTimestamps.set(socketId, timestamps);
  return false;
}

// Reactions are only relayed, never stored, but they are still capped so nobody can flood a partner.
// Over the limit they are dropped silently.
function isReactionRateLimited(socketId) {
  const now = Date.now();
  const timestamps = (reactionTimestamps.get(socketId) || []).filter(
    (t) => now - t < REACTION_RATE_LIMIT_WINDOW_MS
  );

  if (timestamps.length >= REACTION_RATE_LIMIT_MAX) {
    reactionTimestamps.set(socketId, timestamps);
    return true;
  }

  timestamps.push(now);
  reactionTimestamps.set(socketId, timestamps);
  return false;
}

function isFindMatchOnCooldown(socketId) {
  const now = Date.now();
  const lastAt = lastFindMatchAt.get(socketId);

  if (lastAt !== undefined && now - lastAt < FIND_MATCH_COOLDOWN_MS) {
    return true;
  }

  lastFindMatchAt.set(socketId, now);
  return false;
}

// Two waiting students are compatible only if each side's "same school"
// preference (if set) is satisfied by the other side's school (case-insensitive).
// In production (Render), also prevents the same Google account from matching with itself across tabs.
function isCompatible(a, b) {
  if (BLOCK_SELF_MATCH && a.userId && b.userId && a.userId === b.userId) return false;
  const sameSchool = a.school.toLowerCase() === b.school.toLowerCase();
  if (a.matchSameSchool && !sameSchool) return false;
  if (b.matchSameSchool && !sameSchool) return false;
  if (a.mode !== b.mode) return false;
  return true;
}

// Builds a short "what matched" summary for two paired students, using only
// the school/year/program values they already submitted for matching. Returns
// null when none line up, so the client shows no shared-field message.
function buildMatchInfo(a, b) {
  const sameSchool = a.school.toLowerCase() === b.school.toLowerCase();
  const sameProgram = !!a.program && !!b.program && a.program.toLowerCase() === b.program.toLowerCase();
  const sameYear = !!a.year && !!b.year && a.year.toLowerCase() === b.year.toLowerCase();

  if (!sameSchool && !sameProgram && !sameYear) return null;

  return {
    sameSchool,
    sameProgram,
    sameYear,
    school: sameSchool ? a.school : null,
    program: sameProgram ? a.program : null,
    year: sameYear ? a.year : null
  };
}

// Cleans the interests a client sent: text only, one line each, at most 30 characters, no duplicates
// (ignoring case), at most 5 in all. They end up in a chat line, so control and invisible
// direction characters are removed as well.
function cleanInterests(value) {
  if (!Array.isArray(value)) return [];

  const seen = new Set();
  const cleaned = [];

  for (const item of value) {
    if (typeof item !== "string") continue;

    const text = item
      .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, INTEREST_MAX_LENGTH)
      .trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;

    seen.add(key);
    cleaned.push(text);
    if (cleaned.length === MAX_INTERESTS) break;
  }

  return cleaned;
}

// Which of theirs are also in mine, ignoring case, written the way they wrote them.
function sharedInterests(theirs, mine) {
  const mineLower = new Set((mine || []).map((interest) => interest.toLowerCase()));
  return (theirs || []).filter((interest) => mineLower.has(interest.toLowerCase()));
}

// True while two sockets are inside the avoid window after parting. Either side's record is enough.
function isRecentPartner(idA, idB) {
  const now = Date.now();

  return [[idA, idB], [idB, idA]].some(([owner, other]) => {
    const record = recentPartners.get(owner);
    if (!record) return false;

    if (now >= record.until) {
      recentPartners.delete(owner); // the window is over, so the record is no use to anyone
      return false;
    }
    return record.partnerId === other;
  });
}

// Called just before a socket leaves its room: remembers who it was chatting with, for both of them.
function rememberPartner(socket, roomId) {
  if (!socket.connected) return; // closing the tab: nobody will meet this socket again

  const room = io.sockets.adapter.rooms.get(roomId);
  const partnerId = room ? [...room].find((id) => id !== socket.id) : null;
  if (!partnerId) return; // the other side already left (both pressed Next)

  const until = Date.now() + RECENT_PARTNER_AVOID_MS;
  recentPartners.set(socket.id, { partnerId, until });
  recentPartners.set(partnerId, { partnerId: socket.id, until });

  // Two people held apart may both still be waiting when the window ends, and nothing else would
  // wake them up, so look at the waiting line again then.
  setTimeout(matchWaitingPairs, RECENT_PARTNER_AVOID_MS + 100).unref();
}

// Pairs two students. Tells one side to be the WebRTC offer initiator, and hands each side the
// other's college/course so the UI can show a match badge. socket is the one who just searched,
// entry is the one who was already waiting (already taken out of the queue).
// Every pairing gets its own room name, even for the same two people, so a late message from their
// earlier chat can never land in the new one.
let roomCounter = 0;

function pairUp(socket, profile, entry) {
  const partnerSocket = io.sockets.sockets.get(entry.socketId);

  const roomId = `room-${++roomCounter}-${socket.id}-${entry.socketId}`;
  socket.join(roomId);
  partnerSocket.join(roomId);

  socketRooms.set(socket.id, roomId);
  socketRooms.set(entry.socketId, roomId);

  roomParticipants.set(
    roomId,
    new Map([
      [socket.id, socket.data.user.id],
      [entry.socketId, partnerSocket.data.user.id]
    ])
  );

  const matchInfo = buildMatchInfo(profile, entry);

  socket.emit("match-found", {
    roomId,
    initiator: true,
    mode: profile.mode,
    matchInfo,
    partner: {
      school: entry.school,
      year: entry.year,
      program: entry.program,
      interests: entry.interests || [],
      sharedInterests: sharedInterests(entry.interests, profile.interests)
    }
  });
  partnerSocket.emit("match-found", {
    roomId,
    initiator: false,
    mode: profile.mode,
    matchInfo,
    partner: {
      school: profile.school,
      year: profile.year,
      program: profile.program,
      interests: profile.interests || [],
      sharedInterests: sharedInterests(profile.interests, entry.interests)
    }
  });
}

// Pairs anyone in the waiting line who can be paired right now. find-match deals with new arrivals;
// this runs when an avoid window ends, for two people who were held apart and are still waiting.
// It uses the same isCompatible rules, so college, course and mode filtering is unchanged.
function matchWaitingPairs() {
  for (let i = 0; i < waitingQueue.length; i++) {
    const waiting = waitingQueue[i];
    if (!io.sockets.sockets.get(waiting.socketId)) {
      waitingQueue.splice(i, 1); // left without cleaning up
      i--;
      continue;
    }

    for (let j = i + 1; j < waitingQueue.length; j++) {
      const other = waitingQueue[j];
      const otherSocket = io.sockets.sockets.get(other.socketId);
      if (!otherSocket) {
        waitingQueue.splice(j, 1);
        j--;
        continue;
      }

      if (!isCompatible(waiting, other) || isRecentPartner(waiting.socketId, other.socketId)) continue;

      // The one who joined the line later plays the newcomer, exactly as in find-match.
      waitingQueue.splice(j, 1);
      waitingQueue.splice(i, 1);
      pairUp(otherSocket, other, waiting);
      i--; // the line shifted, so look at the same position again
      break;
    }
  }
}

io.on("connection", (socket) => {
  console.log(`Connected: ${socket.id}`);

  // Everyone, the new socket included, gets the new number.
  broadcastActiveUsers();

  socket.on("find-match", async (payload = {}) => {
    if (isFindMatchOnCooldown(socket.id)) {
      socket.emit("rate-limited", { context: "find-match" });
      return;
    }

    // Re-check ban status so an account banned while already connected cannot keep matching.
    try {
      const { data: liveProfile } = await supabaseAdmin
        .from("profiles")
        .select("is_banned")
        .eq("id", socket.data.user.id)
        .maybeSingle();
      if (liveProfile?.is_banned) {
        socket.emit("account-banned");
        socket.disconnect(true);
        return;
      }
    } catch (err) {
      console.error("Live ban check error:", err.message);
    }

    if (!socket.connected) return;

    const school = cleanProfileText(payload.school, SCHOOL_MAX_LENGTH);
    const year = cleanProfileText(payload.year, YEAR_MAX_LENGTH);
    const program = cleanProfileText(payload.program, PROGRAM_MAX_LENGTH);
    const matchSameSchool = !!payload.matchSameSchool;
    const mode = CHAT_MODES.includes(payload.mode) ? payload.mode : "video";

    if (!school) return;

    const interests = cleanInterests(payload.interests);

    const profile = {
      userId: socket.data.user.id,
      school,
      year,
      program,
      matchSameSchool,
      mode,
      interests
    };

    // Remove any stale entry for this socket first (e.g. re-clicking Find Match).
    waitingQueue = waitingQueue.filter((entry) => entry.socketId !== socket.id);

    let matchIndex = -1;
    for (let i = 0; i < waitingQueue.length; i++) {
      const entry = waitingQueue[i];
      const partnerSocket = io.sockets.sockets.get(entry.socketId);

      if (!partnerSocket) {
        // Partner disconnected without cleanup; drop the stale entry and keep scanning.
        waitingQueue.splice(i, 1);
        i--;
        continue;
      }

      // Compatible as before, and not the person this socket has just parted from.
      if (isCompatible(profile, entry) && !isRecentPartner(socket.id, entry.socketId)) {
        matchIndex = i;
        break;
      }
    }

    if (matchIndex !== -1) {
      const [entry] = waitingQueue.splice(matchIndex, 1);
      pairUp(socket, profile, entry);
    } else {
      waitingQueue.push({ socketId: socket.id, ...profile });
      socket.emit("waiting");
    }
  });

  // Relay WebRTC signaling data (SDP offers/answers, ICE candidates)
  socket.on("signal", ({ roomId, data }) => {
    if (!roomId || !socket.rooms.has(roomId)) return;
    socket.to(roomId).emit("signal", data);
  });

  // Tells the other person that this one switched their mic or camera on or off, so their screen
  // can say so instead of just showing a black picture or silence.
  socket.on("media-state", (payload) => {
    const { roomId, mic, cam } = payload || {};
    if (!roomId || !socket.rooms.has(roomId)) return;
    socket.to(roomId).emit("media-state", { mic: mic !== false, cam: cam !== false });
  });

  // Text chat relay
  socket.on("chat-message", (payload) => {
    const { roomId, message, messageId, replyToMessageId, replySnippet } = payload || {};
    if (!roomId || !socket.rooms.has(roomId)) return;

    if (isChatRateLimited(socket.id)) {
      socket.emit("rate-limited", { context: "chat-message" });
      return;
    }

    const trimmedMessage = typeof message === "string" ? message.slice(0, CHAT_MESSAGE_MAX_LENGTH) : message;
    // The sender's id for this message rides along as a second argument, so a reaction can name
    // it. Clients that do not know about ids simply ignore it.
    const safeMessageId =
      typeof messageId === "string" && messageId.length > 0 && messageId.length <= MESSAGE_ID_MAX_LENGTH
        ? messageId
        : undefined;
    // A reply names the message it answers and carries a short snippet of it. Both are checked and
    // cut down here. The receiving client uses its own copy of the original when it has one, and
    // only falls back to the snippet. Clients that do not know about replies ignore the extra argument.
    const reply =
      typeof replyToMessageId === "string" && replyToMessageId.length > 0 && replyToMessageId.length <= MESSAGE_ID_MAX_LENGTH
        ? {
            messageId: replyToMessageId,
            snippet: typeof replySnippet === "string" ? replySnippet.slice(0, REPLY_SNIPPET_MAX_LENGTH) : ""
          }
        : undefined;
    socket.to(roomId).emit("chat-message", trimmedMessage, safeMessageId, reply);
  });

  // "typing" and "stop-typing": relayed to the other person only. Nothing is stored, and the client
  // already throttles how often it sends these.
  ["typing", "stop-typing"].forEach((eventName) => {
    socket.on(eventName, (payload) => {
      const { roomId } = payload || {};
      if (!roomId || !socket.rooms.has(roomId)) return;
      socket.to(roomId).emit(eventName);
    });
  });

  // A reaction to one message, relayed to the other person only. Nothing is stored. The emoji is
  // one of REACTIONS, or null to take the reaction back.
  socket.on("message-reaction", (payload) => {
    const { roomId, messageId, emoji } = payload || {};
    if (!roomId || !socket.rooms.has(roomId)) return;
    if (typeof messageId !== "string" || !messageId || messageId.length > MESSAGE_ID_MAX_LENGTH) return;
    if (emoji !== null && !REACTIONS.includes(emoji)) return;
    if (isReactionRateLimited(socket.id)) return;

    socket.to(roomId).emit("message-reaction", { messageId, emoji });
  });

  // Report the current partner. Runs server-side so the reported user's
  // verified id never has to be sent to the reporting client.
  // Uses roomParticipants so the reported user's ID is still captured even if
  // they hit Next or closed the tab right before the report was submitted.
  socket.on("report", async ({ roomId, reason } = {}, callback) => {
    if (typeof callback !== "function") return;

    const participants = roomId ? roomParticipants.get(roomId) : null;
    if (!roomId || (!socket.rooms.has(roomId) && !(participants && participants.has(socket.id)))) {
      return callback({ error: "You're not in an active chat." });
    }

    const reportKey = `${socket.data.user.id}:${roomId}`;
    if (reportedSessions.has(reportKey)) {
      return callback({ error: "You have already reported this chat." });
    }

    const trimmedReason = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
    if (!trimmedReason) {
      return callback({ error: "Please describe the issue." });
    }

    const room = io.sockets.adapter.rooms.get(roomId);
    const partnerSocketId = room ? [...room].find((id) => id !== socket.id) : null;
    const partnerSocket = partnerSocketId ? io.sockets.sockets.get(partnerSocketId) : null;
    let reportedId = partnerSocket?.data?.user?.id || null;

    if (!reportedId && participants) {
      for (const [sockId, userId] of participants) {
        if (sockId !== socket.id) {
          reportedId = userId;
          break;
        }
      }
    }

    const { error } = await supabaseAdmin.from("reports").insert({
      reporter_id: socket.data.user.id,
      reported_id: reportedId,
      reason: trimmedReason,
      session_id: roomId
    });

    if (error) {
      console.error("Report insert error:", error.message);
      return callback({ error: "Failed to submit report." });
    }

    reportedSessions.add(reportKey);
    setTimeout(() => reportedSessions.delete(reportKey), ROOM_HISTORY_TTL_MS).unref();

    callback({ error: null });
  });

  socket.on("leave-room", () => {
    // Stop pressed while still searching: also leave the waiting line. Otherwise this person stays
    // in it with the college they picked earlier, and the next student is matched with someone
    // who is back in the lobby (possibly having chosen a different college since).
    waitingQueue = waitingQueue.filter((entry) => entry.socketId !== socket.id);
    leaveCurrentRoom(socket);
  });

  socket.on("disconnect", () => {
    console.log(`Disconnected: ${socket.id}`);
    waitingQueue = waitingQueue.filter((entry) => entry.socketId !== socket.id);
    leaveCurrentRoom(socket);
    chatMessageTimestamps.delete(socket.id);
    reactionTimestamps.delete(socket.id);
    lastFindMatchAt.delete(socket.id);

    // Forget this socket, and every record that names it, so nothing stale piles up.
    recentPartners.delete(socket.id);
    for (const [id, record] of recentPartners) {
      if (record.partnerId === socket.id) recentPartners.delete(id);
    }

    // The socket is already out of io.sockets by now, so this is the count without it.
    broadcastActiveUsers();
  });
});

function leaveCurrentRoom(socket) {
  const roomId = socketRooms.get(socket.id);
  if (roomId) {
    rememberPartner(socket, roomId);
    socket.to(roomId).emit("partner-left");
    socket.leave(roomId);
    socketRooms.delete(socket.id);

    const remaining = io.sockets.adapter.rooms.get(roomId);
    if (!remaining || remaining.size === 0) {
      setTimeout(() => roomParticipants.delete(roomId), ROOM_HISTORY_TTL_MS).unref();
    }
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Ka-College server running on port ${PORT}`);
});