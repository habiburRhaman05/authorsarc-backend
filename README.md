# AuthorsARC backend

Node.js + TypeScript backend that replaces the Make.com scenarios. GoHighLevel stays the CRM,
checkout, site host and email sender; this service does the work in between.

Stack: Fastify, PostgreSQL (Drizzle ORM), pg-boss job queue, Zod, OpenAI.

## Run

```powershell
npm install
copy .env.example .env     # fill it in
npm run db:init            # create tables
npm run db:import          # one-time: load the exported Make data store
npm run dev
```

Checks: `npm run typecheck`, `npm test` (needs `DATABASE_URL`; DB tests use a throw-away schema).

## Flows (Make scenario -> endpoint)

| Make scenario | Here |
|---|---|
| AC-1 Intake | `POST /hooks/intake` |
| AC-2 Card saved | `POST /hooks/checkout` -> job `trial-build` |
| AC-1 Trial Build v6 | job `trial-build` (`POST /hooks/onboarding` also queues it) |
| AC-3 Install values | step inside the build (`POST /hooks/ghl-install` kept for compatibility) |
| AC-3D-Cover | build step / `GET /hooks/cover-3d?e=` |
| AC-Account / Cancel / Reactivate | `GET /account`, `GET /cancel`, `GET /reactivate` |
| AC-Restore (invoice paid) | `POST /hooks/invoice-paid` |
| AC-Expire / AC-Cleanup | daily jobs 09:00 / 09:30 America/New_York |

## GHL safety

All GHL traffic goes through `src/ghl/guard.ts`: exact allowlist of endpoints, DELETE never allowed,
no creating/editing/deleting sub-accounts, users only as a location admin for one location, and
`GHL_WRITES` = `off` | `test` | `live`. Every call is logged in `ghl_calls`.

Sub-account access: `GHL_TOKEN_MODE=oauth` uses our own private GHL app. Connect it once at
`/oauth/connect?key=ADMIN_KEY`; the agency token is stored encrypted (`ghl_oauth` table), refreshed
automatically, and swapped for a short-lived token per sub-account. Agency-level calls keep the PIT.

## Deploy

`Dockerfile` builds a small production image (works on Render, Railway, Fly, any VPS). Set the
variables from `.env.example` on the host, expose the port, then `npm run smoke -- https://your-api`.
See `CUTOVER.md` for the switch-over steps.

## VPS (no Docker needed)

```bash
# Node 24+, then:
git clone <repo> && cd app && npm ci && npm run build
cp .env.example .env   # fill in, GHL_WRITES=live only at cutover
npm i -g pm2 && pm2 start dist/index.js --name authorsarc --node-args="--env-file=.env"
pm2 save && pm2 startup
```

Put Caddy or nginx in front for HTTPS (for example Caddy: `api.authorsarc.com { reverse_proxy 127.0.0.1:3001 }`).
