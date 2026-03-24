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
→ System validates (min 4, max 32 items, rounds up to power of 2, fills byes)
→ Click "Start Bracket" → Lobby screen with shareable link
```

**Validation:**
- Fewer than 4 items: inline validation message, Start button disabled
- More than 32 items: inline message "Brackets work best with 4–32 items"
- Empty bracket name: inline validation, Start button disabled
- Duplicate items: warn and deduplicate on submit
- Bracket name max 100 chars, item text max 100 chars

**Bulk paste:** Accepts newline-separated text. Shows preview of parsed items before confirming. Textarea placeholder: "Paste items, one per line."

**Empty state:**
- Item list shows placeholder text: "Add at least 4 items to get started"

**Sharing:** Lobby displays a large "Share" button using the Web Share API (`navigator.share()`) on mobile, with copy-to-clipboard fallback. Share text: "Join my bracket: [Bracket Name]" + link.

### 2.2 Join a Bracket (Participant)

```
Open shared link → Enter display name → Join lobby
→ Wait for host to start first round → Vote on matchups
→ See results after each round → Champion screen at end
```

**Late join during active voting:** Late joiners observe the current matchup but cannot vote on it. They become eligible starting with the next matchup. Show "Waiting for current matchup to finish..." state.

**Error states:**
- Bracket not found (invalid link): "Bracket not found" screen with link to create new
- Bracket already finished: show final bracket results (read-only)
- Bracket no longer exists (server restart): "This bracket has ended" screen
- Duplicate display name: append number suffix (e.g., "Alex 2")
- Connection lost: auto-reconnect with exponential backoff, show banner "Reconnecting..."
- After 30 seconds of failed reconnection: show "Connection lost" screen with manual "Try Again" button and message that votes are preserved on reconnect

**Loading states:**
- Joining lobby: skeleton screen with spinner
- Waiting for votes: progress indicator showing "X of Y voted" (denominator = eligible voters only)
- Round transitioning: brief animation before next matchup appears

### 2.3 Voting Flow

```
See two items side-by-side → Tap to vote → Can change vote until matchup closes
→ Round closes (all voted OR host closes early OR timer expires) → Winner advances
→ Next matchup appears OR champion screen if final
```

**Vote changes:** Users can change their vote until the matchup closes. Tapping a choice highlights it with a checkmark. Tapping the other option switches the vote. The server tracks votes by participantId so overwriting is trivial.

**Missed vote:** When a matchup closes while a participant hasn't voted, show a brief interstitial: "[Winner] advances" with the result for 2–3 seconds before auto-advancing.

**Error states:**
- Vote fails to submit: retry with toast notification

**Accessibility:**
- Vote buttons use `role="button"`, labeled "Vote for [Item Name]"
- Keyboard activation via Enter/Space
- Minimum 4.5:1 contrast ratio (WCAG AA) on vote buttons
- "Voted" state uses both color change AND checkmark icon (not color alone)
- Both options have equal visual weight to avoid biasing votes

### 2.4 Bracket View (All)

```
Tap "View Bracket" button (available during any phase)
→ Full-screen panel on mobile (with X button to close)
→ Slide-up panel on desktop (drag handle or X to dismiss)
→ Current matchup highlighted, past results shown
```

On mobile, the panel is full-screen to avoid swipe-to-dismiss / scroll conflicts. Only the X button dismisses it.

### 2.5 Host Controls

```
During lobby: "Start Round 1" button
During voting: "Close Matchup" button, participant list with kick option
After completion: "Restart Bracket" button
Optional: set per-round timer (5–300 seconds) in settings gear
```

**Kick feedback:** When a participant is kicked, they see a dedicated "You were removed from this bracket" screen with a message and a button to return home.

**Host disconnection:** If the host disconnects for more than 30 seconds, participants see "Host disconnected" with a countdown. If the host does not reconnect within 60 seconds, the longest-tenured participant is auto-promoted to host. A `host:transferred` event notifies all participants.

**Timer UX:** When active, countdown shows as a prominent bar at the top of the voting screen. At 10 seconds: warning color + pulse. At 5 seconds: "Last chance!" label.

### 2.6 Screen Accessibility

Every screen transition moves focus to the new screen's heading or primary action via `tabindex="-1"` and `.focus()`. The bracket panel traps focus and supports Escape-to-close.

---

## 3. Data Model

### 3.1 In-Memory Store with Graceful Shutdown Persistence

Primary state lives in server memory keyed by bracket ID. On `SIGTERM`, state is serialized to a JSON file for recovery on restart.

#### Bracket
```
{
  id: string (nanoid, 8 chars, uniqueness-checked),
  name: string (max 100 chars, sanitized),
  hostToken: string (UUID v4, authoritative host identity),
  hostSocketId: string | null (current socket ID, updated on reconnect),
  hostName: string,
  status: "lobby" | "active" | "finished",
  items: string[] (max 32, sanitized, power-of-2 padded with null for byes),
  rounds: Round[],
  currentRound: number,         // 0-indexed
  currentMatchup: number,       // index within current round
  participants: Map<participantId, Participant>,
  timerSeconds: number | null,  // 5–300, optional per-round timer
  createdAt: timestamp,
  lastActivityAt: timestamp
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
  votes: Map<participantId, "A" | "B">,
  winner: string | null,        // set when matchup closes
  status: "pending" | "active" | "closed"
}
```

#### Participant
```
{
  participantId: string (nanoid, stored in client sessionStorage),
  socketId: string (current, updated on reconnect),
  displayName: string (max 30 chars, sanitized),
  connected: boolean,
  joinedAt: timestamp,
  eligibleForMatchup: number | null  // matchup ID from which they can vote
}
```

### 3.2 Bracket Seeding Logic

1. Accept N items from host (4 ≤ N ≤ 32)
2. Calculate next power of 2: `size = 2^ceil(log2(N))`
3. Fill remaining slots with `null` (byes)
4. Shuffle items randomly
5. Place into bracket positions
6. Any matchup with a bye auto-advances the non-bye item

### 3.3 Round Progression

- All matchups in a round are voted on **sequentially** (one at a time, all participants see the same matchup)
- When a matchup closes, the winner is determined by majority vote
- **Tie-breaking:** On a tie, the host gets a tie-breaking vote. If host hasn't voted, winner is chosen randomly. The UI displays "Tie-breaker!" when this happens
- When all matchups in a round are closed, the next round is generated from winners
- Final round winner = champion

---

## 4. API Design

### 4.1 REST Endpoints

#### `GET /api/health`
Health check for deployment platforms.

**Response:** `200 OK`
```json
{
  "status": "ok",
  "brackets": 42,
  "uptime": 3600
}
```

#### `POST /api/brackets`
Create a new bracket. **Rate limited:** 10 per IP per hour.

**Request:**
```json
{
  "name": "Best Tacos in Chicago",
  "items": ["Taco Joint", "El Famous", "La Pasadita", "Big Star"],
  "hostName": "Connor"
}
```

**Validation:** name required (1–100 chars), items required (4–32, each 1–100 chars), hostName required (1–30 chars). All strings are HTML-stripped on input.

**Response:** `201 Created`
```json
{
  "id": "a1b2c3d4",
  "name": "Best Tacos in Chicago",
  "shareUrl": "/bracket/a1b2c3d4",
  "hostToken": "uuid-v4"
}
```

The `hostToken` is stored in the host's browser (`sessionStorage`) and sent via Socket.io auth handshake.

#### `GET /api/brackets/:id`
Get bracket state (for initial page load / reconnection).

**Response:** `200 OK` — returns bracket state with **aggregate vote counts only** (not individual votes, to preserve anonymity). Returns `404` if bracket not found.

### 4.2 WebSocket Events (Socket.io)

All sockets join a Socket.io room (`bracketId`) on the `join` event. All bracket-scoped events use `io.to(bracketId).emit(...)`.

#### Client → Server

| Event | Payload | Description |
|-------|---------|-------------|
| `join` | `{ bracketId, displayName, participantId? }` | Join/rejoin a bracket. `participantId` sent on reconnect |
| `vote` | `{ matchupId, choice: "A"\|"B" }` | Cast or change a vote (bracketId inferred from socket room) |
| `host:start` | `{}` | Start the bracket (host only, auth via handshake) |
| `host:closeMatchup` | `{}` | Force-close current matchup (host only) |
| `host:kick` | `{ participantId }` | Remove participant (host only) |
| `host:restart` | `{}` | Restart bracket with same items (host only) |
| `host:setTimer` | `{ seconds }` | Set per-round timer, 5–300 (host only) |

Host actions are authenticated via the `hostToken` sent in the Socket.io handshake `auth` option, not in each event payload.

#### Server → Client

| Event | Payload | Description |
|-------|---------|-------------|
| `bracket:state` | Full bracket state (sanitized) | Sent on join, full state sync |
| `bracket:started` | `{ currentRound, currentMatchup, matchup }` | Bracket has started |
| `participant:joined` | `{ displayName, participantCount }` | Someone joined |
| `participant:left` | `{ displayName, participantCount }` | Someone disconnected |
| `participant:kicked` | `{ participantId, reason }` | Participant was kicked |
| `host:transferred` | `{ newHostName }` | Host was auto-transferred |
| `matchup:active` | `{ matchup, round, voteCount, eligibleVoters }` | New matchup to vote on |
| `matchup:voteUpdate` | `{ voteCount, eligibleVoters }` | Vote progress update |
| `matchup:closed` | `{ matchup, winner, wasTieBreaker }` | Matchup result |
| `round:complete` | `{ roundIndex, results }` | All matchups in round done |
| `bracket:champion` | `{ champion, finalBracket }` | Tournament complete |
| `timer:tick` | `{ secondsRemaining }` | Timer countdown |
| `timer:expired` | `{}` | Timer ran out, matchup auto-closes |
| `error` | `{ message }` | Error message |

### 4.3 Vote Authorization

On every `vote` event, the server verifies:
1. The socket has a valid entry in `bracket.participants` (joined via `join` event)
2. The participant is eligible to vote on this matchup (not a late joiner)
3. The matchup status is `"active"`

Vote changes are allowed (overwrites previous vote in the Map).

### 4.4 Host Authentication

- On bracket creation, server generates a `hostToken` (UUID v4) returned only to the creator
- Host stores token in `sessionStorage`
- Token is sent via Socket.io `auth` option on connection: `io({ auth: { hostToken } })`
- Server validates token on connection and tags the socket as host
- If host disconnects and reconnects with the same token, they regain host privileges
- All host-action authorization checks compare against `hostToken`, never socket ID

### 4.5 Input Sanitization

All user-supplied strings (bracket name, items, display names) are sanitized:
- **Server-side:** Strip HTML tags, trim whitespace, enforce length limits
- **Client-side:** Always use `textContent` or `createTextNode()` to render user strings, never `innerHTML`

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
                                          │
                                    JSON file backup
                                    (on SIGTERM)
```

### 5.2 Component Breakdown

**Server (`server.js`):**
- Express for REST API (create bracket, get state, health check)
- Socket.io for real-time events, CORS configured to app origin only
- In-memory bracket store (JavaScript Map) with SIGTERM persistence
- Bracket game logic (seeding, voting, round progression, host transfer)
- Host authentication via Socket.io handshake auth
- Vote authorization on every vote event
- Input sanitization on all user strings
- Rate limiting on bracket creation (express-rate-limit)
- Auto-cleanup: remove brackets after 4 hours of inactivity
- Max concurrent brackets: 1000
- Max participants per bracket: 50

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
#screen-kicked    — "You were removed" message
#screen-ended     — "This bracket has ended" (server restart / 404)
#bracket-panel    — Full-screen overlay on mobile showing bracket tree
```

Transitions are driven by WebSocket events. Each transition moves focus to the new screen's heading. The client maintains local state that syncs with server state on every event.

### 5.4 Bracket Rendering

The bracket tree is rendered as a CSS Grid / Flexbox layout:
- Each round is a column
- Matchups are rows within columns
- Lines connect matchups to their next-round parent
- Current matchup is highlighted
- Winners are shown in bold, losers dimmed

For small brackets (4–8 items), this fits on mobile. For larger brackets (16–32), horizontal scroll with touch panning is enabled.

---

## 6. Tech Stack

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Runtime | Node.js 20+ | Matches existing restraunt_tinder project |
| Server | Express 4 | Simple, proven HTTP framework |
| Real-time | Socket.io 4 | Reliable WebSocket with fallback, rooms support |
| Rate Limiting | express-rate-limit | Prevent abuse on bracket creation |
| IDs | nanoid | Compact, URL-safe unique IDs |
| Client | Vanilla HTML/CSS/JS | No build step, matches project conventions |
| Styling | CSS custom properties + Flexbox/Grid | Mobile-first, no framework needed |

### Dependencies (minimal)
```json
{
  "express": "^4.18",
  "socket.io": "^4.7",
  "nanoid": "^5.0",
  "uuid": "^9.0",
  "express-rate-limit": "^7.0"
}
```

No database, no build tools, no frontend framework.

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
- **No database** needed — in-memory with SIGTERM JSON backup
- **Single process** — Socket.io in-memory adapter is sufficient for v1
- **Stale bracket cleanup** — server-side timer removes brackets after 4 hours of inactivity
- **Health check** — `GET /api/health` for platform liveness probes
- **CORS** — configured to app origin only

### Scaling Considerations (post-v1)
- Redis adapter for Socket.io if horizontal scaling needed
- Persistent storage (Redis or SQLite) if brackets should survive restarts

---

## 8. Architecture Decisions & Tradeoffs

### Decision 1: In-Memory with Graceful Shutdown vs. Database
**Choice:** In-memory Map with SIGTERM JSON serialization
**Rationale:** Brackets are ephemeral group activities. Full DB is overkill. SIGTERM handler covers planned restarts/deploys. Unplanned crashes still lose state (acceptable for v1).

### Decision 2: Sequential Matchups vs. Parallel
**Choice:** Sequential (everyone votes on the same matchup at the same time)
**Rationale:** Creates shared experience — the group is "in it together." Simpler to implement. Parallel voting would allow faster completion but loses the social aspect.

### Decision 3: Vanilla JS vs. Framework
**Choice:** Vanilla HTML/CSS/JS
**Rationale:** Matches repo conventions (other projects are single-file HTML apps). No build step needed. The UI is simple enough that a framework adds complexity without benefit.

### Decision 4: Socket.io vs. Raw WebSocket
**Choice:** Socket.io
**Rationale:** Auto-reconnection, room support, event-based API, and HTTP fallback. Proven in the restraunt_tinder project in this same repo.

### Decision 5: participantId (stable) vs. Socket ID (transient)
**Choice:** Stable participantId (nanoid) stored in sessionStorage, with socket ID updated on reconnect
**Rationale:** Socket IDs change on every reconnection. Participant identity must survive WiFi blips, screen locks, and app switches. Votes and participant state are keyed by participantId, not socketId.

### Decision 6: Single Sequential Matchup Display
**Choice:** Show one matchup at a time to all participants
**Rationale:** "One thing per screen" UX principle. Everyone votes on the same thing, creating a shared moment. Progress is visible and predictable. The host can close a stuck matchup to keep momentum.

### Decision 7: Host Transfer on Disconnect
**Choice:** Auto-promote longest-tenured participant after 60-second host disconnect
**Rationale:** Prevents orphaned brackets when host's phone dies or browser crashes. The group can continue without the original host. Host token for the new host is generated server-side and sent only to the promoted participant.

### Decision 8: Anonymous Voting
**Choice:** Only broadcast aggregate vote counts, never individual votes
**Rationale:** In a friend group, knowing who voted for what creates social pressure and changes voting behavior. Anonymity produces more honest results.
