// Runs the whole backup runner (`+main.ts`) as a subprocess against fake `restic`, `docker`,
// `sudo` and `du` shell scripts on PATH. Each fake exits 0, logs nothing real, and exits non-zero
// if it is ever invoked from itself (depth guard). The child gets a cleaned environment, so no
// setting of the machine running the test leaks in.

import { assertEquals, assertStringIncludes } from "@std/assert"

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

Deno.test("a backup run with no ntfy settings completes and logs that ntfy is skipped", async () => {
  const dir = await Deno.makeTempDir()
  try {
    const bin = `${dir}/bin`
    const apps = `${dir}/apps`
    await Deno.mkdir(bin)
    await Deno.mkdir(`${apps}/stacks`, { recursive: true })
    await Deno.mkdir(`${apps}/configs/backup`, { recursive: true })
    await Deno.mkdir(`${dir}/data`)
    await Deno.mkdir(`${dir}/backups`)
    await Deno.writeTextFile(`${dir}/data/file.txt`, "payload")
    await Deno.writeTextFile(
      `${apps}/configs/backup/data.backup.ts`,
      `export default { name: "data", sourcePaths: [${JSON.stringify(`${dir}/data`)}] }\n`,
    )
    for (const name of ["restic", "docker", "sudo"]) {
      await Deno.writeTextFile(`${bin}/${name}`, fake(name, ""), { mode: 0o755 })
    }
    await Deno.writeTextFile(`${bin}/du`, fake("du", `printf '0\\t%s\\n' "$2"`), { mode: 0o755 })

    const env: Record<string, string> = {
      PATH: `${bin}:/usr/bin:/bin`,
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
    // notification only logs an error), so the skip message asserted below is what shows that no
    // ntfy push was tried.
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--deny-net", `${REPO_ROOT}scripts/backup/+main.ts`],
      cwd: REPO_ROOT,
      env,
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).output()
    const output = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr)

    assertEquals(code, 0, output)
    assertStringIncludes(output, "NTFY_URL_BACKUPS is not set, skipping ntfy notifications")
    assertStringIncludes(output, "Backups finished: 1 / 1 successful")
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})
