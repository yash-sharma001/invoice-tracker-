# Deploying for free (Oracle Cloud Always Free)

The whole stack (web, Hasura, Postgres, Keycloak, RabbitMQ, 6 Python services)
runs on one free Oracle Cloud VM with Docker Compose. Caddy in front gives you
HTTPS automatically. Total cost: ₹0.

```
Internet ──443──> Caddy ──> /        web (Next.js)
                        └─> /auth/*  Keycloak (login pages only; admin console blocked)
          everything else (Hasura, Postgres, services, RabbitMQ) is internal-only
```

Files involved: `infra/docker-compose.prod.yml` (production overlay),
`infra/prod/` (Caddyfile, env generator, DB setup, server setup),
`infra/keycloak/realm-prod.json` (realm without demo users).

---

## 1. Create the free server

1. Sign up at <https://www.oracle.com/cloud/free/> (needs a card for identity
   verification; Always Free resources are never charged). Pick a home region
   close to your users — e.g. **Mumbai** or **Hyderabad**. It can't be changed later.
2. Console → **Compute → Instances → Create instance**
   - Image: **Canonical Ubuntu 24.04**
   - Shape: **Ampere → VM.Standard.A1.Flex**, **4 OCPUs, 24 GB memory** (the Always Free maximum)
   - Networking: keep "Assign a public IPv4 address" on
   - SSH keys: download the generated private key (or upload your own public key)
   - Boot volume: 100 GB is plenty (free up to 200 GB total)
   - If you get **"Out of capacity"**, try another availability domain, or retry later —
     A1 capacity frees up throughout the day.
3. Note the instance's **public IP**.

## 2. Open ports 80 and 443 in Oracle's network

Instance page → **Subnet** link → **Security Lists → Default Security List → Add Ingress Rules**:

| Source CIDR | Protocol | Destination port |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

(The host firewall is opened by the setup script in step 4.)

## 3. Get a free domain name

Let's Encrypt needs a hostname, not a bare IP. Free option — **DuckDNS**:

1. Go to <https://www.duckdns.org>, sign in, create a subdomain, e.g. `myinvoices`.
2. Set its IP to your server's public IP → you now have `myinvoices.duckdns.org`.

(If you own a domain, just add an `A` record pointing to the server IP instead.)

Check it resolves before continuing: `nslookup myinvoices.duckdns.org`.

## 4. Set up the server

From your computer (Windows PowerShell works):

```bash
ssh -i path/to/ssh-key.key ubuntu@<PUBLIC_IP>
```

On the server:

```bash
git clone https://github.com/yash-sharma001/invoice-tracker-.git
cd invoice-tracker-
bash infra/prod/server-setup.sh
exit            # log out and back in so the docker group applies
```

## 5. Configure

```bash
ssh -i path/to/ssh-key.key ubuntu@<PUBLIC_IP>
cd invoice-tracker-
sh infra/prod/init-env.sh https://myinvoices.duckdns.org
```

This writes `infra/.env` with freshly generated secrets (DB, Hasura, JWT,
Keycloak, RabbitMQ, NextAuth). **Back this file up somewhere safe** — losing it
means losing access to your data.

Optional extras — edit with `nano infra/.env`:

- `LLM_API_KEY` — free Groq key from <https://console.groq.com> for better Ask answers and OCR extraction.
- `SMTP_*` — to actually send invoice/invite emails. Gmail: `SMTP_HOST=smtp.gmail.com`,
  `SMTP_USER=you@gmail.com`, `SMTP_PASSWORD=<16-char App Password>` (Google Account → Security → App passwords).
- `SUPER_ADMIN_USERNAME / _EMAIL / _PASSWORD` — creates the platform owner account on first start.
- `RAZORPAY_*` — payment links.

## 6. Launch

```bash
sh infra/prod/compose.sh up -d --build
```

The first build takes **~15–25 minutes** (it trains the ML models and downloads
the OCR and embedding models). Then check:

```bash
sh infra/prod/compose.sh ps        # everything "healthy"; db-setup and seed "Exited (0)"
```

Open **https://myinvoices.duckdns.org** → **Get access** to create your company
and admin account → log in.

---

## Day-to-day

| Task | Command (on the server, in `invoice-tracker-/`) |
|---|---|
| Deploy new code | `git pull && sh infra/prod/compose.sh up -d --build` |
| Status | `sh infra/prod/compose.sh ps` |
| Logs | `sh infra/prod/compose.sh logs -f web` (or `keycloak`, `ml-service`, `caddy`, …) |
| Restart one service | `sh infra/prod/compose.sh restart web` |
| Stop everything | `sh infra/prod/compose.sh down` (data is kept in volumes) |
| Database backup | `sh infra/prod/compose.sh exec -T postgres pg_dumpall -U postgres \| gzip > backup-$(date +%F).sql.gz` |

Copy backups off the server (e.g. `scp` to your PC) — a backup on the same disk
doesn't protect against losing the VM.

## Troubleshooting

- **Browser shows a certificate error / Caddy logs "challenge failed"** — the
  domain doesn't point at the server yet, or port 80/443 isn't open (step 2 and
  `server-setup.sh`). Fix it, then `sh infra/prod/compose.sh restart caddy`.
- **Login redirects to the wrong address** — `PUBLIC_URL` in `infra/.env` must be
  exactly the address you open in the browser. Keycloak only imports its realm on
  the very first start; if you change the domain later, run
  `sh infra/prod/compose.sh down`, `docker volume rm invoice-tracker_pgdata` (**deletes
  all data**) and start again — or update the `web-bff` client's redirect URIs
  in the Keycloak admin console (see below).
- **Keycloak admin** — the admin console is deliberately not reachable from the
  internet (users are managed in the app's own Users page). If you ever need
  Keycloak's admin CLI, run it inside the container:
  ```bash
  sh infra/prod/compose.sh exec keycloak /opt/keycloak/bin/kcadm.sh config credentials \
    --server http://localhost:8080/auth --realm master --user admin --password <KEYCLOAK_ADMIN_PASSWORD>
  sh infra/prod/compose.sh exec keycloak /opt/keycloak/bin/kcadm.sh get users -r invoice-tracker
  ```
  (`KEYCLOAK_ADMIN_PASSWORD` is in `infra/.env`.)
- **A service keeps restarting** — `sh infra/prod/compose.sh logs <service>`. A
  "must be set to a real secret in production" error means `infra/.env` still has a
  dev value; re-run `init-env.sh ... --force` only on a fresh install.

## What the production overlay changes (vs. local `docker compose up`)

- Only Caddy publishes ports; Postgres, Hasura, RabbitMQ and all services are internal.
- `ENV=production` + `REQUIRE_AUTH=1`: services refuse dev secrets; anonymous API calls are rejected.
- Keycloak runs `start` (production mode) with its data in Postgres — dev mode kept
  it inside the container, so users were lost whenever it was recreated.
- Realm `realm-prod.json`: no demo users (kavya/priya/… with known passwords), client
  secrets and redirect URIs come from `infra/.env`.
- Postgres service roles get a generated password instead of `postgrespassword`.
- Hasura console and dev mode off; RabbitMQ gets real credentials and a data volume.
- ML models live in a named volume seeded from the image (the dev bind mount of
  `services/ml-service/models` is empty on a fresh clone and would hide them).
- Docker log rotation (10 MB × 3 per container) so logs can't fill the disk.
