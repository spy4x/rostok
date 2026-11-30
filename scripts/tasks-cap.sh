#!/bin/sh
# Runs a command under a cap on the number of tasks (processes and threads), so a test whose fake
# binary forks without end stops at the cap instead of freezing the machine (#645). `deno task
# test` runs through it.
#
# - With a systemd user session (a Linux desktop or server), the command runs in its own scope
#   with TasksMax, which the kernel enforces for every process in it, whatever its user.
# - Without one (a CI container, macOS), `ulimit -u` caps the processes of the current user. The
#   kernel does not enforce it for root, which is what CI containers run as; there the container
#   itself is the boundary.
#
# TASKS_MAX overrides the cap (default 500).
set -eu
max="${TASKS_MAX:-500}"
if command -v systemd-run >/dev/null 2>&1 && systemd-run --user --scope --quiet --expand-environment=no true 2>/dev/null; then
  exec systemd-run --user --scope --quiet --expand-environment=no -p TasksMax="$max" "$@"
fi
# bash, zsh and busybox call the option -u; dash (Debian's sh) calls it -p.
ulimit -u "$max" 2>/dev/null || ulimit -p "$max"
exec "$@"
