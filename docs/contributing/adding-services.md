# Adding a stack to the catalog

A **stack** is one self-hosted service the rostok CLI can scaffold onto
a user's server. Every stack in `stacks/<name>/` is generic — reusable
by any user, no hardcoded domains, IPs, or secrets.

This guide is for **contributors** adding a new stack. For users
already running `rostok`, see [`docs/usage/concepts.md`](../usage/concepts.md).

---

## File checklist

A new stack needs these files:

```
stacks/<name>/
├── compose.yml       # required
├── backup.ts         # required if stateful, skip if stateless
├── README.md         # required
└── +meta.ts          # required — CLI schema
```

`+meta.ts` is the CLI's "what variables does this stack need?" file.
See [`docs/design/v1-cli.md`](../design/v1-cli.md) §4 for the full
schema. `rostok stack add` installs only stacks in its catalog, and a
stack enters the catalog through its `+meta.ts`, imported in
`cli/catalog.ts`. A stack without one cannot be added with the CLI.

---

## `compose.yml`

A minimal stack that joins the proxy network so Traefik can route to it:

```yaml
services:
  myservice:
    image: myservice/myservice:${MYSERVICE_IMAGE_TAG:-1.2.3} # tag from a variable
    container_name: hl-myservice              # `hl-` prefix mandatory
    restart: unless-stopped
    networks: [proxy]
    volumes:
      - ${VOLUMES_PATH}/myservice:/data
    environment:
      - DOMAIN=${DOMAIN}                      # placeholder, never hardcoded
      - SOME_TOKEN=${SOME_TOKEN}              # CLI will prompt for this
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.hl-myservice.rule=Host(`myservice.${DOMAIN}`)"
      - "traefik.http.routers.hl-myservice.entrypoints=websecure"
      - "traefik.http.routers.hl-myservice.tls.certresolver=letsencrypt"
    # Auth middleware — every non-public service needs one:
    - "traefik.http.routers.hl-myservice.middlewares=frame-deny@file,authelia@file"
    deploy:
      resources:
        limits:
          cpus: "1.0"
          memory: 512M

networks:
  proxy:
    external: true
```

### Rules

- **Container name prefix `hl-`** — `hl-myservice`, not `myservice`.
  This avoids name conflicts with other projects on the same host.
  Same prefix on Traefik routers/services.
- **Every image tag is its own variable** —
  `image: name:${<STACK>_…_IMAGE_TAG:-<default>}`, one variable per
  image, named with the stack's prefix and ending in `_IMAGE_TAG`, so
  `rostok stack add` can pin it and `rostok images update` can move it
  (`stacks/image-tags.test.ts` checks the shape). Make the default a
  version: `1.2.3` or `1.2-alpine`.
- **Exception: a floating default.** Many catalog stacks still default
  to `latest` (`git grep -l ':-latest}' -- 'stacks/*/compose.yml'` lists them). That is
  allowed: under the default `IMAGE_POLICY=pinned`, `rostok stack add`
  writes the exact version into the server's `.env`, so only a server
  set to `IMAGE_POLICY=latest` follows the floating tag. A new stack
  still gets a version.
- **A built service pins its base image the same way.** The
  Dockerfile's `FROM` is `image:${ARG}`, and the compose file passes
  that argument as `${<STACK>_…_IMAGE_TAG:-<default>}` under
  `build.args`. `rostok stack add` and `rostok images` read the tag
  from there (see `stacks/playwright/`).
- **No hardcoded domains or IPs** — use `${DOMAIN}` placeholders;
  Traefik labels interpolate them.
- **No hardcoded secrets** — declare them in `+meta.ts` as `secret: true`
  variables; the CLI prompts the user.
- **Auth middleware** — every non-public service needs one:
  - `middlewares=authelia@file` if the user has SSO
  - `middlewares=auth` (basic auth) as a fallback
  - Public services (status pages, calendars) have no auth middleware
- **`frame-deny@file` on every router** — it sends `X-Frame-Options: DENY`, which the
  `websecure` entrypoint no longer sends (spy4x/rostok#318). Leave it out only for a page that
  must be shown in another site's frame, like mig's `/embed`.
  `stacks/traefik/frame-deny.test.ts` fails on a router that has neither it nor
  `security-headers@file`.
- **Resource limits** — set `cpus` and `memory` so a misbehaving
  container can't starve the host. A `cpus` cap above the server's CPU
  count is lowered to that count at deploy, so a cap of `"2"` still
  deploys to a 1-CPU server.
- **Single-service stack** — if the stack has only one container, alias
  `default` to `proxy` to avoid wasting a Docker subnet:
  ```yaml
  networks:
    proxy:
      external: true
    default:
      external: true
      name: proxy
  ```
- **Multi-service stack** (app + db) — declare a real `default` network
  for the stack; keep `proxy` for app's external routing.

See `stacks/traefik/compose.yml`, `stacks/vaultwarden/compose.yml`, and
`stacks/gatus/compose.yml` for reference.

---

## `backup.ts`

(Can be omitted for stateless services — pure proxies, transcoders
without persistent state, etc.)

```ts
import { BackupConfig } from "../../scripts/backup/src/+lib.ts"

const backupConfig: BackupConfig = {
  name: "myservice",
  sourcePaths: "default",          // uses ${VOLUMES_PATH}/myservice
  containers: {
    stop: "default",               // stop+start this stack's compose project
  },
}

export default backupConfig
```

This is the per-stack file the `scripts/backup/` system reads. The
`BackupConfig` type lives in `scripts/backup/src/types.ts`.

Options:
- `sourcePaths: "default"` — auto-derived from `${VOLUMES_PATH}/<name>`
- `sourcePaths: "/custom/path"` — explicit path
- `containers.stop: "default"` — stops and restarts every running
  service of this stack's compose project. Only a stack's own
  `stacks/<name>/backup.ts` may use it; a user's
  `configs/backup/*.backup.ts` file with it fails as a config error,
  so list the containers by name there
- `containers.stop: ["hl-app", "hl-db"]` — stop these containers by name
- no `containers` — no stop; live backup (e.g., DB that hot-backups
  itself)

User-level backup configs that span multiple stacks (e.g., a
home-directory mirror) live in the user's project folder, not in the
catalog. The catalog only ships per-stack configs under
`stacks/<name>/backup.ts`.

---

## `before.deploy.ts` / `after.deploy.ts` (optional)

Standalone Deno scripts `rostok deploy` runs before and after
`docker compose up`, respectively, with full permissions. Optional; a
stack without either is a no-op for that hook. How the hook starts
depends on how rostok was installed (`hookCommandArgs` and
`runHookEntry` in `cli/deploy/hooks.ts`):

- **JSR install** (`deno install … jsr:@rostok/cli`): `deno run -A`
  on the hook's `https://` URL inside the package. Deno downloads any
  fully qualified import it needs.
- **The `rostok` binary**: the binary runs the hook itself, through
  the hidden `rostok __run-hook <file-url>` subcommand. It cannot
  download modules, so a hook can import only what was compiled into
  the binary (`scripts/release/compile.ts`: `cli/+main.ts` plus every
  file under `stacks/`).

A hook must work under both, which leaves these imports:

- **Relative imports** inside the stack's own directory. No import out
  of it: under a JSR install a relative parent import can't resolve
  from the package URL. See `stacks/traefik/` and `stacks/gatus/` for
  inlining a small shared helper instead.
- **`node:` built-ins**, such as `node:path` or `node:crypto`.
- **`npm:` packages the binary ships**, with a pinned version:
  rostok's own `npm:` entries in the `imports` of `deno.jsonc`, and
  what other catalog hooks import (`npm:yaml@2.8.2`,
  `npm:bcryptjs@3.0.3`). A version the binary lacks fails with
  "Could not find constraint 'yaml@2.7.0' in the list of packages".
- **No `jsr:` imports.** A `jsr:` import works under a JSR install but
  may fail in the binary with "Module not found", even one written
  exactly as in `deno.jsonc` (`jsr:@std/dotenv`) and every subpath
  (`jsr:@std/path@^1.1.4/join`). Use a `node:` built-in, a relative
  import or an `npm:` package at the binary's version instead.
- **Never an import-map name** like `"yaml"`: the import map does not
  apply to a hook run from its URL (`stacks/hook-imports.test.ts`
  enforces this and the stack-directory rule).

```ts
import { join } from "node:path"
import { parse } from "npm:yaml@2.8.2"
import { helper } from "./helper.ts"
```

The binary rewrites `import.meta.main`, `import.meta.url`,
`import.meta.filename` and `import.meta.dirname` to the hook's own
values, but not `import.meta.resolve`: there it throws
`Import "./x.ts" not a dependency`. Write
`new URL("./x.ts", import.meta.url)` instead. Only the hook file is
rewritten; a module it imports sees its own `import.meta` as usual.

**Environment.** A hook receives a filtered view of `.env`/`.env.root`
and the `envs` of `config.json` (below the server `.env`, as compose reads them):
only server-level keys (`DOMAIN`, `PROJECT`, ...) and keys carrying the
stack's own prefix (`stackKeyPrefix()` — `TRAEFIK_*` for the traefik
stack) reach it; everything else is dropped. One exception: a key that also
carries the longer prefix of another known stack (one in `config.json`, a
folder in the project's `stacks/`, or the catalog) belongs to that stack and
is dropped too, so `TRAEFIK_EXTRA_*` never reaches traefik's hooks. A value's own quotes are
stripped once on the way in (`KEY="has a space"` in `.env` arrives as
`has a space`, no quotes) — the same thing docker compose's `env_file`
and Deno's `--env-file` do when they load a `.env`, so a hook sees
exactly what its container sees. A `$` arrives the way compose reads it
too: `KEY='p$ss'` arrives as `p$ss`, and so does `KEY=p$$ss`, since `$$`
is compose's escape for one `$` outside single quotes.

Plus the contract keys `SSH_ADDRESS`, `SSH_HOST`, `SSH_PORT`, `SSH_USER`,
`SSH_LOCAL`, `PATH_APPS`, `VOLUMES_PATH` (with any `${VAR}` in it expanded,
as deploy uses it) and `DEPLOY_AS`. `SSH_LOCAL=true` is set only when
the server is this machine, and a hook that runs `docker` refuses to run
without `SSH_HOST` or `SSH_LOCAL`. `SSH_HOST`/`SSH_PORT` are parsed once
from `SSH_ADDRESS` by deploy itself (`cli/deploy/hooks.ts`), so a hook
that needs to `ssh` into the target builds its own argv from
these instead of parsing `SSH_ADDRESS` (a hook must never read
`SSH_ADDRESS` at all — a catalog test enforces this):

```
-p <SSH_PORT>   # only when SSH_PORT is set — omit -p entirely otherwise
-o ConnectTimeout=10
-o BatchMode=yes
--
[<SSH_USER>@]<SSH_HOST>
<remote command...>
```

`SSH_PORT` is set only when `SSH_ADDRESS` carried an explicit port —
never a default. Passing `-p` unconditionally (e.g. defaulting to
`"22"`) would override a bare `ssh_config` alias's own non-default
`Port` directive, so a hook must add `-p` only when `SSH_PORT` is
non-empty, and should validate it as digits 1-65535 before use (see
any catalog hook's `after.deploy.ts` for the pattern — `stalwart`,
`caldiy`, `open-webui`, `syncthing`, `traefik` and `gatus` all build
their ssh argv this way). For an alias target, a hook logs in as
`SSH_USER@<alias>`: `server create` writes `SSH_USER` from the alias
login's own `id -un` when the address has no `user@` part, so the two
already agree — deploy also refuses to proceed if a `user@host` form
`SSH_ADDRESS` ever disagrees with `SSH_USER`.

`-A` means a hook is fully trusted code — read/write/net/run/env, no
sandbox — the same trust a `+meta.ts` or `backup.ts` already gets; it
is not sandboxed against the `.env`/`.env.root` content it's handed.

**Termination.** `rostok deploy` signals a hook (SIGTERM, then SIGKILL
if it doesn't exit) on Ctrl-C, `kill`, Ctrl-\\ or a closed terminal. When the Deno build and OS
support it, the hook runs as its own process group and the WHOLE group
gets signalled — a child process the hook itself spawned (a
long-running build, a database migration) is reached automatically.
When that isn't available, only the hook's own process is signalled —
**a hook that spawns a child process of its own must forward SIGTERM
to it** (and exit once that child does), or that child is orphaned on
an interrupted deploy. A hook that only runs short-lived commands and
waits for them to finish (the common case — `docker`, `curl`, a
one-shot script) needs no special handling; this only matters for a
hook that starts something long-running and returns before it's done.

**What an interrupted deploy leaves.** Deploy stages a plaintext copy
of `.env` and `.env.root` in a private `rostok-deploy-*` folder under
`$TMPDIR` and removes it on success, failure, Ctrl-C, `kill`, Ctrl-\\
and a closed terminal. Nothing can run on `kill -9`, an out-of-memory
kill or a power loss: the folder (mode 0700) stays until the system
clears `$TMPDIR`, usually at the next reboot.

**No terminal.** A hook in its own process group has no controlling
terminal, so it can't prompt. An `ssh` call in a hook that would ask for
a host key or a passphrase fails instead of asking: pass
`-o BatchMode=yes` so it fails fast with a clear error. The deploy has
already connected to the server once before any hook runs, so the host
key is normally known by then.

---

## `README.md`

A short doc with:

- **What it does** — one paragraph
- **Configuration** — list of variables (with `+meta.ts` keys)
- **Setup** — any post-deploy steps (e.g., "create admin user")
- **Troubleshooting** — common errors

Two paragraphs minimum. Don't paste the full Traefik label block.

---

## `+meta.ts` (rostok v1 schema)

Declares what variables the CLI needs to prompt for. Generic, no
real values.

```ts
import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "myservice",
  description: "What this service does in one sentence",
  category: "data",                          // for `rostok stack list` grouping
  variables: [
    {
      key: "IMAGE_TAG",
      default: "1.2.3",
      required: false,
    },
    {
      key: "MYSERVICE_ADMIN_USER",
      question: "Admin username?",
      default: "admin",
      required: true,
    },
    {
      key: "MYSERVICE_ADMIN_PASSWORD",
      question: "Admin password?",
      default: () => generatePassword(24),
      required: true,
      secret: true,
    },
  ],
} satisfies StackMeta
```

### Rules

- **Every `required: true` variable has a `default`** — non-interactive
  mode fails loud if missing.
- **Secrets are `secret: true`** — never echoed, never logged,
  encrypted via age64.
- **`default: () => generatePassword(N)`** for secrets — uses
  `crypto.getRandomValues`, not `Math.random`.
- **`IMAGE_TAG` is a regular variable** — not a separate `defaults`
  block. Always `required: false`.
- **Only server-level placeholders** — a string `default` may refer to
  `${SERVER_NAME}`, `${DOMAIN}`, `${TIMEZONE}`, `${PUID}`, `${PGID}`,
  `${VOLUMES_PATH}` and any `${PATH_<NAME>}`; they are resolved from
  the server's `.env` before stack vars. Any other reference fails
  validation (`EXACT_REFS` in `cli/defaults.ts`).

### File mounts (`fileMounts`)

Deploy treats every `${VOLUMES_PATH}/...` path in `compose.yml` as a
folder: it creates it and chowns it to `PUID:PGID`. A volume that is a
single file, such as Traefik's certificate store, must be listed in
`fileMounts`, relative to `VOLUMES_PATH`:

```ts
export default {
  // ...
  fileMounts: ["traefik/letsencrypt/acme.json"],
} satisfies StackMeta
```

Deploy never creates a file mount and never targets it with mkdir or
chown. Early in the deploy, in a read-only call, it checks that each
file mount the compose files use is already a regular file. It stops
with a clear message otherwise, before stale cleanup, file sync or any
container change. By then only the preflight has written to the server:
it creates `PATH_APPS`, `PATH_APPS/stacks` and `VOLUMES_PATH` when they are missing. Deploy
never creates the file for you either: Docker would mount a folder in
place of a missing file, so deploy the stack that writes the file (here
Traefik) first. If the stack is already in `config.json`, deploy only
Traefik with `rostok deploy <server> traefik`, let it start, then deploy
everything.

Deploy reads `fileMounts` from the project's own `stacks/<name>/+meta.ts`
when there is one, otherwise from the bundled catalog. The installed
rostok CLI imports a project's own `+meta.ts` without the project's
`deno.jsonc`, so a bare `"@rostok/cli"` import works there only as
`import type`; import values such as `generatePassword` from
`"jsr:@rostok/cli/lib"`.

### Keeping a folder's owner (`keepOwner`)

Deploy chowns every volume folder that is not owned by `PUID:PGID` to
`PUID:PGID`, on every deploy, even when the container is not recreated.
A database or service that runs as its own user (postgres, mariadb,
redis, memos) breaks under that: after a `chown -R` every new connection
to a running Postgres fails with "Permission denied" while the container
still shows "Up". List such folders in `keepOwner`, relative to
`VOLUMES_PATH`:

```ts
export default {
  // ...
  keepOwner: ["gitea/postgres"],
} satisfies StackMeta
```

Deploy creates a missing keep-owner folder (owned by the deploy user, or
root through `sudo -n`) but never chowns it, so the image sets the owner
on first start. It still refuses a path that leaves `VOLUMES_PATH`
through a symlink. Each entry must match the path after `${VOLUMES_PATH}/`
in `compose.yml`; a test in `stacks/meta.test.ts` checks it. A stack
whose data folder the container writes as `PUID:PGID` (it takes `PUID`
and `PGID` or `user:`) needs nothing here. Deploy reads `keepOwner` from
the same `+meta.ts` as `fileMounts`.

An image that runs as a fixed user and never sets the owner itself
(Healthchecks runs as `user: "999:999"` and only writes `/data`) cannot
start in a folder the deploy user owns. Name that folder's owner in
`owner` instead of `keepOwner`:

```ts
export default {
  // ...
  owner: { "healthchecks": "999:999" },
} satisfies StackMeta
```

Deploy chowns the folder to that numeric `uid:gid` only when it creates
it, and never chowns it after that, so existing data keeps its owner.
When two stacks on one server name the same folder with different
owners, deploy refuses and names both stacks, the folder and both owners.

---

## Verify before opening a PR

```bash
deno task check                  # lint + fmt + type-check + tests
deno task ts:check                   # type-check stacks/<name>/*.ts
deno task fmt:check                  # format
```

CI (`.woodpecker.yml`) runs `deno task check` on every pull request into
main, every push to main and every `v*` tag. A branch builds only once its PR
is open. A failing check blocks merge.

For visual review, add the stack to a throwaway rostok project with
the CLI from your checkout (`deno run -A <checkout>/cli/+main.ts stack
add <name> -s <server> -n`; the steps are under "Local stack testing" in
[contributing.md](contributing.md)) and inspect the `.env` it writes
(don't commit it — it's gitignored).

---

## Open the PR

- Branch: `feat/<stack>-stack` or `feat/add-<stack>`
- Title: `feat(stacks): add <stack>`
- PR body: link the issue, list files added, paste the relevant
  checklist items above
- Reference: `Closes #N` if there is an issue, or just describe the
  motivation

The reviewer will check:
- `hl-` prefix on container + Traefik
- No hardcoded secrets, domains, IPs
- `+meta.ts` defaults are sensible
- `backup.ts` present if stateful
- README is useful
- `deno task check` passes
