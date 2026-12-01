# Piped

Privacy-respecting YouTube frontend with no ads.

## Overview

[Piped](https://github.com/TeamPiped/Piped) is an alternative frontend for YouTube that focuses on privacy and performance. It proxies requests to YouTube, removing tracking and ads while providing a clean interface.

All three hosts sit behind an Authelia sign-in by default, so the stack needs the `authelia` stack
on the same server, and videos play only once you open the API and proxy hosts (see "Authelia
sign-in" below).

## Features

- No ads or tracking
- Subscription management without Google account
- SponsorBlock integration
- LBRY integration for decentralized content
- RSS feeds for channels
- Watch history and playlists
- Lightweight and fast

## Architecture

Consists of five services:

- **Frontend** - User interface (Vue.js)
- **Backend** - API server (Java)
- **Proxy** - Video/image proxy (Go)
- **BG helper** - Supplies the backend with the PoTokens YouTube asks for
- **Database** - PostgreSQL for user data

## Configuration

### Environment Variables

Add to `servers/{server}/.env`:

`rostok stack add piped` writes the database settings to the server's `.env` (see Variables below).

### Config File

Before deployment, a `config.properties` file is generated from the template with your domain settings.

## Access

- **Frontend**: `https://${PIPED_DOMAIN}`
- **API**: `https://${PIPED_API_DOMAIN}`
- **Proxy**: `https://${PIPED_PROXY_DOMAIN}`

## Authelia sign-in

All three routers (frontend, API and proxy) use the Traefik middleware `authelia@file` by default.
An open Piped is a free YouTube proxy for anyone who finds the host: in November 2026 a crawler
fetched thousands of videos through one, YouTube flagged the server's address, and every other
YouTube client on that server then failed with "Sign in to confirm you're not a bot".

The stack therefore needs the `authelia` stack on the same server; the traefik stack ships the
middleware (see "Protecting a service" in [the authelia README](../authelia/README.md)). Without
Authelia the hosts answer 500, so the stack fails closed.

The browser loads the frontend after the sign-in, but Piped's frontend calls the API and proxy
hosts from the browser without cookies, so Authelia turns those calls away and videos do not
play. The default keeps the stack closed; to use it, choose which host to open:

- `PIPED_API_MIDDLEWARES` and `PIPED_PROXY_MIDDLEWARES` set to `frame-deny@file,robots-deny@file`
  make the API and proxy public on purpose. The frontend stays behind the sign-in, but anyone who
  learns the API or proxy host can stream through your server again.
- `PIPED_MIDDLEWARES` does the same for the frontend.

Set these in the server's `.env` and deploy. Public hosts put your server's address at risk of the
same flag; a server that also runs other YouTube clients (MeTube) loses them too.

## First-Time Setup

1. Deploy the `authelia` stack on the same server first.
2. Choose which hosts to open (see "Authelia sign-in" above): with the defaults the frontend
   loads after the sign-in, but videos do not play.
3. Open `https://${PIPED_DOMAIN}` and sign in through Authelia.
4. Optionally create a Piped account (stored in this stack's database; registration is on in
   `config.properties`) to keep subscriptions and playlists.
5. Import subscriptions from YouTube (via OPML or CSV) and set your preferences (quality,
   autoplay, etc.).

## Resource Usage

Limits from `compose.yml`:

- Frontend: 512M RAM, 1 CPU
- Backend: 2048M RAM, 2 CPUs
- Proxy: 1024M RAM, 1 CPU
- BG helper: 256M RAM, 0.5 CPU
- PostgreSQL: 2048M RAM, 2 CPUs

## Backup

Included in backup configuration. Backs up:

- PostgreSQL database (user accounts, subscriptions, preferences)

Videos and thumbnails are not stored locally (proxied from YouTube).

## Notes

- May break when YouTube changes their API
- Check [Piped instances status](https://piped-instances.kavin.rocks/) for updates
- Consider using official instances during outages
- Database stores only user preferences, not video content

## Variables

Declared in `+meta.ts`; `rostok stack add piped` writes them to the server's `.env`. Requires the `traefik` stack, and Authelia for the middleware on the routers. Server-level keys (`DOMAIN`, `VOLUMES_PATH`) are shared by every stack. The three hosts need DNS records.

| Key                       | Default                                          | Meaning                        |
| ------------------------- | ------------------------------------------------ | ------------------------------ |
| `PIPED_DOMAIN`            | `piped.${DOMAIN}`                                | Public host of the frontend    |
| `PIPED_API_DOMAIN`        | `pipedapi.${DOMAIN}`                             | Public host of the API         |
| `PIPED_PROXY_DOMAIN`      | `pipedproxy.${DOMAIN}`                           | Public host of the video proxy |
| `PIPED_MIDDLEWARES`       | `frame-deny@file,authelia@file,robots-deny@file` | Frontend router middlewares    |
| `PIPED_API_MIDDLEWARES`   | `frame-deny@file,authelia@file,robots-deny@file` | API router middlewares         |
| `PIPED_PROXY_MIDDLEWARES` | `frame-deny@file,authelia@file,robots-deny@file` | Proxy router middlewares       |
| `PIPED_DB_NAME`           | `piped`                                          | Postgres database              |
| `PIPED_DB_USER`           | `piped`                                          | Postgres user                  |
| `PIPED_DB_PASSWORD`       | generated, secret                                | Postgres password              |

## Image tags

Each image takes its tag from its own variable; unset, compose uses the default below.
Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)).

| Variable                    | Default     | Image                                              |
| --------------------------- | ----------- | -------------------------------------------------- |
| `PIPED_FRONTEND_IMAGE_TAG`  | `latest`    | `1337kavin/piped-frontend` (service `frontend`)    |
| `PIPED_BACKEND_IMAGE_TAG`   | `latest`    | `1337kavin/piped` (service `backend`)              |
| `PIPED_PROXY_IMAGE_TAG`     | `latest`    | `1337kavin/piped-proxy` (service `proxy`)          |
| `PIPED_BG_HELPER_IMAGE_TAG` | `latest`    | `1337kavin/bg-helper-server` (service `bg-helper`) |
| `PIPED_DB_IMAGE_TAG`        | `16-alpine` | `pgautoupgrade/pgautoupgrade` (service `db`)       |
