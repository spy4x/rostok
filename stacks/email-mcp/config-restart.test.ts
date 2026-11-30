// The upstream server reads /config.toml, a single-file mount, only at start, and a deploy
// replaces the host file by renaming a new one over it, so the container kept the old file
// (spy4x/rostok#600). Deploy labels upstream with a hash of the rendered file: a changed file
// changes the label and `docker compose up -d` recreates upstream; an unchanged one leaves it.

import { assert, assertEquals, assertNotEquals } from "@std/assert"
import { parse } from "yaml"
import { CONFIG_HASH_LABEL, configHashCompose } from "../../cli/deploy/config-hash.ts"
import { renderConfig } from "./before.deploy.ts"

const composeText = await Deno.readTextFile(new URL("./compose.yml", import.meta.url))

const env = {
  EMAIL_MCP_HOST: "mail.example.com",
  EMAIL_MCP_USER: "me@example.com",
  EMAIL_MCP_PASSWORD: "old-password",
}

/** The generated hash file for a deploy with `vars`, read from a rendered config.toml. */
async function hashFile(vars: Record<string, string>): Promise<string> {
  const files: Record<string, string> = { "config.toml": renderConfig(vars) }
  const out = await configHashCompose(
    [composeText],
    vars,
    (path) => Promise.resolve(path in files ? new TextEncoder().encode(files[path]) : undefined),
  )
  assert(out, "expected a generated compose file")
  return out
}

function labels(out: string): Record<string, string> {
  const doc = parse(out) as { services: Record<string, { labels: Record<string, string> }> }
  return Object.fromEntries(
    Object.entries(doc.services).map(([name, def]) => [name, def.labels[CONFIG_HASH_LABEL]]),
  )
}

Deno.test("email-mcp: a changed mail password changes the upstream label, so deploy recreates it", async () => {
  const before = labels(await hashFile(env))
  const after = labels(await hashFile({ ...env, EMAIL_MCP_PASSWORD: "new-password" }))
  assertEquals(Object.keys(before), ["upstream"])
  assertNotEquals(after.upstream, before.upstream)
})

Deno.test("email-mcp: an unchanged config leaves the upstream label alone, so deploy keeps it running", async () => {
  assertEquals(await hashFile(env), await hashFile({ ...env }))
})

Deno.test("email-mcp: the hash file never holds the mail password", async () => {
  const out = await hashFile(env)
  assert(!out.includes("old-password") && !out.includes("me@example.com"))
})
