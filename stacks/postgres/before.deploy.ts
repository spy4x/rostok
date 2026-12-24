// before.deploy.ts — stops a deploy that would start Postgres 19 next to Postgres 18 (or older)
// data in `${VOLUMES_PATH}/postgres/data/<major>/docker` without `data/19/docker`. Also stops
// while `upgrade.sh`'s `.upgrade-incomplete` marker is present or while `POSTGRES_IMAGE_TAG`
// names Postgres 18 or older.

const UPGRADE_DOC = "https://github.com/spy4x/rostok/blob/main/docs/usage/postgres-upgrade.md"

/** Exit code of the check script when the deploy must stop. */
export const REFUSE = 3
/** Exit code of the check script when it cannot see into the stack folder. */
export const CANNOT_ENTER = 4
/** Exit code of the check script when an upgrade did not finish. */
export const INCOMPLETE = 5

/** Single-quote `value` for a POSIX shell. */
function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * The check run with the deploy user's own rights, as `sh -c <it> sh <stack folder>`. It reads
 * only folder names, so a user who cannot open the Postgres-owned data folder gets the right
 * answer. It exits CANNOT_ENTER when the deepest existing folder on the path cannot be entered,
 * when `data` cannot be listed, or when a `<major>` folder inside `data` cannot be entered;
 * INCOMPLETE on upgrade.sh's marker; REFUSE when any `<major>/docker` with major < 19 exists
 * without `data/19/docker`; and 0 otherwise.
 */
const CHECK = [
  `p=$1`,
  `while [ ! -e "$p" ]; do p=$(dirname -- "$p"); done`,
  `[ -d "$p" ] && [ -x "$p" ] || { echo "cannot enter $p" >&2; exit ${CANNOT_ENTER}; }`,
  `q=$1/data`,
  `[ ! -e "$q" ] || { [ -x "$q" ] && ls -A -- "$q" >/dev/null 2>&1; } ||`,
  `  { echo "cannot read $q" >&2; exit ${CANNOT_ENTER}; }`,
  `[ ! -e "$q/.upgrade-incomplete" ] || exit ${INCOMPLETE}`,
  `if [ -d "$q/19" ]; then`,
  `  [ -x "$q/19" ] || { echo "cannot enter $q/19" >&2; exit ${CANNOT_ENTER}; }`,
  `  [ -d "$q/19/docker" ] && exit 0`,
  `fi`,
  `for d in "$q"/*; do`,
  `  [ -d "$d" ] || continue`,
  `  m=$(basename -- "$d")`,
  `  case "$m" in *[!0-9]*|"") continue ;; esac`,
  `  [ -x "$d" ] || { echo "cannot enter $d" >&2; exit ${CANNOT_ENTER}; }`,
  `  [ "$m" -lt 19 ] && [ -d "$d/docker" ] && exit ${REFUSE}`,
  `done`,
  `exit 0`,
].join("\n")

/**
 * A POSIX shell script that runs CHECK on `<volumes>/postgres` and exits with its code. A deploy
 * user that is not root and cannot enter or list a folder repeats it through `sudo -n`; when sudo
 * fails too, the exit code is sudo's, never 0.
 */
export function buildCheckScript(volumesPath: string): string {
  return [
    `check=${shQuote(CHECK)}`,
    `dir=${shQuote(`${volumesPath}/postgres`)}`,
    `sh -c "$check" sh "$dir"; code=$?`,
    `if [ "$code" = ${CANNOT_ENTER} ] && [ "$(id -u)" != 0 ]; then`,
    `  sudo -n sh -c "$check" sh "$dir"; code=$?`,
    `fi`,
    `exit "$code"`,
  ].join("\n")
}

/** The message a refused deploy prints. */
export function refusal(volumesPath: string): string {
  const dir = `${volumesPath}/postgres/data`
  return [
    `postgres: ${dir} holds data from Postgres 18 or older, and ${dir}/19/docker does not exist.`,
    `This version runs Postgres 19 in ${dir}/19/docker and would start with an empty database.`,
    `Move the data first, on the server, while the old version still runs:`,
    `  sudo sh upgrade.sh ${volumesPath} postgres`,
    `Then deploy again. Steps and where to get upgrade.sh: ${UPGRADE_DOC}`,
  ].join("\n")
}

/** The message a deploy prints when upgrade.sh's marker is there. */
export function incomplete(volumesPath: string): string {
  const dir = `${volumesPath}/postgres/data`
  return [
    `postgres: an upgrade to Postgres 19 did not finish: ${dir}/.upgrade-incomplete`,
    `exists, so ${dir} may hold only part of the data. Run the upgrade again on the`,
    `server; it says how to put the old data back first:`,
    `  sudo sh upgrade.sh ${volumesPath} postgres`,
    `Steps: ${UPGRADE_DOC}`,
  ].join("\n")
}

/**
 * The message when `tag` names Postgres 18 or older (`18`, `18.7-alpine`, `18.7@sha256:...`), or
 * undefined. A tag with no leading major, such as `latest`, passes.
 */
export function oldTagRefusal(tag: string | undefined): string | undefined {
  const major = Number(tag?.match(/^(\d+)/)?.[1] ?? NaN)
  if (!(major < 19)) return undefined
  return [
    `postgres: POSTGRES_IMAGE_TAG=${tag} names Postgres ${major}. This version of the stack needs`,
    `Postgres 19 or later: an older image would start a second, empty database in the data folder.`,
    `Set POSTGRES_IMAGE_TAG to a 19 tag such as 19.0-alpine, or remove it to use the default.`,
    `If the stack already holds data, upgrade it first: ${UPGRADE_DOC}`,
  ].join("\n")
}

/** Digits only, 1-65535 — the same range cli/server-keys.ts's parseSshAddress enforces. */
function isValidPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false
  const n = Number(port)
  return n >= 1 && n <= 65535
}

/**
 * The program and argv that run `script` on the deploy target: `sh -c` on this machine when
 * `host` is unset (a local server), `ssh [-p <port>] -o ConnectTimeout=10 -o BatchMode=yes --
 * [user@]host <script>` otherwise. Throws on a bad `port`. Exported for tests — no I/O.
 */
export function buildCommand(
  host: string | undefined,
  port: string | undefined,
  user: string | undefined,
  script: string,
): { cmd: string; args: string[] } {
  if (!host) return { cmd: "sh", args: ["-c", script] }
  if (port !== undefined && !isValidPort(port)) {
    throw new Error(`invalid SSH_PORT "${port}": expected digits 1-65535`)
  }
  const target = user ? `${user}@${host}` : host
  const portArgs = port !== undefined ? ["-p", port] : []
  const args = [...portArgs, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", "--", target]
  return { cmd: "ssh", args: [...args, script] }
}

/**
 * The deploy target's ssh host, or undefined on a local server. The local path is taken only
 * when deploy says the server is local (SSH_LOCAL=true, cli/deploy/hooks.ts).
 */
export function deployTargetHost(env: (key: string) => string | undefined): string | undefined {
  const host = env("SSH_HOST") || undefined
  if (host !== undefined || env("SSH_LOCAL") === "true") return host
  throw new Error(
    "SSH_HOST is not set and SSH_LOCAL is not true: run this hook through rostok deploy",
  )
}

/** Runs the check on the deploy target; returns the message to fail with, or undefined. */
export async function check(env: (key: string) => string | undefined): Promise<string | undefined> {
  const oldTag = oldTagRefusal(env("POSTGRES_IMAGE_TAG"))
  if (oldTag) return oldTag
  const volumesPath = env("VOLUMES_PATH")
  if (!volumesPath) return "VOLUMES_PATH is not set"
  const script = buildCheckScript(volumesPath)
  const { cmd, args } = buildCommand(
    deployTargetHost(env),
    env("SSH_PORT"),
    env("SSH_USER"),
    script,
  )
  const out = await new Deno.Command(cmd, { args, stdin: "null", stdout: "null", stderr: "piped" })
    .output()
  if (out.code === 0) return undefined
  if (out.code === REFUSE) return refusal(volumesPath)
  if (out.code === INCOMPLETE) return incomplete(volumesPath)
  const stderr = new TextDecoder().decode(out.stderr).trim()
  return `postgres: could not check the Postgres data folders (exit ${out.code}): ${stderr}`
}

if (import.meta.main) {
  const env = (key: string) => Deno.env.get(key) || undefined
  const message = await check(env)
  if (message) {
    console.error(message)
    Deno.exit(1)
  }
}
