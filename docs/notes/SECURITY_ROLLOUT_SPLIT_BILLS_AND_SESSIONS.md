# Rollout: split bills, server-side PINs, signed staff sessions

Branch `feature/split-bill`. Do the steps in order. Steps 1 to 3 can be done
in one sitting outside service hours; step 5 a day or so later.

## What changes

- **Split bills** (migrations 083, 085, 086): split approvals are checked by
  the `staff-pin` Edge Function and done by database functions only the
  server can call.
- **Manager and waiter PINs** live only in the server-side `staff_pins`
  table, salted, with a 5-try lockout. Migration 087 removes the old copy
  that anyone with the public key could read.
- **Signed staff sessions**: Edge Functions and the Express backend no
  longer trust the `x-staff-id` header (anyone could send any staff id). The
  caller proves who they are with the signed token `staff-login` issues
  (12 hours, renewed automatically while the app is in use).
- **Signup** without a login can only create the first manager of a
  restaurant that has no staff yet (old `auth` function and backend
  `/api/auth/signup`).

## Steps

1. **Database**: run pending migrations (`npm run db:migrate`). 083, 085 and
   086 apply; 087 will fail with "Not yet: deploy the staff-pin Edge
   Function…". That is expected: it stays pending and retries next time.

2. **Secrets** (Supabase dashboard, Edge Functions secrets):
   - `SUPABASE_JWT_SECRET` must already be set (logins fail without it).
   - Set `STAFF_AUTH_ALLOW_LEGACY=true` for the changeover, so devices still
     running the old app keep working.

   Backend server env: add `SUPABASE_JWT_SECRET` (same value) and
   `STAFF_AUTH_ALLOW_LEGACY=true`, then restart it.

3. **Deploy together**:
   - All Edge Functions: `supabase functions deploy` (the shared auth code
     is bundled into each one, so deploy them all, not one by one).
   - The backend server.
   - The frontend.

4. **Check**: on the new app, log in, set or enter one PIN, split and
   un-split a test bill, apply a discount.

5. **Close the changeover** (after every device has reloaded the new app,
   usually a day):
   - Remove `STAFF_AUTH_ALLOW_LEGACY` from the Edge Function secrets and the
     backend env (restart the backend).
   - Run migrations again: 087 now applies, removing the public PIN copy and
     the old PIN-based split calls.

   Any device still on the old app, or signed in from before the deploy,
   then gets "Your session has expired. Log out and log in again."

## If something goes wrong

- Calls fail with "Your session has expired" right after step 3: set
  `STAFF_AUTH_ALLOW_LEGACY=true` again (no redeploy needed), then check that
  `SUPABASE_JWT_SECRET` matches in Supabase and the backend.
- PINs not recognised: the `staff-pin` function is not deployed or failing;
  087 has not run yet, so the old copy is still there to roll back to.

## Still open

The browser still reads and writes most tables (orders included) with the
public anon key, and Row Level Security allows that for every restaurant.
Fixing it means sending the session token to the database too and scoping
each table's policies to the token's `restaurant_id`. This is a separate,
larger change.

## What went wrong on 22 Dec 2026, and the checks that must pass first

This branch was rolled out once and rolled back the same day. Before
merging it into `main` again:

1. **Signing secret.** The project has no `SUPABASE_JWT_SECRET` (it uses
   the new API keys, and `SUPABASE_` names cannot be set). Use
   `STAFF_JWT_SECRET` (already set on Supabase). Render needs the same
   value *before* the backend deploys.
2. **Supabase gateway.** Functions are deployed with `--no-verify-jwt`.
   Keep it that way: the gateway only accepts the project's own keys in
   `Authorization`, so a staff token there is rejected with 401 before
   the function runs. The app sends the staff token as `x-staff-token`.
3. **PINs.** Copy `settings.staff_pins` into `staff_pins` (the INSERT at
   the top of 087) *before* the new app goes live, or the waiter terminal
   sees no PINs and lets anyone in.
4. **Old app versions keep running** on tablets for hours. Deploy the
   Edge Functions with `STAFF_AUTH_ALLOW_LEGACY=true` first, so both old
   and new app versions work, and leave it on until every device has
   the new version.
5. **Test on a Vercel preview first.** Open the branch's preview URL,
   log in as a waiter and a manager, take an order, split a bill, enter
   a PIN, open forecasting and EBM. Only then merge into `main`, outside
   service hours.
