# Bracket

A lightweight, real-time bracket tournament app for friend groups. Create a bracket for anything — movies, foods, destinations — share a link, and vote it out together live.

## Features

- **Zero friction** — no accounts, just a name and a link
- **Real-time** — everyone sees votes and bracket updates live via WebSocket
- **Mobile-first** — designed for phones-in-hand group settings
- **Host controls** — creator manages pacing, can close matchups early, kick participants, set timers
- **Resilient** — survives reconnections, host transfer on disconnect, graceful shutdown persistence

## Architecture

```
Browser (vanilla HTML/CSS/JS)  ←→  Node.js (Express + Socket.io)
                                         │
                                   In-memory Map
                                   + SIGTERM backup
```

- **Server:** Express REST API + Socket.io real-time events
- **Client:** Single-page app with screen-based navigation, no framework
- **Storage:** In-memory with JSON file backup on shutdown
- **Auth:** UUID host token via Socket.io handshake, stable participantId via sessionStorage

See [DESIGN.md](DESIGN.md) for the full technical specification.

## Quick Start

```bash
npm install
npm start
```

Open http://localhost:3000 in your browser.

For development with auto-restart:

```bash
npm run dev
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | Server port |
| `ALLOWED_ORIGIN` | `http://localhost:$PORT` | CORS allowed origin for production |

## Deploying to Render

1. Create a new **Web Service** on Render
2. Connect your GitHub repo
3. Set build command: `npm install`
4. Set start command: `npm start`
5. Set environment variable: `ALLOWED_ORIGIN=https://your-app.onrender.com`
6. Deploy

## Project Structure

```
bracket/
├── server.js          # Express + Socket.io server, game logic
├── package.json
├── public/
│   ├── index.html     # All screens (home, lobby, voting, champion, etc.)
│   ├── style.css      # Mobile-first responsive styles, dark theme
│   └── app.js         # Client-side Socket.io, screen management, bracket rendering
├── DESIGN.md          # Full technical specification
└── README.md
```

## How It Works

1. **Create** — Host enters a bracket name and items (4–32), gets a shareable link
2. **Join** — Participants open the link, enter a display name, join the lobby
3. **Vote** — Everyone votes on the same matchup at the same time (can change vote until closed)
4. **Advance** — Winner advances, next matchup appears, repeat until champion
5. **Celebrate** — Champion screen with confetti

## Security

- Host actions authenticated via UUID token in Socket.io handshake
- Input sanitization on all user strings (HTML stripped server-side)
- Client renders user content via `textContent` only (no innerHTML)
- Vote authorization: participant must exist, be eligible, matchup must be active
- Rate limiting on bracket creation (10/hr per IP)
- Resource caps: 1000 brackets, 50 participants/bracket, 32 items/bracket

## License

MIT
