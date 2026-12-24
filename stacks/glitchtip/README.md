# GlitchTip

Error tracking that speaks Sentry's protocol. Every app on your servers that uses a Sentry SDK, or
posts Sentry envelopes itself, can report its errors to this one instance instead of bundling its
own. GlitchTip groups the errors into issues, keeps their stack traces and sends alerts by mail or
webhook.

The stack runs three containers: GlitchTip itself (`hl-glitchtip`: the web app, the ingest API and
the task worker in one process), its own PostgreSQL 19 (`hl-glitchtip-db`) and Valkey
(`hl-glitchtip-valkey`, the task queue and cache). Plan for about 1 GB of RAM.

## Access

Web UI: `https://<GLITCHTIP_DOMAIN>`. Sign-in is GlitchTip's own, not Authelia: apps post events to
the same host from any origin, with only the key in their DSN.

## Configuration

| Variable                     | Default               | Meaning                                                   |
| ---------------------------- | --------------------- | --------------------------------------------------------- |
| `GLITCHTIP_IMAGE_TAG`        | `7.0.0`               | Image tag of `glitchtip/glitchtip`                        |
| `GLITCHTIP_DB_IMAGE_TAG`     | `19-alpine`           | Image tag of `postgres` (service `glitchtip-db`)          |
| `GLITCHTIP_VALKEY_IMAGE_TAG` | `9.2.1-alpine`        | Image tag of `valkey/valkey` (service `glitchtip-valkey`) |
| `GLITCHTIP_DOMAIN`           | `errors.${DOMAIN}`    | Public host; DSNs and links in mail use it                |
| `GLITCHTIP_DB_PASSWORD`      | generated             | PostgreSQL password                                       |
| `GLITCHTIP_SECRET_KEY`       | generated             | Django secret key (sessions, tokens)                      |
| `GLITCHTIP_RETENTION_DAYS`   | `90`                  | Days to keep events                                       |
| `GLITCHTIP_EMAIL_URL`        | `consolemail://`      | How mail is sent; the default writes it to the log        |
| `GLITCHTIP_FROM_EMAIL`       | `glitchtip@${DOMAIN}` | Sender address of mail                                    |

To send real mail, set `GLITCHTIP_EMAIL_URL` to an SMTP URL such as
`smtp+tls://user:password@smtp.example.com:587`. Characters such as `@` or `/` in the password must
be percent-encoded.

## First account

Sign-up from the login page is off (`ENABLE_USER_REGISTRATION=false`), but GlitchTip still lets the
very first person sign up while no account exists. Close that gap right after the first deploy by
creating your account on the server:

```sh
docker exec -it hl-glitchtip ./manage.py createsuperuser
```

Then sign in at `https://<GLITCHTIP_DOMAIN>` and open `/admin/` → Users. If it lists an account
besides yours, someone signed up between the deploy and `createsuperuser`: delete that account
before you go on.

Add more people from the Django admin at `/admin/`,
then invite them to your organization. Only a superuser can create a second organization.

## Getting a DSN for an app

1. Sign in, create an organization (once) and a project for the app, and pick its platform.
2. Open the project's settings, "Client Keys (DSN)", and copy the DSN. It looks like
   `https://<key>@<GLITCHTIP_DOMAIN>/<project id>`.
3. Give it to the app's Sentry SDK, for example `Sentry.init({ dsn: "<the DSN>" })`, usually
   through an env variable such as `SENTRY_DSN`.

To check the DSN without an app, post one event with `curl`; it shows in the project's issues
within seconds:

```sh
curl -X POST "https://<GLITCHTIP_DOMAIN>/api/<project id>/store/" \
  -H "Content-Type: application/json" \
  -H "X-Sentry-Auth: Sentry sentry_version=7, sentry_key=<key>" \
  -d '{"message": "test event from curl", "level": "error"}'
```

## Uploading source maps

GlitchTip takes source maps and debug files from `sentry-cli`, so minified stack traces show the
original code. Create an auth token in GlitchTip (your profile, "Auth Tokens", with the
`project:releases` scope), then, in the app's build:

```sh
export SENTRY_URL=https://<GLITCHTIP_DOMAIN>
export SENTRY_AUTH_TOKEN=<token>
export SENTRY_ORG=<organization slug>
export SENTRY_PROJECT=<project slug>
sentry-cli sourcemaps inject ./dist
sentry-cli sourcemaps upload --release <release> ./dist
```

Use the same `release` in the SDK's `init`. Uploads land in `${VOLUMES_PATH}/glitchtip/uploads`.

## Health check for Gatus

GlitchTip answers `200` on `/_health/`. Add it to `servers/<server>/configs/gatus.yml`
([monitoring](../../docs/usage/monitoring.md)):

```yaml
endpoints:
  - name: glitchtip
    url: "https://errors.example.com/_health/"
    interval: 5m
    conditions:
      - "[STATUS] == 200"
    alerts:
      - type: ntfy
```

GlitchTip's own uptime monitoring is off (`GLITCHTIP_ENABLE_UPTIME=false`): Gatus already watches
your URLs, and with it on anyone with a project could make GlitchTip probe hosts for them.

## Backup

`backup.ts` stops the stack and backs up `${VOLUMES_PATH}/glitchtip`: the database (`postgres/`),
the uploaded files (`uploads/`) and Valkey's snapshot (`valkey/`, not needed for a restore).

An install made before rostok 1.36 keeps Postgres 18 data in
`${VOLUMES_PATH}/glitchtip/postgres/18/docker`: deploy stops until you move it with the upgrade
script, see [Upgrading Postgres to 19](../../docs/usage/postgres-upgrade.md).

## Network

The database and Valkey sit on the stack's own internal network, `glitchtip`, with no route to the
outside, and are not on `proxy`, so no other stack can reach them. GlitchTip joins `proxy` for
Traefik and for its outgoing mail and alert webhooks.

## Troubleshooting

- **Queries fail with "out of shared memory" and a hint to raise `max_locks_per_transaction`:** the
  database must run with `max_locks_per_transaction=512`, which `compose.yml` sets. Recreate
  `hl-glitchtip-db` if it was started with another command.
- **"Bad Request (400)" on every page:** the host you open is not `GLITCHTIP_DOMAIN`. Django accepts
  only that host (and `localhost`, for the container's healthcheck).
- **Events from a browser app are refused:** check that the DSN's host is `GLITCHTIP_DOMAIN` and
  that the project still has that key.

## Resources

- [GlitchTip](https://glitchtip.com/)
- [Install and configuration](https://glitchtip.com/documentation/install)
- [Source code](https://gitlab.com/glitchtip/glitchtip-backend)
