// Tests the Postgres 19 deploy guard for the standalone `postgres` stack.

import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
  buildCheckScript,
  CANNOT_ENTER,
  check,
  INCOMPLETE,
  oldTagRefusal,
  REFUSE,
} from "./before.deploy.ts"

async function volumes(...dirs: string[]): Promise<string> {
  const root = await Deno.makeTempDir()
  for (const dir of dirs) await Deno.mkdir(`${root}/${dir}`, { recursive: true })
  return root
}

async function runCheck(
  volumesPath: string,
  env: Record<string, string> = {},
): Promise<number> {
  const script = buildCheckScript(volumesPath)
  return (await new Deno.Command("sh", { args: ["-c", script], env, stdout: "null" }).output()).code
}

async function fakePath(
  root: string,
  uid: string,
  sudoCode: number,
  lsFails = false,
): Promise<string> {
  const bin = `${root}/fake-bin`
  await Deno.mkdir(bin, { recursive: true })
  const guard = `[ -z "$FAKE_BIN_DEPTH" ] || exit 99; export FAKE_BIN_DEPTH=1`
  const write = (name: string, body: string) =>
    Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${guard}\n${body}\n`, { mode: 0o755 })
  await write("id", `echo ${uid}`)
  await write("sudo", `echo "sudo: fake" >&2; [ "$1" = -n ] || exit 98; exit ${sudoCode}`)
  if (lsFails) await write("ls", `echo "ls: Permission denied" >&2; exit 2`)
  return `${bin}:${Deno.env.get("PATH")}`
}

const cases: { name: string; dirs: string[]; code: number }[] = [
  { name: "passes a fresh install with no stack folder", dirs: [], code: 0 },
  { name: "passes an empty data folder", dirs: ["postgres/data"], code: 0 },
  {
    name: "refuses when only Postgres 18 data exists",
    dirs: ["postgres/data/18/docker"],
    code: REFUSE,
  },
  {
    name: "passes once Postgres 19 data exists",
    dirs: ["postgres/data/19/docker"],
    code: 0,
  },
  {
    name: "passes when Postgres 19 exists alongside 18",
    dirs: ["postgres/data/18/docker", "postgres/data/19/docker"],
    code: 0,
  },
]

for (const c of cases) {
  Deno.test(`postgres stack guard: ${c.name}`, async () => {
    const root = await volumes(...c.dirs)
    try {
      assertEquals(await runCheck(root), c.code)
    } finally {
      await Deno.remove(root, { recursive: true })
    }
  })
}

Deno.test("postgres stack guard: refuses while an upgrade did not finish", async () => {
  const root = await volumes("postgres/data/19/docker")
  try {
    await Deno.writeTextFile(`${root}/postgres/data/.upgrade-incomplete`, "kept\n")
    assertEquals(await runCheck(root), INCOMPLETE)
    const env = (key: string) =>
      ({ VOLUMES_PATH: root, SSH_LOCAL: "true" } as Record<string, string>)[key]
    const message = await check(env)
    assert(message !== undefined)
    assertStringIncludes(message, "did not finish")
    assertStringIncludes(message, `sudo sh upgrade.sh ${root} postgres`)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test("postgres stack guard: refuses POSTGRES_IMAGE_TAG of Postgres 18 or older", () => {
  for (const tag of ["16", "17.2-alpine", "18", "18.7-alpine", "18.7@sha256:abc"]) {
    const message = oldTagRefusal(tag)
    assert(message !== undefined, tag)
    assertStringIncludes(message, `POSTGRES_IMAGE_TAG=${tag}`)
  }
  for (const tag of [undefined, "19", "19.0-alpine", "19-alpine", "latest"]) {
    assertEquals(oldTagRefusal(tag), undefined, tag)
  }
})

Deno.test("postgres stack guard: unreadable data folder asks sudo", async () => {
  const root = await volumes("postgres/data/18/docker")
  try {
    const asUser = { PATH: await fakePath(root, "1000", 7, true) }
    assertEquals(await runCheck(root, asUser), 7)
    const asRoot = { PATH: await fakePath(root, "0", 0, true) }
    assertEquals(await runCheck(root, asRoot), CANNOT_ENTER)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})
