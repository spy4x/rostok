// Tests for cli/domains-file.ts — the plaintext domain copy `rostok llms` reads without the key.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import { join } from "@std/path"
import { generateAgeKey } from "@spy4x/server/env-age64"
import { UserError } from "./errors.ts"
import {
  DOMAINS_FILE,
  encryptProjectEnv,
  explainEncryptError,
  readDomains,
} from "./domains-file.ts"

/** A temp project with an age key, `.env.root` and `servers/home/.env`; removed afterwards. */
async function withProject(
  rootEnv: string,
  serverEnv: string,
  fn: (dir: string, serverDir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "rostok-domains-file-" })
  try {
    await generateAgeKey(dir)
    const serverDir = join(dir, "servers", "home")
    await Deno.mkdir(serverDir, { recursive: true })
    await Deno.writeTextFile(join(dir, ".env.root"), rootEnv)
    await Deno.writeTextFile(join(serverDir, ".env"), serverEnv)
    await fn(dir, serverDir)
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
}

const SERVER_ENV = "SERVER_NAME=home\nNTFY_DOMAIN=ntfy.${DOMAIN}\nNTFY_TOKEN=s3cret\n"

Deno.test("domains: encrypt copies only SERVER_NAME, DOMAIN and *_DOMAIN keys", async () => {
  await withProject(
    "DOMAIN=example.com\nROOT_TOKEN=s3cret\n",
    SERVER_ENV,
    async (dir, serverDir) => {
      await encryptProjectEnv(dir)
      const server = await Deno.readTextFile(join(serverDir, DOMAINS_FILE))
      const root = await Deno.readTextFile(join(dir, DOMAINS_FILE))
      assertEquals(Object.keys(JSON.parse(server)), ["NTFY_DOMAIN", "SERVER_NAME"])
      assertEquals(JSON.parse(server).NTFY_DOMAIN.value, "ntfy.${DOMAIN}")
      assertEquals(Object.keys(JSON.parse(root)), ["DOMAIN"])
      assertEquals(server.includes("s3cret") || root.includes("s3cret"), false)
    },
  )
})

Deno.test("domains: re-encrypting unchanged values leaves domains.json byte-identical", async () => {
  await withProject("DOMAIN=example.com\n", SERVER_ENV, async (dir, serverDir) => {
    await encryptProjectEnv(dir)
    const first = await Deno.readTextFile(join(serverDir, DOMAINS_FILE))
    await encryptProjectEnv(dir)
    assertEquals(await Deno.readTextFile(join(serverDir, DOMAINS_FILE)), first)
  })
})

Deno.test("domains: an env file without domain keys gets no domains.json, an old one goes", async () => {
  await withProject("DOMAIN=example.com\n", SERVER_ENV, async (dir) => {
    await encryptProjectEnv(dir)
    await Deno.writeTextFile(join(dir, ".env.root"), "ROOT_TOKEN=s3cret\n")
    await encryptProjectEnv(dir)
    await assertRejects(() => Deno.stat(join(dir, DOMAINS_FILE)), Deno.errors.NotFound)
  })
})

Deno.test("domains: without .env, reads the domains of .env.age from domains.json", async () => {
  await withProject("", SERVER_ENV, async (dir, serverDir) => {
    await encryptProjectEnv(dir)
    await Deno.remove(join(serverDir, ".env"))
    const entries = await readDomains(join(serverDir, ".env"), join(serverDir, DOMAINS_FILE))
    assertEquals(entries, [
      { key: "SERVER_NAME", value: "home" },
      { key: "NTFY_DOMAIN", value: "ntfy.${DOMAIN}" },
    ])
  })
})

Deno.test("domains: an encrypted domain missing from domains.json fails, naming the key", async () => {
  await withProject("", SERVER_ENV, async (dir, serverDir) => {
    await encryptProjectEnv(dir)
    const path = join(serverDir, DOMAINS_FILE)
    const copies = JSON.parse(await Deno.readTextFile(path))
    delete copies.NTFY_DOMAIN
    await Deno.writeTextFile(path, JSON.stringify(copies))
    await Deno.remove(join(serverDir, ".env"))
    const err = await assertRejects(() => readDomains(join(serverDir, ".env"), path), UserError)
    assertStringIncludes(err.message, "NTFY_DOMAIN")
  })
})

Deno.test("domains: a copy older than the value in .env.age fails, naming the key", async () => {
  await withProject("", SERVER_ENV, async (dir, serverDir) => {
    await encryptProjectEnv(dir)
    const path = join(serverDir, DOMAINS_FILE)
    const stale = await Deno.readTextFile(path)
    await Deno.writeTextFile(join(serverDir, ".env"), SERVER_ENV.replace("ntfy.", "push."))
    await encryptProjectEnv(dir)
    await Deno.writeTextFile(path, stale)
    await Deno.remove(join(serverDir, ".env"))
    const err = await assertRejects(() => readDomains(join(serverDir, ".env"), path), UserError)
    assertStringIncludes(err.message, "NTFY_DOMAIN")
  })
})

Deno.test("encrypt: an unparseable configs/<app>.env says which file and what each line must be (#481)", async () => {
  await withProject("DOMAIN=example.com\n", SERVER_ENV, async (dir, serverDir) => {
    await Deno.mkdir(join(serverDir, "configs"), { recursive: true })
    await Deno.writeTextFile(join(serverDir, "configs", "app.env"), "APP_TOKEN=s3cret\r\n")
    await Deno.writeTextFile(join(serverDir, "configs", "web.env"), "s3cret-without-key\n")
    const err = await assertRejects(() => encryptProjectEnv(dir), UserError)
    assertStringIncludes(err.message, "\n  servers/home/configs/app.env: CRLF line endings")
    assertStringIncludes(err.message, "\n  servers/home/configs/web.env: unsupported env syntax")
    assertStringIncludes(err.message, "must be KEY=value, a # comment, or blank")
    assertStringIncludes(err.message, "Windows line endings (CRLF)")
    assertEquals(err.message.includes(dir), false, err.message)
    assertEquals(err.message.includes("s3cret"), false, err.message)
  })
})

Deno.test("encrypt: a failure that is not a parse error gets no line-format hint (#481)", () => {
  const err = explainEncryptError(
    new Error("env:encrypt failed for:\n/p/a.env: refusing to write through a symlink: x"),
    "/p",
  )
  assert(err instanceof UserError)
  assertEquals(
    err.message,
    "could not encrypt this file:\n  a.env: refusing to write through a symlink: x",
  )
})
