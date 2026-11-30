import { assertEquals, assertStringIncludes } from "@std/assert"
import { BackupStatus } from "./types.ts"
import type { BackupConfigState } from "./types.ts"

// config.ts reads the runner's env when imported: set it for the import, then put it back so
// other test files in the same process see the env they started with.
const RUNNER_ENV = {
  SSH_USER: "tester",
  PATH_APPS: "/nonexistent/apps",
  VOLUMES_PATH: "/nonexistent/volumes",
  PATH_SYNC: "/nonexistent/sync",
  SERVER_NAME: "test",
}
const saved = Object.keys(RUNNER_ENV).map((k) => [k, Deno.env.get(k)] as const)
for (const [k, v] of Object.entries(RUNNER_ENV)) Deno.env.set(k, v)
const { BackupConfigProcessor } = await import("./config.ts?afterSuccess")
for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)

function config(afterSuccess: unknown): BackupConfigState {
  return {
    name: "app",
    sourcePaths: ["/nonexistent/app"],
    afterSuccess: afterSuccess as string[],
    fileName: "app/backup.ts",
    status: BackupStatus.IN_PROGRESS,
  }
}

function stopDefault(fileName: string): BackupConfigState {
  return {
    name: "app",
    sourcePaths: ["/nonexistent/app"],
    containers: { stop: "default" },
    fileName,
    status: BackupStatus.IN_PROGRESS,
  }
}

Deno.test("stop default in a stack's backup.ts resolves to its compose stack", () => {
  const c = stopDefault("app/backup.ts")
  assertEquals(BackupConfigProcessor.normalize(c), true)
  assertEquals(c.containers?.stop, ["__compose__"])
})

Deno.test("stop default in a configs/backup file fails the config and says to list containers", () => {
  const c = stopDefault("app.backup.ts")
  assertEquals(BackupConfigProcessor.normalize(c), false)
  assertEquals(c.status, BackupStatus.ERROR)
  assertEquals(c.errorAtStep, "config")
  assertStringIncludes(c.error ?? "", "list the containers to stop by name")
})

Deno.test("a valid afterSuccess passes normalize unchanged", () => {
  const c = config(["docker", "exec", "app-db", "true"])
  assertEquals(BackupConfigProcessor.normalize(c), true)
  assertEquals(c.afterSuccess, ["docker", "exec", "app-db", "true"])
  assertEquals(c.afterSuccessError, undefined)
})

Deno.test("an invalid afterSuccess is dropped with a warning and the backup still runs", () => {
  for (const bad of ["docker exec app-db true", [], [""], ["docker", 1]]) {
    const c = config(bad)
    assertEquals(
      BackupConfigProcessor.normalize(c),
      true,
      `normalize refused ${JSON.stringify(bad)}`,
    )
    assertEquals(c.status, BackupStatus.IN_PROGRESS)
    assertEquals(c.afterSuccess, undefined)
    assertEquals(
      c.afterSuccessError,
      "afterSuccess must be a non-empty list of strings; hook skipped",
    )
  }
})
