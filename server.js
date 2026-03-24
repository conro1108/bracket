import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import rateLimit from 'express-rate-limit';
import { nanoid } from 'nanoid';
import { v4 as uuidv4 } from 'uuid';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PORT = process.env.PORT || 3000;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || `http://localhost:${PORT}`;
const BACKUP_FILE = join(__dirname, 'brackets-backup.json');
const MAX_BRACKETS = 1000;
const MAX_PARTICIPANTS = 50;
const BRACKET_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const HOST_TRANSFER_DELAY_MS = 60 * 1000;   // 60 seconds
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000; // check every 10 minutes

// ── In-memory store ──────────────────────────────────────────────────────────

/** @type {Map<string, object>} */
const brackets = new Map();

// ── Utility helpers ──────────────────────────────────────────────────────────

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/<[^>]*>/g, '').trim();
}

function nextPowerOf2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Build round-0 matchups from shuffled items (padded to power-of-2 with nulls).
 */
function buildInitialRound(items) {
  const size = nextPowerOf2(items.length);
  const byeCount = size - items.length;

  // Shuffle only real items (Fisher-Yates)
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const matchups = [];

  // First, pair each bye with a real item so no null-vs-null matchups occur
  for (let i = 0; i < byeCount; i++) {
    matchups.push({
      id: matchups.length,
      itemA: shuffled[i],
      itemB: null,
      votes: {},
      winner: null,
      status: 'pending',
    });
  }

  // Then pair remaining real items together
  for (let i = byeCount; i < shuffled.length; i += 2) {
    matchups.push({
      id: matchups.length,
      itemA: shuffled[i],
      itemB: shuffled[i + 1],
      votes: {},
      winner: null,
      status: 'pending',
    });
  }

  return { matchups };
}

/**
 * Build next round from winners of a completed round.
 */
function buildNextRound(prevRound) {
  const winners = prevRound.matchups.map((m) => m.winner);
  const matchups = [];
  for (let i = 0; i < winners.length; i += 2) {
    matchups.push({
      id: matchups.length,
      itemA: winners[i] ?? null,
      itemB: winners[i + 1] ?? null,
      votes: {},
      winner: null,
      status: 'pending',
    });
  }
  return { matchups };
}

/**
 * Determine winner of a matchup.
 * Returns { winner, wasTieBreaker }.
 */
function determineWinner(matchup, bracket) {
  const votes = matchup.votes;
  let aCount = 0;
  let bCount = 0;
  for (const choice of Object.values(votes)) {
    if (choice === 'A') aCount++;
    else bCount++;
  }

  if (aCount > bCount) return { winner: matchup.itemA, wasTieBreaker: false };
  if (bCount > aCount) return { winner: matchup.itemB, wasTieBreaker: false };

  // Tie: check host vote
  const hostParticipant = [...bracket.participants.values()].find(
    (p) => p.isHost
  );
  if (hostParticipant && votes[hostParticipant.participantId]) {
    const hostChoice = votes[hostParticipant.participantId];
    return {
      winner: hostChoice === 'A' ? matchup.itemA : matchup.itemB,
      wasTieBreaker: true,
    };
  }

  // Random tiebreak
  const winner = Math.random() < 0.5 ? matchup.itemA : matchup.itemB;
  return { winner, wasTieBreaker: true };
}

/**
 * Auto-advance a bye matchup (one item is null). Returns the winner string.
 */
function autoAdvanceBye(matchup) {
  const winner = matchup.itemA ?? matchup.itemB;
  matchup.winner = winner;
  matchup.status = 'closed';
  return winner;
}

/**
 * Eligible voters for the current matchup.
 */
function eligibleVoters(bracket) {
  const currentMatchupId = bracket.currentMatchup;
  return [...bracket.participants.values()].filter(
    (p) =>
      p.connected &&
      (p.eligibleForMatchup === null || p.eligibleForMatchup <= currentMatchupId)
  );
}

/**
 * Serialize a bracket for REST API responses (aggregate votes only).
 */
function serializeBracketPublic(bracket) {
  const rounds = bracket.rounds.map((round) => ({
    matchups: round.matchups.map((m) => {
      const voteCounts = { A: 0, B: 0 };
      for (const v of Object.values(m.votes)) {
        voteCounts[v]++;
      }
      return {
        id: m.id,
        itemA: m.itemA,
        itemB: m.itemB,
        voteCounts,
        winner: m.winner,
        status: m.status,
      };
    }),
  }));

  const lastRound = bracket.rounds[bracket.rounds.length - 1];
  const champion = lastRound?.matchups[0]?.winner || null;

  return {
    id: bracket.id,
    name: bracket.name,
    hostName: bracket.hostName,
    status: bracket.status,
    items: bracket.items,
    rounds,
    currentRound: bracket.currentRound,
    currentMatchup: bracket.currentMatchup,
    timerSeconds: bracket.timerSeconds,
    createdAt: bracket.createdAt,
    champion,
    participantCount: bracket.participants.size,
    participants: [...bracket.participants.values()].map((p) => ({
      participantId: p.participantId,
      displayName: p.displayName,
      connected: p.connected,
      isHost: p.isHost,
      joinedAt: p.joinedAt,
    })),
  };
}

/**
 * Serialize a single matchup for socket events (aggregate votes only).
 */
function serializeMatchup(matchup) {
  const voteCounts = { A: 0, B: 0 };
  for (const v of Object.values(matchup.votes)) {
    voteCounts[v]++;
  }
  return {
    id: matchup.id,
    itemA: matchup.itemA,
    itemB: matchup.itemB,
    voteCounts,
    winner: matchup.winner,
    status: matchup.status,
  };
}

// ── Backup / restore ──────────────────────────────────────────────────────────

function loadBackup() {
  if (!existsSync(BACKUP_FILE)) return;
  try {
    const raw = readFileSync(BACKUP_FILE, 'utf-8');
    const data = JSON.parse(raw);
    let restored = 0;
    for (const entry of data) {
      // Re-hydrate participants Map (was serialised as array of entries)
      entry.participants = new Map(entry.participants);
      // Re-hydrate votes inside matchups (was serialised as array of entries)
      for (const round of entry.rounds) {
        for (const matchup of round.matchups) {
          if (Array.isArray(matchup.votes)) {
            matchup.votes = Object.fromEntries(matchup.votes);
          }
        }
      }
      brackets.set(entry.id, entry);
      restored++;
    }
    console.log(`[bracket] Restored ${restored} brackets from backup.`);
  } catch (err) {
    console.error('[bracket] Failed to load backup:', err.message);
  }
}

function saveBackup() {
  try {
    const data = [...brackets.values()].map((b) => ({
      ...b,
      // Serialize Maps/Sets to JSON-safe structures
      participants: [...b.participants.entries()],
      rounds: b.rounds.map((round) => ({
        matchups: round.matchups.map((m) => ({
          ...m,
          votes: Object.entries(m.votes),
        })),
      })),
    }));
    writeFileSync(BACKUP_FILE, JSON.stringify(data), 'utf-8');
    console.log(`[bracket] Saved ${data.length} brackets to backup.`);
  } catch (err) {
    console.error('[bracket] Failed to save backup:', err.message);
  }
}

// ── Stale bracket cleanup ────────────────────────────────────────────────────

function cleanupStaleBrackets() {
  const now = Date.now();
  for (const [id, bracket] of brackets.entries()) {
    if (now - bracket.lastActivityAt > BRACKET_TTL_MS) {
      // Clear any pending timers
      if (bracket._timerHandle) clearInterval(bracket._timerHandle);
      if (bracket._hostTransferHandle) clearTimeout(bracket._hostTransferHandle);
      brackets.delete(id);
      console.log(`[bracket] Cleaned up stale bracket ${id}`);
    }
  }
}

// ── Express + Socket.io setup ─────────────────────────────────────────────────

const app = express();
const httpServer = createServer(app);

const ALLOWED_ORIGINS = new Set([
  ALLOWED_ORIGIN,
  `http://localhost:${PORT}`,
  'http://localhost:3000',
]);

const io = new Server(httpServer, {
  cors: {
    origin: (origin, callback) => {
      // Allow same-origin (no origin header), ALLOWED_ORIGIN, and localhost for dev
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Not allowed by CORS'));
      }
    },
    methods: ['GET', 'POST'],
  },
});

app.use(express.json({ limit: '50kb' }));
app.use(express.static(join(__dirname, 'public')));

// ── Rate limiting ─────────────────────────────────────────────────────────────

const createBracketLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many brackets created. Try again in an hour.' },
});

// ── REST endpoints ────────────────────────────────────────────────────────────

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    brackets: brackets.size,
    uptime: Math.floor(process.uptime()),
  });
});

app.post('/api/brackets', createBracketLimiter, (req, res) => {
  if (brackets.size >= MAX_BRACKETS) {
    return res.status(503).json({ error: 'Server at capacity. Try again later.' });
  }

  const rawName = req.body.name;
  const rawItems = req.body.items;
  const rawHostName = req.body.hostName;

  // Validate presence
  if (!rawName || !Array.isArray(rawItems) || !rawHostName) {
    return res.status(400).json({ error: 'name, items, and hostName are required.' });
  }

  const name = sanitize(rawName).slice(0, 100);
  const hostName = sanitize(rawHostName).slice(0, 30);
  const items = rawItems
    .map((i) => sanitize(String(i)).slice(0, 100))
    .filter((i) => i.length > 0);

  // Deduplicate before length checks
  const uniqueItems = [...new Set(items)];

  if (name.length === 0) return res.status(400).json({ error: 'Bracket name cannot be empty.' });
  if (hostName.length === 0) return res.status(400).json({ error: 'Host name cannot be empty.' });
  if (uniqueItems.length < 4) return res.status(400).json({ error: 'At least 4 unique items are required.' });
  if (uniqueItems.length > 32) return res.status(400).json({ error: 'Maximum 32 items allowed.' });

  // Generate a unique ID
  let id;
  let attempts = 0;
  do {
    id = nanoid(8);
    attempts++;
    if (attempts > 20) {
      return res.status(500).json({ error: 'Could not generate unique ID.' });
    }
  } while (brackets.has(id));

  const hostToken = uuidv4();
  const now = Date.now();

  const bracket = {
    id,
    name,
    hostToken,
    hostSocketId: null,
    hostName,
    status: 'lobby',
    items: uniqueItems,
    rounds: [],
    currentRound: 0,
    currentMatchup: 0,
    participants: new Map(),
    timerSeconds: null,
    createdAt: now,
    lastActivityAt: now,
    // Internal
    _timerHandle: null,
    _hostTransferHandle: null,
    _hostDisconnectedAt: null,
  };

  brackets.set(id, bracket);
  console.log(`[bracket] Created bracket "${name}" (${id}) by ${hostName}`);

  res.status(201).json({
    id,
    name,
    shareUrl: `/bracket/${id}`,
    hostToken,
  });
});

app.get('/api/brackets/:id', (req, res) => {
  const bracket = brackets.get(req.params.id);
  if (!bracket) return res.status(404).json({ error: 'Bracket not found.' });
  res.json(serializeBracketPublic(bracket));
});

// SPA catch-all for /bracket/:id paths
app.get('/bracket/:id', (_req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

// ── Timer helpers ─────────────────────────────────────────────────────────────

function clearMatchupTimer(bracket) {
  if (bracket._timerHandle) {
    clearInterval(bracket._timerHandle);
    bracket._timerHandle = null;
  }
}

function startMatchupTimer(bracket) {
  if (!bracket.timerSeconds) return;
  clearMatchupTimer(bracket);

  let remaining = bracket.timerSeconds;

  bracket._timerHandle = setInterval(() => {
    remaining--;
    io.to(bracket.id).emit('timer:tick', { secondsRemaining: remaining });

    if (remaining <= 0) {
      clearMatchupTimer(bracket);
      io.to(bracket.id).emit('timer:expired', {});
      closeCurrentMatchup(bracket);
    }
  }, 1000);
}

// ── Game logic ────────────────────────────────────────────────────────────────

/**
 * Activate a matchup (auto-advance byes, then open for voting or proceed).
 * Emits matchup:active or recursively advances.
 */
function activateMatchup(bracket) {
  const round = bracket.rounds[bracket.currentRound];
  const matchup = round.matchups[bracket.currentMatchup];

  // Auto-advance bye
  if (matchup.itemA === null || matchup.itemB === null) {
    autoAdvanceBye(matchup);
    io.to(bracket.id).emit('matchup:closed', {
      matchup: serializeMatchup(matchup),
      winner: matchup.winner,
      wasTieBreaker: false,
    });
    advanceMatchup(bracket);
    return;
  }

  matchup.status = 'active';
  bracket.lastActivityAt = Date.now();

  const eligible = eligibleVoters(bracket);
  io.to(bracket.id).emit('matchup:active', {
    matchup: serializeMatchup(matchup),
    round: bracket.currentRound,
    matchupIndex: bracket.currentMatchup,
    voteCount: Object.keys(matchup.votes).length,
    eligibleVoters: eligible.length,
  });

  startMatchupTimer(bracket);
}

/**
 * Close the current active matchup and advance.
 */
function closeCurrentMatchup(bracket) {
  const round = bracket.rounds[bracket.currentRound];
  const matchup = round.matchups[bracket.currentMatchup];

  if (matchup.status !== 'active') return;

  clearMatchupTimer(bracket);

  const { winner, wasTieBreaker } = determineWinner(matchup, bracket);
  matchup.winner = winner;
  matchup.status = 'closed';
  bracket.lastActivityAt = Date.now();

  io.to(bracket.id).emit('matchup:closed', {
    matchup: serializeMatchup(matchup),
    winner,
    wasTieBreaker,
  });

  advanceMatchup(bracket);
}

/**
 * Move to next matchup or next round or champion.
 */
function advanceMatchup(bracket) {
  const round = bracket.rounds[bracket.currentRound];
  const nextMatchupIndex = bracket.currentMatchup + 1;

  if (nextMatchupIndex < round.matchups.length) {
    // More matchups in this round
    bracket.currentMatchup = nextMatchupIndex;

    // Late joiners who joined during a previous matchup are now eligible
    for (const p of bracket.participants.values()) {
      if (p.eligibleForMatchup === null) {
        p.eligibleForMatchup = nextMatchupIndex;
      }
    }

    activateMatchup(bracket);
  } else {
    // Round complete
    const results = round.matchups.map((m) => ({
      id: m.id,
      itemA: m.itemA,
      itemB: m.itemB,
      winner: m.winner,
    }));

    io.to(bracket.id).emit('round:complete', {
      roundIndex: bracket.currentRound,
      results,
    });

    const winners = round.matchups.map((m) => m.winner).filter(Boolean);

    if (winners.length === 1) {
      // Champion!
      bracket.status = 'finished';
      bracket.lastActivityAt = Date.now();
      io.to(bracket.id).emit('bracket:champion', {
        champion: winners[0],
        finalBracket: serializeBracketPublic(bracket),
      });
      console.log(`[bracket] Champion in bracket ${bracket.id}: ${winners[0]}`);
    } else {
      // Build next round
      const nextRound = buildNextRound(round);
      bracket.rounds.push(nextRound);
      bracket.currentRound++;
      bracket.currentMatchup = 0;

      // Reset eligible matchup tracking for late joiners based on new matchup IDs
      for (const p of bracket.participants.values()) {
        if (p.eligibleForMatchup !== null) {
          // They are eligible from matchup 0 of the new round
          p.eligibleForMatchup = 0;
        }
      }

      activateMatchup(bracket);
    }
  }
}

// ── Host transfer ─────────────────────────────────────────────────────────────

function scheduleHostTransfer(bracket) {
  if (bracket._hostTransferHandle) return; // already scheduled

  bracket._hostDisconnectedAt = Date.now();
  bracket._hostTransferHandle = setTimeout(() => {
    bracket._hostTransferHandle = null;

    // Check if host reconnected in the meantime
    const host = [...bracket.participants.values()].find((p) => p.isHost && p.connected);
    if (host) return; // host came back

    // Promote longest-tenured connected participant
    const candidates = [...bracket.participants.values()]
      .filter((p) => p.connected && !p.isHost)
      .sort((a, b) => a.joinedAt - b.joinedAt);

    if (candidates.length === 0) return;

    const newHost = candidates[0];
    const oldHost = [...bracket.participants.values()].find((p) => p.isHost);
    if (oldHost) oldHost.isHost = false;

    newHost.isHost = true;

    // Generate a new hostToken for the promoted participant
    const newHostToken = uuidv4();
    bracket.hostToken = newHostToken;
    bracket.hostName = newHost.displayName;
    bracket.hostSocketId = newHost.socketId;

    // Send new token only to promoted participant
    io.to(newHost.socketId).emit('host:promoted', { hostToken: newHostToken });

    io.to(bracket.id).emit('host:transferred', { newHostName: newHost.displayName });
    console.log(
      `[bracket] Host transferred in bracket ${bracket.id} to ${newHost.displayName}`
    );
  }, HOST_TRANSFER_DELAY_MS);
}

function cancelHostTransfer(bracket) {
  if (bracket._hostTransferHandle) {
    clearTimeout(bracket._hostTransferHandle);
    bracket._hostTransferHandle = null;
    bracket._hostDisconnectedAt = null;
  }
}

// ── Socket.io ─────────────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  const { hostToken } = socket.handshake.auth || {};

  // Track which bracket(s) this socket has joined (usually just one)
  let joinedBracketId = null;

  // ── join ──────────────────────────────────────────────────────────────────
  socket.on('join', ({ bracketId, displayName: rawDisplayName, participantId: existingPid }) => {
    const bracket = brackets.get(bracketId);
    if (!bracket) {
      socket.emit('error', { message: 'Bracket not found.' });
      return;
    }

    socket.join(bracketId);
    joinedBracketId = bracketId;
    bracket.lastActivityAt = Date.now();

    const isHost = hostToken && hostToken === bracket.hostToken;

    // Reconnection path: existing participantId
    if (existingPid && bracket.participants.has(existingPid)) {
      const participant = bracket.participants.get(existingPid);
      participant.socketId = socket.id;
      participant.connected = true;

      if (isHost) {
        participant.isHost = true;
        bracket.hostSocketId = socket.id;
        cancelHostTransfer(bracket);
        console.log(`[bracket] Host reconnected to bracket ${bracketId}`);
      }

      const isHostReconnect = socket.handshake.auth?.hostToken === bracket.hostToken;
      socket.emit('bracket:state', {
        ...serializeBracketPublic(bracket),
        yourParticipantId: existingPid,
        isHost: isHostReconnect,
      });
      io.to(bracketId).emit('participant:joined', {
        displayName: participant.displayName,
        participantCount: bracket.participants.size,
        participants: [...bracket.participants.values()].map((p) => ({
          participantId: p.participantId,
          displayName: p.displayName,
          connected: p.connected,
          isHost: p.isHost,
        })),
      });
      return;
    }

    // New participant
    if (bracket.participants.size >= MAX_PARTICIPANTS) {
      socket.emit('error', { message: 'Bracket is full (max 50 participants).' });
      return;
    }

    let displayName = sanitize(rawDisplayName || '').slice(0, 30);
    if (displayName.length === 0) displayName = 'Guest';

    // Deduplicate display name
    const existingNames = new Set([...bracket.participants.values()].map((p) => p.displayName));
    if (existingNames.has(displayName)) {
      let suffix = 2;
      while (existingNames.has(`${displayName} ${suffix}`)) suffix++;
      displayName = `${displayName} ${suffix}`;
    }

    const participantId = nanoid(12);
    const now = Date.now();

    // Late joiner handling: if bracket is active, they can only vote from the next matchup
    let eligibleForMatchup = null;
    if (bracket.status === 'active') {
      const currentRound = bracket.rounds[bracket.currentRound];
      const currentMatchupObj = currentRound?.matchups[bracket.currentMatchup];
      if (currentMatchupObj && currentMatchupObj.status === 'active') {
        // They join mid-matchup — eligible from the NEXT matchup
        eligibleForMatchup = bracket.currentMatchup + 1;
      } else {
        eligibleForMatchup = bracket.currentMatchup;
      }
    }

    const participant = {
      participantId,
      socketId: socket.id,
      displayName,
      connected: true,
      joinedAt: now,
      isHost,
      eligibleForMatchup,
    };

    bracket.participants.set(participantId, participant);

    if (isHost) {
      bracket.hostSocketId = socket.id;
    }

    // Send participantId back to the new joiner so they can store it
    socket.emit('bracket:state', {
      ...serializeBracketPublic(bracket),
      yourParticipantId: participantId,
      yourDisplayName: displayName,
      isHost,
    });

    io.to(bracketId).emit('participant:joined', {
      displayName,
      participantCount: bracket.participants.size,
      participants: [...bracket.participants.values()].map((p) => ({
        participantId: p.participantId,
        displayName: p.displayName,
        connected: p.connected,
        isHost: p.isHost,
      })),
    });

    console.log(`[bracket] ${displayName} joined bracket ${bracketId} (${participantId})`);
  });

  // ── vote ──────────────────────────────────────────────────────────────────
  socket.on('vote', ({ matchupId, choice }) => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    // Find participant by socket id
    const participant = [...bracket.participants.values()].find(
      (p) => p.socketId === socket.id
    );

    if (!participant) {
      socket.emit('error', { message: 'You are not a participant in this bracket.' });
      return;
    }

    // Verify matchup is active
    const round = bracket.rounds[bracket.currentRound];
    if (!round) {
      socket.emit('error', { message: 'No active round.' });
      return;
    }

    const matchup = round.matchups[bracket.currentMatchup];
    if (!matchup || matchup.status !== 'active') {
      socket.emit('error', { message: 'No active matchup.' });
      return;
    }

    if (matchup.id !== matchupId) {
      socket.emit('error', { message: 'Invalid matchup ID.' });
      return;
    }

    // Eligibility check
    if (
      participant.eligibleForMatchup !== null &&
      participant.eligibleForMatchup > bracket.currentMatchup
    ) {
      socket.emit('error', { message: 'You joined late and cannot vote on this matchup.' });
      return;
    }

    if (choice !== 'A' && choice !== 'B') {
      socket.emit('error', { message: 'Choice must be "A" or "B".' });
      return;
    }

    // Record (or overwrite) vote
    matchup.votes[participant.participantId] = choice;
    bracket.lastActivityAt = Date.now();

    const eligible = eligibleVoters(bracket);
    const voteCount = Object.keys(matchup.votes).length;

    io.to(joinedBracketId).emit('matchup:voteUpdate', {
      voteCount,
      eligibleVoters: eligible.length,
    });

    // Auto-close if all eligible participants have voted
    const eligibleIds = new Set(eligible.map((p) => p.participantId));
    const allVoted = eligible.length > 0 && eligible.every((p) => matchup.votes[p.participantId]);
    if (allVoted) {
      closeCurrentMatchup(bracket);
    }
  });

  // ── host:start ────────────────────────────────────────────────────────────
  socket.on('host:start', () => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    if (!hostToken || hostToken !== bracket.hostToken) {
      socket.emit('error', { message: 'Not authorized.' });
      return;
    }

    if (bracket.status !== 'lobby') {
      socket.emit('error', { message: 'Bracket already started.' });
      return;
    }

    // Build initial round
    const round0 = buildInitialRound(bracket.items);
    bracket.rounds = [round0];
    bracket.currentRound = 0;
    bracket.currentMatchup = 0;
    bracket.status = 'active';
    bracket.lastActivityAt = Date.now();

    // All current participants are eligible from matchup 0
    for (const p of bracket.participants.values()) {
      p.eligibleForMatchup = 0;
    }

    const firstMatchup = round0.matchups[0];

    io.to(joinedBracketId).emit('bracket:started', {
      currentRound: 0,
      currentMatchup: 0,
      matchup: serializeMatchup(firstMatchup),
    });

    console.log(`[bracket] Bracket ${joinedBracketId} started`);
    activateMatchup(bracket);
  });

  // ── host:closeMatchup ─────────────────────────────────────────────────────
  socket.on('host:closeMatchup', () => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    if (!hostToken || hostToken !== bracket.hostToken) {
      socket.emit('error', { message: 'Not authorized.' });
      return;
    }

    if (bracket.status !== 'active') {
      socket.emit('error', { message: 'No active matchup to close.' });
      return;
    }

    closeCurrentMatchup(bracket);
  });

  // ── host:kick ─────────────────────────────────────────────────────────────
  socket.on('host:kick', ({ participantId }) => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    if (!hostToken || hostToken !== bracket.hostToken) {
      socket.emit('error', { message: 'Not authorized.' });
      return;
    }

    const participant = bracket.participants.get(participantId);
    if (!participant) {
      socket.emit('error', { message: 'Participant not found.' });
      return;
    }

    // Notify kicked participant specifically
    io.to(participant.socketId).emit('participant:kicked', {
      participantId,
      reason: 'You were removed from this bracket by the host.',
    });

    // Force kicked socket out of the room
    const kickedSocket = io.sockets.sockets.get(participant.socketId);
    if (kickedSocket) kickedSocket.leave(joinedBracketId);

    // Remove from bracket
    bracket.participants.delete(participantId);
    bracket.lastActivityAt = Date.now();

    io.to(joinedBracketId).emit('participant:left', {
      displayName: participant.displayName,
      participantCount: [...bracket.participants.values()].filter((p) => p.connected).length,
      participants: [...bracket.participants.values()].map((p) => ({
        participantId: p.participantId,
        displayName: p.displayName,
        connected: p.connected,
        isHost: p.isHost,
      })),
    });

    console.log(
      `[bracket] ${participant.displayName} kicked from bracket ${joinedBracketId}`
    );

    // If all eligible voters have now voted after removing this participant, auto-close
    if (bracket.status === 'active') {
      const round = bracket.rounds[bracket.currentRound];
      const matchup = round?.matchups[bracket.currentMatchup];
      if (matchup && matchup.status === 'active') {
        const eligible = eligibleVoters(bracket);
        const allVoted =
          eligible.length > 0 && eligible.every((p) => matchup.votes[p.participantId]);
        if (allVoted) {
          closeCurrentMatchup(bracket);
        }
      }
    }
  });

  // ── host:restart ──────────────────────────────────────────────────────────
  socket.on('host:restart', () => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    if (!hostToken || hostToken !== bracket.hostToken) {
      socket.emit('error', { message: 'Not authorized.' });
      return;
    }

    clearMatchupTimer(bracket);

    bracket.rounds = [];
    bracket.currentRound = 0;
    bracket.currentMatchup = 0;
    bracket.status = 'lobby';
    bracket.lastActivityAt = Date.now();

    // Reset participant eligibility
    for (const p of bracket.participants.values()) {
      p.eligibleForMatchup = null;
    }

    for (const [pid, p] of bracket.participants) {
      const sock = io.sockets.sockets.get(p.socketId);
      if (sock) {
        sock.emit('bracket:state', {
          ...serializeBracketPublic(bracket),
          yourParticipantId: pid,
          isHost: p.isHost || false,
        });
      }
    }
    console.log(`[bracket] Bracket ${joinedBracketId} restarted`);
  });

  // ── host:setTimer ─────────────────────────────────────────────────────────
  socket.on('host:setTimer', ({ seconds }) => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    if (!hostToken || hostToken !== bracket.hostToken) {
      socket.emit('error', { message: 'Not authorized.' });
      return;
    }

    const secs = parseInt(seconds, 10);
    if (isNaN(secs) || secs < 5 || secs > 300) {
      socket.emit('error', { message: 'Timer must be between 5 and 300 seconds.' });
      return;
    }

    bracket.timerSeconds = secs;
    bracket.lastActivityAt = Date.now();

    for (const [pid, p] of bracket.participants) {
      const sock = io.sockets.sockets.get(p.socketId);
      if (sock) {
        sock.emit('bracket:state', {
          ...serializeBracketPublic(bracket),
          yourParticipantId: pid,
          isHost: p.isHost || false,
        });
      }
    }
  });

  // ── disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    if (!joinedBracketId) return;
    const bracket = brackets.get(joinedBracketId);
    if (!bracket) return;

    const participant = [...bracket.participants.values()].find(
      (p) => p.socketId === socket.id
    );

    if (!participant) return;

    participant.connected = false;
    bracket.lastActivityAt = Date.now();

    io.to(joinedBracketId).emit('participant:left', {
      displayName: participant.displayName,
      participantCount: [...bracket.participants.values()].filter((p) => p.connected).length,
      participants: [...bracket.participants.values()].map((p) => ({
        participantId: p.participantId,
        displayName: p.displayName,
        connected: p.connected,
        isHost: p.isHost,
      })),
    });

    if (participant.isHost) {
      console.log(`[bracket] Host disconnected from bracket ${joinedBracketId}`);
      scheduleHostTransfer(bracket);
    }

    // If all eligible voters have now voted (because this participant left), auto-close
    if (bracket.status === 'active') {
      const round = bracket.rounds[bracket.currentRound];
      const matchup = round?.matchups[bracket.currentMatchup];
      if (matchup && matchup.status === 'active') {
        const eligible = eligibleVoters(bracket);
        const allVoted =
          eligible.length > 0 && eligible.every((p) => matchup.votes[p.participantId]);
        if (allVoted) {
          closeCurrentMatchup(bracket);
        }
      }
    }
  });
});

// ── Startup ───────────────────────────────────────────────────────────────────

loadBackup();

const cleanupIntervalHandle = setInterval(cleanupStaleBrackets, CLEANUP_INTERVAL_MS);

// ── SIGTERM handler ───────────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log('[bracket] SIGTERM received. Saving state...');
  saveBackup();

  // Clear cleanup interval
  clearInterval(cleanupIntervalHandle);

  // Clear all bracket timer and host-transfer handles
  for (const bracket of brackets.values()) {
    if (bracket._timerHandle) clearInterval(bracket._timerHandle);
    if (bracket._hostTransferHandle) clearTimeout(bracket._hostTransferHandle);
  }

  httpServer.close(() => {
    console.log('[bracket] Server closed.');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  console.log('[bracket] SIGINT received. Saving state...');
  saveBackup();

  // Clear cleanup interval
  clearInterval(cleanupIntervalHandle);

  // Clear all bracket timer and host-transfer handles
  for (const bracket of brackets.values()) {
    if (bracket._timerHandle) clearInterval(bracket._timerHandle);
    if (bracket._hostTransferHandle) clearTimeout(bracket._hostTransferHandle);
  }

  httpServer.close(() => {
    console.log('[bracket] Server closed.');
    process.exit(0);
  });
});

httpServer.listen(PORT, () => {
  console.log(`[bracket] Server listening on port ${PORT}`);
});
