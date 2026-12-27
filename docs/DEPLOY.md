# Deploying AD Network Social Studio

One Linux server with Docker runs the whole platform: Postgres, the app, a separate job worker and Caddy for HTTPS.
Tested with Docker 29 and Compose v2 on Ubuntu 24.04.

## Free option: Oracle Cloud Always Free + a free sslip.io address

No domain to buy and no monthly bill. Everything is installed by `scripts/install.sh`.

1. **Server.** Create an Oracle Cloud account and an *Always Free* VM:
   - Shape **VM.Standard.A1.Flex (Ampere ARM)**, up to 4 OCPUs and 24 GB RAM. Ubuntu 24.04 image, boot volume 100 GB or more.
   - Oracle asks for a card to verify you but does not charge for Always Free resources. ARM capacity is sometimes "out of capacity" in busy regions; retry later or pick another availability domain.
   - Check Oracle's current free-tier terms yourself; they can change.
2. **Firewall.** In the VM's subnet *Security List*, add ingress rules for TCP **80** and **443** from `0.0.0.0/0`. The install script opens them in the VM's own firewall too.
3. **Install.** SSH in and run:
   ```bash
   git clone https://github.com/adnetworkdelivery-creator/adagency-os.git && cd adagency-os
   sudo bash scripts/install.sh
   ```
   The script does the following:
   - installs Docker;
   - writes `.env` with random passwords and a token key;
   - uses `<your-ip-with-dashes>.sslip.io` as the address (sslip.io maps that name to your IP, free and without sign-up);
   - starts the stack and gets a Let's Encrypt certificate;
   - schedules nightly backups;
   - prints the live https address.
4. Open the address and create the first account. Optional features (AI, Meta) are switched on by adding their keys to `.env`, then `sudo docker compose up -d`.

**Notes**
- The address changes if the server's public IP changes. Reserve the IP in Oracle (a free reserved public IP) to keep it.
- To use your own name later, point its DNS at the server, change `DOMAIN` and `PUBLIC_URL` in `.env`, and run `sudo docker compose up -d`.
- sslip.io shares Let's Encrypt's weekly certificate limit with all its users. If a certificate is refused, wait and re-run the script, or use a free DuckDNS name: `sudo bash scripts/install.sh yourname.duckdns.org`.
- Meta App Review needs a privacy policy URL and works best with a stable domain; a cheap own domain (about US$10 a year) is worth it before applying.
- Free servers are fine for trying the platform and for small agencies. Video renders on 4 ARM cores take longer than on a paid x64 server.

## Free option on your own Windows PC: Docker Desktop + Tailscale Funnel

No server and no card. The site is online only while the PC is on and awake, and speed depends on your home upload bandwidth.

1. Get the code: on GitHub, open the repository, then **Code > Download ZIP** and unzip it (or `git clone` it).
2. In that folder, open PowerShell and run:
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
   ```
   The first run installs Docker Desktop and Tailscale with `winget`, then stops: start Docker Desktop (restart Windows if it asks) and run the script again. It then signs you in to Tailscale (free personal plan), creates `.env` with random passwords, starts the stack without Caddy (`deploy/docker-compose.home.yml`), turns on Funnel, and prints your address, e.g. `https://desktop-name.your-tailnet.ts.net`. The first time, Tailscale may print a link to approve Funnel for your account.
3. Set Windows to never sleep while you want the site online.

Limits: Tailscale decides whether it passes the visitor's address on; if it does not, the login throttle counts all visitors together. The bash backup script is not scheduled on Windows; run `docker compose exec -T db pg_dump -U postgres -Fc adagency > backup.dump` yourself, and back up `.env`.

## 1. Server

- **Size:** 4 vCPU, 8 GB RAM and 100 GB disk handle a small agency. Video renders and voice jobs are CPU-bound; add cores before anything else. Storage grows with uploaded clips and renders.
- **Cost:** a VPS this size is roughly US$25–60 a month (Hetzner, DigitalOcean, Vultr and similar). Everything else in the stack is free and open source.
- **DNS:** point an A record for your domain (for example `ads.example.com`) at the server, and open ports 80 and 443. Caddy gets and renews the TLS certificate automatically (Let's Encrypt, free).

## 2. Install

```bash
git clone https://github.com/<you>/adagency-os.git /opt/adagency-os && cd /opt/adagency-os
cp deploy/env.example .env           # fill in DOMAIN, PUBLIC_URL and both database passwords
docker compose up -d --build         # first build takes a few minutes
docker compose run --rm app npm run models          # optional: background removal model (~180 MB)
docker compose run --rm app npm run models:audio    # optional: local voices and subtitles (~340 MB)
docker compose restart app worker
```

Open `https://<your domain>` and create the first account straight away; it owns the first workspace. After that, new people need an invitation: **Settings > Members** gives a link that works once, for 7 days, and emails it when email is set up.

Settings are documented in `.env.example`. These matter in production:

| Setting | Why |
|---|---|
| `PUBLIC_URL` | Must be `https://`. The server refuses to start otherwise. |
| `TOKEN_ENCRYPTION_KEY` | Encrypts stored Meta tokens. Back it up outside the server; losing or changing it disconnects every Meta account. |
| `ANTHROPIC_API_KEY` | Optional. Enables the AI features, paid per use (see README for costs). |
| `META_APP_ID`, `META_APP_SECRET` | Optional. Meta integration; see `docs/META_SETUP.md`. |
| `WORKER_CONCURRENCY`, `FFMPEG_THREADS` | Parallel jobs and threads per job in the worker. Keep their product at or below the core count. |
| `OPEN_REGISTRATION` | Leave unset. `on` lets anyone who has the address create an account and a workspace. |
| `PG_POOL_MAX` | Database connections per process (default 10). |

## 3. Security built in

- The database role the app uses (`adagency`) is created by `deploy/initdb.sh` without superuser or BYPASSRLS. Row-level security therefore always applies, and the server refuses to start in production with a role that would skip it.
- Only Caddy is exposed. The app is reachable only through Caddy, which sets the forwarded client address the rate limits rely on. Never publish port 3000 directly.
- Containers run as a non-root user. Secrets live only in `.env` on the server, never in the image or the browser bundle (`test/security.test.ts` checks the built bundle).
- Session cookies are `HttpOnly`, `Secure` and `SameSite=Lax`, and HSTS is sent.

### Forgotten passwords

"Forgot password?" on the sign-in page emails a one-time link that works for 1 hour. It is free with a Gmail account:

1. Turn on 2-Step Verification for the Google account, then create an app password at <https://myaccount.google.com/apppasswords>. Work, school and Advanced Protection accounts may not offer this.
2. Add to `.env`, with `PUBLIC_URL` also set:
   ```
   SMTP_USER=you@gmail.com
   SMTP_PASS=the16letterpassword
   ```
3. Run `docker compose up -d`, then try "Forgot password?" with your own address.

For another email provider also set `SMTP_HOST`, `SMTP_PORT` and, if needed, `MAIL_FROM` (see `.env.example`). Changing the Google account's password cancels its app passwords.

**Without email**, whoever runs the server can make the same kind of link. Send it to the person privately:

```bash
docker compose exec app npm run reset-link -- person@example.com
```

## 4. Backups

`scripts/backup.sh` writes a database dump and an archive of uploaded and rendered files to `backups/`, keeping 14 days.

```bash
crontab -e   # add:
15 2 * * * cd /opt/adagency-os && scripts/backup.sh >> backups/backup.log 2>&1
```

Copy `backups/` to another machine or to object storage as well. Also keep `.env`, above all `TOKEN_ENCRYPTION_KEY`, somewhere safe.

**Restore:**

```bash
docker compose stop app worker
docker compose exec -T db pg_restore -U postgres -d adagency --clean --if-exists --no-owner --role=adagency < backups/db-<time>.dump
docker compose run --rm --no-deps -T --user root -v "$PWD/backups:/backup" --entrypoint tar app xzf /backup/uploads-<time>.tar.gz -C /data
docker compose start app worker
```

Both steps were tested on a running stack: tables, data, ownership, row-level security policies and files all came back.

## 5. Monitoring and updates

- **Health:** `GET /api/health` checks the database. Docker restarts the app when its health check fails. Point a free uptime monitor (for example UptimeRobot) at `https://<domain>/api/health`.
- **Logs:** `docker compose logs -f app worker`. The app logs JSON lines; failed jobs and Meta errors appear there and in the Activity Log.
- **Update:** `git pull && docker compose up -d --build`. Database migrations run automatically at start-up, inside a transaction each.
- **Scaling:** move video work off the web server by running more workers (`docker compose up -d --scale worker=2`); jobs are claimed safely by one worker each. For more, put Postgres and the uploads on managed services and run several app containers behind the proxy.

## 6. Performance (measured)

`scripts/loadtest.ts` seeds a throwaway workspace and loads the busiest read endpoints. Results on the 4-core development container, 20 concurrent clients:

| Endpoint | Requests/s | p95 |
|---|---|---|
| `/api/health` | 5 471 | 8 ms |
| `/api/me`, business, design lists | 2 100–2 300 | 15 ms |
| Analytics report, 30 days, 100 ads (≈17 600 stored rows) | 152 | 168 ms |
| Analytics report, 90 days | 84 | 312 ms |

Run it against a local or staging server only: `node --env-file=.env scripts/loadtest.ts http://127.0.0.1:3000 20 10`.
