import { assertEquals, assertStringIncludes } from "@std/assert"
import { BackupReporter } from "./src/reporting.ts"
import { type BackupConfigState, type BackupContext, BackupStatus } from "./src/types.ts"

// +main.ts imports src/+lib.ts which reads runner env vars once at module evaluation:
// set them for the dynamic import, then restore so other tests see their original env.
const RUNNER_ENV = {
  SSH_USER: "tester",
  PATH_APPS: "/nonexistent/apps",
  VOLUMES_PATH: "/nonexistent/volumes",
  PATH_SYNC: "/nonexistent/sync",
  SERVER_NAME: "test",
}
const saved = Object.keys(RUNNER_ENV).map((k) => [k, Deno.env.get(k)] as const)
for (const [k, v] of Object.entries(RUNNER_ENV)) Deno.env.set(k, v)
const { BackupRunner } = await import("./+main.ts")
for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)

const HC_URL = "https://hc.example.com/ping/0192f0c4-0000-7000-8000-000000000000"
const NTFY_URL = "https://ntfy.example.com/backups"
const NTFY_TOKEN = "tk_secret123"

interface RecordedCall {
  url: string
  headers: Headers
  body: string
}

function recordingFetch() {
  const calls: RecordedCall[] = []
  const fetcher = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    calls.push({ url, headers: new Headers(init?.headers), body: String(init?.body ?? "") })
    return Promise.resolve(new Response("OK"))
  }) as typeof fetch
  return { calls, fetcher }
}

function makeContext(): BackupContext {
  return {
    serverName: "prod-01",
    backupsOutputBasePath: "/nonexistent/backups",
    backupsPassword: "unused",
    ntfyUrl: NTFY_URL,
    ntfyAuth: NTFY_TOKEN,
    stacksPath: "/nonexistent/apps/stacks",
    configsPath: "/nonexistent/apps/configs/backup",
    healthchecksUrl: HC_URL,
  }
}

function noopOperations(
  overrides: Partial<{
    calculateRepositorySizes: (backups: BackupConfigState[], base: string) => Promise<void>
    runAfterSuccess: (backup: BackupConfigState) => Promise<void>
  }> = {},
) {
  return {
    manageContainers: () => Promise.resolve(),
    changeOwnership: () => Promise.resolve(),
    performResticBackup: () => Promise.resolve(),
    runAfterSuccess: overrides.runAfterSuccess ?? (() => Promise.resolve()),
    calculateRepositorySizes: overrides.calculateRepositorySizes ?? (() => Promise.resolve()),
  }
}

Deno.test("BackupRunner sends Healthchecks /fail and ntfy when loadConfigurations throws", async () => {
  const { calls, fetcher } = recordingFetch()
  const reporter = new BackupReporter(makeContext(), { fetcher, sleep: () => Promise.resolve() })
  let exitCode: number | undefined

  const runner = new BackupRunner({
    context: makeContext(),
    operations: noopOperations(),
    reporter,
    loadConfigurations: () => Promise.reject(new Error("cannot read stacks dir")),
    exit: (code) => {
      exitCode = code
    },
  })

  await runner.run()

  assertEquals(exitCode, 1)
  assertEquals(calls.map((c) => c.url), [`${HC_URL}/start`, `${HC_URL}/fail`, NTFY_URL])
  assertStringIncludes(calls[1].body, "[FATAL] cannot read stacks dir")
  assertEquals(calls[2].headers.get("Priority"), "4")
  assertStringIncludes(calls[2].body, "cannot read stacks dir")
})

Deno.test("BackupRunner sends Healthchecks /fail and ntfy when a fatal error happens after backups succeeded", async () => {
  const dir = await Deno.makeTempDir({ prefix: "backup-main-test-" })
  try {
    const { calls, fetcher } = recordingFetch()
    const reporter = new BackupReporter(makeContext(), { fetcher, sleep: () => Promise.resolve() })
    let exitCode: number | undefined

    const runner = new BackupRunner({
      context: makeContext(),
      operations: noopOperations({
        calculateRepositorySizes: () => Promise.reject(new Error("du spawned failure")),
      }),
      reporter,
      loadConfigurations: () =>
        Promise.resolve([
          {
            name: "app",
            fileName: "app/backup.ts",
            sourcePaths: [dir],
            status: BackupStatus.IN_PROGRESS,
          },
        ]),
      exit: (code) => {
        exitCode = code
      },
    })

    await runner.run()

    assertEquals(exitCode, 1)
    assertEquals(calls.map((c) => c.url), [`${HC_URL}/start`, `${HC_URL}/fail`, NTFY_URL])
    assertStringIncludes(calls[1].body, "Success: 1/2")
    assertStringIncludes(calls[1].body, "[FATAL] du spawned failure")
    assertEquals(calls[2].headers.get("Priority"), "4")
    assertStringIncludes(calls[2].body, "du spawned failure")
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test("BackupRunner sends Healthchecks /fail and ntfy when an uncaught error aborts mid-loop", async () => {
  const dir = await Deno.makeTempDir({ prefix: "backup-main-mid-" })
  try {
    const { calls, fetcher } = recordingFetch()
    const reporter = new BackupReporter(makeContext(), { fetcher, sleep: () => Promise.resolve() })
    let exitCode: number | undefined

    const runner = new BackupRunner({
      context: makeContext(),
      operations: noopOperations({
        runAfterSuccess: (backup) => {
          if (backup.name === "first") return Promise.reject(new Error("hook exploded"))
          return Promise.resolve()
        },
      }),
      reporter,
      loadConfigurations: () =>
        Promise.resolve([
          {
            name: "first",
            fileName: "first/backup.ts",
            sourcePaths: [dir],
            status: BackupStatus.IN_PROGRESS,
          },
          {
            name: "second",
            fileName: "second/backup.ts",
            sourcePaths: [dir],
            status: BackupStatus.IN_PROGRESS,
          },
        ]),
      exit: (code) => {
        exitCode = code
      },
    })

    await runner.run()

    assertEquals(exitCode, 1)
    assertEquals(calls.map((c) => c.url), [`${HC_URL}/start`, `${HC_URL}/fail`, NTFY_URL])
    assertStringIncludes(calls[1].body, "[FATAL] hook exploded")
    assertStringIncludes(calls[2].body, "hook exploded")
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test("BackupRunner still exits 1 when sendNotification throws in the fatal catch block", async () => {
  let exitCode: number | undefined
  let notified = false

  const runner = new BackupRunner({
    context: makeContext(),
    operations: noopOperations(),
    reporter: {
      sendStartSignal: () => Promise.resolve(),
      printConsoleReport: () => {},
      sendNotification: () => {
        notified = true
        return Promise.reject(new Error("notifier itself broke"))
      },
    },
    loadConfigurations: () => Promise.reject(new Error("boom")),
    exit: (code) => {
      exitCode = code
    },
  })

  await runner.run()

  assertEquals(notified, true)
  assertEquals(exitCode, 1)
})
