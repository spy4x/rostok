// Runs a stack's before/after deploy hook per the hook contract (#203
// point 3):
//
//   `stacks/<name>/before.deploy.ts` and `after.deploy.ts` are standalone
//   Deno scripts. Deploy runs them with full permissions (`deno run -A`
//   under a JSR install; the binary, see below) FROM THEIR SOURCE
//   LOCATION — the file in a local `stacks/` folder, or the URL of the
//   file inside the installed package — never from a staging copy, with
//   cwd = the local staging directory. The hook receives every KEY IT'S
//   ENTITLED TO from `.env.root`, config.json `envs` and the server `.env`
//   (parsed by rostok, no `$` expansion; compose's `$$` escape and one
//   quote layer are decoded, #313) — see the allowlist below — plus
//   SSH_ADDRESS, SSH_HOST, SSH_PORT, SSH_LOCAL, SSH_USER, PATH_APPS,
//   VOLUMES_PATH (expanded, #657) and DEPLOY_AS (SSH_HOST/SSH_PORT: #229,
//   see the module comment further down; SSH_LOCAL: #450, in buildHookEnv).
//
//   The compiled rostok binary has no `deno run`: it starts itself with
//   the hidden `__run-hook <url>` subcommand instead, which imports the
//   hook as if `deno run` had started it (#528, `hookModuleSource`).
//
// `-A` means a hook is FULLY TRUSTED CODE: read/write/net/run/env, no
// sandbox. rostok runs it exactly the way it would run any other script
// checked into the catalog or a project's own `stacks/` — the same trust
// a `+meta.ts`, a `backup.ts` or `cli/` itself already gets. It is NOT
// sandboxed against the `.env`/`.env.root` content it's handed; treat a
// stack's hook with the same scrutiny as any other code you'd run
// locally with full permissions.
//
// Passing `env` as a plain object (instead of Deno's `--env-file`, which
// mangles `$`) is the fix for the traefik hook's htpasswd workaround —
// see stacks/traefik/before.deploy.ts's TRAEFIK_BASIC_AUTH_PASSWORD
// handling.
//
// (#217) One thing `.env`/`.env.root` content must NOT be allowed to
// do: steer which binary or script a hook's own tool invocations run.
// A shared `.env` with `PATH=/tmp/evil`, `BASH_ENV=configs/x.sh` or
// `SSH_ASKPASS=configs/x` (plus `SSH_ASKPASS_REQUIRE=force`) would
// silently redirect or hijack every subprocess a hook spawns.
//
// First fix: a deny-list of names ("PATH, HOME, LD_*, DENO_*, ...").
// It missed BASH_ENV/SSH_ASKPASS/GIT_SSH_COMMAND/RSYNC_RSH/PERL5OPT/
// PYTHONPATH — a list only ever covers the names someone thought of.
//
// Second fix (this one): flip a `.env`/`.env.root` key from
// deny-listed to ALLOW-LISTED. A key from those files reaches the hook
// only if it's a plain shell name AND it's a server key
// (`isServerKey()`, cli/server-keys.ts) or carries the hook's own
// stack's prefix (`stackKeyPrefix()`) — exactly the set #224 already
// requires every catalog hook/compose file to read from. Everything
// else from `.env`/`.env.root` is dropped, with a warning naming the
// file (never the value).
//
// Precedence between the deploying process's own environment and a
// `.env`/`.env.root` value depends on WHICH key it is (third pass,
// after review):
//   - Denied or not-allowed (dropped either way): the parent's own
//     value wins, if it has one — this is Option B's actual security
//     intent, so a name the shell already configures for some tool
//     can't be redirected by a value the hook isn't entitled to anyway.
//   - Allowed (a server key, or the hook's own stack's prefix): the
//     `.env`/`.env.root` value wins outright, even over a same-named
//     parent variable — a shell that happens to export `DOMAIN` or
//     `PROJECT` must not silently steer what a stack-owned key resolves
//     to; the deploy-time value is authoritative for those.
// (#234) A key that isn't allowed for the CURRENT stack but carries
// another stack's own prefix, and that other stack is also installed on
// this server, is dropped silently — no warning. This is the expected,
// correct case on any server with more than one stack (traefik's hook
// dropping librespeed's LIBRESPEED_* keys, say): the allow-list itself
// doesn't change (buildHookEnv still only ever hands a hook ITS OWN
// keys, proven by a test asserting the resolved hook env is unchanged),
// only the warning does.
// (#256) The same silent drop covers a key carrying the prefix of a
// catalog stack that is NOT installed here: `stack remove` keeps a
// removed stack's values in `.env` unless `--drop-env` is passed, so
// warning about them on every deploy, once per hook, only taught
// operators to ignore deploy warnings. A key matching no installed stack
// and no catalog stack (a typo, or a removed project-local stack) still
// gets one warning line naming it.
// A key that is not allowed and comes from `.env.root` is dropped
// silently too: that file holds project-wide settings for rostok itself
// (BACKUPS_PASSWORD, BACKUP_PATHS), never for a hook, so every deploy
// warned about them once per hook. A denied key still warns from either
// file.
//
// DENIED_ENV_KEY_NAMES/PREFIXES is a backstop that runs BEFORE the
// allowlist check: a stack whose own prefix happens to collide with a
// dangerous name (a stack literally named "ld" → prefix "LD_" → would
// otherwise allow "LD_PRELOAD") still gets it dropped.
//
// Also (per that same review): a hook run also SPAWNS under `setsid`
// when this Deno build and OS support process-group signalling, so
// SIGINT/SIGTERM reaches the hook's own children too — see
// process-registry.ts and docs/contributing/adding-services.md.
//
// (#229) SSH_HOST and SSH_PORT contract keys. Several hooks (syncthing,
// stalwart, caldiy, open-webui, plus traefik/gatus before this round)
// spawn `ssh` themselves to reach the deploy target — for a health
// check, a restart, a one-off remote command. Every one of them used to
// hand the raw SSH_ADDRESS string straight to `ssh`/`rsync`, which reads
// "host:port" as a literal (unresolvable) hostname the moment
// SSH_ADDRESS carries a port — a deploy that otherwise succeeds then
// fails inside that one hook. `buildHookEnv` now parses SSH_ADDRESS once
// with `parseSshAddress` (the same parser `cli/deploy/exec.ts` uses for
// rostok's own ssh/rsync calls) and sets:
//
//   - SSH_HOST — the bare host/ssh_config-alias, never the port.
//   - SSH_PORT — set ONLY when SSH_ADDRESS carries an explicit port
//     (never a default). A hook adds `-p <SSH_PORT>` to its ssh argv
//     only when SSH_PORT is non-empty, and validates it as digits
//     1-65535 before use (defense in depth: SSH_ADDRESS was already
//     validated once by parseSshAddress here, but a hook's own argv
//     builder re-checks anyway, since it's the last place before the
//     value reaches `ssh`). This mirrors `cli/deploy/exec.ts`'s own
//     `sshArgs()`, which deploy's core ssh/rsync calls already use — see
//     the Decision below for why.
//
// SSH_USER is unchanged: it was already a contract key sourced from
// resolveDeployEnv's own required SSH_USER (server create always writes
// one, whether typed separately or extracted from a `user@host`
// SSH_ADDRESS at server-create time) — not re-derived from SSH_ADDRESS
// here, so it's unaffected by whether THIS SSH_ADDRESS happens to embed
// a user. `cli/deploy/env.ts`'s `resolveDeployEnv` now also checks that
// SSH_USER agrees with the user part of SSH_ADDRESS when SSH_ADDRESS has
// one — a hook and deploy's own ssh calls must log in as the same user.
//
// Decision: SSH_PORT is set only for an explicit port, matching
// `sshArgs()`'s own rule for deploy's core ssh/rsync calls. An earlier
// version of this defaulted SSH_PORT to "22" and had every hook pass
// `-p 22` unconditionally, which would override a bare ssh_config
// alias's own non-default `Port` directive — the exact regression
// "an ssh_config alias target must keep working" warns against. Omitting
// `-p` when SSH_PORT is unset lets ssh consult `~/.ssh/config` for that
// alias, the same as before #229 and the same as every non-hook ssh call
// deploy makes.

import { dirname, fromFileUrl } from "@std/path"
import { encodeBase64 } from "@std/encoding/base64"
import { IMAGE_POLICY_KEY } from "../images/policy.ts"
import { loadCatalog } from "../catalog.ts"
import { decodeEnvValue } from "../env-files.ts"
import { UserError } from "../errors.ts"
import { isLocalSshAddress, isServerKey, parseSshAddress, stackKeyPrefix } from "../server-keys.ts"
import { setsidAvailable, supportsProcessGroupKill, trackChild } from "./process-registry.ts"

export interface HookContext {
  rootEnv: Record<string, string>
  serverEnv: Record<string, string>
  /** Path to the server `.env` that produced `serverEnv` — named in a dropped-key warning. */
  envPath: string
  /** Path to `.env.root` that produced `rootEnv` — named in a dropped-key warning. */
  rootEnvPath: string
  sshAddress: string
  sshUser: string
  pathApps: string
  deployAs: string
  /**
   * Every catalog stack name deployed on this server (config.json's full
   * list, not filtered down to a single-stack deploy) — #234. A key
   * dropped from `.env`/`.env.root` because it isn't THIS stack's own
   * (`isAllowedFileEnvKey` below) is still routine, not a warning, when
   * it carries another INSTALLED stack's prefix: e.g. librespeed's
   * `LIBRESPEED_*` keys reaching the traefik hook. Since #256 the same
   * holds for a bundled catalog stack that isn't installed (its values
   * kept by `stack remove`). Only a key matching no installed stack, no
   * catalog stack and no server key still gets a warning.
   */
  installedStackNames: string[]
  /**
   * The folder names in the project's `stacks/` (#475), installed or not. A folder that stays
   * after `stack remove` still names the stack whose keys `.env` may keep, so its keys never
   * reach a stack whose shorter prefix they also carry (see `buildHookEnv`).
   */
  projectStackNames?: string[]
  /**
   * The config.json `envs` keys the deploy added to the staging `.env`, with their `${VAR}`
   * filled in (#657). Compose reads them below the server `.env` and above `.env.root`, so a
   * hook sees them in the same order, through the same allowlist.
   */
  stackEnvs?: Record<string, string>
  /**
   * VOLUMES_PATH as deploy resolved it: `${VAR}` expanded and normalised (#657). Set as a
   * contract key, so a hook never reads the raw `.env` text as a path.
   */
  volumesPath?: string
}

/**
 * Every bundled catalog stack name (#256). A key carrying one of their
 * prefixes is dropped silently even when that stack is not installed on
 * this server: `stack remove` keeps a removed stack's values unless
 * `--drop-env` is passed, so those keys are there on purpose.
 */
const CATALOG_STACK_NAMES = loadCatalog().map((entry) => entry.name)

/**
 * Names/prefixes always dropped from `.env`/`.env.root` before the
 * allowlist check even runs — a backstop for the case where a stack's
 * own prefix would otherwise have allowed one of these through (see
 * the module comment). Each controls what a hook's own subprocess runs
 * (SSH_ASKPASS*, BASH_ENV, ENV, GIT_SSH*, GIT_ASKPASS,
 * GIT_PROXY_COMMAND, GIT_CONFIG_*, GIT_EXEC_PATH, RSYNC_RSH,
 * RSYNC_CONNECT_PROG, PERL5*, PYTHON*, NODE_OPTIONS, SHELLOPTS,
 * BASHOPTS, PS4, PROMPT_COMMAND, IFS, BASH_FUNC_*) or where it loads
 * code/binaries/config from (LD_*, DYLD_*, DENO_*, NPM_CONFIG_*,
 * DOCKER_HOST, DOCKER_CONFIG, XDG_CONFIG_HOME) — plus
 * PATH/HOME/USER/SHELL/SSH_AUTH_SOCK/TMPDIR/NODE_* from the original
 * deny-list, kept as a second layer even though the deploy process
 * always has those set.
 */
const DENIED_ENV_KEY_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "SSH_AUTH_SOCK",
  "TMPDIR",
  "SSH_ASKPASS",
  "SSH_ASKPASS_REQUIRE",
  "BASH_ENV",
  "ENV",
  // Redirects where a hook's own `jsr:` imports are fetched from.
  "JSR_URL",
  "GIT_ASKPASS",
  "GIT_PROXY_COMMAND",
  "GIT_EXEC_PATH",
  "RSYNC_RSH",
  "RSYNC_CONNECT_PROG",
  "NODE_OPTIONS",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "PROMPT_COMMAND",
  "IFS",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "XDG_CONFIG_HOME",
])
const DENIED_ENV_KEY_PREFIXES = [
  "LD_",
  "DYLD_",
  "DENO_",
  "NPM_CONFIG_",
  "NODE_",
  "PYTHON",
  "PERL5",
  "GIT_SSH",
  "GIT_CONFIG_",
  "BASH_FUNC_",
]

/** True for a name/prefix always dropped from `.env`/`.env.root`, checked before the allowlist. Exported for tests. */
export function isDeniedEnvKey(key: string): boolean {
  return DENIED_ENV_KEY_NAMES.has(key) || DENIED_ENV_KEY_PREFIXES.some((p) => key.startsWith(p))
}

/** A plain shell identifier — nothing a shell, `exec.getenv`, etc. would read specially in the name itself. */
const PLAIN_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * True when `key` may reach a hook from `.env`/`.env.root`: a plain
 * shell name that's either a server key or carries `stackName`'s own
 * prefix. #224 already requires every catalog compose file/hook to
 * read only names in this set, so nothing legitimate is cut off.
 */
function isAllowedFileEnvKey(key: string, stackName: string): boolean {
  if (!PLAIN_ENV_KEY_PATTERN.test(key)) return false
  return isServerKey(key) || key.startsWith(stackKeyPrefix(stackName))
}

export interface HookEnvResult {
  env: Record<string, string>
  /** Human-readable lines describing what was dropped, and from where — never a value. */
  warnings: string[]
}

/** Strip ASCII control characters (including DEL) from `s` before it goes into a log line or error message — a key name is untrusted input too. */
function sanitizeForLog(s: string): string {
  // deno-lint-ignore no-control-regex
  return s.replace(/[\x00-\x1f\x7f]/g, "")
}

/**
 * Build the environment a hook subprocess runs with.
 *
 * Starts from the deploying process's own real environment (a hook's
 * tool calls always resolve real binaries/caches this way). Then, for
 * each `.env.root`/server-`.env` key:
 *
 * - Denied (DENIED_ENV_KEY_NAMES/PREFIXES backstop) or not allowed
 *   (not a plain-shell-named server key or `stackName`'s own prefix):
 *   dropped. The PARENT PROCESS's own value for that name, if any,
 *   still wins here — that's Option B's actual security intent: a name
 *   the shell already configures (a tool's own env var, PATH, ...)
 *   can never be redirected by a `.env`/`.env.root` value the hook
 *   isn't entitled to anyway.
 * - Allowed (a server key, or carries `stackName`'s own prefix and no
 *   longer prefix of another known stack, #475): the
 *   `.env`/`.env.root` VALUE WINS, even over a same-named parent
 *   variable — a shell that happens to export `DOMAIN` or `PROJECT`
 *   must not silently steer what stack-owned keys a hook sees; the
 *   deploy-time value is authoritative there. It is decoded once
 *   (`decodeEnvValue`: one quote layer, compose's `$$` escape) before it
 *   reaches the hook's env — a
 *   `.env` value keeps its quotes on disk (#226), but docker compose's
 *   `env_file` and Deno's `--env-file` both strip them when they
 *   actually load the file, so a hook (which reads the same values a
 *   container does) needs the same treatment to see what its container
 *   sees.
 *
 * The contract keys (SSH_ADDRESS/SSH_USER/PATH_APPS/DEPLOY_AS) are set
 * last, unconditionally, from rostok's own validated values.
 */
export function buildHookEnv(
  ctx: HookContext,
  stackName: string,
  processEnv: Record<string, string>,
): HookEnvResult {
  const stackEnvs = ctx.stackEnvs ?? {}
  const fromFiles = { ...ctx.rootEnv, ...stackEnvs, ...ctx.serverEnv }
  const resolved: Record<string, string> = { ...processEnv }
  const deniedWarnings: string[] = []
  const droppedByFile = new Map<string, string[]>() // file path -> dropped key names
  const knownStackNames = [
    ...ctx.installedStackNames,
    ...(ctx.projectStackNames ?? []),
    ...CATALOG_STACK_NAMES,
  ]
  const ownPrefix = stackKeyPrefix(stackName)
  // #475: deploy refuses two configured stacks whose prefixes nest (#465), but `.env` can still
  // hold keys of a nested-name stack from before that, such as TRAEFIK_EXTRA_* next to traefik.
  // A key carrying a longer prefix of another known stack is that stack's, never this one's.
  const longerPrefixes = knownStackNames
    .filter((other) => other !== stackName)
    .map(stackKeyPrefix)
    .filter((prefix) => prefix.length > ownPrefix.length && prefix.startsWith(ownPrefix))

  for (const [key, value] of Object.entries(fromFiles)) {
    const source = key in ctx.serverEnv
      ? ctx.envPath
      : key in stackEnvs
      ? "config.json envs"
      : ctx.rootEnvPath
    if (isDeniedEnvKey(key)) {
      // The parent's own value (if any) already wins via the initial
      // spread above — only warn when this .env value would otherwise
      // have been the only source (nothing to warn about if the real
      // environment already had it, since the file's attempt changed
      // nothing).
      if (!(key in processEnv)) {
        deniedWarnings.push(
          `Warning: dropping ${sanitizeForLog(key)} from ${source} — always denied.`,
        )
      }
      continue
    }
    const ownedByLongerPrefix = !isServerKey(key) &&
      longerPrefixes.some((prefix) => key.startsWith(prefix))
    if (!isAllowedFileEnvKey(key, stackName) || ownedByLongerPrefix) {
      // #234: a key carrying another INSTALLED stack's own prefix is
      // routine — every stack's keys sit in the same server .env, and a
      // hook only ever gets its own. #256: so is one carrying a catalog
      // stack's prefix, installed or not (kept by `stack remove`). Only a
      // key matching neither (and no server key, already handled by
      // isAllowedFileEnvKey/isServerKey above) still warns.
      const ownedByAnotherStack = knownStackNames.some(
        (otherStack) => otherStack !== stackName && key.startsWith(stackKeyPrefix(otherStack)),
      )
      // IMAGE_POLICY is rostok's own setting in the same files: no hook
      // gets it, and it is no stray key to warn about.
      const rostokSetting = key === IMAGE_POLICY_KEY
      // `.env.root` is project-wide: rostok's own settings (BACKUPS_PASSWORD
      // for `rostok offline`, say), meant for no hook. Only a stray key in
      // the server `.env`, where stack keys live, is worth a warning.
      const projectWide = !(key in ctx.serverEnv)
      if (!(key in processEnv) && !ownedByAnotherStack && !rostokSetting && !projectWide) {
        const list = droppedByFile.get(source) ?? []
        list.push(sanitizeForLog(key))
        droppedByFile.set(source, list)
      }
      continue
    }
    // Allowed: the .env/.env.root value wins outright — decoded once
    // here, so the hook sees exactly what its own container would: one
    // quote layer stripped, and compose's `$$` read as one `$` (#313).
    // The email-mcp hook writes a password from here into its config.
    resolved[key] = decodeEnvValue(value)
  }

  const warnings: string[] = [...deniedWarnings]
  for (const [source, keys] of droppedByFile) {
    warnings.push(
      `Warning: dropped ${keys.length} key(s) from ${source} not meant for stack ` +
        `'${sanitizeForLog(stackName)}': ${keys.join(", ")}`,
    )
  }

  resolved.SSH_ADDRESS = ctx.sshAddress
  // #282: a local server (SSH_ADDRESS=local) has no ssh host. SSH_HOST
  // and SSH_PORT are deleted, never set to "local": a hook that runs
  // commands "locally if SSH_HOST is unset" (syncthing) then runs them
  // on this machine, and a hook that requires SSH_HOST fails with its own
  // "SSH_HOST not set" error instead of ssh-ing to a host named "local".
  const target = isLocalSshAddress(ctx.sshAddress) ? undefined : parseSshAddress(ctx.sshAddress)
  // #450: SSH_LOCAL=true says so explicitly. A catalog hook takes its local path only with it, and
  // refuses to run with neither SSH_HOST nor SSH_LOCAL, so a hook started by hand without SSH_HOST
  // never acts on this machine. Deleted for a remote server, so no `.env` value reaches a hook.
  if (target === undefined) {
    delete resolved.SSH_HOST
    resolved.SSH_LOCAL = "true"
  } else {
    resolved.SSH_HOST = target.host
    delete resolved.SSH_LOCAL
  }
  // Set only for an explicit port — never a default. Deleted rather than
  // left unset so an ambient SSH_PORT in the deploying process's own
  // shell can't leak through as if it were authoritative (see the
  // module comment's Decision above).
  if (target?.port !== undefined) {
    resolved.SSH_PORT = String(target.port)
  } else {
    delete resolved.SSH_PORT
  }
  resolved.SSH_USER = ctx.sshUser
  resolved.PATH_APPS = ctx.pathApps
  if (ctx.volumesPath) resolved.VOLUMES_PATH = ctx.volumesPath
  resolved.DEPLOY_AS = ctx.deployAs

  return { env: resolved, warnings }
}

/**
 * Run one hook script if `source` is defined (a stack without that hook
 * is a no-op). `source` is a file:// or https:// URL — `deno run -A`
 * accepts both directly.
 *
 * `stackName` is the CATALOG stack name — the only thing `buildHookEnv`
 * uses to compute the allowlist prefix (`stackKeyPrefix`). `label` is
 * what shows up in logs/errors, and defaults to `stackName`; a caller
 * running a SERVER-SPECIFIC override of a stack's hook (run-deploy.ts)
 * passes a distinguishing label like "traefik (server override)"
 * while still passing the real stack name "traefik" — passing that
 * label as `stackName` instead would compute the prefix for a
 * nonexistent stack called "traefik (server override)" and silently
 * drop every one of the real stack's own keys.
 *
 * Spawns the hook under `setsid` when available (and this Deno build's
 * `Deno.kill` accepts a negative pid — see process-registry.ts) so the
 * whole process TREE it starts can be signalled together on
 * SIGINT/SIGTERM, not just this one process — see
 * docs/contributing/adding-services.md for what a hook itself must do
 * when that isn't available.
 */
export async function runHook(
  kind: "before" | "after",
  stackName: string,
  source: string | undefined,
  stagingDir: string,
  ctx: HookContext,
  label: string = stackName,
): Promise<void> {
  if (!source) return

  const { env, warnings } = buildHookEnv(ctx, stackName, Deno.env.toObject())
  for (const warning of warnings) {
    console.error(`${warning} (${kind}.deploy.ts, stack '${label}')`)
  }

  console.log(`Running ${kind}.deploy.ts for stack ${label}...`)
  const useGroup = supportsProcessGroupKill() && await setsidAvailable()
  const hookArgs = hookCommandArgs(source, Deno.build.standalone)
  const command = useGroup
    ? new Deno.Command("setsid", {
      args: [Deno.execPath(), ...hookArgs],
      cwd: stagingDir,
      clearEnv: true,
      env,
      stdout: "inherit",
      stderr: "inherit",
    })
    : new Deno.Command(Deno.execPath(), {
      args: hookArgs,
      cwd: stagingDir,
      clearEnv: true,
      env,
      stdout: "inherit",
      stderr: "inherit",
    })
  const child = command.spawn()
  trackChild(child, useGroup)
  const output = await child.output()
  if (!output.success) {
    throw new UserError(`${kind}.deploy.ts failed for stack '${label}' (${source})`)
  }
  console.log(`✓ ${kind}.deploy.ts for ${label}`)
}

/**
 * Hidden subcommand the rostok binary runs a hook with: a compiled binary is no `deno` and has
 * no `run`, so it starts itself with this and the hook's URL instead.
 */
export const HOOK_SUBCOMMAND = "__run-hook"

/**
 * Arguments after the executable that run hook `source`: `run -A <source>` under `deno`, or
 * {@link HOOK_SUBCOMMAND} `<source>` when the executable is the compiled rostok binary.
 */
export function hookCommandArgs(source: string, standalone: boolean): string[] {
  return standalone ? [HOOK_SUBCOMMAND, source] : ["run", "-A", source]
}

/**
 * Turns a hook's source into a module that behaves as if `deno run` had started it, for
 * {@link runHookEntry}. A hook guards its work with `if (import.meta.main)`, which is false for
 * an imported module, so `import.meta.main` becomes `true`. The module is loaded from a `data:`
 * URL, so `import.meta.url`, `import.meta.filename` and `import.meta.dirname` become the hook's
 * own values, and relative import specifiers become absolute URLs next to the hook. Only the hook
 * file itself is rewritten; the modules it imports load as they are, with `import.meta.main`
 * false, as under `deno run`.
 */
export function hookModuleSource(code: string, sourceUrl: string): string {
  const url = new URL(sourceUrl)
  const filename = url.protocol === "file:" ? fromFileUrl(url) : undefined
  return code
    .replace(
      /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.\.?\/[^"']*)\2/g,
      (_m, lead: string, quote: string, spec: string) =>
        `${lead}${quote}${new URL(spec, url).href}${quote}`,
    )
    .replace(/\bimport\.meta\.main\b/g, "true")
    .replace(/\bimport\.meta\.url\b/g, JSON.stringify(url.href))
    .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(filename))
    .replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(filename && dirname(filename)))
}

/**
 * Runs the hook at `source` (a file:// URL) in this process, as `deno run -A <source>` would:
 * the entry point of {@link HOOK_SUBCOMMAND}. A hook's `Deno.exit(code)` ends the process with
 * that code; a thrown error ends it with code 1.
 */
export async function runHookEntry(source: string | undefined): Promise<void> {
  if (!source || !source.startsWith("file:")) {
    throw new UserError(`${HOOK_SUBCOMMAND} needs the file:// URL of a hook, got: ${source}`)
  }
  const code = await Deno.readTextFile(new URL(source))
  const module = hookModuleSource(code, source)
  const ext = source.endsWith(".js") ? "javascript" : "typescript"
  const bytes = new TextEncoder().encode(module)
  await import(`data:application/${ext};base64,${encodeBase64(bytes)}`)
}
