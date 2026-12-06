# SportyBet MCP Server (v2.1)

A local **Model Context Protocol (MCP)** server built in TypeScript that exposes SportyBet fixtures, deep single-event markets, live in-play matches, accumulator bonus math, and **non-staking shareable booking codes** to AI agents (OpenCode, Claude Desktop, etc.).

## Safety Boundary
* **Zero Wagering / Zero Staking:** The only write endpoint called is `POST /api/{region}/orders/share`, which generates an anonymous shareable booking code.
* **No Credentials:** Never requests or stores passwords, PINs, OTPs, or wallet details.

## Features & Tools (9 Tools)
1. `sportybet_get_fixtures` — Upcoming fixtures across Football, Basketball, Tennis, Table Tennis, and eFootball with WAT (`UTC+1`) date and kickoff window filters.
2. `sportybet_get_markets` — Fetches all deep markets (Corners, Bookings, Player Props, Asian Handicaps, Half-Time/Full-Time) via `/factsCenter/event`.
3. `sportybet_get_live_events` — Live in-play matches with scores and active odds.
4. `sportybet_search_fixtures` — Search fixtures by team, country, or league.
5. `sportybet_find_value_legs` — Filter upcoming outcomes by per-leg odds bounds.
6. `sportybet_calculate_combined_odds` — Computes raw combined odds and estimated SportyBet multi-bet win bonus percentage (3+ legs >= 1.20 odds).
7. `sportybet_book_bet` — Validates cross-sport selections against live deep markets with odds-drift protection and creates an anonymous booking code.
8. `sportybet_rebook_code` — Clones an existing booking code, drops started/suspended/excluded legs, and generates a fresh booking code (supports cross-region conversion).
9. `sportybet_get_booking_status` — Reads and inspects an existing booking code.

## Setup
```bash
npm install
npm run build
```

## MCP Client Configuration
```json
{
  "mcpServers": {
    "sportybet": {
      "command": "node",
      "args": ["/absolute/path/to/sportybet-mcp-v2/dist/index.js"]
    }
  }
}
```
