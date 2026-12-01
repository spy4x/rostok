# SearXNG

Privacy-respecting metasearch engine. Aggregates results from multiple search engines. The web UI
sits behind an Authelia sign-in by default, so the stack needs the `authelia` stack on the same
server (see "Authelia sign-in" below).

## Access

- Web UI: `https://${SEARXNG_DOMAIN}`
- JSON API: `http://searxng:8080/search?format=json` (internal, for OpenWebUI)

## Authelia sign-in

The router uses the Traefik middleware `authelia@file` by default. An open SearXNG lets anyone who
finds the host search through your server, and the search engines it asks then rate-limit or flag
your server's address for everyone on it.

The stack therefore needs the `authelia` stack on the same server; the traefik stack ships the
middleware (see "Protecting a service" in [the authelia README](../authelia/README.md)). Without
Authelia the host answers 500, so the stack fails closed. OpenWebUI is not
affected: it calls `http://searxng:8080` directly, not through Traefik.

To make an instance public on purpose, set `SEARXNG_MIDDLEWARES=frame-deny@file,robots-deny@file`
in the server's `.env` and deploy.

## Integration with OpenWebUI

OpenWebUI searches via SearXNG internally. Set in OpenWebUI env:

- `ENABLE_WEB_SEARCH=true`
- `WEB_SEARCH_ENGINE=searxng`
- `SEARXNG_QUERY_URL=http://searxng:8080/search?format=json`

## Configuration

Settings are in `${VOLUMES_PATH}/searxng/settings/settings.yml`.
Generated from `searxng-settings.yml` template during deployment.

## Search Engines Enabled

- DuckDuckGo, Google, Bing
- Wikipedia, StackOverflow, GitHub, Reddit
- Google Images, Google News

## Variables

Declared in `+meta.ts`; `rostok stack add searxng` writes them to the server's `.env`. Requires the `traefik` stack, and Authelia for the middleware on the router. Served at `${SEARXNG_DOMAIN}`.

| Key                   | Default                                          | Meaning                                           |
| --------------------- | ------------------------------------------------ | ------------------------------------------------- |
| `SEARXNG_DOMAIN`      | `search.${DOMAIN}`                               | Public host of the search page                    |
| `SEARXNG_MIDDLEWARES` | `frame-deny@file,authelia@file,robots-deny@file` | Router middlewares                                |
| `SEARXNG_SECRET_KEY`  | generated, secret                                | Written into `settings.yml` by `before.deploy.ts` |

## Image tags

Each image takes its tag from its own variable; unset, compose uses the default below.
Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)).

| Variable                  | Default    | Image                                 |
| ------------------------- | ---------- | ------------------------------------- |
| `SEARXNG_REDIS_IMAGE_TAG` | `7-alpine` | `redis` (service `searxng-redis`)     |
| `SEARXNG_IMAGE_TAG`       | `latest`   | `searxng/searxng` (service `searxng`) |
