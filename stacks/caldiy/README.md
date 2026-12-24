# Cal.diy

[Cal.diy](https://cal.diy) is the open-source community edition of Cal.com — a scheduling platform (Calendly alternative).

## Subdomain

`CALDIY_DOMAIN`, default `schedule.${DOMAIN}`

## Setup

1. Deploy the stack
2. Open `https://schedule.${DOMAIN}`
3. Complete the setup wizard to create the first admin user
4. Configure event types, availability, and integrations via the UI

## Postgres 19

The database runs Postgres 19, in `${VOLUMES_PATH}/caldiy/postgres/19/docker`. An install made
before rostok 1.22 keeps Postgres 16 data in `${VOLUMES_PATH}/caldiy/db`, and one from 1.22 to 1.35
keeps Postgres 18 data in `${VOLUMES_PATH}/caldiy/postgres/18/docker`: deploy stops until you move
it with the upgrade script, see [Upgrading Postgres to 19](../../docs/usage/postgres-upgrade.md).

## Environment Variables

| Variable                 | Description                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `CALDIY_DB_PASSWORD`     | PostgreSQL password. **URL-safe only** (A-Z a-z 0-9) — embedded in `DATABASE_URL`. `tr -dc 'A-Za-z0-9' </dev/urandom \| head -c 40` |
| `CALDIY_NEXTAUTH_SECRET` | NextAuth session secret. `openssl rand -hex 32`                                                                                     |
| `CALDIY_ENCRYPTION_KEY`  | Cal.com credential encryption key. `openssl rand -hex 32`                                                                           |
| `CALDIY_CRON_API_KEY`    | Shared secret for cron endpoints (`scheduleEmailReminders`, etc.). `openssl rand -hex 24`                                           |
| `CALDIY_VERSION`         | Image tag (default: `latest`)                                                                                                       |
| `CALDIY_DB_IMAGE_TAG`    | Image tag of `postgres` in `caldiy-db` (default: `19-alpine`)                                                                       |
| `CALDIY_REDIS_IMAGE_TAG` | Image tag of `redis` in `caldiy-redis` (default: `7-alpine`)                                                                        |
| `CALDIY_CRON_IMAGE_TAG`  | Image tag of `alpine/curl` in `caldiy-cron` (default: `latest`)                                                                     |

`rostok stack add caldiy` generates the four secrets. The rest:

| Variable               | Default              | Description                                                      |
| ---------------------- | -------------------- | ---------------------------------------------------------------- |
| `CALDIY_DOMAIN`        | `schedule.${DOMAIN}` | Public host; also the app's own URL.                             |
| `CALDIY_SMTP_HOST`     | `mail.${DOMAIN}`     | SMTP server for outgoing mail.                                   |
| `CALDIY_SMTP_PORT`     | `587`                | Submission port (STARTTLS).                                      |
| `CALDIY_SMTP_FROM`     | `noreply@${DOMAIN}`  | From address.                                                    |
| `CALDIY_SMTP_USERNAME` | `noreply@${DOMAIN}`  | SMTP login.                                                      |
| `CALDIY_SMTP_PASSWORD` | none                 | SMTP password. Set it to turn mail on; create the mailbox first. |

**The four secrets are required.** Container exits with `Please set NEXTAUTH_SECRET` if any is empty.

## Notes

- First run triggers database migrations automatically
- Configure via UI after initial setup
- SMTP uses the `stalwart` stack on the home server (replaces the old `mailserver` stack on the cloud server)
- DNS for `mail.${DOMAIN}` → cloud server public IP (Cloudflare A record)
- STARTTLS cert: Let's Encrypt via Traefik's `myresolver` (CN=mail.${DOMAIN})

## Email Troubleshooting

If confirmation/notification emails aren't being delivered, verify in this order:

### 1. SMTP credentials (most common cause)

```bash
# Test SMTP auth from inside caldiy container
ssh home "docker exec hl-caldiy node -e 'require(\"nodemailer\").createTransport({host:\"mail.example.com\",port:587,secure:false,auth:{user:\"noreply@example.com\",pass:process.env.EMAIL_SERVER_PASSWORD},tls:{rejectUnauthorized:false}}).sendMail({from:\"noreply@example.com\",to:\"user@example.com\",subject:\"test\",text:\"hello\"}).then(r=>console.log(\"OK\",r.messageId)).catch(e=>console.error(\"FAIL\",e.message))'"
# FAIL → goto step 2; OK → skip to step 6
```

### 2. Create noreply account on Stalwart

The `noreply@example.com` account must exist on the Stalwart mailserver. If missing, create it via the admin UI:

1. Go to `https://mail.example.com/admin` → Directory → Add user
2. Set name: `noreply`, email: `noreply@example.com`
3. Set password matching `CALDIY_SMTP_PASSWORD` in `servers/home/.env`
4. Verify with the SMTP test in step 1

### 3. Network & DNS

```bash
dig mail.example.com +short     # → cloud public IP (203.0.113.10)
nc -vz mail.example.com 587     # → open
```

### 4. STARTTLS cert

```bash
echo | openssl s_client -connect mail.example.com:587 -starttls smtp -servername mail.example.com 2>/dev/null | grep "subject="
# Expected: subject=CN=mail.example.com
```

### 5. Caldiy container logs

```bash
ssh home "docker logs hl-caldiy --tail 200 | grep -iE 'smtp|email|nodemailer|task'"
# Look for: "Invalid login" (SMTP auth), "Creating task" (emails queued)
```

### 6. Verify Cal.com workflows enabled

In the caldiy admin UI:

1. Go to **Event Types** → select event → **Workflows** tab
2. Ensure "Booking confirmation email" trigger is enabled
3. Ensure "Host notification" + "Attendee notification" are on

### 7. Check cron container is running

```bash
docker logs hl-caldiy-cron --tail 20
# Should show periodic POST to scheduleEmailReminders
```

### 8. Check pending tasks in DB

```bash
ssh home "docker exec hl-caldiy-db psql -U caldiy -d caldiy -c 'SELECT type, scheduled_at, attempts FROM \"Task\" WHERE succeeded_at IS NULL ORDER BY scheduled_at LIMIT 10'"
# Shows queued tasks waiting for cron processing
```

### 9. Create workflow via after.deploy.ts (automatic)

`stacks/caldiy/after.deploy.ts` runs during `rostok deploy <server>`. It checks if a
`NEW_EVENT` workflow exists and creates one if missing — no manual SQL needed.

## Common Failures

| Symptom                        | Cause                                | Fix                                                    |
| ------------------------------ | ------------------------------------ | ------------------------------------------------------ |
| `ECONNREFUSED`                 | Wrong host (still `localhost`)       | Set `EMAIL_SERVER_HOST=mail.${DOMAIN}`                 |
| `ETIMEDOUT`                    | Firewall blocks home → cloud 587     | Open port 587 on cloud security group                  |
| `Invalid login: 535`           | noreply account missing/wrong pw     | Create/reset in Stalwart admin UI (step 2)             |
| `self signed certificate`      | STARTTLS chain issue                 | `NODE_TLS_REJECT_UNAUTHORIZED=0` already set           |
| `Greeting never received`      | DNS not resolving mail.${DOMAIN}     | Add Cloudflare A record → cloud public IP              |
| Emails stuck (never sent)      | Task queue processor not running     | Ensure `hl-caldiy-cron` container is up (added in fix) |
| `Invalid credentials` (CalDAV) | Stalwart creds mismatch in caldiy UI | Reconnect CalDAV integration in caldiy settings        |
