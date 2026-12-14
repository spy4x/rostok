// Runs recover.ts end-to-end as a subprocess against a fake `restic` binary on PATH.
// PATH holds only the fake binary directory so the machine's real `restic` can never run,
// and the fake exits 99 if it is ever invoked recursively.

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import { fromFileUrl, join } from "@std/path"
import { main, recoverPartial, reinitRepo } from "./recover.ts"

const SCRIPT = fromFileUrl(new URL("./recover.ts", import.meta.url))

function fakeRestic(dir: string): string {
  return `#!/bin/sh
if [ -n "$FAKE_RESTIC_DEPTH" ]; then echo "fake restic recursed" >&2; exit 99; fi
export FAKE_RESTIC_DEPTH=1

repo=\${2##*/}
state='${dir}/state/'"$repo"
echo "$repo:$3\${4:+ $4}" >> '${dir}/restic.log'

mode=""
[ -r "$state.mode" ] && IFS= read -r mode < "$state.mode"

case "$3" in
  snapshots)
    case "$mode" in
      healthy)
        printf 'a1b2c3d4  2026-12-01 02:00:00  host  /data\\n'
        exit 0 ;;
      healthy-empty)
        exit 0 ;;
      partial)
        printf 'Ignoring broken snapshot deadbeef\\n' >&2
        printf 'a1b2c3d4  2026-12-01 02:00:00  host  /data\\n'
        exit 0 ;;
      broken)
        printf 'Fatal: config or key is damaged\\n' >&2
        exit 1 ;;
      *)
        printf 'unexpected mode %s for %s\\n' "$mode" "$repo" >&2
        exit 2 ;;
    esac ;;
  repair)
    if [ -e "$state.fail-repair" ]; then
      printf 'Fatal: cannot write index\\n' >&2
      exit 1
    fi
    if [ -r "$state.after-mode" ]; then
      IFS= read -r after < "$state.after-mode"
      printf '%s\\n' "$after" > "$state.mode"
    else
      printf 'healthy-empty\\n' > "$state.mode"
    fi
    exit 0 ;;
  init)
    if [ -e "$state.fail-init" ]; then
      printf 'Fatal: init failed on disk\\n' >&2
      exit 1
    fi
    if [ -r "$state.after-mode" ]; then
      IFS= read -r after < "$state.after-mode"
      printf '%s\\n' "$after" > "$state.mode"
    else
      printf 'healthy-empty\\n' > "$state.mode"
    fi
    exit 0 ;;
  *)
    printf 'fake restic: unexpected %s\\n' "$*" >&2
    exit 2 ;;
esac
`
}

interface RepoSetup {
  mode: "healthy" | "partial" | "broken"
  failRepair?: boolean
  failInit?: boolean
  afterMode?: "healthy" | "healthy-empty" | "partial" | "broken"
}

async function withBackups(
  repos: Record<string, RepoSetup>,
  fn: (ctx: {
    dir: string
    run: (answer?: string) => Promise<{ code: number; output: string }>
  }) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "recover-test-" })
  try {
    const bin = join(dir, "bin")
    const backups = join(dir, "backups")
    const state = join(dir, "state")
    await Deno.mkdir(bin)
    await Deno.mkdir(backups)
    await Deno.mkdir(state)
    await Deno.writeTextFile(join(bin, "restic"), fakeRestic(dir), { mode: 0o755 })
    await Deno.writeTextFile(join(dir, "restic.log"), "")

    for (const [name, setup] of Object.entries(repos)) {
      await Deno.mkdir(join(backups, name), { recursive: true })
      await Deno.writeTextFile(join(state, `${name}.mode`), `${setup.mode}\n`)
      if (setup.failRepair) await Deno.writeTextFile(join(state, `${name}.fail-repair`), "")
      if (setup.failInit) await Deno.writeTextFile(join(state, `${name}.fail-init`), "")
      if (setup.afterMode) {
        await Deno.writeTextFile(join(state, `${name}.after-mode`), `${setup.afterMode}\n`)
      }
    }

    const run = async (answer = "YES") => {
      const env: Record<string, string> = {
        PATH: bin,
        PATH_BACKUPS: backups,
        BACKUPS_PASSWORD: "pw",
        NO_COLOR: "1",
      }
      for (const key of ["HOME", "DENO_DIR"]) {
        const value = Deno.env.get(key)
        if (value) env[key] = value
      }
      const child = new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", SCRIPT],
        env,
        clearEnv: true,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn()
      const writer = child.stdin.getWriter()
      await writer.write(new TextEncoder().encode(`${answer}\n`))
      await writer.close()
      const { code, stdout, stderr } = await child.output()
      const decode = (b: Uint8Array) => new TextDecoder().decode(b)
      return { code, output: decode(stdout) + decode(stderr) }
    }

    await fn({ dir, run })
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
}

Deno.test("recover.ts exits 1 when restic repair index fails on a partial repo", async () => {
  await withBackups({ app: { mode: "partial", failRepair: true } }, async ({ run }) => {
    const { code, output } = await run()
    assertEquals(code, 1, output)
    assertStringIncludes(output, "repair index failed")
    assertStringIncludes(output, "1 repo(s) could not be recovered: app")
  })
})

Deno.test("recover.ts exits 1 when restic init fails on a broken repo", async () => {
  await withBackups({ db: { mode: "broken", failInit: true } }, async ({ run }) => {
    const { code, output } = await run()
    assertEquals(code, 1, output)
    assertStringIncludes(output, "init failed")
    assertStringIncludes(output, "1 repo(s) could not be recovered: db")
  })
})

Deno.test("recover.ts exits 1 when final checkRepo still reports non-healthy after exit-0 recovery", async () => {
  await withBackups(
    {
      app: { mode: "partial", afterMode: "partial" },
      db: { mode: "broken", afterMode: "broken" },
    },
    async ({ run }) => {
      const { code, output } = await run()
      assertEquals(code, 1, output)
      assertStringIncludes(output, "2 repo(s) could not be recovered:")
      assertStringIncludes(output, "app")
      assertStringIncludes(output, "db")
    },
  )
})

Deno.test("recoverPartial throws when restic repair index exits non-zero", async () => {
  await withBackups({ app: { mode: "partial", failRepair: true } }, async ({ dir }) => {
    await assertRejects(
      () => recoverPartial(join(dir, "backups", "app"), "pw", join(dir, "bin", "restic")),
      Error,
      "repair index failed: Fatal: cannot write index",
    )
  })
})

Deno.test("reinitRepo throws when restic init exits non-zero", async () => {
  await withBackups({ db: { mode: "broken", failInit: true } }, async ({ dir }) => {
    await assertRejects(
      () => reinitRepo(join(dir, "backups", "db"), "pw", join(dir, "bin", "restic")),
      Error,
      "init failed: Fatal: init failed on disk",
    )
  })
})

Deno.test("main records a repo whose final checkRepo is not healthy and exits 1", async () => {
  await withBackups({ app: { mode: "partial", afterMode: "partial" } }, async ({ dir }) => {
    let exitCode: number | undefined
    await main({
      password: "pw",
      basePath: join(dir, "backups"),
      dryRun: false,
      confirm: () => true,
      resticBin: join(dir, "bin", "restic"),
      exit: (code) => {
        exitCode = code
      },
    })
    assertEquals(exitCode, 1)
  })
})

Deno.test("recover.ts exits 0 when all partial and broken repos recover to healthy", async () => {
  await withBackups(
    {
      ok: { mode: "healthy" },
      app: { mode: "partial", afterMode: "healthy-empty" },
      db: { mode: "broken", afterMode: "healthy-empty" },
    },
    async ({ run }) => {
      const { code, output } = await run()
      assertEquals(code, 0, output)
      assertStringIncludes(output, "Done.")
    },
  )
})
