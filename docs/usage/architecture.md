# Architecture

`rostok` is a **catalog** plus a **CLI tool**. The catalog is a tree of
self-hosted services. The CLI scaffolds a user's project, prompts for
the values each stack needs, and re-encrypts the secrets for git.

## Pieces

```
┌─────────────────────────────────────────────────────────────┐
│                  github.com/spy4x/rostok                    │
│                                                             │
│  ┌──────────────┐   ┌─────────────────────────────────┐     │
│  │  stacks/     │   │  cli/  (the rostok CLI source)  │     │
│  │              │   │                                 │     │
│  │  traefik/    │   │  cli/+main.ts                   │     │
│  │  gatus/      │   │  cli/server-create.ts           │     │
│  │  vaultwarden/│   │  cli/stack-add.ts               │     │
│  │  ... (50+)   │   │  cli/commands/list.ts           │     │
│  │              │   │  cli/stack-meta.ts              │     │
│  │  +meta.ts    │   │  cli/secrets.ts                 │     │
│  │  compose.yml │   │  cli/wizard.ts                  │     │
│  │  backup.ts   │   │                                 │     │
│  │  README.md   │   │  depends on:                    │     │
│  └──────────────┘   │    @spy4x/server/env-age64      │     │
│       │             │                                 │     │
│       │             └─────────────────────────────────┘     │
│       │                        │                            │
│       └────────┬───────────────┘                            │
│                │                                            │
│                ▼  published to JSR                          │
│         ┌──────────────┐                                    │
│         │  @rostok/cli │                                    │
│         │  (binary +   │                                    │
│         │   imports)   │                                    │
│         └──────────────┘                                    │
└────────────────────│────────────────────────────────────────┘
                     │
                     ▼  installed by users
         ┌────────────────────┐
         │  user's machine    │
         │   $ rostok         │
         └─────────┬──────────┘
                   │
                   ▼  scaffolds
         ┌─────────────────────────────────────────┐
         │  user's project folder                  │
         │                                          │
         │  ~/homelab/                              │
         │  ├── deno.jsonc                          │
         │  ├── .gitignore                          │
         │  ├── .env.root         │  ← CLI-managed │
         │  ├── .env.root.age     │  ← gitignored  │
         │  └── servers/                           │
         │      ├── home/                          │
         │      │   ├── config.json                │
         │      │   ├── .env        │  ← CLI-managed│
         │      │   ├── .env.age    │  ← gitignored │
         │      │   └── configs/                   │
         │      └── cloud/                         │
         │          └── ...                        │
         └─────────────────────────────────────────┘
                           │
                           ▼  deploy
                  ┌────────────────────────┐
                  │  user's Docker hosts   │
                  │  (home, cloud, ...)    │
                  └────────────────────────┘
```

## Components

### `stacks/` — the catalog

A flat directory of self-hosted services. One folder per stack. Every
folder is reusable by any user; nothing is hardcoded to a real
domain, IP, or hostname.

Each stack has:

- `compose.yml` — Docker Compose definition
- `backup.ts` — backup config (skipped for stateless services; a stack that keeps a volume
  without one says why under "Backup" in its README: `metube`, `mirotalk`, `pangolin`)
- `README.md` — purpose, configuration, troubleshooting
- `+meta.ts` — CLI schema (`docs/design/v1-cli.md` §4). A stack enters
  the CLI's catalog only through it, imported in `cli/catalog.ts`

### `cli/` — the rostok CLI source

Deno-native. Uses `@cliffy/command` for parsing and `@cliffy/prompt`
for interactive input. `npm:arktype@^2` for runtime validation.

See `docs/design/v1-cli.md` for the full source-map and rollout.

### `@spy4x/server/env-age64` — age64

Per-value age encryption, published on JSR (jsr:@spy4x/server), not a
local script. Each `KEY=age64:...` line is encrypted independently. Only
changed lines re-encrypt. Avoids the "re-encrypt everything on every
run" problem with SOPS.

### `scripts/hooks/` — git hook for this repo

`deno task hooks:install` installs a pre-commit hook that runs
`deno task check`. It is for people who work on rostok itself: this
repo holds no env files, and the CLI installs no git hooks in a user's
project.

### User's project folder

`rostok` creates a new project folder (or operates in an existing one)
with:

- `deno.jsonc` — imports map for `@rostok/cli`, env file refs
- `.gitignore` — secrets, runtime state
- `.env.root` + `.env.root.age` — project-wide env (CLI-managed)
- `servers/<name>/` — one folder per server, created by
  `rostok server create`
- `servers/<name>/config.json` — which stacks to deploy
- `servers/<name>/.env` + `.env.age` — server env (CLI-managed)
- `servers/<name>/configs/` — per-service overrides (optional)

The user's project folder is a plain Git repo. They commit `*.age`
files; `.env` files stay on disk.

### config.json stack fields

`servers/<name>/config.json` is `{ "stacks": [ ... ] }`, one entry per
stack. `rostok stack add` writes `name`; every other field is optional
and set by hand. A file that is not valid JSON, or whose `stacks` is not
a list of entries with a `name`, stops `rostok deploy`, `rostok llms`,
`rostok stack add` and `rostok stack remove` with an error naming the
file.

| Field                           | Type     | Default         | Meaning                                                                                                                                                    |
| ------------------------------- | -------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                          | string   | required        | The stack's folder under `stacks/`, from the catalog or the project. Lowercase letters, digits, `-` and `_`, at most 63 characters.                       |
| `deployAs`                      | string   | `name`          | The compose project name (`docker compose -p`) the stack deploys under. Same characters as `name`.                                                         |
| `envs`                          | object   | `{}`            | Extra `KEY: value` lines for the stack's `.env`, with `${VAR}` filled from the server's env; a key the `.env` already sets is not added again.              |
| `watchFilesAndRestartIfChanged` | string[] | `[]`            | Paths relative to `PATH_APPS` on the server; when a deploy adds, changes or removes one of them, the stack's containers restart.                          |
| `aiCanUse`                      | boolean  | unset           | Whether AI agents may use the service: `true` yes, `false` never, unset ask the owner. Read by `rostok llms`; deploy only checks its type.                 |
| `aiNotes`                       | string   | unset           | How an agent should use the service, printed in `llms.txt` on one line. Read by `rostok llms`; deploy only checks its type.                               |

```json
{
  "stacks": [
    { "name": "traefik" },
    { "name": "ntfy", "aiCanUse": true, "aiNotes": "topic agents" },
    { "name": "gatus", "watchFilesAndRestartIfChanged": ["stacks/gatus/config.yml"] }
  ]
}
```

## Data flow

```
1. User runs `rostok`
   └─▶ CLI reads stacks/*/+meta.ts from the JSR-published bundle
   └─▶ Prompts for project name, server name, SSH target, domain
   └─▶ Prompts for stack variables (or uses --var defaults)
   └─▶ Writes deno.jsonc, .env.root, servers/<n>/{config.json,.env}
   └─▶ Encrypts .env → .env.age (once a key exists)

2. User runs `rostok deploy home`
   └─▶ Stops, before anything is copied, when a key that a stack's
       +meta.ts marks required, and its compose.yml uses without a
       fallback, has no value in .env.root or the server .env
   └─▶ Runs each stack's before.deploy hooks locally
   └─▶ Gives each service that mounts an inline `configs:` content a
       `rostok.config-hash` label (in stacks/<stack>/rostok.config-hash.yml),
       a hash of that content and the .env values it reads, so `up -d`
       recreates exactly the services whose config changed
   └─▶ Lowers each `cpus` cap above the server's CPU count (Docker's
       own count) to that count, in stacks/<stack>/rostok.cpu-cap.yml,
       since Docker refuses a cap the server cannot give
   └─▶ On a full deploy, stops and removes the stacks config.json no
       longer lists
   └─▶ rsyncs the files and every stack to the remote host
   └─▶ For each stack in servers/home/config.json:
       - removes a container with one of the stack's container_names
         that an older compose project created from the stack's
         compose file; the summary names each container it removed,
         and each one it kept
       - docker compose up -d, with --force-recreate when a container
         of the stack was created from another folder than
         PATH_APPS/stacks/<stack>; the summary names that container
         and its old folder
   └─▶ Waits 5 seconds once, then lists a stack under "Failed", with
       the container's last 20 log lines, when a container has exited
       with an error, is restarting or was restarted twice. A container
       restarted once gets a second look 5 seconds later
   └─▶ Runs each stack's after.deploy hooks

3. Git workflow
   └─▶ User commits servers/<n>/.env.age (encrypted)
   └─▶ On another machine, `rostok env decrypt` turns .env.age into .env
```

## Deploy is the source of truth

What `servers/<name>/` lists is what runs on the server — nothing else.
`rostok deploy` makes the server match the project exactly:

- A full deploy (`rostok deploy <server>`) syncs `PATH_APPS` with
  `rsync --delete`, so a file removed from a stack or from
  `servers/<name>/configs/` disappears from the server on the next
  deploy, and a file that's newer on the server is still overwritten by
  the project's copy. A single-stack deploy
  (`rostok deploy <server> <stack>`) only ever deletes inside that one
  stack's own `PATH_APPS/stacks/<stack>/` directory, and never runs the
  stale-stack cleanup below at all — stopping or removing any OTHER
  stack is exactly the cross-stack reach a single-stack deploy promises
  never happens. `config.json` genuinely missing (no server set up yet)
  skips both the cleanup and the `--delete` entirely, rather than
  reading "no config.json" as "delete everything" — an explicit
  `"stacks": []` is the project's real truth and does clean up.
- A stack removed from `config.json` gets its containers stopped and
  its folder removed, but its data is never touched — the stack can be
  added back later with the same data. Stopping never runs
  `docker compose down` inside the stack's own folder — a stack whose
  `compose.yml` sets `name: ${PROJECT}` (about half the catalog) has no
  `.env` there to resolve that from, so a plain `down` silently misses
  the real containers. Deploy instead finds them by their own
  `com.docker.compose.project.working_dir` label and stops them with
  `docker compose -p <project> down --remove-orphans`, which needs no
  compose file at all.
- A hidden folder under `PATH_APPS/stacks/` (a name starting with `.`,
  such as `stacks/.old-app`) is left alone: deploy never stops its
  containers and never removes it. The folder scan skips hidden names,
  and the root sync excludes `stacks/`. If a container still runs from
  such a folder, the cleanup's container scan prints
  `skipped '.old-app': unsafe name` and moves on. Stop those containers
  and delete the folder by hand once you no longer need them.

**`PATH_APPS` must be a directory rostok owns entirely** — at least two
path components deep (`/srv/apps`, never `/srv`, `/home` or `/`):
`rsync --delete` inside it would otherwise reach files a full deploy
never put there. **App data must never live inside it either.**
`VOLUMES_PATH` has to be a sibling directory of `PATH_APPS`
(`server create`'s own default: `/srv/apps` and `/srv/volumes`), never
nested inside it or the reverse, and never equal to it. Deploy checks
this twice: once against the `.env` strings (expanded and normalised),
and once against what the two paths actually resolve to on the server
itself (`readlink -f`) — a symlink on the server can make two
sibling-looking `.env` values nest for real, which the first check
alone can't see.

If an existing server has `VOLUMES_PATH` inside `PATH_APPS` (e.g.
`VOLUMES_PATH=${PATH_APPS}/.volumes`), move the data before the next
deploy:

1. Stop each stack on the server: for each `stacks/<name>` directory,
   find its running containers by their own
   `com.docker.compose.project.working_dir` label —
   `docker ps -a --filter "label=com.docker.compose.project.working_dir=<PATH_APPS>/stacks/<name>" --format '{{.Label "com.docker.compose.project"}}'`
   — and stop that project: `docker compose -p <project> down
   --remove-orphans`, which needs no compose file at all. Use the
   PROJECT name the label reports, not the folder's `<name>`: an
   aliased stack (`deployAs` set in `config.json`) deploys under
   `-p <deployAs>`, not `-p <name>`, and a plain
   `docker compose -p <name> ... down` would miss it — the same reason
   deploy's own stale-stack cleanup (`cli/deploy/stale-stacks.ts`) never
   runs a plain `docker compose down` either (see above).
2. Move the data folder on the server to a sibling of `PATH_APPS`:
   `mv <old VOLUMES_PATH> <new VOLUMES_PATH>` (the real, expanded
   paths — not the `${...}` form).
3. Set `VOLUMES_PATH` to the new path in `servers/<name>/.env` and
   re-encrypt: `rostok env encrypt`.
4. Redeploy.

If instead `PATH_APPS` is the one nested inside `VOLUMES_PATH` (the
reverse case — rare, but a hand-edited `.env` could do it), never `mv`
`VOLUMES_PATH`: it's the directory that CONTAINS `PATH_APPS`, so moving
it would move `PATH_APPS` too. Point `PATH_APPS` and/or `VOLUMES_PATH`
at genuinely separate sibling directories instead, following the same
stop-stacks step above first.

## Deploy topology

Each user picks their own topology. A common pattern:

```
   cloud (Hetzner, public IP)            home (Hetzner, private)
   ┌────────────────────────┐           ┌────────────────────────┐
   │  Traefik (public)      │◀── HTTPS ──▶  Traefik (LAN)       │
   │  Authelia (SSO)        │           │  Vaultwarden           │
   │  Gatus (cross-mon)     │           │  Gatus (cross-mon)     │
   │  Stalwart (mail)       │           │  Immich / Jellyfin     │
   │  Ntfy (alerts)         │           │  Gitea / Woodpecker    │
   └────────┬───────────────┘           └────────────┬───────────┘
            │                                        │
            └────────────┐      ┌───────────────────┘
                         ▼      ▼
                   ┌────────────────────┐
                   │  offsite (Hetzner) │
                   │  Restic backups    │
                   │  Syncthing mirror  │
                   └────────────────────┘
```

The catalog is topology-agnostic. The CLI scaffolds whatever the user
asks for.

## Security model

- **Per-value age encryption** — each `KEY=age64:...` encrypted
  independently. `password=age64:abc`, `password_new=age64:xyz`. Only
  the changed line re-encrypts.
- **Key in `.age/key.txt`** — gitignored, restored from Syncthing or a
  password manager across machines.
- **Container prefix `hl-`** — avoids name conflicts with other
  projects on the same Docker host.
- **Auth middleware** — every non-public service uses
  `middlewares=authelia@file` (SSO) or `middlewares=auth` (basic
  auth). Public services have no auth middleware.
- **No secrets in catalog** — values flow from the user's `.env`.

## What this is NOT

- **Not a Kubernetes / Nomad alternative.** Single-host Docker Compose.
- **Not a Terraform / Pulumi alternative.** No state, no plan, no
  apply. Just an opinionated scaffold.
- **Not a multi-tenant SaaS.** Each user runs their own CLI + their
  own project folder.
