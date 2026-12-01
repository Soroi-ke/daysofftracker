# Soroi Leave Planner

A shared leave calendar for **Reservations** and **Sales & Marketing** (and any department you add later).

- Sign in with your work email → choose a department → see the month calendar (Dec 2026 – Dec 2027).
- Pick a leave type and click/drag over the days, or use **+ Add leave** for a date range.
- Leave types are colour-coded **and** carry a letter (S, A, O, T, E) so they are readable when printed in black & white.
- Summary tab counts days per person per leave type. Export CSV per department.
- Admins (michela, leah, sonam, william, khensa @soroi.com) manage people, departments, leave types, admins and settings.

## Deploy on Vercel (about 5 minutes)

1. **Put the project on Vercel**
   - Easiest: push this folder to a GitHub repo, then Vercel → *Add New → Project* → import it. Leave all build settings empty (Framework: *Other*).
   - Or from this folder: `npx vercel` then `npx vercel --prod`.
2. **Add the database** (this is what lets everyone see the same calendar)
   - Vercel project → *Storage* → *Marketplace* → **Upstash Redis** → create (free tier is plenty) → connect to the project.
   - This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically (the app also accepts `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`).
3. **Add environment variables** (Project → Settings → Environment Variables), then redeploy:

| Variable | Purpose | Default |
|---|---|---|
| `APP_PIN` | A team PIN required at sign-in. **Strongly recommended** (see Security). | none |
| `SESSION_SECRET` | Any long random string; signs login sessions. | database token |
| `ADMIN_EMAILS` | Comma-separated built-in admins. | the five listed above |
| `ALLOWED_DOMAIN` | Only this email domain (plus admins and people added with an email) can sign in. Empty = anyone. | `soroi.com` |

4. Open the site, sign in as an admin → **Admin → People** and add the team (paste names one per line, per department).

## How it works

- **Who can edit:** Admin → Settings. Either *anyone signed in can edit anyone* (default, simplest) or *people edit only their own row* (give each person their email under Admin → People). Admins can always edit everyone.
- **Calendar range:** Admin → Settings (max 60 months), so you can extend beyond Dec 2027 without touching code.
- **Leave types:** Admin → Leave types: add, rename, recolour. Removing a type clears days marked with it.
- **Busy-day warning:** Settings → "highlight days when N people are off". The "Off each day" row turns orange.
- The page refreshes every 30 seconds so the team sees each other's updates.

## Security note

Sign-in checks the email's domain but does **not** verify the person owns that mailbox, and admin addresses are listed above. Anyone who knows the PIN and types an admin's email gets admin rights. For an internal HR-style tool, set `APP_PIN` and share it only with the team. If you need real verification, the sign-in can be swapped for Google Workspace SSO or emailed magic links.

## Files

```
public/index.html   the whole front end
api/index.js        serverless API (sign-in, state, leave, admin)
vercel.json         function timeout
```
No build step and no dependencies.
