// Volume-directory provisioning (#206 deploy side).
//
// `generateVolumeCreationScript` used to chown to a user *name* and
// swallow failures (`|| true`, `2>/dev/null`) — a `chown` failure left
// directories owned by `root`, Traefik couldn't write `acme.json`, and
// deploy still printed "Volume directories created". It now chowns to
// `PUID:PGID` (the IDs the containers actually run as) and fails the
// deploy loudly, with the remote error, when mkdir or chown fails. The
// caller decides whether `sudo -n` is needed from the remote's actual
// `id -u` (see docker-preflight.ts's `needsRemoteSudo`), not from the
// SSH_USER string — `ssh root@host` logs in as root regardless of what
// SSH_USER says. A missing passwordless-sudo rule then surfaces as a
// clear deploy error instead of a silent permission failure.
//
// Every value below comes from `.env` or a compose file, so it's quoted
// with `shQuote` (single quotes) before going into the remote script —
// double quotes would still let `$(...)`/backticks run.
//
// (#249) A deploy user that isn't root runs `sudo -n` only for a folder
// that is missing or not owned by `PUID:PGID` yet. A folder that already
// exists with the right owner needs no change, so a user without
// passwordless sudo can still deploy a stack whose volume folders were
// prepared once by an admin.
//
// (#250) A volume path with a `..` component, or one that doesn't stay
// strictly inside VOLUMES_PATH, is refused: it would otherwise reach
// `sudo chown -R` and could take over any folder on the server, such as
// `/etc`.
//
// (#257) The `..` check above reads only the path text. A folder partway
// along the path can still be a symlink on the server, and `mkdir -p` or
// `chown -R` would follow it out of VOLUMES_PATH. Before either runs,
// the generated script resolves the path on the server: it finds the
// deepest part of the path that already exists, resolves it with
// `cd -P` + `pwd -P` (POSIX, so busybox, dash, bash and zsh all behave
// the same, unlike `realpath -m`, which busybox lacks), and refuses the
// path unless the result stays strictly inside the resolved
// VOLUMES_PATH. mkdir and chown then act on that resolved path, and the
// path is resolved and checked again between mkdir and chown, all in the
// same remote shell. For a deploy user that isn't root, the check runs
// inside the same `sudo -n sh -c` as the mkdir and chown it guards: with
// the user's own rights, `cd` fails on a folder it may not enter (umask
// 027, a PUID-owned mode-700 folder) that sudo can still create or chown.
// The paths reach that `sh -c` as positional arguments, never inside the
// script text.
//
// (#266) That `sh -c` script is about 1,300 bytes. The remote script
// assigns it once to a shell variable, single-quoted so nothing in it is
// expanded, and every folder passes `"$variable"` to `sh -c`. Repeating
// the text for every folder made the remote script pass 128 KiB, the
// Linux limit for one argument, at about 90 folders, and ssh did not start.
// The file mount check does the same (#450). Since #436 the remote script
// itself travels on ssh's stdin (exec.ts's runRemoteShell), so its size no
// longer depends on any argument limit; only each `sudo -n sh -c` call is
// an argument list, and that stays the same size whatever the folder count.
//
// (#258) A stack's `+meta.ts` can declare `fileMounts`: volume paths
// that are files, such as traefik's `acme.json`. The volume script never
// targets them with mkdir or chown. `generateFileMountCheckScript`
// checks, in a separate read-only call that deploy makes before stale
// cleanup, file sync or any container change, that each one is a
// regular file, and deploy stops otherwise: Docker creates a folder in
// place of a missing bind-mount source, so skipping a missing file would
// still end with a folder named `acme.json`.

import { shQuote } from "./exec.ts"
import { UserError } from "../errors.ts"
import { pathComponents } from "../server-keys.ts"
import { type StackMeta, validateStackMeta } from "../stack-meta.ts"
import { type CatalogEntry, loadCatalog } from "../catalog.ts"

/**
 * Throw a UserError unless `path` is a real subfolder of `volumesPath`:
 * no `..` component anywhere, and inside `volumesPath` (never equal to
 * it) after normalising doubled slashes and `.` segments.
 */
function assertInsideVolumesPath(path: string, volumesPath: string): void {
  const components = path.split("/")
  if (components.includes("..")) {
    throw new UserError(
      `volume path "${path}" contains a ".." component — a compose volume must stay inside ` +
        `VOLUMES_PATH (${volumesPath}). Fix the stack's compose.yml or the variable it uses.`,
    )
  }
  const base = pathComponents(volumesPath)
  const target = pathComponents(path)
  const inside = target.length > base.length && base.every((c, i) => target[i] === c)
  if (!inside) {
    throw new UserError(
      `volume path "${path}" is not a subfolder of VOLUMES_PATH (${volumesPath}). ` +
        `Fix the stack's compose.yml or the variable it uses.`,
    )
  }
}

/**
 * Extract every `${VOLUMES_PATH}/...` reference from a set of compose
 * files. Throws a UserError for a path that would leave VOLUMES_PATH
 * (see `assertInsideVolumesPath`), before any command is built from it.
 */
export function extractVolumePaths(
  composeContents: string[],
  env: Record<string, string>,
): string[] {
  const volumePaths: Set<string> = new Set()

  for (const content of composeContents) {
    // Comments only describe paths, and a path never holds whitespace: without
    // both rules a comment such as "at ${VOLUMES_PATH}/app (gitignored)" ran on
    // to the next line's colon and became a volume folder.
    const code = content.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n")
    const volumeMatches = code.matchAll(/\$\{VOLUMES_PATH\}\/([^:\s]+):/g)

    for (const match of volumeMatches) {
      const volumeSubPath = match[1]
      const expandedPath = volumeSubPath.replace(/\$\{([^}]+)\}/g, (_m, varName) => {
        return env[varName.trim()] || `\${${varName}}`
      })
      const volumesPath = env["VOLUMES_PATH"] || "${VOLUMES_PATH}"
      const fullPath = `${volumesPath}/${expandedPath}`
      assertInsideVolumesPath(fullPath, volumesPath)
      volumePaths.add(fullPath)
    }
  }

  return Array.from(volumePaths)
}

/**
 * How to fix a local `+meta.ts` that fails to import. The installed
 * rostok CLI imports it without the project's `deno.jsonc`, so a bare
 * `@rostok/cli` import resolves only when it is `import type` (erased
 * at run time); a value such as `generatePassword` must come from the
 * full JSR specifier.
 */
const META_IMPORT_HINT = `A project's own +meta.ts is imported without the project's deno.jsonc: ` +
  `use \`import type\` for "@rostok/cli", and import values such as generatePassword ` +
  `from "jsr:@rostok/cli/lib".`

/**
 * The `fileMounts` a stack declares in its `+meta.ts`, relative to
 * VOLUMES_PATH. `files` is the stack's resolved deploy files
 * (stack-files.ts): a local `stacks/<name>/+meta.ts` is imported from
 * there; a stack without one uses the bundled catalog's `+meta.ts`, and
 * a stack in neither has no file mounts. A local `+meta.ts` that fails
 * to load falls back to the catalog's with a warning, or throws a
 * UserError for a stack the catalog doesn't know: guessing "no file
 * mounts" there could turn a file mount into a folder.
 */
export function loadStackFileMounts(
  stackName: string,
  files: Map<string, string>,
): Promise<string[]> {
  return loadMetaList(stackName, files, "fileMounts")
}

/**
 * The `keepOwner` folders a stack declares in its `+meta.ts`, relative
 * to VOLUMES_PATH (#312). Loaded like `loadStackFileMounts`; a local
 * `+meta.ts` that fails to load falls back to the catalog's, or throws
 * for a stack the catalog doesn't know: guessing "none" there could
 * chown a running database's folder.
 */
export function loadStackKeepOwner(
  stackName: string,
  files: Map<string, string>,
): Promise<string[]> {
  return loadMetaList(stackName, files, "keepOwner")
}

/**
 * The `owner` map a stack declares in its `+meta.ts` (#509): folder,
 * relative to VOLUMES_PATH, to the `uid:gid` it gets when deploy creates
 * it. Loaded like `loadStackKeepOwner`.
 */
export async function loadStackOwner(
  stackName: string,
  files: Map<string, string>,
): Promise<Record<string, string>> {
  return (await loadDeployMeta(stackName, files, "owner"))?.owner ?? {}
}

async function loadMetaList(
  stackName: string,
  files: Map<string, string>,
  field: "fileMounts" | "keepOwner",
): Promise<string[]> {
  return (await loadDeployMeta(stackName, files, field))?.[field] ?? []
}

/**
 * The `+meta.ts` a deploy uses for a stack: the project's own
 * `stacks/<name>/+meta.ts` when `files` has one, else the bundled
 * catalog's, else undefined. A local `+meta.ts` that fails to load falls
 * back to the catalog's with a warning, or throws a UserError for a stack
 * the catalog doesn't know. `field` names what the caller reads from it,
 * for those two messages. `catalog` replaces the bundled catalog, for a
 * caller given a `--catalog` override.
 */
export async function loadDeployMeta(
  stackName: string,
  files: Map<string, string>,
  field: string,
  catalog?: CatalogEntry[],
): Promise<StackMeta | undefined> {
  const bundled = (catalog ?? loadCatalog()).find((e) => e.name === stackName)?.meta
  const catalogLabel = catalog ? "the catalog's" : "the bundled catalog's"
  const metaUrl = files.get("+meta.ts")
  if (!metaUrl) return bundled
  try {
    const mod = await import(metaUrl)
    return validateStackMeta(mod.default)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    if (!bundled) {
      throw new UserError(
        `could not load stacks/${stackName}/+meta.ts to read its ${field}: ${reason}. ` +
          META_IMPORT_HINT,
      )
    }
    console.warn(
      `Warning: could not load stacks/${stackName}/+meta.ts (${reason}); ` +
        `using ${catalogLabel} ${field} for ${stackName} instead. ${META_IMPORT_HINT}`,
    )
    return bundled
  }
}

/** What `generateVolumeCreationScript` needs to build the remote script. */
export interface VolumeScriptOptions {
  /** VOLUMES_PATH on the server; every path must resolve strictly inside it. */
  volumesPath: string
  /** Every volume path from the compose files (`extractVolumePaths`). */
  volumePaths: string[]
  /** Absolute paths of volumes that are files (from `fileMounts`), not folders. */
  fileMounts: string[]
  /**
   * Absolute paths of volume folders whose owner is kept (`keepOwner`, #312):
   * created when missing, never chowned. Optional: omitted means none.
   */
  keepOwner?: string[]
  /**
   * Absolute paths of volume folders mapped to the `uid:gid` they get when
   * the script creates them (`owner`, #509). Such a folder is also kept:
   * an existing one is never chowned. Optional: omitted means none.
   */
  owners?: Record<string, string>
  puid: string
  pgid: string
  /** True when the remote user isn't root, so mkdir/chown go through `sudo -n`. */
  needsSudo: boolean
}

/**
 * Shell functions for the volume script. `rostok_base_init V` resolves
 * VOLUMES_PATH into `rostok_base` and `rostok_prefix` (`rostok_base/`).
 * `rostok_resolve P` sets `rostok_real` to P's resolved path, or prints
 * why and fails when P would leave the resolved VOLUMES_PATH. Every
 * variable is quoted, so they behave the same in sh and in zsh, which
 * doesn't split words.
 */
const RESOLVE_FUNCTIONS = `rostok_base_init() {
  rostok_base=$(cd -P -- "$1" >/dev/null && pwd -P && echo x) || return 1
  rostok_base=\${rostok_base%x}
  rostok_base=\${rostok_base%?}
  case $rostok_base in /) rostok_prefix=/ ;; *) rostok_prefix=$rostok_base/ ;; esac
}
rostok_resolve() {
  rostok_d=$1
  while [ ! -e "$rostok_d" ] && [ ! -L "$rostok_d" ]; do
    rostok_up=\${rostok_d%/*}
    [ -z "$rostok_up" ] && rostok_up=/
    [ "$rostok_up" = "$rostok_d" ] && break
    rostok_d=$rostok_up
  done
  if [ ! -d "$rostok_d" ]; then
    printf 'rostok: volume path %s: %s is not a folder (a file, a broken symlink or missing), refusing to create or chown it\\n' "$1" "$rostok_d" >&2
    return 1
  fi
  rostok_real=$(cd -P -- "$rostok_d" >/dev/null && pwd -P && echo x) || return 1
  rostok_real=\${rostok_real%x}
  rostok_real=\${rostok_real%?}
  [ "$rostok_real" = / ] && rostok_real=
  rostok_real=$rostok_real\${1#"$rostok_d"}
  case $rostok_real in
    "$rostok_prefix"?*) return 0 ;;
  esac
  printf 'rostok: volume path %s resolves to %s, outside VOLUMES_PATH (%s), refusing to create or chown it\\n' "$1" "$rostok_real" "$rostok_base" >&2
  return 1
}`

/**
 * The script `sudo -n sh -c` runs for one folder: `$1` is the volume
 * path, `$2` the `uid:gid` owner, `$3` VOLUMES_PATH. A constant, so no
 * value from `.env` or a compose file is ever part of the script text.
 */
const SUDO_FOLDER_SCRIPT = `${RESOLVE_FUNCTIONS}
rostok_base_init "$3" && rostok_resolve "$1" && mkdir -p -- "$rostok_real" &&
rostok_resolve "$1" && chown -R "$2" -- "$rostok_real"`

/** Like `SUDO_FOLDER_SCRIPT` but never chowns: for a `keepOwner` folder (`$1`, `$3`). */
const SUDO_KEEP_SCRIPT = `${RESOLVE_FUNCTIONS}
rostok_base_init "$3" && rostok_resolve "$1" && mkdir -p -- "$rostok_real" &&
rostok_resolve "$1"`

/**
 * `rostok_create_owned P U:G` resolves P like `rostok_resolve`; when P does
 * not exist yet, it creates it and chowns that one folder (not
 * recursively, `-h` so a link swapped in is not followed) to U:G (#509).
 * An existing P is left as it is.
 */
const OWNED_FUNCTION = `rostok_create_owned() {
  rostok_resolve "$1" || return 1
  [ -e "$rostok_real" ] && return 0
  mkdir -p -- "$rostok_real" && rostok_resolve "$1" && chown -h "$2" -- "$rostok_real"
}`

/** For an `owner` folder: `$1` the path, `$2` its `uid:gid`, `$3` VOLUMES_PATH. */
const SUDO_OWNED_SCRIPT = `${RESOLVE_FUNCTIONS}
${OWNED_FUNCTION}
rostok_base_init "$3" && rostok_create_owned "$1" "$2"`

/** Prints why and fails unless `$1` is a regular file. */
const FILE_FUNCTION = `rostok_file() {
  [ -f "$1" ] && return 0
  if [ -e "$1" ] || [ -L "$1" ]; then
    printf 'rostok: file mount %s exists but is not a regular file. Remove it (an older deploy may have created it as a folder), then deploy again\\n' "$1" >&2
  else
    printf 'rostok: file mount %s does not exist yet. Deploy the stack that creates it first, then deploy again (rostok never creates it: Docker would mount a folder in its place)\\n' "$1" >&2
  fi
  return 1
}`

/**
 * Shell function for a user that isn't root: test file mount `$1` with the
 * user's own rights, then through `sudo -n` and `$rostok_sudo_file`. That
 * script exits 3 after it printed why the file is wrong; any other failure
 * means sudo itself refused (#267), so this prints the path and the reason
 * instead of leaving only sudo's own "a password is required".
 */
const SUDO_FILE_FUNCTION = `rostok_file_sudo() {
  [ -f "$1" ] && return 0
  sudo -n sh -c "$rostok_sudo_file" sh "$1"
  rostok_rc=$?
  [ "$rostok_rc" = 0 ] && return 0
  [ "$rostok_rc" = 3 ] || printf 'rostok: file mount %s is missing or not readable without sudo, and sudo -n failed (exit %s). Check that the file exists, or give the deploy user passwordless sudo, then deploy again\\n' "$1" "$rostok_rc" >&2
  return 1
}`

/** `path` normalised for comparison: doubled slashes and `.` segments dropped. */
export function pathKey(path: string): string {
  return pathComponents(path).join("/")
}

/**
 * Throw a UserError when a volume folder is a strict parent of a `keepOwner`
 * folder, or sits inside one: the parent's `chown -R` would reach the folder
 * whose owner must stay (#324), and so would the chown of a volume nested in
 * it (#335). A volume equal to the keep-owner folder is the normal case.
 * Compared by path segments, so `/v/git` is no parent of `/v/gitea/db` and
 * `/v/gitea/db2` is not inside `/v/gitea/db`. Deploy calls it before any
 * remote command; the script generator calls it too, so no caller can build
 * a script that chowns into a kept folder.
 */
export function assertKeepOwnerAndVolumesDoNotNest(
  volumePaths: string[],
  keepOwner: string[],
): void {
  for (const keep of keepOwner) {
    const kept = pathComponents(keep)
    for (const volume of volumePaths) {
      const parts = pathComponents(volume)
      if (parts.length < kept.length && parts.every((c, i) => kept[i] === c)) {
        throw new UserError(
          `volume "${volume}" contains the keep-owner folder "${keep}": chown -R on the volume ` +
            `would change the owner of "${keep}". Mount the two as siblings, or drop the ` +
            `parent volume, in the stack's compose.yml.`,
        )
      }
      if (parts.length > kept.length && kept.every((c, i) => parts[i] === c)) {
        throw new UserError(
          `volume "${volume}" is inside the keep-owner folder "${keep}": chown -R on the volume ` +
            `would change the owner of part of "${keep}". Mount the two as siblings, or drop the ` +
            `nested volume, in the stack's compose.yml.`,
        )
      }
    }
  }
}

/** The declared file mounts that a compose file actually mounts. */
function fileMountsInUse(volumePaths: string[], fileMounts: string[]): string[] {
  const declared = new Set(fileMounts.map(pathKey))
  return volumePaths.filter((p) => declared.has(pathKey(p)))
}

/**
 * Build the read-only remote script that checks every file mount a
 * compose file uses is already a regular file, or "" when there is none.
 * Deploy runs it before stale cleanup, file sync or any container change,
 * so a missing file stops the deploy before it touches a stack.
 *
 * A user that isn't root first tests the file with its own rights and
 * falls back to `sudo -n sh -c` (the path passed as `$1`) only when that
 * test fails, e.g. because a folder on the way is mode 700: it only reads.
 */
export function generateFileMountCheckScript(
  opts: Pick<VolumeScriptOptions, "volumePaths" | "fileMounts" | "needsSudo">,
): string {
  const mounts = fileMountsInUse(opts.volumePaths, opts.fileMounts)
  if (mounts.length === 0) return ""
  if (!opts.needsSudo) {
    return `${FILE_FUNCTION}\n${mounts.map((p) => `rostok_file ${shQuote(p)}`).join(" &&\n")}\n`
  }
  // The sudo script and its caller are defined once, like the volume script's (#266), so each
  // mount adds only its own line.
  const head = `rostok_sudo_file=${shQuote(`${FILE_FUNCTION}\nrostok_file "$1" || exit 3`)}\n` +
    SUDO_FILE_FUNCTION
  const body = mounts.map((p) => `rostok_file_sudo ${shQuote(p)}`).join(" &&\n")
  return `${head}\n${body}\n`
}

/**
 * Build the remote script that creates and chowns every volume folder
 * (every volume path except the file mounts) to `puid:pgid`. A folder in
 * `keepOwner` (#312) is created when missing and resolved like the rest,
 * but never chowned: a running database would lose access to its files. A
 * folder in `owners` (#509) is kept the same way, except that a folder the
 * script creates is chowned to its declared owner. Any failure
 * fails the whole script and its stderr reaches the caller: nothing is
 * hidden behind `|| true` or `2>/dev/null`.
 *
 * As root (`needsSudo` false), each folder is resolved and checked
 * (`rostok_resolve`, see the module comment), then gets `mkdir -p` and
 * `chown -R` on its resolved path.
 *
 * Otherwise each folder is wrapped as `( [ -d P ] && [ "$(stat -c %u:%g
 * P)" = U:G ] || sudo -n sh -c "$rostok_sudo_folder" sh P U:G V )`. The
 * script text is assigned to that variable once, at the top, so the remote
 * script grows by a few hundred bytes per folder, not by the whole check
 * script (#266). The first half is the
 * #249 fast path: a folder that already exists with the right owner
 * needs nothing privileged, so no check is needed either, and a user
 * without passwordless sudo can still deploy. Anything else runs the
 * check, mkdir and chown as root in one `sh -c` (`SUDO_FOLDER_SCRIPT`).
 * The subshell keeps the `&&` chain between paths intact: without it,
 * `a && [ -d P ] || b && c` would parse as `((a && [ -d P ]) || b) && c`,
 * and a failure of `a` would run `b` instead of stopping (the same reason
 * #248 wrapped the VOLUMES_PATH mkdir in docker-preflight.ts).
 */
export function generateVolumeCreationScript(opts: VolumeScriptOptions): string {
  const owner = `${shQuote(opts.puid)}:${shQuote(opts.pgid)}`
  const base = shQuote(opts.volumesPath)
  const files = new Set(fileMountsInUse(opts.volumePaths, opts.fileMounts))
  const owners = new Map(
    Object.entries(opts.owners ?? {}).map(([path, id]) => [pathKey(path), id]),
  )
  const kept = [...(opts.keepOwner ?? []), ...Object.keys(opts.owners ?? {})]
  assertKeepOwnerAndVolumesDoNotNest(opts.volumePaths, kept)
  const keep = new Set(kept.map(pathKey))
  const folders = opts.volumePaths.filter((p) => !files.has(p))
  const ownerOf = (path: string) => owners.get(pathKey(path))
  const owned = folders.some((p) => ownerOf(p) !== undefined)
  if (!opts.needsSudo) {
    const steps = [`rostok_base_init ${base}`]
    for (const path of folders) {
      const p = shQuote(path)
      const r = `"$rostok_real"`
      const id = ownerOf(path)
      if (id !== undefined) {
        steps.push(`rostok_create_owned ${p} ${shQuote(id)}`)
        continue
      }
      const chown = keep.has(pathKey(path)) ? "" : ` && chown -R ${owner} -- ${r}`
      steps.push(`rostok_resolve ${p} && mkdir -p -- ${r} && rostok_resolve ${p}${chown}`)
    }
    const fns = owned ? `${RESOLVE_FUNCTIONS}\n${OWNED_FUNCTION}` : RESOLVE_FUNCTIONS
    return `${fns}\n${steps.join(" &&\n")}\n`
  }
  const isKept = (path: string) => keep.has(pathKey(path))
  // Each sudo script is defined once, and only when a folder uses it. `shQuote`
  // single-quotes the text, so the variable holds it byte for byte.
  const head: string[] = []
  if (folders.some(isKept)) {
    head.push(RESOLVE_FUNCTIONS, `rostok_sudo_keep=${shQuote(SUDO_KEEP_SCRIPT)}`)
  }
  if (folders.some((p) => !isKept(p))) {
    head.push(`rostok_sudo_folder=${shQuote(SUDO_FOLDER_SCRIPT)}`)
  }
  if (owned) head.push(`rostok_sudo_owned=${shQuote(SUDO_OWNED_SCRIPT)}`)
  const body = folders.map((path) => {
    const p = shQuote(path)
    const id = ownerOf(path)
    if (id !== undefined) {
      // Like a kept folder below: an existing one needs nothing privileged; a
      // missing one is created and chowned to its declared owner by sudo.
      return `( [ -d ${p} ] && [ ! -L ${p} ] && rostok_base_init ${base} && ` +
        `rostok_resolve ${p} || sudo -n sh -c "$rostok_sudo_owned" sh ${p} ${shQuote(id)} ${base} )`
    }
    if (isKept(path)) {
      // Never chowned, so an existing folder needs nothing privileged. The
      // resolve check still runs with the user's own rights: a symlinked
      // parent out of VOLUMES_PATH, or a folder the user cannot enter, falls
      // through to the sudo script, which refuses the first and handles the second.
      return `( [ -d ${p} ] && [ ! -L ${p} ] && rostok_base_init ${base} && ` +
        `rostok_resolve ${p} || sudo -n sh -c "$rostok_sudo_keep" sh ${p} ${owner} ${base} )`
    }
    // `[ ! -L ]`: `stat` without -L reads a symlink's own owner, so a
    // PUID-owned link to `/etc` would otherwise skip the sudo check.
    return `( [ -d ${p} ] && [ ! -L ${p} ] && [ "$(stat -c %u:%g -- ${p})" = ${owner} ] || ` +
      `sudo -n sh -c "$rostok_sudo_folder" sh ${p} ${owner} ${base} )`
  }).join(" &&\n") + "\n"
  return [...head, body].join("\n")
}
