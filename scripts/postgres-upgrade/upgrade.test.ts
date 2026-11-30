// Tests upgrade.sh (#363, #512): its refusals, and with a fake `docker` its marker, signal trap
// and rollback, each checked against the deploy guard that reads the same folders.

import { assertEquals, assertStringIncludes } from "@std/assert"
import { buildCheckScript, INCOMPLETE, REFUSE } from "../../stacks/gitea/before.deploy.ts"

const SCRIPT = new URL("./upgrade.sh", import.meta.url).pathname

Deno.test("upgrade.sh: a rerun after an interrupted restore refuses, not 'already upgraded'", async () => {
  const root = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${root}/gitea/postgres/18/docker`, { recursive: true })
    await Deno.writeTextFile(
      `${root}/gitea/postgres/.upgrade-incomplete`,
      `${root}/gitea/db-pg16-20261030-120000\n`,
    )
    // An empty PATH: a run that got past the marker check would fail on docker, not pass.
    const out = await new Deno.Command("/bin/sh", {
      args: [SCRIPT, root, "gitea"],
      env: { PATH: "" },
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).output()
    const all = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)
    assertEquals(out.code, 1, all)
    assertStringIncludes(all, "an earlier run did not finish")
    assertStringIncludes(all, `${root}/gitea/db-pg16-20261030-120000`)
    assertEquals(all.includes("already upgraded"), false, all)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

/** Guard against a fake that finds itself on PATH and recurses. */
const GUARD = `[ -z "$FAKE_BIN_DEPTH" ] || exit 99; export FAKE_BIN_DEPTH=1`

/**
 * A fake `docker` for an old `hl-gitea-db` on `$FAKE_OLD` that runs Postgres 16. It logs each
 * call to `$FAKE_LOG`; `run` makes the new cluster's folder in `$FAKE_NEW`. `FAKE_RESTORE=error`
 * makes the restore report an error, `FAKE_DUMP=short` cuts the dump short; `FAKE_SIGNAL=run`
 * sends TERM to the script from `run`.
 */
const FAKE_DOCKER = `printf '%s\\n' "$*" >>"$FAKE_LOG"
case "$1" in
inspect)
  case "$3" in
  *.Mounts*) echo "$FAKE_OLD" ;;
  *.State.Running*) echo true ;;
  *.Config.Env*) printf 'POSTGRES_USER=app\\nPOSTGRES_PASSWORD=pw\\nPOSTGRES_DB=app\\n' ;;
  *compose.project*) echo gitea ;;
  *.Id*) echo 0123456789abcdef ;;
  esac ;;
ps) echo fedcba987654 ;;
exec)
  case "$*" in
  *server_version_num*) echo 160009 ;;
  *pg_dumpall*) echo "-- dump"; [ "$FAKE_DUMP" = short ] ||
    echo "-- PostgreSQL database cluster dump complete" ;;
  *ON_ERROR_STOP*) cat >/dev/null; echo "public.t 3" ;;
  *"-d postgres"*) cat >/dev/null; [ "$FAKE_RESTORE" != error ] || echo "ERROR: boom" ;;
  esac ;;
run) mkdir -p "$FAKE_NEW/18/docker"; [ "$FAKE_SIGNAL" != run ] || kill -TERM "$PPID" ;;
logs) echo "init process complete" ;;
esac
exit 0`

/**
 * A fake `mv` that runs the real one by absolute path, and sends KILL to the script when it
 * renames `$FAKE_OLD`: before the rename with `FAKE_KILL=before`, after it with `after`.
 */
const FAKE_MV =
  `[ "$1" = "$FAKE_OLD" ] && [ "$FAKE_KILL" = before ] && { kill -KILL "$PPID"; exit 1; }
/bin/mv "$@"; code=$?
[ "$1" = "$FAKE_OLD" ] && [ "$FAKE_KILL" = after ] && kill -KILL "$PPID"
exit "$code"`

/**
 * A fake `rm` that runs the real one by absolute path and, with `FAKE_SIGNAL=rm`, sends TERM to
 * the script right after it removes the marker.
 */
const FAKE_RM = `/bin/rm "$@"; code=$?
case "$*" in *.upgrade-incomplete) [ "$FAKE_SIGNAL" != rm ] || kill -TERM "$PPID" ;; esac
exit "$code"`

interface Run {
  code: number
  signal: Deno.Signal | null
  all: string
  /** The docker calls, one per line. */
  log: string
}

/** Runs upgrade.sh on `<root>/gitea` with the fakes on PATH and `env` added. */
async function upgrade(root: string, env: Record<string, string> = {}): Promise<Run> {
  const bin = `${root}/fake-bin`
  await Deno.mkdir(bin, { recursive: true })
  for (const [name, body] of [["docker", FAKE_DOCKER], ["mv", FAKE_MV], ["rm", FAKE_RM]]) {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${GUARD}\n${body}\n`, { mode: 0o755 })
  }
  const log = `${root}/docker.log`
  await Deno.writeTextFile(log, "")
  const out = await new Deno.Command("/bin/sh", {
    args: [SCRIPT, root, "gitea"],
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_LOG: log,
      FAKE_OLD: `${root}/gitea/db`,
      FAKE_NEW: `${root}/gitea/postgres`,
      ...env,
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output()
  const all = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)
  return { code: out.code, signal: out.signal, all, log: await Deno.readTextFile(log) }
}

/** Exit code of the gitea deploy guard's folder check on `root`. */
async function guard(root: string): Promise<number> {
  const script = buildCheckScript(root, "gitea")
  return (await new Deno.Command("sh", { args: ["-c", script], stdout: "null" }).output()).code
}

/** A VOLUMES_PATH holding an old gitea data folder, passed to `fn` and removed after. */
async function withOldData(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${root}/gitea/db`, { recursive: true })
    await Deno.writeTextFile(`${root}/gitea/db/PG_VERSION`, "16\n")
    await fn(root)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}

/** The names in `dir`, sorted. */
async function names(dir: string): Promise<string[]> {
  const found: string[] = []
  for await (const entry of Deno.readDir(dir)) found.push(entry.name)
  return found.sort()
}

/** Checks the old data is back in `db`, nothing is left in `postgres`, and both apps run. */
async function assertRolledBack(root: string, run: Run): Promise<void> {
  assertEquals(await Deno.readTextFile(`${root}/gitea/db/PG_VERSION`), "16\n", run.all)
  assertEquals(
    (await names(`${root}/gitea`)).filter((n) => n.startsWith("db") || n === "postgres"),
    ["db"],
    run.all,
  )
  assertStringIncludes(run.log, "start hl-gitea-db")
  assertStringIncludes(run.log, "start fedcba987654")
  // The old layout is back, so the guard asks for the upgrade again.
  assertEquals(await guard(root), REFUSE)
}

Deno.test("upgrade.sh: a finished upgrade leaves no marker and the guard passes", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root)
    assertEquals(run.code, 0, run.all)
    assertEquals(await names(`${root}/gitea/postgres`), ["18"])
    const kept = (await names(`${root}/gitea`)).filter((n) => n.startsWith("db-pg16-"))
    assertEquals(kept.length, 1, run.all)
    assertEquals(await Deno.readTextFile(`${root}/gitea/${kept[0]}/PG_VERSION`), "16\n")
    assertEquals(await guard(root), 0)
    const again = await upgrade(root)
    assertEquals(again.code, 0, again.all)
    assertStringIncludes(again.all, "already upgraded")
  })
})

Deno.test("upgrade.sh: a failed restore puts the old data and containers back", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root, { FAKE_RESTORE: "error" })
    assertEquals(run.code, 1, run.all)
    assertStringIncludes(run.all, "the restore reported errors")
    await assertRolledBack(root, run)
    // The partial new cluster is moved aside, never deleted.
    const failed = (await names(`${root}/gitea`)).filter((n) => n.startsWith("postgres-failed-"))
    assertEquals(failed.length, 1, run.all)
  })
})

Deno.test("upgrade.sh: a TERM signal mid-upgrade rolls back", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root, { FAKE_SIGNAL: "run" })
    assertEquals(run.code, 1, run.all)
    assertStringIncludes(run.all, "Putting the old version back")
    await assertRolledBack(root, run)
  })
})

Deno.test("upgrade.sh: a TERM after the marker is removed keeps the upgrade, never db beside it", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root, { FAKE_SIGNAL: "rm" })
    const left = await names(`${root}/gitea`)
    assertEquals(left.includes("db"), false, `${left} ${run.all}`)
    assertEquals(await names(`${root}/gitea/postgres`), ["18"])
    assertEquals(await guard(root), 0)
  })
})

Deno.test("upgrade.sh: a rollback before the marker leaves the new folder as it was", async () => {
  await withOldData(async (root) => {
    // An empty `postgres` folder is allowed before a run; one made by the user stays.
    await Deno.mkdir(`${root}/gitea/postgres`)
    const run = await upgrade(root, { FAKE_DUMP: "short" })
    assertEquals(run.code, 1, run.all)
    assertStringIncludes(run.all, "is incomplete")
    assertEquals(
      (await names(`${root}/gitea`)).filter((n) => n.startsWith("db") || n.startsWith("postgres")),
      ["db", "postgres"],
      run.all,
    )
    assertEquals(await names(`${root}/gitea/postgres`), [])
    assertStringIncludes(run.log, "start hl-gitea-db")
  })
})

Deno.test("upgrade.sh: a kill -9 right after the rename leaves the marker the guard refuses on", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root, { FAKE_KILL: "after" })
    assertEquals(run.signal, "SIGKILL", run.all)
    assertEquals(await names(`${root}/gitea/postgres`), [".upgrade-incomplete"])
    assertEquals(await guard(root), INCOMPLETE)
    const again = await upgrade(root)
    assertEquals(again.code, 1, again.all)
    assertStringIncludes(again.all, "an earlier run did not finish")
  })
})

Deno.test("upgrade.sh: a kill -9 just before the rename leaves the marker the guard refuses on", async () => {
  await withOldData(async (root) => {
    const run = await upgrade(root, { FAKE_KILL: "before" })
    assertEquals(run.signal, "SIGKILL", run.all)
    assertEquals(await Deno.readTextFile(`${root}/gitea/db/PG_VERSION`), "16\n")
    assertEquals(await guard(root), INCOMPLETE)
    const again = await upgrade(root)
    assertEquals(again.code, 1, again.all)
    assertStringIncludes(again.all, "stopped before it moved the old data")
  })
})
