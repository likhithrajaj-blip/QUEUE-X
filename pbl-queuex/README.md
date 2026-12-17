# QueueX — Smart Digital Token & Virtual Queue Management System

QueueX eliminates physical waiting lines at college administrative offices. Students and visitors scan a QR code using their phone's browser (no app installation or login required), select a service, receive a sequential digital token, and track their live position and estimated wait time until their counter calls them.

## Tech Stack

- **Runtime:** Node.js (v26+ with built-in `node:sqlite`, `node:http`, and `node:test`) — zero external runtime dependencies.
- **Database:** SQLite (`data/queuex.db`) with WAL mode, foreign keys, and an audit log (`token_events`).
- **Real-Time Updates:** Server-Sent Events (`GET /api/events`) pushing instant queue snapshots and live token status/position updates.
- **QR Code Generation:** Built-in ISO/IEC 18004 QR Code SVG generator (`src/qr.js`).
- **Frontend:** Responsive HTML/CSS/ES Modules (`public/`) tailored for mobile visitors, staff consoles, hallway TVs, and printable QR posters.

## Quick Start

```powershell
# Start the server (auto-seeds 3 campus offices + sample tokens on first run)
node src/server.js
```

Then open **http://localhost:3000** in your browser:

- `/` — **Campus Portal** (live office directory & wait estimates)
- `/join` or `/join/:slug` — **Student / Visitor QR Check-In** (instant digital token)
- `/token/:id` — **Live Token Tracker** (real-time position, ETA, sound/browser turn alerts)
- `/admin` — **Staff / Admin Dashboard** (call next, mark serving, complete, skip, recall, pause/add offices)
- `/display` or `/display/:slug` — **Hallway TV Display Board**
- `/qr` — **Printable QR Posters**

## Run Tests

```powershell
node --test test/queuex.test.js
```
