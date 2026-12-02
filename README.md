# Soroi Leave Planner

A shared leave calendar for **Reservations** and **Sales & Marketing** (and any department you add later), Dec 2026 – Dec 2027.

- Everyone signs in with **email + password** and picks a department.
- Pick a leave type, then click/drag over days, or use **+ Add leave** for a date range.
- Leave types are colour-coded and carry a letter (S, A, O, T, E).
- **Working on weekends or public holidays:** use the **Worked weekend/holiday** type (letter W). It's the one type that can be marked on Sundays, Saturdays and public holidays, and it's counted separately as **extra days worked** (never as leave), so you can see who worked and give time off in lieu. People marked with it don't show as "off". In Admin → Leave types, tick **Work day** on any type (or create your own, e.g. Overtime) to give it the same behaviour.
- **Sundays and Kenyan public holidays never count** and can't be marked. Saturdays are shown but, by default, not counted (Admin → Settings: 0 / half / full day).
- **Half days:** choose *Half day · morning* or *afternoon* under **Length** (or in Add leave). A half day shows as a half-filled cell and counts as 0.5. One entry per day, so a morning and an afternoon of different types on the same day isn't supported.
- Summary tab counts leave days per person; Export CSV per department.

## Roles

| Role | Can do |
|---|---|
| **Admin** | Edit everything and everyone; manage users, departments, leave types, holidays, settings. |
| **Team member** | Sign in and record/clear **their own** leave. Can see every department's calendar. |
| **View only** | See calendars, nothing else. |

`michela@soroi.com` is the only built-in admin (the owner: can't be removed or demoted). Admins add everyone else under **Admin → Users**: name, email, role, department and a starting password. The app shows the sign-in details once so you can share them; the person must choose their own password at first sign-in. Admins can reset a password at any time.

## Deploy on Vercel

1. Import this repo in Vercel (Framework: *Other*, leave build settings empty).
2. **Connect a database.** Pick one:
   - **Supabase (recommended, free plan has no command limit).** Create a project at supabase.com. Open **SQL Editor → New query**, paste the contents of `supabase/schema.sql` (it includes two `grant` lines the server key needs) and press **Run**. Then in Vercel add `SUPABASE_URL` (Project Settings → API → Project URL) and `SUPABASE_SERVICE_KEY` (the **service_role** key from the same page; keep it secret, never put it in the front end). Free Supabase projects pause after 7 days with no activity; press *Resume project* in the Supabase dashboard if that ever happens.
   - **Upstash Redis.** Vercel → *Storage* → *Marketplace* → Upstash Redis → create and connect (adds `KV_REST_API_URL` / `KV_REST_API_TOKEN`). The free plan allows 500,000 commands a month.
   - If both are configured, Supabase is used.
3. Environment variables (Settings → Environment Variables), then redeploy:

| Variable | Purpose |
|---|---|
| `ADMIN_PASSWORD` | Password for `michela@soroi.com`. Also works as a recovery password if she is ever locked out. **If you leave it unset**, the first visitor to the site sets Michela's password on a one-time setup screen, so open the site yourself right after deploying. |
| `SESSION_SECRET` | Any long random string; signs login sessions. |
| `OWNER_EMAIL` | Optional. Changes the built-in admin (default `michela@soroi.com`). |

4. Sign in as Michela, then add the team under **Admin → Users**.

Passwords are stored hashed (scrypt). 8 failed sign-ins lock that email for 15 minutes. Changing or resetting a password signs that person out everywhere.

## Google Sheet sync (optional)

Admins get a **Sync to Google Sheet** button (department page and Admin → Google Sheet) that copies the data into a Google Sheet for sharing, reporting and backup. It is **one-way** (app → sheet): the tabs **Leave log**, **Summary** and **Holidays** are rewritten on every sync, so don't keep other data in them.

Setup (the same steps are shown in Admin → Google Sheet):
1. Google Cloud console: create a project and enable the **Google Sheets API**.
2. Create a **service account**, add a **JSON key** and download it.
3. Create an empty Google Sheet and **share it with the service account's email as Editor**.
4. In Vercel add `GOOGLE_SERVICE_ACCOUNT_JSON` (whole contents of the key file) and `GOOGLE_SHEET_ID` (the sheet's URL or its ID), then redeploy.

The sheet holds names, departments, leave and holidays only. Never emails or passwords. Keep it shared with admins only.

## Kenya public holidays

Seeded for 2026–2028: New Year's Day, Good Friday, Easter Monday, Labour Day, Madaraka Day, Mazingira Day (10 Oct), Mashujaa Day, Jamhuri Day, Christmas, Boxing Day, plus Idd-ul-Fitr and Idd-ul-Azha for 2026–2027. A holiday on a Sunday moves to the Monday ("observed"), e.g. 11 Oct, 13 Dec and 27 Dec 2027.

**Idd dates depend on moon sighting.** They're marked "to be confirmed": update them under **Admin → Public holidays** when the gazette notice is published. Admins can also add, rename or remove any holiday, or add a whole year with one click. Adding a holiday on a day that already has leave clears that leave.

## Files

```
public/index.html     front end
api/index.js          serverless API
supabase/schema.sql   one-time database table for Supabase
vercel.json           function timeout
```
No build step, no dependencies.
