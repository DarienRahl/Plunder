# Plunder

Claims every free Fortnite Item Shop item for you using your Pirate Shop Access (the Pirate Token). It talks to the same
`.data` API the fortnite.com website uses, so there is no game client and no page scraping, just HTTP plus a small
local web UI or a desktop app.

![Plunder screenshot](docs/screenshot.png)

> This is unofficial automation and goes against Epic's Terms of Service. An account with a Pirate Token on it is worth
> something, so the tool is deliberately slow and human-paced, but the risk to your account is yours.

## Features

- **Plunder all** claims every free, unowned item in one go. Bundles first, 3 to 7 seconds between claims.
- **Auto-plunder** runs right after the daily shop reset (00:00 UTC) and double-checks every few hours in between, so
  anything new that is free gets grabbed without polling the API all day.
- **Per-item Claim** buttons if you only want certain things.
- Paid items, real-money packs and offers excluded from the Pirate Shop show up in the grid but are never touched.
  Nothing is ever bought for V-Bucks.
- **Privacy mode**. Press and hold your username to blur it or sail under a random pirate alias. Handy for streams and
  screenshots.
- Item artwork is proxied and cached locally, so the UI is fast and the CDN is not hammered.
- Claim history and settings are kept in `data/`, nothing leaves your machine except the Epic API calls.

## How it works

| Step | Call |
| --- | --- |
| Sign in once | A browser window opens for the Epic login. The session cookies stay on your PC (`data/`), nothing is uploaded anywhere. |
| Read the shop | `GET https://www.fortnite.com/item-shop.data`. A React Router "turbo-stream" payload with every offer, price, ownership status and the `delilahExcluded` flag. |
| Claim an item | `POST https://www.fortnite.com/item-shop/purchase.data` with a `csrfToken` (from `GET /item-shop/resources/csrf-token.data`), the `offerId` and `expectedTotalPrice=0`. |

The desktop app sends these through Chromium's own network stack with the login session. The plain Node mode shells
out to `curl` (ships with Windows, macOS and Linux), because Node's built-in `fetch` gets stopped by Cloudflare's bot
check while `curl` passes without issue.

Only offers that are priced in V-Bucks, cost 0, are not excluded from the Pirate Shop and are not already owned ever get
claimed.

## Quick start

Needs Node 20 or newer.

```bash
npm install
npm run electron      # desktop app (recommended)
# or
npm start             # web UI at http://127.0.0.1:4173
```

Press **Log in**, sign in with 2FA in the window that opens, and the shop loads. From there:

- **Plunder all** to take everything that is free right now.
- Flip on **Auto-plunder** and leave it running for the 14 days.
- If Cloudflare keeps blocking the login window in web mode, open "Paste your cookies instead" and copy the `cookie:`
  request header from your normal browser's DevTools.

## Notes

- Session cookies expire eventually. The app switches to **Log in again** when that happens; the desktop app remembers
  the login in its own profile so it is usually just one click.
- Epic rate-limits the shop endpoint if it is hit too often, so the catalog is fetched once per shop day, not polled.
  When a rate limit does hit, the app backs off for the `Retry-After` period.
- The Item Shop rotates daily at 00:00 UTC. The header shows the countdown.
- `PORT=xxxx npm start` changes the port in web mode. The desktop app picks a free one.
- The app icon and header skull live in `assets/`. Edit the drawing in `scripts/make-icons.mjs` and run
  `npm run icons` to regenerate the SVG, PNG, ICO, favicon and header mark together.

## Project layout

```
electron/main.js   desktop shell: window, login flow, image proxy fetcher
src/server.js      Express app: static UI, REST API, Server-Sent Events
src/redeem.js      shop parsing, claim runner, scheduler, settings
src/epic-client.js HTTP client for the fortnite.com .data API (curl or Chromium transport)
src/images.js      local image proxy + disk cache
src/login.js       browser login for web mode (Playwright, Chrome or Edge)
public/            the web UI
scripts/           icon generator and a helper for closing stale login windows
```

## License

WTFPL, version 2. Do what you want with it. See [LICENSE](LICENSE).

Not affiliated with Epic Games. Fortnite is a trademark of Epic Games, Inc.
