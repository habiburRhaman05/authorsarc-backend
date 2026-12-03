# Cutover: Make.com -> this backend

Replace `https://API` with the deployed address (for example `https://api.authorsarc.com`) and `KEY` with `WEBHOOK_KEY`.

## 0. Connect our GHL app (once, takes 2 minutes)

1. In the private app (Target user: **Agency**), set the Redirect URL to `https://API/oauth/callback`
   and the scopes listed in `GHL_OAUTH_SCOPES` (see `src/config.ts`).
2. Put `GHL_CLIENT_ID` and `GHL_CLIENT_SECRET` in the server `.env`, set `GHL_TOKEN_MODE=oauth`, restart.
3. Open `https://API/oauth/connect?key=ADMIN_KEY` in a browser logged in to the agency, pick the agency, approve.
   You should see "GHL app connected". Check: `https://API/oauth/status?key=ADMIN_KEY`.
4. Add the app to both SaaS plans (Marketplace apps tab) and install it on existing author sub-accounts,
   otherwise GHL will not give a token for them.

## 1. Before switching anything

1. Deploy (see README) with `GHL_WRITES=off`, then `npm run smoke -- https://API KEY`.
2. `npm run ghl:check` (read-only). It must show the agency search OK, sub-account read OK, and
   "link signatures match Make's".
3. Test with your own test author: set `GHL_WRITES=test` and `GHL_TEST_EMAILS=<test email>`, run the whole
   journey (form -> card -> build -> cancel -> reactivate -> pay), check tags and the site in GHL.
4. Final data sync: `node --env-file=.env scripts/export-make-blueprints.mjs`, then `npm run db:import`.
   Do this right before switching, never after (it overwrites rows).
5. Set `GHL_WRITES=live`.

## 2. Switch the senders, lowest risk first

| # | Who sends | Old address (Make) | New address |
|---|-----------|--------------------|-------------|
| 1 | Links in emails / GHL (My Account) | `hook.us2.make.com/d1kmux51uhnabhpeglanknaenwxy0bvt` | `https://API/account` (links are rebuilt per contact by step 3) |
| 2 | Cancel + reactivate links | `.../tyt6ptql49y3m63li3f2urtj473ckhsh`, `.../fudmbjscni6dygewem6pb2qm8qso4oba` | `https://API/cancel`, `https://API/reactivate` (built by the account page) |
| 3 | GHL workflow "invoice paid" | `.../e1p8f872vrbwg5er5h859tm80dz4inr7` | `POST https://API/hooks/invoice-paid?key=KEY` |
| 4 | GHL workflow "card saved" | `.../o4ktgwkrcmad9dp3zivflasnrkpm1qae` | `POST https://API/hooks/checkout?key=KEY` |
| 5 | Get-started form | `.../lwt9ym83n81w2acnmucdrfbi23gmcmqx` | `POST https://API/hooks/intake?key=KEY` |
| 6 | Anything posting the onboarding form directly | `.../j8w3fecc1fhctf7236fi9pu54yw758oc` | `POST https://API/hooks/onboarding?key=KEY` |

Not needed any more: `ghl-app-install` (the build writes values itself) and `authorsarc-3d-cover`
(called internally). Keep `/hooks/ghl-install` and `/hooks/cover-3d` only if something still posts to them.

GHL workflow webhook actions send the same fields Make received (`email`, `contact_id`, ...). Keep the
payload as it is and change only the URL.

## 3. Contact links (so future emails use the new address)

```
npm run links:migrate            # dry run: counts contacts that still point at make.com
npm run links:migrate -- --apply # rewrites contact "website" and "companyName" (needs GHL_WRITES=live)
```

## 4. Check after each switch

- Watch the logs for `webhook failed` lines (the sender gets a 500 and can retry).
- `select * from author_events order by created_at desc limit 50;` shows what happened per author.
- `select * from ghl_calls where ok = false order by at desc limit 50;` shows failed GHL calls.

## 5. Rollback

Point the sender back at its old Make address. Make keeps working until the account closes.
