# Documentation

`rostok` documentation. Pick the guide that fits.

## Start here

- [Concepts](usage/concepts.md) — what a *stack*, *server*, and *wizard* are
- [Architecture](usage/architecture.md) — how the catalog, CLI, and your project fit together
- [Catalog](usage/catalog.md) — what's in the catalog

## Use

- [Quickstart](../README.md#quick-start) — install + run the wizard
- [Commands](commands.md) — every command and flag, install notes
- [How it works](how-it-works.md) — CLI, catalog and your project; who it's for
- [ENCRYPTED_ENV_FILES](usage/ENCRYPTED_ENV_FILES.md) — age64 workflow
- [Disaster recovery](usage/disaster-recovery.md) — backup, restore, spin up a new server
- [Monitoring](usage/monitoring.md) — health checks, metrics, updates and where alerts go
- [Security matrix](usage/security-matrix.md) — per stack: exposure, login, network, what to set first
- [Upgrading Postgres to 19](usage/postgres-upgrade.md) — move gitea, umami, caldiy, glitchtip, solidtime or postgres data once

## Design

- [v1-cli](design/v1-cli.md) — v1 design (shipped; kept as the design record)
- [v2-cli](design/v2-cli.md) — v2 backlog (draft)
- [v2-website](design/v2-website.md) — future static site (draft)

## Contribute

- [Contributing](contributing/contributing.md) — what to read before opening a PR
- [Adding services](contributing/adding-services.md) — schema + checklist for new stacks
- [demo.tape](demo.tape) — re-records the README's terminal GIF: `vhs docs/demo.tape`

## External

- [Deno manual](https://deno.land/manual)
- [Traefik docs](https://doc.traefik.io/traefik/)
- [Docker Compose docs](https://docs.docker.com/compose/)
- [age](https://github.com/FiloSottile/age)