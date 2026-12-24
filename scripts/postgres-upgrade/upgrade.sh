#!/bin/sh
# Moves a rostok stack's Postgres data to Postgres 19 in <volumes>/<stack>/postgres/19/docker,
# by dump and restore. Supports upgrading both from the legacy layout (Postgres 16 or older in
# <volumes>/<stack>/db) and from a previous major layout (e.g. Postgres 18 in
# <volumes>/<stack>/postgres/18/docker).
#
# Usage, on the server, as root (or a user that may run docker and move the data folder):
#   sh upgrade.sh <volumes-path> <stack>        e.g. sh upgrade.sh /srv/volumes gitea
#
# Run it while the old version of the stack is still running, then `rostok deploy`.
# Steps: docs/usage/postgres-upgrade.md. The old data folder is renamed, never changed or
# deleted, and a failed or interrupted run puts everything back as it was. A run killed before
# it could do that leaves a marker file that stops both a rerun and the deploy guard. Running
# it again after a success does nothing.
set -eu

usage="usage: sh upgrade.sh <volumes-path> <stack>"
volumes=${1:?$usage}
stack=${2:?$usage}
image=${PG_UPGRADE_IMAGE:-postgres:19-alpine}

if [ "$stack" = postgres ]; then
  db=hl-postgres
  new=$volumes/$stack/data
else
  db=hl-$stack-db
  new=$volumes/$stack/postgres
fi
legacy=$volumes/$stack/db
tmp=$db-upgrade-$$
# Present from before the old folder is moved until the new one's row counts match it.
# stacks/<stack>/before.deploy.ts reads the same path.
marker=$new/.upgrade-incomplete
# The app containers this run stopped, one id per line, until it starts them again or the
# upgrade is done. A run killed in between (kill -9, a reboot) leaves it for the next run.
stopped=$volumes/$stack/.upgrade-stopped-apps

say() { printf '%s\n' "upgrade $stack: $*"; }
fail() {
  say "$*" >&2
  exit 1
}

left_stopped=
if [ -e "$stopped" ]; then
  # A container recreated since (compose down, then up) is gone; starting it would fail every rerun.
  for id in $(cat "$stopped"); do
    if docker inspect -f '{{.Id}}' "$id" >/dev/null 2>&1; then left_stopped="$left_stopped $id"; fi
  done
  # shellcheck disable=SC2086
  [ -z "$left_stopped" ] || say "an earlier run was killed after it stopped the app containers \
$(echo $left_stopped), and they are still stopped. To start them: docker start $(echo $left_stopped)" >&2
fi

# Find a previous major version folder (<new>/<major>/docker with major < 19).
find_old_major() {
  found=
  for d in "$new"/*; do
    [ -d "$d" ] || continue
    m=${d##*/}
    case "$m" in *[!0-9]*|"") continue ;; esac
    if [ "$m" -lt 19 ] && [ -d "$d/docker" ]; then
      found=$m
      break
    fi
  done
  printf '%s' "$found"
}

if [ -e "$marker" ]; then
  previous=unknown
  read -r previous <"$marker" || true
  if [ ! -e "$previous" ]; then
    if [ -d "$legacy" ]; then
      fail "an earlier run stopped before it moved the old data: $legacy is unchanged and $marker \
exists. To try again, move $new away, start the old version of the stack, and run this again."
    fi
    old_m=$(find_old_major)
    if [ -n "$old_m" ]; then
      fail "an earlier run stopped before it moved the old data: $new/$old_m is unchanged and \
$marker exists. To try again, remove $marker, start the old version of the stack, and run this \
again."
    fi
  fi
  fail "an earlier run did not finish: $marker exists, so $new may hold part of the data. \
Nothing was deleted: the old data folder is $previous. To try again, move $new/19 away if it \
exists, put that folder back in place, remove $marker, start the old version of the stack, and \
run this again."
fi

old_major=$(find_old_major)
if [ -d "$new/19/docker" ]; then
  if [ -d "$legacy" ] || [ -n "$old_major" ]; then
    fail "both old data and $new/19/docker hold data. Move one of them away first."
  fi
  say "already upgraded: $new/19/docker holds the data. Nothing to do."
  exit 0
fi

if [ -d "$legacy" ]; then
  [ -z "$old_major" ] ||
    fail "both $legacy and $new/$old_major/docker hold data. Move one of them away first."
  if [ -e "$new" ] && [ -n "$(ls -A "$new")" ]; then
    fail "$new exists and is not empty, but holds no Postgres data. Move it away first."
  fi
  mode=legacy
  old=$legacy
  dest=/var/lib/postgresql/data
  expect_source=$legacy
elif [ -n "$old_major" ]; then
  mode=major
  old=$new/$old_major
  dest=/var/lib/postgresql
  expect_source=$new
else
  fail "no old data folder at $legacy or $new/<major>/docker (<19): nothing to upgrade."
fi

# The running container must be the one that uses the old folder.
source=$(docker inspect -f \
  "{{range .Mounts}}{{if eq .Destination \"$dest\"}}{{.Source}}{{end}}{{end}}" \
  "$db") || fail "container $db not found. Start the old version of the stack first."
[ -n "$source" ] || fail "$db mounts nothing at $dest."
# Compared through the parent folders: the data folder itself is readable by postgres only.
real() { printf '%s/%s' "$(cd "$(dirname "$1")" && pwd -P)" "$(basename "$1")"; }
[ "$(real "$source")" = "$(real "$expect_source")" ] ||
  fail "$db uses $source, not $expect_source."
[ "$(docker inspect -f '{{.State.Running}}' "$db")" = true ] ||
  fail "$db is not running. Start the old version of the stack first."

env_of() {
  docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$db" | sed -n "s/^$1=//p"
}
user=$(env_of POSTGRES_USER)
password=$(env_of POSTGRES_PASSWORD)
dbname=$(env_of POSTGRES_DB)
[ -n "$user" ] && [ -n "$password" ] && [ -n "$dbname" ] ||
  fail "$db lacks POSTGRES_USER, POSTGRES_PASSWORD or POSTGRES_DB."

major=$(docker exec "$db" psql -X -At -U "$user" -d "$dbname" -c 'SHOW server_version_num')
major=$((major / 10000))
[ "$major" -lt 19 ] || fail "$db already runs Postgres $major."
if [ "$mode" = major ] && [ "$major" != "$old_major" ]; then
  fail "$db runs Postgres $major, but $new holds $old_major/docker."
fi

stamp=$(date +%Y%m%d-%H%M%S)
kept=$volumes/$stack/db-pg$major-$stamp
dump=$volumes/$stack/pg$major-$stamp.sql
log=$volumes/$stack/pg$major-$stamp-restore.log
umask 077

# Every row count of the app's database, one table per line; equal before and after the move.
count_rows() {
  docker exec -i "$1" psql -X -At -v ON_ERROR_STOP=1 -U "$user" -d "$dbname" <<'SQL'
SELECT format('%I.%I %s', table_schema, table_name, (xpath('/row/c/text()', query_to_xml(
  format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1])
FROM information_schema.tables
WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY 1;
SQL
}

project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$db")
apps=$(docker ps -q --filter "label=com.docker.compose.project=$project" |
  grep -v "^$(docker inspect -f '{{.Id}}' "$db" | cut -c1-12)" || true)
# Those an earlier killed run left stopped are this run's to start again on a failure.
# shellcheck disable=SC2086
apps=$(printf '%s\n' $apps $left_stopped | sort -u)

done_ok=false
rollback() {
  $done_ok && return
  # A message to a terminal that hung up fails; under set -e that would end the rollback early.
  set +e
  say "failed. Putting the old version back."
  docker rm -f "$tmp" >/dev/null 2>&1 || true
  # Read from the folders, not a flag: a signal can land between the rename and the next line.
  # The old folder goes back first: if that fails, the new one keeps its marker, so deploy refuses.
  if [ "$mode" = legacy ]; then
    [ -e "$legacy" ] || [ ! -d "$kept" ] || mv "$kept" "$legacy"
    if [ -d "$legacy" ] && [ -e "$marker" ]; then
      if [ "$(ls -A "$new")" = .upgrade-incomplete ]; then
        rm -f -- "$marker" && rmdir "$new" 2>/dev/null
      else
        mv "$new" "$volumes/$stack/postgres-failed-$stamp"
      fi
    fi
  else
    if [ -e "$marker" ]; then
      if [ -d "$kept" ] && [ ! -e "$old" ]; then
        moved_failed=true
        if [ "$(ls -A "$new")" != .upgrade-incomplete ]; then
          failed=$volumes/$stack/postgres-failed-$stamp
          if mkdir -m 755 "$failed"; then
            for entry in "$new"/*; do
              [ -e "$entry" ] || continue
              mv "$entry" "$failed/" || moved_failed=false
            done
          else
            moved_failed=false
          fi
        fi
        if mv "$kept" "$old" && [ "$moved_failed" = true ]; then
          rm -f -- "$marker"
        fi
      elif [ -d "$old" ]; then
        rm -f -- "$marker"
      fi
    fi
  fi
  docker start "$db" >/dev/null || true
  # shellcheck disable=SC2086
  if [ -z "$apps" ] || docker start $apps >/dev/null; then rm -f -- "$stopped"; fi
  say "the old data is back in $old and the old containers are started. Nothing was deleted."
}
trap rollback EXIT
# dash and busybox sh skip the EXIT trap on a signal (a dropped SSH session sends HUP), but
# run it on an exit from a signal trap.
trap 'exit 1' HUP INT TERM

say "stopping the app containers of project $project"
# Written first: a kill -9 during the stop or the dump must not leave them stopped unseen.
[ -z "$apps" ] || printf '%s\n' "$apps" >"$stopped"
# shellcheck disable=SC2086
[ -z "$apps" ] || docker stop $apps >/dev/null

before=$(count_rows "$db")
say "dumping Postgres $major to $dump"
docker exec "$db" pg_dumpall -U "$user" >"$dump"
tail -n 5 "$dump" | grep -q 'PostgreSQL database cluster dump complete' ||
  fail "the dump in $dump is incomplete."

docker stop "$db" >/dev/null
# The marker comes before the rename: a kill -9 between the two must not leave the old folder
# moved away and no marker, or the deploy guard would let Postgres 19 start on an empty folder.
# 755: the postgres user inside the container must pass through it to its own folder.
mkdir -m 755 "$new" 2>/dev/null || chmod 755 "$new"
printf '%s\n' "$kept" >"$marker"
mv "$old" "$kept"
say "kept the old data folder as $kept"
say "starting $image on $new"
POSTGRES_USER=$user POSTGRES_PASSWORD=$password POSTGRES_DB=$dbname \
  docker run -d --name "$tmp" --network none --pids-limit 500 \
  -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB \
  -v "$new:/var/lib/postgresql:z" "$image" >/dev/null

# The entrypoint first runs a socket-only server for initdb, then restarts: wait for both.
i=0
until docker logs "$tmp" 2>&1 | grep -q 'init process complete' &&
  docker exec "$tmp" pg_isready -q -U "$user" -d "$dbname"; do
  i=$((i + 1))
  [ "$i" -le 60 ] || fail "$image did not start in 60 seconds: docker logs $tmp"
  sleep 1
done

say "restoring the dump (log: $log)"
docker exec -i "$tmp" psql -X -U "$user" -d postgres <"$dump" >"$log" 2>&1
# The new server already has the app's role and database, made from the same settings.
errors=$(grep 'ERROR:' "$log" |
  grep -v -e "role \"$user\" already exists" -e "database \"$dbname\" already exists" || true)
[ -z "$errors" ] || fail "the restore reported errors (see $log): $errors"
# The dump set the app role's old password hash. An md5 one fails the image's scram-sha-256
# login, so it is hashed again, read from the container's env and never put on a command line.
docker exec -i "$tmp" psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d postgres >/dev/null <<'SQL'
\getenv user POSTGRES_USER
\getenv password POSTGRES_PASSWORD
SET password_encryption = 'scram-sha-256';
ALTER ROLE :"user" PASSWORD :'password';
SQL

after=$(count_rows "$tmp")
[ "$before" = "$after" ] || fail "row counts differ after the restore. Old: $before New: $after"
say "row counts match in $(printf '%s\n' "$before" | grep -c .) tables"

docker stop "$tmp" >/dev/null
docker rm "$tmp" >/dev/null
# The app stays stopped until rostok deploy, as the last message says.
rm -f -- "$stopped"
# A signal from here on is ignored, so a finished upgrade ends with exit 0 and its message.
# Before the marker goes: a rollback after it would bring old data back next to the full new
# folder with no marker, and the guard would let Postgres 19 start on it.
trap '' HUP INT TERM
done_ok=true
rm -f -- "$marker"
say "done. Postgres 19 data is in $new/19/docker; the app stays stopped until you run rostok deploy."
say "keep $kept and $dump until the app shows your data; then delete them."
