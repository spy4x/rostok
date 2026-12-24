// Tests upgrade.sh (#363, #512, #657): its refusals, and with a fake `docker` its marker, signal
// trap and rollback, each checked against the deploy guard that reads the same folders. Covers
// both the legacy PG16 layout (`<stack>/db`) and the PG18 layout (`<stack>/postgres/18/docker`).
// Every test runs under bash and under dash: `sh` is bash on Fedora and dash on Debian and Ubuntu,
// and they handle signals and traps differently.

import { assertEquals, assertStringIncludes } from "@std/assert"
import { buildCheckScript, INCOMPLETE, REFUSE } from "../../stacks/gitea/before.deploy.ts"
import { buildCheckScript as buildPostgresCheckScript } from "../../stacks/postgres/before.deploy.ts"

const SCRIPT = new URL("./upgrade.sh", import.meta.url).pathname

/** The shells to run upgrade.sh under, by absolute path. A missing one fails the file. */
const SHELLS = ["bash", "dash"].map((name) => {
  for (const dir of ["/usr/bin", "/bin"]) {
    try {
      Deno.statSync(`${dir}/${name}`)
      return `${dir}/${name}`
    } catch {
      // Not in this folder; try the next.
    }
  }
  throw new Error(`${name} is not installed: upgrade.test.ts runs the script under it`)
})

/** The password the fake container has; it must never reach a command line. */
const PASSWORD = "s3cr3t-pass"

/** Guard against a fake that finds itself on PATH and recurses. */
const GUARD = `[ -z "$FAKE_BIN_DEPTH" ] || exit 99; export FAKE_BIN_DEPTH=1`

/**
 * A fake `docker` for an old `hl-gitea-db` on `$FAKE_OLD` running `$FAKE_VER_NUM`. It logs each
 * call to `$FAKE_LOG`, and the SQL of the quiet `psql -q` call too; `run` makes the new
 * cluster's folder in `$FAKE_NEW/19/docker`. `FAKE_RESTORE=error` makes the restore report an
 * error, `FAKE_DUMP=short` cuts the dump short, `FAKE_PS=none` lists no running app;
 * `FAKE_SIGNAL=run` sends TERM to the script from `run`, `FAKE_KILL=dump` sends KILL from the
 * dump, and `inspect` of the container `$FAKE_GONE` fails as if it no longer existed.
 */
const FAKE_DOCKER = `printf '%s\\n' "$*" >>"$FAKE_LOG"
case "$1" in
inspect)
  case "$3" in
  *.Mounts*) echo "$FAKE_OLD" ;;
  *.State.Running*) echo true ;;
  *.Config.Env*) printf 'POSTGRES_USER=app\\nPOSTGRES_PASSWORD=${PASSWORD}\\nPOSTGRES_DB=app\\n' ;;
  *compose.project*) echo gitea ;;
  *.Id*) [ "$4" != "$FAKE_GONE" ] || exit 1; echo 0123456789abcdef ;;
  esac ;;
ps) [ "$FAKE_PS" = none ] || echo fedcba987654 ;;
exec)
  case "$*" in
  *server_version_num*) echo "\${FAKE_VER_NUM:-160009}" ;;
  *pg_dumpall*) [ "$FAKE_KILL" != dump ] || kill -KILL "$PPID"; echo "-- dump"
    [ "$FAKE_DUMP" = short ] || echo "-- PostgreSQL database cluster dump complete" ;;
  *" -q "*) cat >>"$FAKE_LOG" ;;
  *ON_ERROR_STOP*) cat >/dev/null; echo "public.t 3" ;;
  *"-d postgres"*) cat >/dev/null; [ "$FAKE_RESTORE" != error ] || echo "ERROR: boom" ;;
  esac ;;
run) mkdir -p "$FAKE_NEW/19/docker"; [ "$FAKE_SIGNAL" != run ] || kill -TERM "$PPID" ;;
logs) echo "init process complete" ;;
esac
exit 0`

/**
 * A fake `mv` that runs the real one by absolute path, and sends KILL to the script when it
 * renames `$FAKE_OLD_DIR`: before the rename with `FAKE_KILL=before`, after it with `after`.
 */
const FAKE_MV =
  `[ "$1" = "$FAKE_OLD_DIR" ] && [ "$FAKE_KILL" = before ] && { kill -KILL "$PPID"; exit 1; }
case "$1" in */19) [ "$FAKE_MV_FAIL_19" != 1 ] || exit 1 ;; esac
/bin/mv "$@"; code=$?
[ "$1" = "$FAKE_OLD_DIR" ] && [ "$FAKE_KILL" = after ] && kill -KILL "$PPID"
exit "$code"`

/**
 * A fake `rm` that runs the real one by absolute path and, with `FAKE_SIGNAL=rm`, sends TERM to
 * the script right after it removes the marker.
 */
const FAKE_RM = `/bin/rm "$@"; code=$?
case "$*" in *.upgrade-incomplete) [ "$FAKE_SIGNAL" != rm ] || kill -TERM "$PPID" ;; esac
exit "$code"`

/** The file upgrade.sh lists the app containers in while it keeps them stopped. */
const STOPPED = ".upgrade-stopped-apps"

interface Run {
  code: number
  signal: Deno.Signal | null
  all: string
  /** The docker calls, one per line, and the SQL of the quiet psql call. */
  log: string
}

/** Runs upgrade.sh under `shell` on `<root>/<stack>` with the fakes on PATH and `env` added. */
async function upgrade(
  shell: string,
  root: string,
  env: Record<string, string> = {},
  stack = "gitea",
): Promise<Run> {
  const bin = `${root}/fake-bin`
  await Deno.mkdir(bin, { recursive: true })
  for (const [name, body] of [["docker", FAKE_DOCKER], ["mv", FAKE_MV], ["rm", FAKE_RM]]) {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${GUARD}\n${body}\n`, { mode: 0o755 })
  }
  const log = `${root}/docker.log`
  await Deno.writeTextFile(log, "")
  const out = await new Deno.Command(shell, {
    args: [SCRIPT, root, stack],
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_LOG: log,
      FAKE_OLD: `${root}/${stack}/db`,
      FAKE_OLD_DIR: `${root}/${stack}/db`,
      FAKE_NEW: `${root}/${stack}/postgres`,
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

/** A VOLUMES_PATH holding an old PG16 gitea data folder, passed to `fn` and removed after. */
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

/** A VOLUMES_PATH holding an old PG18 gitea data folder, passed to `fn` and removed after. */
async function withPg18Data(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${root}/gitea/postgres/18/docker`, { recursive: true })
    await Deno.writeTextFile(`${root}/gitea/postgres/18/docker/PG_VERSION`, "18\n")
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

/** Checks the old PG16 data is back in `db`, nothing is left in `postgres`, and both apps run. */
async function assertRolledBack(root: string, run: Run): Promise<void> {
  assertEquals(await Deno.readTextFile(`${root}/gitea/db/PG_VERSION`), "16\n", run.all)
  assertEquals(
    (await names(`${root}/gitea`)).filter((n) => n.startsWith("db") || n === "postgres"),
    ["db"],
    run.all,
  )
  assertStringIncludes(run.log, "start hl-gitea-db")
  assertStringIncludes(run.log, "start fedcba987654")
  assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, run.all)
  assertEquals(await guard(root), REFUSE)
}

for (const shell of SHELLS) {
  const sh = shell.split("/").pop()

  Deno.test(`upgrade.sh (${sh}): a rerun after an interrupted restore refuses, not 'already upgraded'`, async () => {
    const root = await Deno.makeTempDir()
    try {
      await Deno.mkdir(`${root}/gitea/postgres/19/docker`, { recursive: true })
      await Deno.writeTextFile(
        `${root}/gitea/postgres/.upgrade-incomplete`,
        `${root}/gitea/db-pg18-20261030-120000\n`,
      )
      const out = await new Deno.Command(shell, {
        args: [SCRIPT, root, "gitea"],
        env: { PATH: "" },
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).output()
      const all = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr)
      assertEquals(out.code, 1, all)
      assertStringIncludes(all, "an earlier run did not finish")
      assertStringIncludes(all, `${root}/gitea/db-pg18-20261030-120000`)
      assertEquals(all.includes("already upgraded"), false, all)
    } finally {
      await Deno.remove(root, { recursive: true })
    }
  })

  Deno.test(`upgrade.sh (${sh}): a finished PG16->PG19 upgrade leaves no marker and the guard passes`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root)
      assertEquals(run.code, 0, run.all)
      assertEquals(await names(`${root}/gitea/postgres`), ["19"])
      const kept = (await names(`${root}/gitea`)).filter((n) => n.startsWith("db-pg16-"))
      assertEquals(kept.length, 1, run.all)
      assertEquals(await Deno.readTextFile(`${root}/gitea/${kept[0]}/PG_VERSION`), "16\n")
      assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, run.all)
      assertEquals(await guard(root), 0)
      const again = await upgrade(shell, root)
      assertEquals(again.code, 0, again.all)
      assertStringIncludes(again.all, "already upgraded")
    })
  })

  Deno.test(`upgrade.sh (${sh}): a finished PG18->PG19 upgrade moves 18 aside and the guard passes`, async () => {
    await withPg18Data(async (root) => {
      const env = {
        FAKE_OLD: `${root}/gitea/postgres`,
        FAKE_OLD_DIR: `${root}/gitea/postgres/18`,
        FAKE_VER_NUM: "180007",
      }
      const run = await upgrade(shell, root, env)
      assertEquals(run.code, 0, run.all)
      assertStringIncludes(run.all, "done. Postgres 19 data is in")
      assertEquals(await names(`${root}/gitea/postgres`), ["19"])
      const kept = (await names(`${root}/gitea`)).filter((n) => n.startsWith("db-pg18-"))
      assertEquals(kept.length, 1, run.all)
      assertEquals(await Deno.readTextFile(`${root}/gitea/${kept[0]}/docker/PG_VERSION`), "18\n")
      assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, run.all)
      assertEquals(await guard(root), 0)
      const again = await upgrade(shell, root, env)
      assertEquals(again.code, 0, again.all)
      assertStringIncludes(again.all, "already upgraded")
    })
  })

  Deno.test(`upgrade.sh (${sh}): a failed PG18->PG19 restore puts 18 back and moves partial 19 aside`, async () => {
    await withPg18Data(async (root) => {
      const env = {
        FAKE_OLD: `${root}/gitea/postgres`,
        FAKE_OLD_DIR: `${root}/gitea/postgres/18`,
        FAKE_VER_NUM: "180007",
        FAKE_RESTORE: "error",
      }
      const run = await upgrade(shell, root, env)
      assertEquals(run.code, 1, run.all)
      assertStringIncludes(run.all, "the restore reported errors")
      assertEquals(await Deno.readTextFile(`${root}/gitea/postgres/18/docker/PG_VERSION`), "18\n")
      assertEquals(await names(`${root}/gitea/postgres`), ["18"])
      const failed = (await names(`${root}/gitea`)).filter((n) => n.startsWith("postgres-failed-"))
      assertEquals(failed.length, 1, run.all)
      assertStringIncludes(run.log, "start hl-gitea-db")
      assertStringIncludes(run.log, "start fedcba987654")
      assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, run.all)
      assertEquals(await guard(root), REFUSE)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a failed PG18->PG19 rollback that cannot move 19 keeps the marker`, async () => {
    await withPg18Data(async (root) => {
      const env = {
        FAKE_OLD: `${root}/gitea/postgres`,
        FAKE_OLD_DIR: `${root}/gitea/postgres/18`,
        FAKE_VER_NUM: "180007",
        FAKE_RESTORE: "error",
        FAKE_MV_FAIL_19: "1",
      }
      const run = await upgrade(shell, root, env)
      assertEquals(run.code, 1, run.all)
      assertEquals(
        (await names(`${root}/gitea/postgres`)).includes(".upgrade-incomplete"),
        true,
        run.all,
      )
      assertEquals(await guard(root), INCOMPLETE)
    })
  })

  Deno.test(`upgrade.sh (${sh}): stack=postgres upgrades data/18/docker to data/19/docker`, async () => {
    const root = await Deno.makeTempDir()
    try {
      await Deno.mkdir(`${root}/postgres/data/18/docker`, { recursive: true })
      await Deno.writeTextFile(`${root}/postgres/data/18/docker/PG_VERSION`, "18\n")
      const pgGuard = async () =>
        (await new Deno.Command("sh", {
          args: ["-c", buildPostgresCheckScript(root)],
          stdout: "null",
        }).output()).code
      assertEquals(await pgGuard(), REFUSE)
      const env = {
        FAKE_OLD: `${root}/postgres/data`,
        FAKE_OLD_DIR: `${root}/postgres/data/18`,
        FAKE_NEW: `${root}/postgres/data`,
        FAKE_VER_NUM: "180007",
      }
      const run = await upgrade(shell, root, env, "postgres")
      assertEquals(run.code, 0, run.all)
      assertStringIncludes(run.log, "hl-postgres")
      assertEquals(await names(`${root}/postgres/data`), ["19"])
      const kept = (await names(`${root}/postgres`)).filter((n) => n.startsWith("db-pg18-"))
      assertEquals(kept.length, 1, run.all)
      assertEquals(await pgGuard(), 0)
      const again = await upgrade(shell, root, env, "postgres")
      assertEquals(again.code, 0, again.all)
      assertStringIncludes(again.all, "already upgraded")
    } finally {
      await Deno.remove(root, { recursive: true })
    }
  })

  Deno.test(`upgrade.sh (${sh}): a kill -9 right after moving PG18 leaves marker the guard refuses on`, async () => {
    await withPg18Data(async (root) => {
      const env = {
        FAKE_OLD: `${root}/gitea/postgres`,
        FAKE_OLD_DIR: `${root}/gitea/postgres/18`,
        FAKE_VER_NUM: "180007",
        FAKE_KILL: "after",
      }
      const run = await upgrade(shell, root, env)
      assertEquals(run.signal, "SIGKILL", run.all)
      assertEquals(await names(`${root}/gitea/postgres`), [".upgrade-incomplete"])
      assertEquals(await guard(root), INCOMPLETE)
      const again = await upgrade(shell, root, { ...env, FAKE_KILL: "" })
      assertEquals(again.code, 1, again.all)
      assertStringIncludes(again.all, "an earlier run did not finish")
      assertStringIncludes(again.all, "docker start fedcba987654")
    })
  })

  Deno.test(`upgrade.sh (${sh}): the restored app role gets its password hashed again, off the command line`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root)
      assertEquals(run.code, 0, run.all)
      assertStringIncludes(run.log, `\\getenv password POSTGRES_PASSWORD`)
      assertStringIncludes(run.log, `ALTER ROLE :"user" PASSWORD :'password';`)
      assertEquals(run.log.includes(PASSWORD), false, run.log)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a failed restore puts the old data and containers back`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_RESTORE: "error" })
      assertEquals(run.code, 1, run.all)
      assertStringIncludes(run.all, "the restore reported errors")
      await assertRolledBack(root, run)
      const failed = (await names(`${root}/gitea`)).filter((n) => n.startsWith("postgres-failed-"))
      assertEquals(failed.length, 1, run.all)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a TERM signal mid-upgrade rolls back`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_SIGNAL: "run" })
      assertEquals(run.code, 1, run.all)
      assertStringIncludes(run.all, "Putting the old version back")
      await assertRolledBack(root, run)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a TERM after the marker is removed finishes the upgrade with exit 0`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_SIGNAL: "rm" })
      assertEquals(run.code, 0, run.all)
      assertStringIncludes(run.all, "done. Postgres 19 data is in")
      const left = await names(`${root}/gitea`)
      assertEquals(left.includes("db"), false, `${left} ${run.all}`)
      assertEquals(await names(`${root}/gitea/postgres`), ["19"])
      assertEquals(await guard(root), 0)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a rollback before the marker leaves the new folder as it was`, async () => {
    await withOldData(async (root) => {
      await Deno.mkdir(`${root}/gitea/postgres`)
      const run = await upgrade(shell, root, { FAKE_DUMP: "short" })
      assertEquals(run.code, 1, run.all)
      assertStringIncludes(run.all, "is incomplete")
      assertEquals(
        (await names(`${root}/gitea`)).filter((n) =>
          n.startsWith("db") || n.startsWith("postgres")
        ),
        ["db", "postgres"],
        run.all,
      )
      assertEquals(await names(`${root}/gitea/postgres`), [])
      assertStringIncludes(run.log, "start hl-gitea-db")
    })
  })

  Deno.test(`upgrade.sh (${sh}): a kill -9 during the dump names the stopped apps, and the next run starts them`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_KILL: "dump" })
      assertEquals(run.signal, "SIGKILL", run.all)
      assertEquals(await Deno.readTextFile(`${root}/gitea/${STOPPED}`), "fedcba987654\n")
      const again = await upgrade(shell, root, { FAKE_PS: "none", FAKE_DUMP: "short" })
      assertEquals(again.code, 1, again.all)
      assertStringIncludes(again.all, "still stopped. To start them: docker start fedcba987654")
      assertStringIncludes(again.log, "start fedcba987654")
      assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, again.all)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a stopped app that was recreated since is dropped, not started`, async () => {
    await withOldData(async (root) => {
      await Deno.writeTextFile(`${root}/gitea/${STOPPED}`, "gone12345678\n")
      const again = await upgrade(shell, root, { FAKE_GONE: "gone12345678", FAKE_DUMP: "short" })
      assertEquals(again.code, 1, again.all)
      assertEquals(again.all.includes("still stopped"), false, again.all)
      assertEquals(again.log.includes("start gone12345678"), false, again.log)
      assertEquals((await names(`${root}/gitea`)).includes(STOPPED), false, again.all)
    })
  })

  Deno.test(`upgrade.sh (${sh}): a kill -9 right after the rename leaves the marker the guard refuses on`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_KILL: "after" })
      assertEquals(run.signal, "SIGKILL", run.all)
      assertEquals(await names(`${root}/gitea/postgres`), [".upgrade-incomplete"])
      assertEquals(await guard(root), INCOMPLETE)
      const again = await upgrade(shell, root)
      assertEquals(again.code, 1, again.all)
      assertStringIncludes(again.all, "an earlier run did not finish")
      assertStringIncludes(again.all, "docker start fedcba987654")
    })
  })

  Deno.test(`upgrade.sh (${sh}): a kill -9 just before the rename leaves the marker the guard refuses on`, async () => {
    await withOldData(async (root) => {
      const run = await upgrade(shell, root, { FAKE_KILL: "before" })
      assertEquals(run.signal, "SIGKILL", run.all)
      assertEquals(await Deno.readTextFile(`${root}/gitea/db/PG_VERSION`), "16\n")
      assertEquals(await guard(root), INCOMPLETE)
      const again = await upgrade(shell, root)
      assertEquals(again.code, 1, again.all)
      assertStringIncludes(again.all, "stopped before it moved the old data")
    })
  })
}
