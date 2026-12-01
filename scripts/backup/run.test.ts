// Runs the whole backup runner (`+main.ts`) as a subprocess against fake `restic`, `docker`,
// `sudo` and `du` shell scripts on PATH. Each fake exits 0 unless its body says otherwise, logs
// nothing real, and exits non-zero if it is ever invoked from itself (depth guard). The child gets
// a cleaned environment, so no setting of the machine running the test leaks in.

import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert"

/** A fake binary named `name` that answers `body` (shell) behind a depth guard. */
function fake(name: string, body: string): string {
  const guard = `FAKE_${name.toUpperCase()}_DEPTH`
  return `#!/bin/sh
if [ -n "$${guard}" ]; then echo "fake ${name} recursed" >&2; exit 99; fi
export ${guard}=1
${body}
exit 0
`
}

const REPO_ROOT = new URL("../..", import.meta.url).pathname

interface Server {
  dir: string
  apps: string
  bin: string
  /** Writes a backup config of `sourcePaths: [<dir>/data]` plus `extra` to `path` under apps. */
  config: (path: string, name: string, extra?: Record<string, unknown>) => Promise<void>
  run: () => Promise<{ code: number; output: string }>
}

/**
 * Sets up an apps root with empty stacks and configs folders, one data folder to back up, and
 * fake binaries; `docker` runs `dockerBody(bin)`, so a test decides how it fails. PATH holds only
 * the fakes, so the machine's real `docker` can never run; a body names other tools by full path.
 */
async function withServer(
  dockerBody: (bin: string) => string,
  fn: (s: Server) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "backup-run-test-" })
  try {
    const bin = `${dir}/bin`
    const apps = `${dir}/apps`
    await Deno.mkdir(bin)
    await Deno.mkdir(`${apps}/stacks`, { recursive: true })
    await Deno.mkdir(`${apps}/configs/backup`, { recursive: true })
    await Deno.mkdir(`${dir}/data`)
    await Deno.mkdir(`${dir}/backups`)
    await Deno.writeTextFile(`${dir}/data/file.txt`, "payload")
    for (const name of ["restic", "sudo"]) {
      await Deno.writeTextFile(`${bin}/${name}`, fake(name, ""), { mode: 0o755 })
    }
    await Deno.writeTextFile(`${bin}/docker`, fake("docker", dockerBody(bin)), { mode: 0o755 })
    await Deno.writeTextFile(`${bin}/du`, fake("du", `printf '0\\t%s\\n' "$2"`), { mode: 0o755 })

    const config = async (path: string, name: string, extra: Record<string, unknown> = {}) => {
      const file = `${apps}/${path}`
      await Deno.mkdir(file.slice(0, file.lastIndexOf("/")), { recursive: true })
      const body = JSON.stringify({ name, sourcePaths: [`${dir}/data`], ...extra })
      await Deno.writeTextFile(file, `export default ${body}\n`)
    }

    const run = async () => {
      const env: Record<string, string> = {
        PATH: bin,
        SSH_USER: "tester",
        PATH_APPS: apps,
        VOLUMES_PATH: `${dir}/volumes`,
        PATH_SYNC: `${dir}/sync`,
        SERVER_NAME: "test",
        PATH_BACKUPS: `${dir}/backups`,
        BACKUPS_PASSWORD: "pw",
      }
      for (const key of ["HOME", "DENO_DIR"]) {
        const value = Deno.env.get(key)
        if (value) env[key] = value
      }
      // --deny-net keeps the run off the network. A refused push would not fail the run (a failed
      // notification only logs an error), so the skip message asserted below is what shows that
      // no ntfy push was tried.
      const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", "--deny-net", `${REPO_ROOT}scripts/backup/+main.ts`],
        cwd: REPO_ROOT,
        env,
        clearEnv: true,
        stdout: "piped",
        stderr: "piped",
      }).output()
      return { code, output: new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr) }
    }

    await fn({ dir, apps, bin, config, run })
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
}

/** The report table's row of `name`: its status mark and its time column. */
function row(output: string, name: string): RegExpMatchArray | null {
  return output.match(new RegExp(`^.*(✅|❌) +\\| ${name} +\\|.*\\| (\\S+)$`, "m"))
}

Deno.test("a backup run with no ntfy settings completes and logs that ntfy is skipped", async () => {
  await withServer(() => "", async ({ config, run }) => {
    await config("configs/backup/data.backup.ts", "data")
    const { code, output } = await run()
    assertEquals(code, 0, output)
    assertStringIncludes(output, "NTFY_URL_BACKUPS is not set, skipping ntfy notifications")
    assertStringIncludes(output, "Backups finished: 1 / 1 successful")
  })
})

Deno.test("an exception while starting containers fails that backup and the run goes on", async () => {
  // `docker` stops the container, then disappears: starting it again throws NotFound.
  await withServer(() => `[ "$1" = stop ] && /bin/rm -f "$0"`, async ({ config, run }) => {
    // The stacks folder loads before configs/backup, so `app` runs first.
    await config("stacks/app/backup.ts", "app", { containers: { stop: ["app-db"] } })
    await config("configs/backup/data.backup.ts", "data")
    const { code, output } = await run()
    assertEquals(code, 1, output)
    assertStringIncludes(output, "[START] Could not start containers:")
    assertStringIncludes(output, "Backups finished: 1 / 2 successful")
    assertEquals(row(output, "app")?.[1], "❌", output)
    assertEquals(row(output, "data")?.[1], "✅", output)
  })
})

Deno.test("a failed stop fails that backup, starts the container and the run goes on", async () => {
  await withServer(
    (bin) =>
      `echo "$*" >> '${bin}/docker.log'
[ "$1" = stop ] && { echo "Error: no such container" >&2; exit 1; }`,
    async ({ bin, config, run }) => {
      await config("stacks/app/backup.ts", "app", { containers: { stop: ["app-db"] } })
      await config("configs/backup/data.backup.ts", "data")
      const { code, output } = await run()
      assertEquals(code, 1, output)
      assertEquals(Deno.readTextFileSync(`${bin}/docker.log`), "stop app-db\nstart app-db\n")
      assertStringIncludes(output, "Backups finished: 1 / 2 successful")
      assertEquals(row(output, "app")?.[1], "❌", output)
      assertEquals(row(output, "data")?.[1], "✅", output)
    },
  )
})

Deno.test("a config rejected at load gets a time in the report, not N/A", async () => {
  await withServer(() => "", async ({ apps, config, run }) => {
    await Deno.writeTextFile(`${apps}/configs/backup/broken.backup.ts`, "export const x = 1\n")
    await config("configs/backup/data.backup.ts", "data")
    const { code, output } = await run()
    assertEquals(code, 1, output)
    assertStringIncludes(output, "Backups finished: 1 / 2 successful")
    const broken = row(output, "broken")
    assertEquals(broken?.[1], "❌", output)
    assertMatch(broken?.[2] ?? "", /^\d+s$/, output)
  })
})
