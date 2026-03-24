# Bracket — Design Document

## 1. Product Concept

**Bracket** is a lightweight, real-time bracket tournament app for friend groups. Anyone can create a bracket for any topic (movies, foods, destinations), share a link, and vote through matchups together live. No accounts required.

### Key Differentiators
- Zero-friction join: name + link, no signup
- Real-time sync: everyone sees bracket updates live
- Mobile-first: designed for phones-in-hand group settings
- Host control: creator manages pacing and participants

---

## 2. User Flows

### 2.1 Create a Bracket (Host)

```
Landing Page → Enter bracket name → Add items (individual or bulk paste)
→ System validates (min 4 items, rounds up to power of 2, fills byes)
→ Click "Start Bracket" → Lobby screen with shareable link
```

**Error states:**
- Fewer than 4 items: inline validation message, Start button disabled
- Empty bracket name: inline validation, Start button disabled
- Duplicate items: warn and deduplicate on submit

**Empty state:**
- Item list shows placeholder text: "Add at least 4 items to get started"

### 2.2 Join a Bracket (Participant)

```
Open shared link → Enter display name → Join lobby
→ Wait for host to start first round → Vote on matchups
→ See results after each round → Champion screen at end
```

**Error states:**
- Bracket not found (invalid link): "Bracket not found" screen with link to create new
- Bracket already finished: show final bracket results (read-only)
- Duplicate display name: append number suffix (e.g., "Alex 2")
- Connection lost: auto-reconnect with exponential backoff, show banner "Reconnecting..."

**Loading states:**
- Joining lobby: skeleton screen with spinner
- Waiting for votes: progress indicator showing "X of Y voted"
- Round transitioning: brief animation before next matchup appears

### 2.3 Voting Flow

```
See two items side-by-side → Tap to vote → Wait for round to close
→ Round closes (all voted OR host closes early) → Winner advances
→ Next matchup appears OR champion screen if final
```

**Error states:**
- Vote fails to submit: retry with toast notification
- Host closes round before user votes: vote is skipped, round advances

### 2.4 Bracket View (All)

```
Tap "View Bracket" button (available during any phase)
→ Slide-up panel shows full bracket tree
→ Current matchup highlighted, past results shown
→ Swipe down or tap X to dismiss
```

### 2.5 Host Controls

```
During lobby: "Start Round 1" button
During voting: "Close Round" button, participant list with kick option
After completion: "Restart Bracket" button
Optional: set per-round timer in settings gear
```

---

## 3. Data Model

### 3.1 In-Memory Store (Map-based)

Since brackets are ephemeral (no persistence needed for v1), all state lives in server memory keyed by bracket ID.

#### Bracket
```
{
  id: string (nanoid, 8 chars),
  name: string,
  hostId: string (socket ID of creator),
  hostName: string,
  status: "lobby" | "active" | "finished",
  items: string[],              // original items (power-of-2 padded with null for byes)
  rounds: Round[],
  currentRound: number,         // 0-indexed
  currentMatchup: number,       // index within current round
  participants: Map<socketId, Participant>,
  timerSeconds: number | null,  // optional per-round timer
  createdAt: timestamp
}
```

#### Round
```
{
  matchups: Matchup[]
}
```

#### Matchup
```
{
  id: number,
  itemA: string | null,         // null = bye
  itemB: string | null,
  votes: Map<socketId, "A" | "B">,
  winner: string | null,        // set when round closes
  status: "pending" | "active" | "closed"
}
```

#### Participant
```
{
  socketId: string,
  displayName: string,
  connected: boolean,
  joinedAt: timestamp
}
```

### 3.2 Bracket Seeding Logic

1. Accept N items from host
2. Calculate next power of 2: `size = 2^ceil(log2(N))`
3. Fill remaining slots with `null` (byes)
4. Shuffle items randomly
5. Place into bracket positions
6. Any matchup with a bye auto-advances the non-bye item

### 3.3 Round Progression

- All matchups in a round are voted on **sequentially** (one at a time, all participants see the same matchup)
- When a matchup closes, the winner is determined by majority vote (ties broken randomly)
- When all matchups in a round are closed, the next round is generated from winners
- Final round winner = champion

---

## 4. API Design

### 4.1 REST Endpoints

#### `POST /api/brackets`
Create a new bracket.

**Request:**
```json
{
  "name": "Best Tacos in Chicago",
  "items": ["Taco Joint", "El Famous", "La Pasadita", "Big Star"],
  "hostName": "Connor"
}
```

**Response:** `201 Created`
```json
{
  "id": "a1b2c3d4",
  "name": "Best Tacos in Chicago",
  "shareUrl": "/bracket/a1b2c3d4",
  "hostToken": "uuid-v4"
}
```

The `hostToken` is stored in the host's browser (localStorage) and sent with socket connections to authenticate host actions.

#### `GET /api/brackets/:id`
Get bracket state (for initial page load / reconnection).

**Response:** `200 OK`
```json
{
  "id": "a1b2c3d4",
  "name": "Best Tacos in Chicago",
  "status": "active",
  "items": ["Taco Joint", "El Famous", "La Pasadita", "Big Star"],
  "currentRound": 0,
  "currentMatchup": 0,
  "participants": [{"displayName": "Connor", "connected": true}],
  "rounds": [...],
  "bracket": {...}
}
```

#### `GET /api/brackets/:id/bracket`
Get rendered bracket tree structure for display.

**Response:** `200 OK` — nested bracket tree with winners filled in.

### 4.2 WebSocket Events (Socket.io)

#### Client → Server

| Event | Payload | Description |
|-------|---------|-------------|
| `join` | `{ bracketId, displayName }` | Join a bracket lobby/session |
| `vote` | `{ bracketId, matchupId, choice: "A"\|"B" }` | Cast a vote |
| `host:start` | `{ bracketId, hostToken }` | Start the bracket (host only) |
| `host:closeRound` | `{ bracketId, hostToken }` | Force-close current matchup (host only) |
| `host:kick` | `{ bracketId, hostToken, socketId }` | Remove participant (host only) |
| `host:restart` | `{ bracketId, hostToken }` | Restart bracket with same items (host only) |
| `host:setTimer` | `{ bracketId, hostToken, seconds }` | Set per-round timer (host only) |

#### Server → Client

| Event | Payload | Description |
|-------|---------|-------------|
| `bracket:state` | Full bracket state | Sent on join, full state sync |
| `bracket:started` | `{ currentRound, currentMatchup, matchup }` | Bracket has started |
| `participant:joined` | `{ displayName, participantCount }` | Someone joined |
| `participant:left` | `{ displayName, participantCount }` | Someone disconnected |
| `participant:kicked` | `{ socketId }` | Participant was kicked |
| `matchup:active` | `{ matchup, round, voteCount, totalParticipants }` | New matchup to vote on |
| `matchup:voteUpdate` | `{ voteCount, totalParticipants }` | Vote progress update |
| `matchup:closed` | `{ matchup, winner }` | Matchup result |
| `round:complete` | `{ roundIndex, results }` | All matchups in round done |
| `bracket:champion` | `{ champion, finalBracket }` | Tournament complete |
| `timer:tick` | `{ secondsRemaining }` | Timer countdown |
| `timer:expired` | `{}` | Timer ran out, round auto-closes |
| `error` | `{ message }` | Error message |

### 4.3 Host Authentication

- On bracket creation, server generates a `hostToken` (UUID v4) returned only to the creator
- Host stores token in `localStorage`
- All host actions require `hostToken` in the payload
- Server validates token matches the bracket's stored host token
- If host disconnects and reconnects with the same token, they regain host privileges

---

## 5. Architecture

### 5.1 System Architecture

```
┌─────────────┐     HTTP + WS      ┌──────────────────┐
│   Browser    │ ◄────────────────► │   Node.js Server │
│  (Vanilla    │                    │   Express +       │
│   HTML/JS)   │                    │   Socket.io       │
└─────────────┘                    └──────────────────┘
                                          │
                                    In-Memory Store
                                    (Map<id, Bracket>)
```

### 5.2 Component Breakdown

**Server (`server.js`):**
- Express for REST API (create bracket, get state)
- Socket.io for real-time events
- In-memory bracket store (JavaScript Map)
- Bracket game logic (seeding, voting, round progression)
- Host authentication middleware
- Auto-cleanup: remove brackets after 24 hours of inactivity

**Client (`public/`):**
- `index.html` — single HTML file, all screens
- `style.css` — mobile-first responsive styles
- `app.js` — client-side logic, Socket.io client, screen management
- Screen-based SPA using show/hide divs (no router needed)

### 5.3 Screen Management

The client is a single-page app with screens toggled via CSS classes:

```
#screen-home      — Create bracket form
#screen-lobby     — Waiting room with participant list + share link
#screen-voting    — Current matchup with two large vote buttons
#screen-champion  — Winner celebration screen
#bracket-panel    — Slide-up overlay showing full bracket tree
```

Transitions are driven by WebSocket events. The client maintains local state that syncs with server state on every event.

### 5.4 Bracket Rendering

The bracket tree is rendered as a CSS Grid / Flexbox layout:
- Each round is a column
- Matchups are rows within columns
- Lines connect matchups to their next-round parent
- Current matchup is highlighted
- Winners are shown in bold, losers dimmed

For small brackets (4-8 items), this fits on mobile. For larger brackets (16-32), horizontal scroll is enabled.

---

## 6. Tech Stack

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Runtime | Node.js 20+ | Matches existing restraunt_tinder project |
| Server | Express 4 | Simple, proven HTTP framework |
| Real-time | Socket.io 4 | Reliable WebSocket with fallback, rooms support |
| IDs | nanoid | Compact, URL-safe unique IDs |
| Client | Vanilla HTML/CSS/JS | No build step, matches project conventions |
| Styling | CSS custom properties + Flexbox/Grid | Mobile-first, no framework needed |

### Dependencies (minimal)
```json
{
  "express": "^4.18",
  "socket.io": "^4.7",
  "nanoid": "^5.0",
  "uuid": "^9.0"
}
```

No database, no build tools, no frontend framework — keeps the project simple and aligned with the repo's conventions.

---

## 7. Deployment Plan

### Local Development
```bash
npm install
npm start        # starts server on port 3000
```

### Production
- **Platform:** Any Node.js host (Render, Railway, Fly.io)
- **Config:** `PORT` env var (defaults to 3000)
- **No database** needed — all state is in-memory
- **Single process** — Socket.io in-memory adapter is sufficient for v1
- **Stale bracket cleanup** — server-side timer removes brackets with no activity for 24 hours

### Scaling Considerations (post-v1)
- Redis adapter for Socket.io if horizontal scaling needed
- Persistent storage (Redis or SQLite) if brackets should survive restarts
- Rate limiting on bracket creation to prevent abuse

---

## 8. Architecture Decisions & Tradeoffs

### Decision 1: In-Memory vs. Database
**Choice:** In-memory Map
**Rationale:** Brackets are ephemeral group activities. No need for persistence in v1. Simplifies deployment (no DB to provision). Tradeoff: server restart loses all active brackets.

### Decision 2: Sequential Matchups vs. Parallel
**Choice:** Sequential (everyone votes on the same matchup at the same time)
**Rationale:** Creates shared experience — the group is "in it together." Simpler to implement. Parallel voting would allow faster completion but loses the social aspect.

### Decision 3: Vanilla JS vs. Framework
**Choice:** Vanilla HTML/CSS/JS
**Rationale:** Matches repo conventions (other projects are single-file HTML apps). No build step needed. The UI is simple enough that a framework adds complexity without benefit.

### Decision 4: Socket.io vs. Raw WebSocket
**Choice:** Socket.io
**Rationale:** Auto-reconnection, room support, event-based API, and HTTP fallback. Proven in the restraunt_tinder project in this same repo.

### Decision 5: Host Token vs. Session
**Choice:** UUID token in localStorage
**Rationale:** No accounts means no sessions. Token approach lets host reconnect and regain control. Simple to implement. Tradeoff: if host clears localStorage, they lose host privileges (acceptable for v1).

### Decision 6: Single Sequential Matchup Display
**Choice:** Show one matchup at a time to all participants
**Rationale:** "One thing per screen" UX principle. Everyone votes on the same thing, creating a shared moment. Progress is visible and predictable. The host can close a stuck round to keep momentum.
