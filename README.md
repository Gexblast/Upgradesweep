# Sweep Terminal (Liquidity Sweep Terminal)

Same idea as the crypto liquidation-heatmap video, rebuilt for NIFTY / BANKNIFTY / SENSEX
since Indian index options have no leverage-liquidation feed. No candles, no
USDT/leverage clutter — just red/green liquidity zones and one plain verdict:
**CALL SIDE**, **PUT SIDE**, or **WAITING**.

## How "liquidity" is reconstructed (no liquidation data exists for NSE/BSE)
Each zone's strength is a confluence score from:
1. **Swing pivot highs/lows** — where breakout/reversal stop-losses typically sit
2. **Previous day High/Low** — classic SL reference points
3. **VWAP ± 1σ / ± 2σ** — mean-reversion stop zones
4. **Round numbers** (Nifty: 50s, BankNifty/Sensex: 100s) — psychological SLs
5. **Option-chain OI walls** — Call OI above spot = resistance-side liquidity,
   Put OI below spot = support-side liquidity

Overlapping points get merged into a single zone; bar length = combined strength.

## Sweep → verdict logic (matches what you described in the video)
- Price wicks through the **nearest upper zone** → that zone is "swept" →
  verdict = **PUT**, next target = nearest lower zone.
- Price wicks through the **nearest lower zone** → verdict = **CALL**,
  next target = nearest upper zone.
- Nothing swept yet → **WAITING**, both zones shown as pending.

State resets automatically each trading day.

## Setup
1. `cp .env.example .env` and fill in `API_KEY`, `CLIENT_CODE`, `PIN`, `TOTP_SECRET`
   (same plain naming as your other Gamma X backends).
2. Push alerts are ready to go — `.env.example` already ships with a real,
   generated VAPID key pair, so you don't need to run `web-push
   generate-vapid-keys` yourself. Alerts fire like a phone alarm: vibration
   pattern, stays on screen until you dismiss it, plus an in-app beep if the
   PWA is open when a sweep happens. (If you'd rather generate your own pair
   instead of using the shipped one, `npx web-push generate-vapid-keys` still
   works — just swap the two values in `.env`.)
3. `npm install && npm start` locally, or push this whole folder to a new GitHub
   repo → new Render web service (root = this folder, build `npm install`, start `npm start`).
4. Deploy `public/` to a new Netlify site (own PWA, own repo — doesn't touch your
   existing finalultimate01 backend or other terminals).
5. On first load the PWA asks for the backend URL once and stores it under the
   `sweep_backend_url` localStorage key — separate from your other terminals' keys.

## Known assumptions / things to sanity-check on your side
- **Index spot tokens** (`99926000` NIFTY, `99926009` BANKNIFTY, `99919000` SENSEX)
  are Angel One's commonly-used index tokens. If your account resolves them
  differently, swap them in `INDEX_CONFIG` at the top of `server.js`.
- **OI wall pull** scans strikes within ±12 steps of ATM using the bulk quote
  endpoint (batches of 50). If your existing backend already has a faster/cached
  option-chain fetcher (you mentioned GEX/DEX and OI-wall logic already exists
  in `finalultimate01`), it's straightforward to swap `getQuotesBulk`/
  `nearestExpiryOptions` here for that instead of duplicating the call.
- **Sweep confirmation** currently just checks "did a recent candle's wick cross
  the zone" — no close-back-inside confirmation yet. If you find it firing too
  early on wicks, tightening that (e.g. require the candle to *close* back on
  the near side) is a one-line change in `detectSweep`.
- No fixed entry/exit ladder is baked in here since you only asked for the
  bias read (CALL/PUT), not a trade plan — say the word if you want your usual
  SL -35% / book half at 2x / trail 30%-from-peak exit block bolted onto this too.

## What's new in this visual pass
- Each side (upper/lower) now has an SVG area+line curve of zone strength —
  the coinglass-style look — plus a GPS-style pulsing dot that moves along it
  live. The dot's position = `upperProgress`/`lowerProgress` from the API:
  how far spot has travelled from the day's opposite extreme toward that
  side's nearest zone (0 = just starting, 1 = about to touch it).
- `leaning` (upper/lower/neutral) is a simple momentum read — net move over
  the last 6 candles vs. 2% of the day's range — shown as a "MOVING HERE" tag
  and a glowing gold border on the zone row it's heading toward, even before
  any actual sweep happens. It's a lean, not a confirmed signal — the verdict
  card only changes to CALL/PUT once a real sweep is detected.
- All text/contrast bumped up (bigger zone levels, brighter grey, no faded
  opacity on anything readable) so nothing looks washed out on a phone screen
  outdoors.
