# Deploy for free — Vercel + Neon (branch `lite`)

The `lite` branch runs the whole product as **one Next.js app plus one Postgres
database**. There are no Docker containers or servers to look after, and no card is needed:

| Piece | Service | Free tier |
|---|---|---|
| App, API, daily cron job | [Vercel](https://vercel.com) Hobby | Enough for a small team (Hobby is for non-commercial use) |
| Database | [Neon](https://neon.tech) Postgres | 0.5 GB storage, scales to zero when idle |
| Document scanning + "Ask" assistant | [Groq](https://console.groq.com) API | Free API key, rate-limited |
| Email (optional) | Any SMTP, e.g. Gmail app password or Brevo | Gmail ~500/day, Brevo 300/day |

What the lite build changes compared with the full Docker stack on `main`:

- **Login:** username + password stored in Postgres (bcrypt, locks for 15 min after 5 failed attempts). No Keycloak.
- **Data access:** plain SQL, and every query is filtered by the signed-in user's company. No Hasura.
- **Duplicate and late-payment models:** the same trained XGBoost models, exported to JSON and run in TypeScript. Predictions match the Python service to about 1e-7.
- **Document upload:**
  - PDFs with a text layer are read in-process.
  - Scanned PDFs and photos go to a Groq vision model, which needs `LLM_API_KEY`.
  - Bulk upload processes files one after another in a single request.
- **Daily jobs:** the overdue sweep and customer reminders run once a day from Vercel Cron (`vercel.json`).
- **ML Ops panels:** drift checks and retraining are gone. The models are fixed and pre-trained.

---

## 1. Create the database (Neon), about 3 minutes

1. Sign up at <https://neon.tech> with GitHub or Google. Create a project in a region near your users (for India, AWS Asia Pacific / Singapore).
2. On the project dashboard click **Connect**, turn on **Connection pooling**, and copy the connection string. It looks like
   `postgresql://neondb_owner:...@ep-xxx-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`

## 2. Load the schema, once, from your computer

Run this in a terminal (Node 20+), in the repo:

```bash
git checkout lite
cd apps/web
npm install
cp .env.example .env.local        # then edit .env.local:
#   DATABASE_URL=<the Neon string from step 1>
#   SUPER_ADMIN_USERNAME / SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD   (optional: the platform-owner login)
npm run db:setup
```

You should see `✓ Applied db/schema.sql`. Running it again is safe: it skips anything that already exists.

## 3. Get a Groq key, 1 minute

Go to <https://console.groq.com/keys>, then **Create API key**, and copy it (it starts with `gsk_`).

## 4. Deploy the app (Vercel), about 5 minutes

1. Push the branch: `git push -u origin lite`.
2. Go to <https://vercel.com/new>, import the GitHub repo, and set:
   - **Root Directory:** `apps/web`. Click *Edit* and pick the folder. This setting is required.
   - **Framework preset:** Next.js (detected automatically).
   - **Production branch:** after the first deploy, set it to `lite` under *Settings → Git*. Alternatively, choose the `lite` branch when importing.
3. Under **Environment Variables** add:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | Neon pooled connection string |
   | `SESSION_SECRET` | random, 32+ chars: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
   | `CRON_SECRET` | another random string |
   | `APP_URL` | `https://<your-project>.vercel.app` (fill in after the first deploy, then redeploy) |
   | `LLM_API_KEY` | your Groq key |
   | `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM` | optional. Without them, emails are written to the logs instead of being sent |
   | `PLATFORM_EMAIL_TO` | optional. Where "Book a demo" requests are emailed |

4. Click **Deploy**. When it finishes, open the URL, click **Get access**, and register your company. You become its admin.

### Email with Gmail (optional)
Turn on 2-step verification on the Google account, then create an **App password** at <https://myaccount.google.com/apppasswords>. Use these values:
`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER=<you>@gmail.com`, `SMTP_PASSWORD=<16-char app password>`, `EMAIL_FROM=<you>@gmail.com`.

### Razorpay (optional)
Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`, and point a Razorpay webhook (event `payment_link.paid`) at `https://<your-app>/api/payments/webhook`.

---

## Using it

- **Roles:**
  - **Admin:** dashboard, approvals, payments, users, settings. Admins can't add invoices.
  - **Finance:** add or import invoices, record payments.
  - **Approver:** approve or reject.
- **Seats per company:** 1 admin, 2 finance, 2 approvers. The admin adds people under **Settings → Users** or sends invites. Invite links are emailed, and also shown on screen if email isn't set up.
- **Platform owner:** log in with the `SUPER_ADMIN_*` account to reach `/platform` (companies, suspend or restore, demo requests).

## Running it locally

```bash
cd apps/web
# .env.local with DATABASE_URL (Neon, or a local Postgres) + SESSION_SECRET
npm run db:setup
npm run dev          # http://localhost:3000
```

## Limits to know about

- **Neon free tier:** 0.5 GB storage. Uploaded company logos and signatures are stored in the database as data URLs (2 MB max each).
- **Vercel Hobby:**
  - Each request may run for up to 60 s. Bulk upload therefore handles a handful of documents per batch.
  - The cron job runs once a day, at 03:30 UTC (09:00 IST).
- **Groq free tier:** rate-limited per minute. If you go over it, scanned-document extraction and Ask return a friendly "try again" error. Text PDFs still work, because they use the built-in parser.
