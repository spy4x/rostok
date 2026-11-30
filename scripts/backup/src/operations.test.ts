// Runs BackupOperations against a fake `docker` shell script that logs every
// call (cwd + args, and separately the variables it received) and answers from
// files in its directory: the up -d fallback gets a cleaned environment, so
// the fake is not configured through env vars. The fake never calls a real
// docker, and exits non-zero if it is ever invoked from itself (depth guard).

import { assertEquals, assertStringIncludes } from "@std/assert"
import { BackupStatus } from "./types.ts"
import type { BackupConfigState } from "./types.ts"

/** The fake `docker`; `dir` holds its logs and canned answers. */
function fakeDocker(dir: string): string {
  return `#!/bin/sh
if [ -n "$FAKE_DOCKER_DEPTH" ]; then echo "fake docker recursed" >&2; exit 99; fi
export FAKE_DOCKER_DEPTH=1
printf '%s|%s\\n' "$PWD" "$*" >> '${dir}/docker.log'
printf 'VOLUMES_PATH=%s|PATH_APPS=%s|HOME=%s|DOCKER_HOST=%s|DOCKER_CONFIG=%s\\n' \\
  "$VOLUMES_PATH" "$PATH_APPS" "$HOME" "$DOCKER_HOST" "$DOCKER_CONFIG" >> '${dir}/env.log'
case "$1" in
  ps) cat '${dir}/ps-output'; exit 0 ;;
  compose)
    case "$*" in
      *" start") [ -s '${dir}/start-stderr' ] && { cat '${dir}/start-stderr' >&2; exit 1; } ;;
      *" up -d") touch '${dir}/up-done' ;;
      *" ps --services --status running")
        [ -e '${dir}/ps-fails' ] && { echo "ps broke" >&2; exit 1; }
        if [ -e '${dir}/up-done' ]; then cat '${dir}/running-after-up'
        else cat '${dir}/running-after-start'; fi ;;
    esac
    exit 0 ;;
  start|stop)
    [ -e '${dir}/fail-'"$1-$2" ] && { echo "cannot $1 $2" >&2; exit 1; } ;;
esac
exit 0
`
}

/**
 * The fake `restic`: `cat config` fails with "is not a restic repository"
 * until `init` ran, `init` always succeeds. Every call is logged.
 */
function fakeRestic(dir: string): string {
  return `#!/bin/sh
if [ -n "$FAKE_RESTIC_DEPTH" ]; then echo "fake restic recursed" >&2; exit 99; fi
export FAKE_RESTIC_DEPTH=1
printf '%s\\n' "$*" >> '${dir}/restic.log'
case "$*" in
  init*) touch '${dir}/init-done'; exit 0 ;;
  *" cat config")
    [ -e '${dir}/init-done' ] && exit 0
    echo "Fatal: repository does not exist: unable to open config file" >&2
    echo "Is there a repository at the following location? It is not a restic repository" >&2
    exit 10 ;;
esac
exit 0
`
}

const MISSING = `service "app" has no container to start`

/** What the fake docker answers. */
interface FakeAnswers {
  /** stdout of `docker ps` */
  ps?: string
  /** stderr of a failing `docker compose ... start`; empty means start succeeds */
  startStderr?: string
  /** services `docker compose ps --services --status running` lists after start, one per line */
  runningAfterStart?: string
  /** the same after `up -d` ran */
  runningAfterUp?: string
}

interface Harness {
  dir: string
  /** `<cwd>|<args>` per docker call */
  log: () => string[]
  /** `VOLUMES_PATH=..|PATH_APPS=..|HOME=..|DOCKER_HOST=..|DOCKER_CONFIG=..` per docker call */
  envLog: () => string[]
  /** args per restic call */
  resticLog: () => string[]
  /** Calls the private `ensureRepository` with the harness config. */
  ensureRepository: (repoPath: string) => Promise<boolean>
  /** Calls `runAfterSuccess` with the harness config. */
  afterSuccess: (timeoutMs?: number) => Promise<void>
  run: (
    action: "start" | "stop",
    config?: BackupConfigState,
  ) => Promise<BackupConfigState>
  config: BackupConfigState
}

// Each import of operations.ts gets its own query string; it only has to differ within one run.
let importCount = 0

/** The runner's own environment in every test, as read from its server env file. */
const RUNNER_ENV: Record<string, string> = {
  SSH_USER: `tester`,
  PATH_APPS: `/nonexistent/old-checkout`,
  VOLUMES_PATH: `/nonexistent/volumes`,
  PATH_SYNC: `/nonexistent/sync`,
  SERVER_NAME: `test`,
  DOCKER_HOST: `unix:///nonexistent/docker.sock`,
  HOME: `/nonexistent/root`,
}

async function withHarness(
  answers: FakeAnswers,
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir()
  const saved = new Map<string, string | undefined>()
  try {
    const bin = `${dir}/bin`
    await Deno.mkdir(bin)
    await Deno.writeTextFile(`${bin}/docker`, fakeDocker(dir), { mode: 0o755 })
    await Deno.writeTextFile(`${bin}/restic`, fakeRestic(dir), { mode: 0o755 })
    await Deno.writeTextFile(`${dir}/docker.log`, ``)
    await Deno.writeTextFile(`${dir}/restic.log`, ``)
    await Deno.writeTextFile(`${dir}/env.log`, ``)
    await Deno.writeTextFile(`${dir}/ps-output`, answers.ps ?? ``)
    await Deno.writeTextFile(`${dir}/start-stderr`, answers.startStderr ?? ``)
    await Deno.writeTextFile(`${dir}/running-after-start`, answers.runningAfterStart ?? ``)
    await Deno.writeTextFile(`${dir}/running-after-up`, answers.runningAfterUp ?? ``)
    const env = { ...RUNNER_ENV, PATH: `${bin}:${Deno.env.get("PATH")}` }
    for (const [k, v] of Object.entries(env)) {
      saved.set(k, Deno.env.get(k))
      Deno.env.set(k, v)
    }
    saved.set(`DOCKER_CONFIG`, Deno.env.get(`DOCKER_CONFIG`))
    Deno.env.delete(`DOCKER_CONFIG`)
    const { BackupOperations } = await import(`./operations.ts?bust=${++importCount}`)
    const ops = new BackupOperations(`pw`)
    const config: BackupConfigState = {
      name: `app`,
      sourcePaths: [],
      containers: { stop: ["__compose__"] },
      fileName: `app/backup.ts`,
      status: BackupStatus.IN_PROGRESS,
    }
    const lines = (file: string) =>
      Deno.readTextFileSync(`${dir}/${file}`).split("\n").filter(Boolean)
    await fn({
      dir,
      config,
      log: () => lines(`docker.log`),
      envLog: () => lines(`env.log`),
      resticLog: () => lines(`restic.log`),
      ensureRepository: (repoPath) => ops[`ensureRepository`](config, repoPath),
      afterSuccess: (timeoutMs) => ops.runAfterSuccess(config, timeoutMs),
      run: async (action, c = config) => {
        await ops.manageContainers(c, action)
        return c
      },
    })
  } finally {
    for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
    await Deno.remove(dir, { recursive: true })
  }
}

/** A `docker ps` line: project, config files, working dir, service. */
function psLine(project: string, files: string, wd: string, service = ``): string {
  return `${project}\t${files}\t${wd}\t${service}\n`
}

/** Runs `fn` with an existing temp dir as the apps root, removed afterwards. */
async function withAppsRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.makeTempDir()
  try {
    await fn(root)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
}

Deno.test("stops, starts and rebuilds with the running container's own compose files", async () => {
  const root = await Deno.makeTempDir()
  try {
    const wd = `${root}/rostok/apps`
    await Deno.mkdir(`${wd}/stacks/app`, { recursive: true })
    for (const f of [`.env.root`, `.env`, `stacks/app/compose.yml`]) {
      await Deno.writeTextFile(`${wd}/${f}`, ``)
    }
    const files = `${wd}/stacks/app/compose.yml`
    await withHarness({
      ps: psLine(`app`, files, `${wd}/stacks/app`),
      startStderr: MISSING,
    }, async (h) => {
      await h.run("stop")
      const c = await h.run("start")
      assertEquals(c.status, BackupStatus.IN_PROGRESS)
      assertEquals(h.log().slice(1), [
        `${wd}|compose -p app -f ${files} --env-file=.env.root --env-file=.env stop`,
        `${wd}|compose -p app -f ${files} --env-file=.env.root --env-file=.env start`,
        `${wd}|compose -p app -f ${files} --env-file=.env.root --env-file=.env up -d`,
      ])
      // None of the compose commands touched the runner's own PATH_APPS.
      assertEquals(h.log().some((l) => l.includes(`old-checkout`)), false)
    })
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("runs up -d without the runner's VOLUMES_PATH and PATH_APPS, the rest with them", async () => {
  // Compose prefers its process env over --env-file, so a leaked VOLUMES_PATH
  // would rebuild the stack on the runner's paths, not the deployed ones.
  const root = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${root}/stacks/app`, { recursive: true })
    for (const f of [`.env.root`, `.env`, `stacks/app/compose.yml`]) {
      await Deno.writeTextFile(`${root}/${f}`, ``)
    }
    await withHarness({
      ps: psLine(`app`, `${root}/stacks/app/compose.yml`, `${root}/stacks/app`),
      startStderr: MISSING,
    }, async (h) => {
      await h.run("stop")
      const c = await h.run("start")
      assertEquals(c.status, BackupStatus.IN_PROGRESS)
      // ps, stop, start and the up -d fallback
      assertEquals(h.log().filter((l) => l.endsWith(` up -d`)).length, 1)
      // ps, stop and start keep the runner's env, so required variables resolve
      // even without env files. up -d: DOCKER_* still reaches docker, HOME is
      // the data owner's, and docker's own config stays the runner's.
      const inherited = `VOLUMES_PATH=${RUNNER_ENV.VOLUMES_PATH}|` +
        `PATH_APPS=${RUNNER_ENV.PATH_APPS}|HOME=${RUNNER_ENV.HOME}|` +
        `DOCKER_HOST=${RUNNER_ENV.DOCKER_HOST}|DOCKER_CONFIG=`
      const clean = `VOLUMES_PATH=|PATH_APPS=|HOME=/home/tester|` +
        `DOCKER_HOST=${RUNNER_ENV.DOCKER_HOST}|DOCKER_CONFIG=${RUNNER_ENV.HOME}/.docker`
      assertEquals(h.envLog(), [inherited, inherited, inherited, clean])
    })
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

for (const missing of [`.env.root`, `.env`, `stacks/app/compose.yml`]) {
  Deno.test(`leaves the stack stopped and reports failure when ${missing} is gone before up -d`, async () => {
    const root = await Deno.makeTempDir()
    try {
      await Deno.mkdir(`${root}/stacks/app`, { recursive: true })
      for (const f of [`.env.root`, `.env`, `stacks/app/compose.yml`]) {
        if (f !== missing) await Deno.writeTextFile(`${root}/${f}`, ``)
      }
      await withHarness({
        ps: psLine(`app`, `${root}/stacks/app/compose.yml`, `${root}/stacks/app`),
        startStderr: MISSING,
      }, async (h) => {
        await h.run("stop")
        const c = await h.run("start")
        assertEquals(c.status, BackupStatus.ERROR)
        assertStringIncludes(c.error ?? ``, `left stopped`)
        assertStringIncludes(c.error ?? ``, `(missing: ${root}/${missing})`)
        assertEquals(h.log().some((l) => l.includes(` up `)), false)
      })
    } finally {
      await Deno.remove(root, { recursive: true })
    }
  })
}

Deno.test("runs no compose command when no container of the stack is running", async () => {
  await withHarness({
    ps: psLine(`other`, `/srv/stacks/other/compose.yml`, `/srv`),
  }, async (h) => {
    await h.run("stop")
    const c = await h.run("start")
    assertEquals(c.status, BackupStatus.IN_PROGRESS)
    assertEquals(h.log().filter((l) => l.includes(`|compose `)), [])
  })
})

Deno.test("fails the backup instead of copying live when a compose stop has no stack folder", async () => {
  await withHarness({ ps: psLine(`app`, `/srv/stacks/app/compose.yml`, `/srv`) }, async (h) => {
    const c = await h.run("stop", { ...h.config, fileName: `app.backup.ts` })
    assertEquals(c.status, BackupStatus.ERROR)
    assertEquals(c.errorAtStep, `compose_stop`)
    assertEquals(h.log(), [])
  })
})

Deno.test("uses the deployed project name even when it differs from the stack directory", async () => {
  const root = await Deno.makeTempDir()
  try {
    const files = `${root}/stacks/app/compose.yml,${root}/compose-override/app.yml`
    await withHarness(
      { ps: psLine(`nginx-b`, files, `${root}/stacks/app`) },
      async (h) => {
        await h.run("stop")
        assertEquals(
          h.log()[1],
          `${root}|compose -p nginx-b -f ${root}/stacks/app/compose.yml -f ${root}/compose-override/app.yml stop`,
        )
      },
    )
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("refuses to stop a stack that runs from two compose projects and names both", async () => {
  await withAppsRoot(async (root) => {
    // Both apps roots exist, so stopping either one would succeed.
    for (const dir of [`one`, `two`]) await Deno.mkdir(`${root}/${dir}`)
    await withHarness({
      ps: psLine(`a`, `${root}/one/stacks/app/compose.yml`, `${root}/one/stacks/app`) +
        psLine(`b`, `${root}/two/stacks/app/compose.yml`, `${root}/two/stacks/app`),
    }, async (h) => {
      const c = await h.run("stop")
      assertEquals(c.status, BackupStatus.ERROR)
      assertStringIncludes(c.error ?? ``, `(a in ${root}/one, b in ${root}/two)`)
      assertEquals(h.log().filter((l) => l.includes(`|compose `)), [])
    })
  })
})

Deno.test("fails the backup instead of copying live when a running stack matches no compose file", async () => {
  await withHarness({
    ps: psLine(`app`, `/srv/elsewhere/app.yml`, `/srv/elsewhere`),
  }, async (h) => {
    const c = await h.run("stop")
    assertEquals(c.status, BackupStatus.ERROR)
    assertStringIncludes(c.error ?? ``, `copied live`)
    assertEquals(h.log().filter((l) => l.includes(`|compose `)), [])
  })
})

Deno.test("stops a project whose services carry different compose file lists with the longest list", async () => {
  await withAppsRoot(async (root) => {
    // `rostok deploy` added an override that changed only service a, so only a
    // was recreated with it; b keeps the stack's own file alone.
    const base = `${root}/stacks/app/compose.yml`
    const override = `${root}/compose-override/app.yml`
    await withHarness({
      ps: psLine(`app`, base, `${root}/stacks/app`) +
        psLine(`app`, `${base},${override}`, `${root}/stacks/app`),
    }, async (h) => {
      const c = await h.run("stop")
      assertEquals(c.status, BackupStatus.IN_PROGRESS)
      assertEquals(h.log().filter((l) => l.includes(`|compose `)), [
        `${root}|compose -p app -f ${base} -f ${override} stop`,
      ])
    })
  })
})

// The longer list must contain the shorter one in the same order: compose
// merges files in list order, so a reordered list is a different config.
const MISFITS: [string, (root: string) => string][] = [
  [`other files`, (root) => `${root}/stacks/app/compose.yml,${root}/three.yml`],
  [`the same files reordered`, (root) => `${root}/one.yml,${root}/stacks/app/compose.yml`],
]
for (const [name, second] of MISFITS) {
  Deno.test(`fails with the real cause when one project's compose file lists do not fit together (${name})`, async () => {
    await withAppsRoot(async (root) => {
      const first = `${root}/stacks/app/compose.yml,${root}/one.yml,${root}/two.yml`
      await withHarness({
        ps: psLine(`app`, first, `${root}/stacks/app`) +
          psLine(`app`, second(root), `${root}/stacks/app`),
      }, async (h) => {
        const c = await h.run("stop")
        assertEquals(c.status, BackupStatus.ERROR)
        assertStringIncludes(c.error ?? ``, `do not fit together`)
        assertEquals(h.log().filter((l) => l.includes(`|compose `)), [])
      })
    })
  })
}

Deno.test("stops a running stack whose containers have no working_dir label", async () => {
  await withAppsRoot(async (root) => {
    await withHarness({
      ps: psLine(`app`, `${root}/stacks/app/compose.yml`, ``),
    }, async (h) => {
      await h.run("stop")
      assertEquals(h.log().filter((l) => l.includes(`|compose `)), [
        `${root}|compose -p app -f ${root}/stacks/app/compose.yml stop`,
      ])
    })
  })
})

Deno.test("fails the stack's backup instead of throwing when its apps root is gone", async () => {
  await withHarness({
    ps: psLine(`app`, `/nonexistent/apps/stacks/app/compose.yml`, `/nonexistent/apps/stacks/app`),
  }, async (h) => {
    const stopped = await h.run("stop")
    assertEquals(stopped.status, BackupStatus.ERROR)
    assertEquals(stopped.errorAtStep, `compose_stop`)
    // The runner restarts in a `finally`; a throw there would end the whole run.
    const started = await h.run("start")
    assertEquals(started.errorAtStep, `compose_start`)
  })
})

/** A two-service stack ("web", "db") that ran before the stop, in a real temp apps root. */
async function withTwoServiceStack(
  answers: FakeAnswers,
  fn: (h: Harness, wd: string, files: string) => Promise<void>,
): Promise<void> {
  await withAppsRoot(async (wd) => {
    await Deno.mkdir(`${wd}/stacks/app`, { recursive: true })
    for (const f of [`.env.root`, `.env`, `stacks/app/compose.yml`]) {
      await Deno.writeTextFile(`${wd}/${f}`, ``)
    }
    const files = `${wd}/stacks/app/compose.yml`
    const ps = psLine(`app`, files, `${wd}/stacks/app`, `web`) +
      psLine(`app`, files, `${wd}/stacks/app`, `db`)
    await withHarness({ ps, ...answers }, (h) => fn(h, wd, files))
  })
}

Deno.test("runs up -d when start exits 0 but a service that ran before the stop is down", async () => {
  await withTwoServiceStack(
    { runningAfterStart: `db\n`, runningAfterUp: `db\nweb\n` },
    async (h, wd, files) => {
      await h.run("stop")
      const c = await h.run("start")
      assertEquals(c.status, BackupStatus.IN_PROGRESS)
      const base = `${wd}|compose -p app -f ${files}`
      const env = `--env-file=.env.root --env-file=.env`
      assertEquals(h.log().slice(1), [
        `${base} ${env} stop`,
        `${base} ${env} start`,
        `${base} ${env} ps --services --status running`,
        `${base} ${env} up -d`,
        `${base} ${env} ps --services --status running`,
      ])
    },
  )
})

Deno.test("fails the stack's backup when a service is still down after up -d", async () => {
  await withTwoServiceStack(
    { runningAfterStart: `db\n`, runningAfterUp: `db\n` },
    async (h) => {
      await h.run("stop")
      const c = await h.run("start")
      assertEquals(c.status, BackupStatus.ERROR)
      assertEquals(c.errorAtStep, `compose_start`)
      assertStringIncludes(c.error ?? ``, `missing services after start (web)`)
      assertEquals(h.log().filter((l) => l.endsWith(` up -d`)).length, 1)
    },
  )
})

Deno.test("does not run up -d when every service that ran before the stop runs again", async () => {
  await withTwoServiceStack({ runningAfterStart: `web\ndb\n` }, async (h) => {
    await h.run("stop")
    const c = await h.run("start")
    assertEquals(c.status, BackupStatus.IN_PROGRESS)
    assertEquals(h.log().some((l) => l.endsWith(` up -d`)), false)
  })
})

Deno.test("fails the stack's backup when it cannot list running services after start", async () => {
  await withTwoServiceStack({ runningAfterStart: `web\ndb\n` }, async (h) => {
    await h.run("stop")
    await Deno.writeTextFile(`${h.dir}/ps-fails`, ``)
    const c = await h.run("start")
    assertEquals(c.status, BackupStatus.ERROR)
    assertEquals(c.errorAtStep, `compose_start`)
    assertStringIncludes(c.error ?? ``, `could not list its running services`)
  })
})

/** A config that names its containers, as a non-compose backup.ts does. */
function listConfig(stop: string[]): BackupConfigState {
  return {
    name: `app`,
    sourcePaths: [],
    containers: { stop },
    fileName: `app.backup.ts`,
    status: BackupStatus.IN_PROGRESS,
  }
}

Deno.test("starts every listed container when one of them fails to start", async () => {
  await withHarness({}, async (h) => {
    await Deno.writeTextFile(`${h.dir}/fail-start-one`, ``)
    await Deno.writeTextFile(`${h.dir}/fail-start-three`, ``)
    const c = await h.run("start", listConfig([`one`, `two`, `three`, `four`]))
    assertEquals(h.log().map((l) => l.split(`|`)[1]), [
      `start one`,
      `start two`,
      `start three`,
      `start four`,
    ])
    assertEquals(c.status, BackupStatus.ERROR)
    assertEquals(c.errorAtStep, `docker_start`)
    assertEquals(
      c.error,
      `Error starting container one:\ncannot start one\n` +
        `Error starting container three:\ncannot start three`,
    )
  })
})

Deno.test("stops no further container after one fails to stop, and names it", async () => {
  await withHarness({}, async (h) => {
    await Deno.writeTextFile(`${h.dir}/fail-stop-two`, ``)
    const c = await h.run("stop", listConfig([`one`, `two`, `three`]))
    assertEquals(h.log().map((l) => l.split(`|`)[1]), [`stop one`, `stop two`])
    assertEquals(c.status, BackupStatus.ERROR)
    assertEquals(c.errorAtStep, `docker_stop`)
    assertEquals(c.error, `Error stopping container two:\ncannot stop two`)
  })
})

Deno.test("refuses to init a missing repository whose folder still holds an earlier keys/", async () => {
  await withHarness({}, async (h) => {
    const repo = `${h.dir}/repo`
    await Deno.mkdir(`${repo}/keys`, { recursive: true })
    await Deno.writeTextFile(`${repo}/keys/0123abcd`, `old key`)
    assertEquals(await h.ensureRepository(repo), false)
    assertEquals(h.resticLog().filter((c) => c.startsWith(`init`)), [])
    assertEquals(h.config.status, BackupStatus.ERROR)
    assertStringIncludes(
      h.config.error ?? ``,
      `Refusing to re-initialize non-empty restic directory`,
    )
  })
})

Deno.test("inits a missing repository whose folder holds no restic data", async () => {
  await withHarness({}, async (h) => {
    const repo = `${h.dir}/repo`
    await Deno.mkdir(`${repo}/keys`, { recursive: true })
    assertEquals(await h.ensureRepository(repo), true)
    assertEquals(h.resticLog(), [
      `-r ${repo} cat config`,
      `init -r ${repo}`,
      `-r ${repo} cat config`,
    ])
    assertEquals(h.config.error, undefined)
  })
})

/**
 * Writes an `afterSuccess` fake to `<dir>/hook`: it logs each argument on its own line to
 * `<dir>/hook.log`, then runs `body`. It refuses to run from inside itself (depth guard).
 */
async function fakeHook(dir: string, body = `exit 0`): Promise<string> {
  const path = `${dir}/hook`
  await Deno.writeTextFile(
    path,
    `#!/bin/sh
if [ -n "$FAKE_HOOK_DEPTH" ]; then echo "fake hook recursed" >&2; exit 99; fi
export FAKE_HOOK_DEPTH=1
printf '%s\\n' "$@" >> '${dir}/hook.log'
${body}
`,
    { mode: 0o755 },
  )
  return path
}

const hookCalls = (dir: string): string[] | null => {
  try {
    return Deno.readTextFileSync(`${dir}/hook.log`).split("\n").filter(Boolean)
  } catch {
    return null
  }
}

Deno.test("afterSuccess hook runs after a successful backup with its argv as is, no shell", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [await fakeHook(h.dir), `$HOME`, `a b; touch ${h.dir}/injected`]
    await h.afterSuccess()
    assertEquals(hookCalls(h.dir), [`$HOME`, `a b; touch ${h.dir}/injected`])
    assertEquals(h.config.status, BackupStatus.SUCCESS)
    assertEquals(h.config.afterSuccessError, undefined)
    assertEquals(await Deno.stat(`${h.dir}/injected`).then(() => true, () => false), false)
  })
})

Deno.test("afterSuccess hook is skipped after a failed backup", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.ERROR
    h.config.afterSuccess = [await fakeHook(h.dir)]
    await h.afterSuccess()
    assertEquals(hookCalls(h.dir), null)
    assertEquals(h.config.afterSuccessError, undefined)
  })
})

Deno.test("a failing afterSuccess hook records a warning and leaves the backup successful", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [await fakeHook(h.dir, `echo "db not ready" >&2; exit 3`)]
    await h.afterSuccess()
    assertEquals(h.config.status, BackupStatus.SUCCESS)
    assertEquals(h.config.afterSuccessError, `afterSuccess hook exited with code 3: db not ready`)
  })
})

Deno.test("an afterSuccess hook that cannot start records a warning, not a failure", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [`${h.dir}/no-such-program`]
    await h.afterSuccess()
    assertEquals(h.config.status, BackupStatus.SUCCESS)
    assertStringIncludes(h.config.afterSuccessError ?? ``, `afterSuccess hook could not run`)
  })
})

Deno.test("an afterSuccess hook that runs past its timeout is killed and reported", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [await fakeHook(h.dir, `exec sleep 30`)]
    const started = Date.now()
    await h.afterSuccess(200)
    assertEquals(Date.now() - started < 10_000, true)
    assertEquals(h.config.status, BackupStatus.SUCCESS)
    assertEquals(h.config.afterSuccessError, `afterSuccess hook timed out after 0.2s`)
  })
})

/** Runs the harness hook with a 200 ms timeout and returns how long the runner waited. */
async function timedAfterSuccess(h: Harness): Promise<number> {
  const started = Date.now()
  await h.afterSuccess(200)
  return Date.now() - started
}

Deno.test("a timed-out hook whose shell forked a child returns without waiting for the child", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    // No `exec`: `sleep` is a grandchild of the runner and holds stderr after the shell dies.
    h.config.afterSuccess = [await fakeHook(h.dir, `sleep 4; true`)]
    const waited = await timedAfterSuccess(h)
    assertEquals(waited < 2_500, true, `runner waited ${waited}ms`)
    assertEquals(h.config.afterSuccessError, `afterSuccess hook timed out after 0.2s`)
  })
})

Deno.test("a hook that ignores SIGTERM is killed at the timeout", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [await fakeHook(h.dir, `trap '' TERM; exec sleep 4`)]
    const waited = await timedAfterSuccess(h)
    assertEquals(waited < 2_500, true, `runner waited ${waited}ms`)
    assertEquals(h.config.afterSuccessError, `afterSuccess hook timed out after 0.2s`)
  })
})

Deno.test("a hook that exits 0 but leaves a child holding stderr counts as done", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    h.config.afterSuccess = [await fakeHook(h.dir, `sleep 4 & exit 0`)]
    const started = Date.now()
    await h.afterSuccess(10_000)
    const waited = Date.now() - started
    assertEquals(waited < 3_000, true, `runner waited ${waited}ms`)
    assertEquals(h.config.afterSuccessError, undefined)
  })
})

Deno.test("a failing hook's report keeps only the last 500 characters of its stderr", async () => {
  await withHarness({}, async (h) => {
    h.config.status = BackupStatus.SUCCESS
    const body = `printf 'START%01000d' 0 >&2; printf 'END' >&2; exit 1`
    h.config.afterSuccess = [await fakeHook(h.dir, body)]
    await h.afterSuccess()
    const prefix = `afterSuccess hook exited with code 1: `
    const warning = h.config.afterSuccessError ?? ``
    assertEquals(warning.startsWith(prefix), true, warning.slice(0, 80))
    assertEquals(warning.length, prefix.length + 500)
    assertEquals(warning.endsWith(`END`), true)
    assertEquals(warning.includes(`START`), false)
  })
})
