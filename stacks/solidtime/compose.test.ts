// Guards solidtime's hardening (spy4x/rostok#610): sign-ups stay off in every container, every
// container runs with no-new-privileges, the web container's start script stops at its first
// failed step, and the image tag is a release, since the web container migrates the database on
// every start.

import { assertEquals, assertNotEquals } from "@std/assert"
import { parse } from "yaml"
import { renderCompose } from "../compose-interpolate.ts"
import meta from "./+meta.ts"

interface Service {
  image: string
  entrypoint?: string[]
  environment?: Record<string, string> | string[]
  security_opt?: string[]
}

const compose = parse(await renderCompose("solidtime", {}), { merge: true }) as {
  services: Record<string, Service>
}
const apps = ["solidtime", "solidtime-scheduler", "solidtime-queue"]

Deno.test("solidtime: sign-ups stay off in the web, scheduler and queue containers", () => {
  for (const name of apps) {
    const env = compose.services[name].environment as Record<string, string>
    assertEquals(env.APP_ENABLE_REGISTRATION, "off", name)
  }
})

Deno.test("solidtime: every container runs with no-new-privileges", () => {
  const names = Object.keys(compose.services)
  assertEquals(names.length, 5)
  for (const name of names) {
    assertEquals(
      compose.services[name].security_opt?.includes("no-new-privileges:true"),
      true,
      name,
    )
  }
})

Deno.test("solidtime: the image tag defaults to a release, in compose and +meta.ts", () => {
  const tag = String(meta.variables.find((v) => v.key === "SOLIDTIME_IMAGE_TAG")?.default)
  assertEquals(/^\d+\.\d+\.\d+$/.test(tag), true, tag)
  for (const name of apps) assertEquals(compose.services[name].image, `solidtime/solidtime:${tag}`)
})

/**
 * Run the web container's entrypoint script with `sh` in a fresh folder, with fake `php` and
 * `start-container` on PATH that log their calls. `phpFails` makes `php` exit 1 before it writes
 * the key; `keyExists` creates the key first, as on every start after the first.
 */
async function runEntrypoint(
  opts: { phpFails?: boolean; keyExists?: boolean },
): Promise<{ code: number; calls: string[]; dir: string }> {
  const [shell, flag, script] = compose.services.solidtime.entrypoint!
  assertEquals([shell, flag], ["sh", "-c"])
  const dir = await Deno.makeTempDir({ prefix: "solidtime-entrypoint-" })
  const bin = `${dir}/bin`
  const work = `${dir}/work`
  const log = `${dir}/calls.log`
  await Deno.mkdir(bin)
  await Deno.mkdir(`${work}/storage`, { recursive: true })
  if (opts.keyExists) await Deno.writeTextFile(`${work}/storage/oauth-private.key`, "")
  // The depth guard stops a fake that ends up calling itself.
  const guard = `[ "\${FAKE_DEPTH:-0}" -lt 1 ] || exit 99\nexport FAKE_DEPTH=1\n`
  await Deno.writeTextFile(
    `${bin}/php`,
    `#!/bin/sh\n${guard}echo "php $*" >> ${log}\n` +
      (opts.phpFails ? "exit 1\n" : "touch storage/oauth-private.key\n"),
    { mode: 0o755 },
  )
  await Deno.writeTextFile(
    `${bin}/start-container`,
    `#!/bin/sh\n${guard}echo start-container >> ${log}\n`,
    { mode: 0o755 },
  )
  const { code } = await new Deno.Command("/bin/sh", {
    args: ["-c", script],
    cwd: work,
    env: { PATH: `${bin}:/usr/bin:/bin` },
    clearEnv: true,
  }).output()
  const calls = (await Deno.readTextFile(log).catch(() => "")).split("\n").filter(Boolean)
  return { code, calls, dir }
}

Deno.test("solidtime: a fresh storage gets its folders and OAuth keys, then the app starts", async () => {
  const run = await runEntrypoint({})
  try {
    assertEquals(run.code, 0)
    assertEquals(run.calls, ["php artisan passport:keys", "start-container"])
    assertEquals((await Deno.stat(`${run.dir}/work/storage/framework/views`)).isDirectory, true)
  } finally {
    await Deno.remove(run.dir, { recursive: true })
  }
})

Deno.test("solidtime: an existing OAuth key is kept and the app starts", async () => {
  const run = await runEntrypoint({ keyExists: true })
  try {
    assertEquals(run.code, 0)
    assertEquals(run.calls, ["start-container"])
  } finally {
    await Deno.remove(run.dir, { recursive: true })
  }
})

Deno.test("solidtime: a failed key generation stops the container before the app starts", async () => {
  const run = await runEntrypoint({ phpFails: true })
  try {
    assertNotEquals(run.code, 0)
    assertEquals(run.calls, ["php artisan passport:keys"])
  } finally {
    await Deno.remove(run.dir, { recursive: true })
  }
})
