// Runs restore.ts end to end, as a subprocess, against a fake `docker` and a
// fake `restic` on PATH. The fake restic serves a snapshot tree from a folder
// and unpacks one path of it the way `restic restore --target --include`
// does: at <target><absolute path>. Both fakes log their arguments to
// absolute paths and exit 99 if they are ever invoked from themselves.

import { assert, assertEquals, assertNotEquals } from "@std/assert"
import { dirname, fromFileUrl, join } from "@std/path"

const SCRIPT = fromFileUrl(new URL("./restore.ts", import.meta.url))

function fakeDocker(dir: string): string {
  return `#!/bin/sh
if [ -n "$FAKE_DOCKER_DEPTH" ]; then echo "fake docker recursed" >&2; exit 99; fi
export FAKE_DOCKER_DEPTH=1
echo "$*" >> '${dir}/docker.log'
if [ -e '${dir}/fail-'"$1-$2" ]; then echo "Error: cannot $1 container $2" >&2; exit 1; fi
exit 0
`
}

function fakeRestic(dir: string): string {
  return `#!/bin/sh
if [ -n "$FAKE_RESTIC_DEPTH" ]; then echo "fake restic recursed" >&2; exit 99; fi
export FAKE_RESTIC_DEPTH=1
echo "$*" >> '${dir}/restic.log'
case "$3" in
  snapshots) cat '${dir}/snapshots.json' ;;
  restore)
    if [ -e '${dir}/fail-restore' ]; then echo "Fatal: restore failed" >&2; exit 1; fi
    mkdir -p "$6$(dirname "$8")" && cp -a '${dir}/snapshot'"$8" "$6$8" ;;
  *) echo "fake restic: unexpected $*" >&2; exit 2 ;;
esac
`
}

interface Harness {
  dir: string
  live: string
  /** Runs restore.ts and answers its question with `answer` (default "yes") on stdin. */
  run: (answer?: string) => Promise<{ code: number; output: string }>
  docker: () => string[]
}

/**
 * Sets up a server with a backup config of absolute paths (a folder and a
 * single file) and container names, its live data, and a snapshot of it.
 */
async function withServer(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "restore-script-test-" })
  try {
    const live = join(dir, "srv")
    const db = join(live, "postgres18")
    const key = join(live, "apps", "seed", "vapid.json")
    await Deno.mkdir(db, { recursive: true })
    await Deno.writeTextFile(join(db, "PG_VERSION"), "live")
    await Deno.mkdir(dirname(key), { recursive: true })
    await Deno.writeTextFile(key, "live-key")

    const snap = (path: string) => join(dir, "snapshot", path)
    await Deno.mkdir(snap(db), { recursive: true })
    await Deno.writeTextFile(join(snap(db), "PG_VERSION"), "snapshot")
    await Deno.mkdir(dirname(snap(key)), { recursive: true })
    await Deno.writeTextFile(snap(key), "snapshot-key")
    await Deno.writeTextFile(
      join(dir, "snapshots.json"),
      JSON.stringify([
        {
          id: "a1b2c3d4e5f6",
          short_id: "a1b2c3d4",
          time: "2026-11-29T03:00:00Z",
          paths: [db, key],
        },
      ]),
    )

    await Deno.mkdir(join(dir, "apps", "configs", "backup"), { recursive: true })
    await Deno.writeTextFile(
      join(dir, "apps", "configs", "backup", "seed.backup.ts"),
      `export default ${
        JSON.stringify({
          name: "seed",
          sourcePaths: [db, key],
          containers: { stop: ["seed-db", "seed-app"] },
        })
      }\n`,
    )
    await Deno.mkdir(join(dir, "backups", "seed"), { recursive: true })

    const bin = join(dir, "bin")
    await Deno.mkdir(bin)
    await Deno.writeTextFile(join(bin, "docker"), fakeDocker(dir), { mode: 0o755 })
    await Deno.writeTextFile(join(bin, "restic"), fakeRestic(dir), { mode: 0o755 })
    await Deno.writeTextFile(join(dir, "docker.log"), "")

    const run = async (answer = "yes") => {
      const child = new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", SCRIPT, "seed", "a1b2c3d4"],
        env: {
          PATH: `${bin}:${Deno.env.get("PATH")}`,
          SSH_USER: "tester",
          PATH_APPS: join(dir, "apps"),
          VOLUMES_PATH: join(dir, "volumes"),
          PATH_SYNC: join(dir, "sync"),
          SERVER_NAME: "test",
          PATH_BACKUPS: join(dir, "backups"),
          BACKUPS_PASSWORD: "pw",
          NO_COLOR: "1",
        },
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
    const docker = () => Deno.readTextFileSync(join(dir, "docker.log")).split("\n").filter(Boolean)
    await fn({ dir, live, run, docker })
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
}

const names = (path: string) => [...Deno.readDirSync(path)].map((e) => e.name).sort()

/** Asserts the live data is exactly as before the restore, with no leftovers beside it. */
function assertLiveUntouched(live: string): void {
  assertEquals(names(live), ["apps", "postgres18"])
  assertEquals(names(join(live, "postgres18")), ["PG_VERSION"])
  assertEquals(Deno.readTextFileSync(join(live, "postgres18", "PG_VERSION")), "live")
  assertEquals(names(join(live, "apps", "seed")), ["vapid.json"])
  assertEquals(Deno.readTextFileSync(join(live, "apps", "seed", "vapid.json")), "live-key")
}

Deno.test("restore script: absolute paths and container names restore in place", async () => {
  await withServer(async ({ live, run, docker }) => {
    const { code, output } = await run()
    assertEquals(code, 0, output)

    // Each path holds the snapshot's data, not the restore tree around it.
    assertEquals(names(join(live, "postgres18")), ["PG_VERSION"])
    assertEquals(Deno.readTextFileSync(join(live, "postgres18", "PG_VERSION")), "snapshot")
    const key = join(live, "apps", "seed", "vapid.json")
    assert(Deno.statSync(key).isFile, "vapid.json must stay a file")
    assertEquals(Deno.readTextFileSync(key), "snapshot-key")

    // The live data is kept beside it, and no .restore-* folder is left.
    const keptDb = names(live).filter((n) => n.startsWith("postgres18.backup-"))
    assertEquals(names(live), ["apps", "postgres18", ...keptDb])
    assertEquals(Deno.readTextFileSync(join(live, keptDb[0], "PG_VERSION")), "live")
    const keptKey = names(join(live, "apps", "seed")).filter((n) => n !== "vapid.json")
    assertEquals(keptKey.length, 1)
    assert(keptKey[0].startsWith("vapid.json.backup-"), keptKey[0])
    assertEquals(Deno.readTextFileSync(join(live, "apps", "seed", keptKey[0])), "live-key")

    assertEquals(docker(), ["stop seed-db", "stop seed-app", "start seed-db", "start seed-app"])
  })
})

Deno.test("restore script: a failed stop leaves the data in place and starts the containers", async () => {
  await withServer(async ({ dir, live, run, docker }) => {
    await Deno.writeTextFile(join(dir, "fail-stop-seed-app"), "")
    const { code, output } = await run()
    assertNotEquals(code, 0, output)
    assertLiveUntouched(live)
    assertEquals(docker(), ["stop seed-db", "stop seed-app", "start seed-db", "start seed-app"])
  })
})

Deno.test("restore script: any answer other than yes cancels and touches nothing", async () => {
  for (const answer of ["no", "y", "", "yes please", "ye"]) {
    await withServer(async ({ dir, live, run, docker }) => {
      const { code, output } = await run(answer)
      assertEquals(code, 0, output)
      assert(output.includes("Restore cancelled"), `answer ${JSON.stringify(answer)}: ${output}`)
      assertLiveUntouched(live)
      assertEquals(docker(), [])
      const restic = Deno.readTextFileSync(join(dir, "restic.log"))
      assert(!restic.includes(" restore "), `answer ${JSON.stringify(answer)} unpacked: ${restic}`)
    })
  }
})

Deno.test("restore script: a failed unpack stops nothing and changes no data", async () => {
  await withServer(async ({ dir, live, run, docker }) => {
    await Deno.writeTextFile(join(dir, "fail-restore"), "")
    const { code, output } = await run()
    assertNotEquals(code, 0, output)
    assertLiveUntouched(live)
    assertEquals(docker(), [])
  })
})
