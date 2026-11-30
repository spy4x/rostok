# Traggo

Self-hosted time tracking tool.

## Features

- Tag-based time tracking
- Manual and timer-based entry
- Dashboard with summaries and charts
- Multi-user support
- Export time data

## Access

Web UI: `https://${TRAGGO_DOMAIN}` (protected by Authelia SSO)

## Backup

Time entries data backed up nightly via Restic.

## Resources

- [Traggo GitHub](https://github.com/traggo/traggo)

## Variables

Declared in `+meta.ts`. Requires the `traefik` stack.

| Key                | Default          | Meaning                       |
| ------------------ | ---------------- | ----------------------------- |
| `TRAGGO_DOMAIN`    | `time.${DOMAIN}` | Public host of the web UI     |
| `TRAGGO_MEM_LIMIT` | `128M`           | Memory limit of the container |
| `TRAGGO_CPU_LIMIT` | `0.2`            | CPU limit of the container    |

## Authelia middleware

The router uses the Traefik middleware `authelia@file`, which the traefik stack ships. It needs
the authelia stack on the same server; without it the site answers 500 and stays closed.

## Image tags

Each image takes its tag from its own variable; unset, compose uses the default below.
Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)).

| Variable           | Default  | Image                              |
| ------------------ | -------- | ---------------------------------- |
| `TRAGGO_IMAGE_TAG` | `latest` | `traggo/server` (service `traggo`) |
