# Akaunting

Self-hosted accounting and invoicing software.

## Features

- Invoicing with automatic numbering
- Expense tracking
- Bank account reconciliation
- Financial reports (P&L, balance sheet)
- Multi-currency support
- Customer management

## Access

Web UI: `https://${AKAUNTING_DOMAIN}` (protected by Authelia SSO)

## Configuration

```bash
APP_URL=https://${AKAUNTING_DOMAIN}
DB_CONNECTION=mysql
DB_HOST=akaunting-db
DB_DATABASE=akaunting
```

## Backup

PostgreSQL dump + storage data backed up nightly via Restic.

## Resources

- [Akaunting Documentation](https://akaunting.com/docs)
- [Akaunting GitHub](https://github.com/akaunting/akaunting)

## Variables

Declared in `+meta.ts`. Requires the `traefik` stack.

| Key                          | Default              | Meaning                             |
| ---------------------------- | -------------------- | ----------------------------------- |
| `AKAUNTING_DOMAIN`           | `invoices.${DOMAIN}` | Public host of the web UI           |
| `AKAUNTING_DB_ROOT_PASSWORD` | generated, secret    | MariaDB root password               |
| `AKAUNTING_DB_PASSWORD`      | generated, secret    | Password of the `akaunting` DB user |

## Authelia middleware

The router uses the Traefik middleware `authelia@file`, which the traefik stack ships. It needs
the authelia stack on the same server; without it the site answers 500 and stays closed.

## Image tags

Each image takes its tag from its own variable; unset, compose uses the default below.
Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)).

| Variable                 | Default  | Image                                       |
| ------------------------ | -------- | ------------------------------------------- |
| `AKAUNTING_DB_IMAGE_TAG` | `11`     | `mariadb` (service `akaunting-db`)          |
| `AKAUNTING_IMAGE_TAG`    | `latest` | `akaunting/akaunting` (service `akaunting`) |
