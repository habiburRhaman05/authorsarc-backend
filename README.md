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

## Structure

```
src/
  app.ts, index.ts     builds the server / starts it with database, queue and GHL
  modules/             one folder per feature; modules/index.ts is the map of the whole API
    <name>.routes.ts   addresses, who may call them, input checks
    <name>.schema.ts   input validation (Zod)
    <name>.service.ts  the logic
    <name>.repository.ts  shared database queries, where a feature needs them
    <name>.test.ts
  integrations/        GHL (client, guard, OAuth), AI, book lookup
  shared/              errors, dates, links; shared/http has rate limits, CORS and the error handler
  db/                  schema, client, table creation
  scripts/, testing/   command-line tools / fakes and tests that cross modules
```

| Address | Who |
|---|---|
| `/api/auth/*` | everyone (login, password) |
| `/api/me/*` | a signed-in author, own data only |
| `/api/admin/*` | the team; each route names the permission it needs (`modules/auth/auth.roles.ts`) |
| `/api/*`, `/api/public/*`, `/embed/*`, `/d/*` | the website and the authors' own sites |
| `/hooks/*`, `/oauth/*` | GHL |

Website content (`modules/content`): drafts, publishing, and history for the AuthorsARC website. The fields and
built-in texts are in the frontend (`src/content`); only what differs from them is stored. Pictures and videos (`modules/media`) go to the
media storage of the main AuthorsARC sub-account in GHL, which needs `GHL_MAIN_LOCATION_PIT` with the media permission (or the connected GHL app).
Pages the team makes itself (`pages.service.ts`) are content under the key `page-…`; removed pages and files can be brought back for 30 days.
`modules/activity` records who did what in the admin area.

Errors: throw `AppError(status, message)` anywhere below a route; callers always get `{ error, code? }`.
`/api/owner/*` and `/admin/*` are the old admin addresses, kept until the new website is live.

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

All GHL traffic goes through `src/integrations/ghl/guard.ts`: exact allowlist of endpoints, DELETE never allowed,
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
