# Oscar Party Trading Game

A fun watch-party web app where guests trade live Oscar-related Polymarket markets using fake money.

## Features

- Player login from phones with `$1000` starting cash.
- Player pages:
  - Dashboard with live wallet and tradable markets.
  - Leaderboard with live rankings.
- Market detail modal with live Polymarket embedded market view (fallback chart) and buy/sell actions.
- Admin page:
  - Open/close trading globally.
  - Choose which markets are tradable.
  - Import a market by URL/slug/id.
  - Refresh markets from Polymarket.
- Live updates via WebSockets (Socket.IO).

## Run

```bash
npm install
npm start
```

Open:

- Player app: `http://localhost:3000`
- Admin app: `http://localhost:3000/admin`

## Admin Password

Default admin password:

```text
oscars2026
```

Set your own password:

```bash
ADMIN_PASSWORD="your-secret" npm start
```

## Notes

- The game uses play money only.
- The server attempts to sync real Polymarket markets (Gamma API). If unavailable, fallback demo markets are used.
- Game state can be saved manually from the admin page (**Save State**) to `data/game-state.json`, and loaded on next server start.
- Admin page includes a **Reset Game** button to clear all players/wallets/trades and start a fresh round.
- Player/admin login tokens are not persisted for safety; after restart, users log in again and keep their saved wallets by using the same name.
