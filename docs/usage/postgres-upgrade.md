# Upgrading Postgres to 19

The `gitea`, `umami`, `caldiy`, `glitchtip`, `solidtime` and `postgres` stacks run Postgres 19,
with data in `${VOLUMES_PATH}/<stack>/postgres/19/docker` (or `${VOLUMES_PATH}/postgres/data/19/docker`
for the standalone `postgres` stack). Older installs keep their data in one of two places:

- **Postgres 16 or older** (up to rostok 1.21): `${VOLUMES_PATH}/<stack>/db`.
- **Postgres 18** (rostok 1.22 to 1.35): `${VOLUMES_PATH}/<stack>/postgres/18/docker` (or
  `${VOLUMES_PATH}/postgres/data/18/docker` for `postgres`).

A Postgres 19 server cannot read either format, so starting it on the new path would create an
empty database and make the app look as if all its data were gone.

A new install needs nothing from this page. An existing install moves its data once, with
`scripts/postgres-upgrade/upgrade.sh`. Until it has, `rostok deploy` stops before it changes
anything on the server and prints:

```
gitea: /srv/volumes/gitea holds data from Postgres 18 or older, and /srv/volumes/gitea/postgres/19/docker does not exist.
This version runs Postgres 19 in /srv/volumes/gitea/postgres/19/docker and would start with an empty database.
```

## Pinned image tags

If you pinned the database tag (`GITEA_DB_IMAGE_TAG`, `UMAMI_DB_IMAGE_TAG`, `CALDIY_DB_IMAGE_TAG`,
`GLITCHTIP_DB_IMAGE_TAG`, `SOLIDTIME_DB_IMAGE_TAG` or `POSTGRES_IMAGE_TAG`, as `IMAGE_POLICY=pinned`
does), set it to a 19 tag such as `19-alpine` (`19.0-alpine` for `postgres`), or remove it to use
the default, before you deploy. This holds for the server `.env` and for the stack's `envs` in
`config.json` alike. `rostok deploy` stops while it names Postgres 18 or older.

## Upgrade an existing install

Do this once per stack, on the server, while the old version of the stack still runs (you have not
deployed the new rostok yet, or the deploy stopped with the message above).

1. Take a backup the way your server's backup cron line does (see
   [Disaster recovery](disaster-recovery.md)). The script keeps two more copies, but a backup off
   the server is the one that survives a lost disk.
2. Get the script. Use your rostok version's tag in place of `main` to get the matching copy:

   ```sh
   curl -fsSLO https://raw.githubusercontent.com/spy4x/rostok/main/scripts/postgres-upgrade/upgrade.sh
   ```

3. Run it as root, with your `VOLUMES_PATH` and the stack name:

   ```sh
   sudo sh upgrade.sh /srv/volumes gitea
   ```

4. From your rostok project, update the CLI and deploy: `rostok deploy`. The deploy starts
   Postgres 19 on the new folder and starts the app again.
5. Open the app and check your data is there.
6. Once it is, delete what the script kept: `${VOLUMES_PATH}/<stack>/db-pg<major>-<date>` (the old
   data folder) and `${VOLUMES_PATH}/<stack>/pg<major>-<date>.sql` (the dump). Your backups include
   them until you do.

## What the script does

1. Checks that `hl-<stack>-db` runs Postgres 18 or older, mounted at either
   `${VOLUMES_PATH}/<stack>/db` (PG 16 or older) or `${VOLUMES_PATH}/<stack>/postgres` (with a
   `<major>/docker` folder for major < 19), and that `${VOLUMES_PATH}/<stack>/postgres/19/docker`
   does not exist.
2. Stops the stack's other containers, so nothing writes during the move, and counts the rows of
   every table.
3. Dumps every database with `pg_dumpall` to `${VOLUMES_PATH}/<stack>/pg<major>-<date>.sql`.
4. Stops the database and moves the old data folder aside to
   `${VOLUMES_PATH}/<stack>/db-pg<major>-<date>` (for Postgres 18, it moves `postgres/18` outside
   `postgres/` so `postgres/.upgrade-incomplete` stays in place the entire time). Nothing in it is
   changed or deleted.
5. Starts a temporary `postgres:19-alpine` container, with the same user, password and database
   name as the old one and no network, on `${VOLUMES_PATH}/<stack>/postgres`, and restores the dump
   into it.
6. Fails if the restore reported an error other than "role/database already exists" (the new
   server makes both from the same settings), or if any table's row count differs.
7. Sets the app user's password again, so Postgres 19 stores it as `scram-sha-256`. The dump
   carries the old server's stored password, and an old `md5` one would be refused by the new
   server's login rule.
8. Stops the temporary container. The app stays stopped until `rostok deploy`.

If any step fails, or the script is stopped (Ctrl-C, a dropped SSH session), it puts everything
back: it moves `db-pg<major>-<date>` back to its original place, moves a partial new folder aside
as `postgres-failed-<date>`, and starts the old containers again. Running it again after a success
prints "already upgraded" and changes nothing.

From just before it moves the old folder until the row counts match, the script keeps a file
`${VOLUMES_PATH}/<stack>/postgres/.upgrade-incomplete`. If the script is killed so hard that it
cannot put things back (`kill -9`, a reboot), that file stays: both a rerun of the script and
`rostok deploy` then stop instead of using a partial database. To recover, move any partial
`${VOLUMES_PATH}/<stack>/postgres/19` away, move `db-pg<major>-<date>` (the file names it) back
to its original place, remove `.upgrade-incomplete`, start the old version of the stack
(`docker start` its containers), and run the script again.

While the app containers are stopped, the script lists them in
`${VOLUMES_PATH}/<stack>/.upgrade-stopped-apps`. A script killed before it could start them again
leaves that file, and the next run prints the containers and the `docker start` command for them.
A rerun that gets past its checks and then fails starts them too.

Set `PG_UPGRADE_IMAGE` to use another Postgres 19 image, for example a pinned
`postgres:19.0-alpine`.
