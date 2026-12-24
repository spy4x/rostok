# Postgres

A plain PostgreSQL 19 database for a project on this server, backed up with the server's other
stacks. It has no web interface and no Traefik router.

## Configuration

| Variable               | Default       | Meaning                                                   |
| ---------------------- | ------------- | --------------------------------------------------------- |
| `POSTGRES_IMAGE_TAG`   | `19.0-alpine` | Image tag of `postgres`                                   |
| `POSTGRES_DB_NAME`     | `app`         | Database created on first start                           |
| `POSTGRES_DB_USER`     | `app`         | Its owner, the user apps sign in as                       |
| `POSTGRES_DB_PASSWORD` | generated     | That user's password                                      |
| `POSTGRES_HOST_PORT`   | empty         | Port on `127.0.0.1` for scripts on this server, see below |

The name, user and password apply only on the first start, when the data folder is empty. To
change them later, change them inside the database (`ALTER USER ...`), then in `.env`.

## Connecting

**From an app on this server.** The database sits on its own network, `hl-postgres`, not on the
shared `proxy` network. A container that needs it joins that network:

```yaml
services:
  app:
    networks: [proxy, postgres]
    environment:
      - DATABASE_URL=postgresql://app:${APP_DB_PASSWORD}@hl-postgres:5432/app

networks:
  proxy:
    external: true
  postgres:
    external: true
    name: hl-postgres
```

Deploy this stack first: the network exists only while it runs.

**From a script on this server.** Set `POSTGRES_HOST_PORT`, for example `5433`, and deploy. The
port listens on `127.0.0.1` only; the compose file fixes the address, and Docker refuses a value
such as `0.0.0.0:5433`. Left empty, Docker still binds a free port on `127.0.0.1`
(`docker port hl-postgres` shows which), because compose cannot leave the entry out. A port that
another program already uses fails the deploy.

To reach it from your own machine, forward it over SSH:
`ssh -L 5433:127.0.0.1:5433 <server>`.

## Opening `psql`

```sh
docker exec -it hl-postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

## Data and backups

Data lives in `${VOLUMES_PATH}/postgres/data`. Postgres 19 keeps it in a subfolder per major
version (`19/docker`), so the stack mounts the parent, `/var/lib/postgresql`. An install made before
rostok 1.36 keeps Postgres 18 data in `${VOLUMES_PATH}/postgres/data/18/docker`: deploy stops until
you move it with the upgrade script, see
[Upgrading Postgres to 19](../../docs/usage/postgres-upgrade.md). Deploy leaves the
folder's owner alone (`keepOwner`): the image sets it on first start.

The backup stops `hl-postgres`, copies `${VOLUMES_PATH}/postgres` with Restic and starts it again,
so the copy is consistent. While it is stopped, every app that uses this database loses its
connection, every night for as long as the copy takes: make those apps reconnect on their own,
and set the backup's cron line to a quiet hour. To restore, stop `hl-postgres`, restore that folder as the nightly
backup runs (`deno run -A --env-file=<env file> scripts/backup/restore.ts postgres`), and start
it: the database comes back as it was at the backup.

## Resources

- [PostgreSQL documentation](https://www.postgresql.org/docs/19/)
- [Docker image](https://hub.docker.com/_/postgres)
