# Life Tracker

Tracks server (RDP) renewals for every company, grouped the way you work, with a daily email when something is close to its end date.

Built with Next.js (App Router, plain JavaScript), Auth.js, Drizzle ORM on SQLite (Turso in production), Tailwind CSS and Nodemailer over Gmail SMTP.

## Features

* Dashboard with status counts, upcoming renewals, a 12 month renewal chart and breakdowns
* Companies page where every group is its own section listing its servers
* Renaming a company keeps every previous name with the date it changed, shown in the side panel
* Automatic status per service: Active, Renewed, Renewal, Suspended, Rebuy, Ended, Not started, Not set
* Renewal starts when the first reminder is due, so it follows the reminder days you set
* After an RDP renewal date passes it shows as Suspended for the grace period, 6 days by default, then Rebuy
* Actions on every row: mark it renewed today, mark it renewed in advance (it shows as Not started until the renewal date), or close it so it stops renewing and moves to the Archive page
* End dates fill in from the start date: a server renews 1 month later
* One click renew moves the start date forward and sets the next end date the same way
* Drag a company onto another group to move it, with undo
* Side panel with full details, edit, delete, quick renew and move to group
* Each group has a default payment type and method that fills in when you pick the group
* RDP renewal prices with a provider and currency, set in Settings and overridable per company
* USDT rates per currency, pulled from a public exchange rate service on demand and once a day with the cron
* Every group tab shows what that service costs, for example "£143.24 · 193.09 USDT per month"
* Dashboard splits what is already paid this month from what is still to pay, with a bar, donut and line chart
* Clicking a group in the sidebar opens it as a modal with renew and close actions and this month's totals
* Renewal preview with a tab per group, listing what falls due in 7 days, 2 weeks or 30 days
* The preview totals the raw price per currency and the USDT to send, with gas listed separately per network
* Gas fees per payment method in their own currency, since each network is paid in its own token
* Searchable dropdowns that let you add new groups, payment types and payment methods
* Daily digest by email at 12:00 Dubai time, plus 15:00 and 18:00 on a day something expires
* Each digest is grouped into Expiring today, Overdue and the next few days, with the window set in Settings
* Overdue rows say which day of the grace period they are on, or that they need rebuying
* In app notifications, optimistic updates, skeleton loaders and toasts
* Single admin login with rate limiting
* File transfer tool: share a private link, then chat live with whoever opens it and swap files of any type both ways
* Each chat shows the visitor's IP, location and device, with read receipts, typing and online status
* Files upload in 3 MB parts with progress, speed and time left, retrying any part that fails, up to 25 MB per file and no videos for now (`MAX_FILE_BYTES` and `ALLOW_VIDEOS` in `src/lib/transfer/constants.js`)
* Files and messages are encrypted in the database, and a chat with everything in it is deleted 24 hours after it starts
* New chats, messages and files raise a toast and desktop alert in the app, and an email when you are away

## Run locally

```bash
npm install
cp .env.example .env.local   # then fill in the values
npm run db:migrate           # creates local.db
npm run dev
```

Open http://localhost:3000 and sign in with `ADMIN_USERNAME` and `ADMIN_PASSWORD`.

## Gmail setup

1. Turn on 2 Step Verification for the Google account.
2. Create an App Password at https://myaccount.google.com/apppasswords.
3. Set `SMTP_USER` to the Gmail address and `SMTP_PASSWORD` to the App Password.
4. In the app, open Settings and press **Send test email**.

## Deploy to Vercel

Vercel functions cannot keep a SQLite file, so production uses [Turso](https://turso.tech), which is hosted SQLite. Do the steps in this order, because the database has to exist before the first build runs.

### 1. Prepare the secrets

```bash
openssl rand -base64 32   # AUTH_SECRET
openssl rand -hex 24      # CRON_SECRET
```

Create a Google App Password at https://myaccount.google.com/apppasswords for `SMTP_PASSWORD`. Your normal Gmail password will not work.

### 2. Create the database

Add the Turso integration from the Vercel marketplace, which provisions the database and sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` for you. Or create one with the Turso CLI and copy both values by hand.

### 3. Create the tables

`vercel-build` migrates on every deploy, but run it once yourself so you can see it succeed:

```bash
TURSO_DATABASE_URL=libsql://your-db.turso.io TURSO_AUTH_TOKEN=... npx drizzle-kit migrate
```

Pass them inline like this. Putting them in `.env.local` points local development at production data.

### 4. Set the environment variables

All of these go in the project settings, on the Production environment:

| Variable | Value |
| --- | --- |
| `ADMIN_USERNAME` | your login name |
| `ADMIN_PASSWORD` | your login password, no trailing spaces |
| `AUTH_SECRET` | from step 1, required or sign in fails |
| `APP_TIMEZONE` | `Asia/Dubai`, decides what counts as today |
| `TURSO_DATABASE_URL` | from step 2 |
| `TURSO_AUTH_TOKEN` | from step 2 |
| `SMTP_USER` | the Gmail address that sends |
| `SMTP_PASSWORD` | the App Password from step 1 |
| `NOTIFY_EMAIL` | where reminders arrive |
| `CRON_SECRET` | from step 1, Vercel sends it to the cron route |

### 5. Deploy

Import the repository and deploy. Vercel runs `vercel-build`, which applies migrations and then builds.

Environment variables never reach a deployment that already exists, so redeploy after adding or changing any of them.

### 6. Check it works

1. Sign in.
2. Add a company, reload the page, confirm it is still there. That proves Turso is connected.
3. Settings, then **Send test email**.
4. Confirm the cron route answers:
   ```bash
   curl -i -H "Authorization: Bearer YOUR_CRON_SECRET" https://your-app.vercel.app/api/cron/reminders
   ```
   A JSON body means the database and email path are live. A 500 means the tables are missing, a 401 means the secret does not match.
5. Project, then Cron Jobs, confirm the daily job is listed.

### 7. Schedule the reminders

Emails go out at **12:00** Dubai time every day, and also at **15:00** and **18:00** on a day something expires. All three call the same route, which works out which round it is from the clock and refuses to send the same round twice.

The free Vercel plan only allows one cron trigger per day, so `vercel.json` covers the 12:00 run and GitHub Actions covers all three. Both are free, and the duplicate 12:00 trigger is harmless because the route deduplicates.

Add two repository secrets under Settings, Secrets and variables, Actions:

| Secret | Value |
| --- | --- |
| `APP_URL` | `https://your-app.vercel.app`, no trailing slash |
| `CRON_SECRET` | the same value as the Vercel variable |

`.github/workflows/reminders.yml` then fires at 08:00, 11:00 and 14:00 UTC. Run it once by hand from the Actions tab to check it works.

Two things to know about GitHub schedules: they can run a few minutes late when GitHub is busy, and GitHub pauses scheduled workflows in a repository with no activity for 60 days. The Vercel cron is unaffected by both, so the daily 12:00 digest keeps arriving either way.

Vercel sends `CRON_SECRET` as a bearer token and the route rejects anything without it. The same run refreshes the USDT rates.

### When sign in fails

| What you see | Cause | Fix |
| --- | --- | --- |
| Vercel error page, no app styling | The action threw before rendering, almost always missing tables | Run step 3, then redeploy |
| Same page, tables exist | `AUTH_SECRET` is missing | Add it, then redeploy |
| Username or password is incorrect | `ADMIN_USERNAME` or `ADMIN_PASSWORD` unset, or a trailing space in the pasted password | Retype both, then redeploy |
| Too many attempts | Five failures from your IP | Wait 15 minutes |

Project, then Logs, then attempt the sign in again. The entry that appears names the real error.

## Lock the site to your devices

Set `DEVICE_KEY` on Vercel (`openssl rand -hex 24`) and redeploy. From then on any page other than the home page and `/login` answers 404 to a browser that has not been unlocked and is not signed in. Once you sign in at `/login`, the whole site works from that device. File transfer guest links and the cron keep working.

To unlock a device, open `https://your-app.vercel.app/unlock/<DEVICE_KEY>` in it once. It stays unlocked for 400 days, or until its cookies are cleared, then open the same link again. To lock every device out, change `DEVICE_KEY` and redeploy, then unlock the ones you still use.

## File transfer storage

Vercel's free plan pauses the whole site once 10 GB pass through its functions in 30 days. So file transfer keeps its files in a storage bucket, which browsers use directly. Without a bucket, files go through Vercel and stop at 7 GB in 31 days (`TRANSFER_RELAY_GB`), so the rest of the site stays up.

1. Create a **private** bucket on Cloudflare R2 or Backblaze B2, and a key that can read and write only that bucket.
2. Put these in `.env.local`, and in the Vercel project settings:

   | Variable | Value |
   | --- | --- |
   | `STORAGE_ENDPOINT` | R2: `https://<account id>.r2.cloudflarestorage.com`. B2: the bucket's endpoint, such as `https://s3.us-west-004.backblazeb2.com` |
   | `STORAGE_BUCKET` | the bucket's name |
   | `STORAGE_KEY_ID` | R2: Access Key ID. B2: keyID |
   | `STORAGE_SECRET_KEY` | R2: Secret Access Key. B2: applicationKey |

3. Allow your site to use the bucket. On R2: bucket, Settings, CORS policy:

   ```json
   [{ "AllowedOrigins": ["https://your-app.vercel.app"], "AllowedMethods": ["GET", "PUT"], "AllowedHeaders": ["*"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600 }]
   ```

4. Run `npm run storage:check -- https://your-app.vercel.app`. It tests the key and the rule, and adds the rule itself if the key is allowed to.
5. Redeploy.

New files stop at 9 GB stored (`STORAGE_LIMIT_GB`), because storage past 10 GB is billed. Files already in the database stay there and still download through Vercel. Files in the bucket are encrypted by the storage provider, not by `TRANSFER_SECRET`; messages and file names still are encrypted by the app.

## File transfer only login

Set `FILES_USERNAME` and `FILES_PASSWORD` on Vercel and redeploy. They sign in at `/files`, which works from any device even with the device lock on, and only accepts this account. It opens File transfer and nothing else: no sidebar, no companies, no settings, and every other page or action is refused.

## Connect an AI assistant

The file transfer tool has an MCP server, so an assistant such as Grok can use it the same way it uses Figma.

1. Set `AGENT_API_KEY` on Vercel (`openssl rand -hex 32`) and redeploy.
2. Add a remote MCP server to the assistant with this URL, no headers needed:
   `https://your-app.vercel.app/api/mcp/<AGENT_API_KEY>`
   (Or `https://your-app.vercel.app/api/mcp` with the header `Authorization: Bearer <AGENT_API_KEY>`.)

A second server cleans metadata, with the same key: `https://your-app.vercel.app/api/cleaner/<AGENT_API_KEY>`. Its `clean_metadata` tool takes a transfer `file_id`, an https link or base64, strips GPS, camera, author and date details, saves the clean copy to the Grok chat (or a visitor's chat with `chat_id`) and returns it inline up to 3 MB. The file transfer login can also open the Metadata cleaner page.

When the assistant calls `upload_file` or `send_message` without a `chat_id`, it lands in a chat called Grok in your inbox with the usual alerts.

Tools: `get_transfer_link`, `list_chats`, `read_chat`, `send_message`, `upload_file` (from an https link up to 25 MB for now, no videos, or base64 up to 3 MB), `list_files`, `read_file`, `close_chat`, `delete_chat`. The assistant acts as the admin, but only inside file transfer. It cannot open the rest of the site, and the device lock does not apply to it because the token guards it instead. Change the key to cut it off.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the dev server |
| `npm run build` | Production build |
| `npm run lint` | Lint the project |
| `npm run db:generate` | Create a migration after editing `src/db/schema.js` |
| `npm run db:migrate` | Apply migrations |
| `npm run db:studio` | Browse the database |
