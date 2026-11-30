import { assertEquals, assertNotEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { fromFileUrl } from "@std/path"
import { checkPublicRoute } from "./before.deploy.ts"

/** An env reader over a plain object, like `Deno.env.get` over the hook's filtered .env. */
const envOf = (env: Record<string, string>) => (key: string) => env[key]

Deno.test("caldav-mcp hook: a public route with a blank trusted proxy stops the deploy, naming the key and the README section", () => {
  for (const proxies of [undefined, ``, `  `]) {
    const env: Record<string, string> = { CALDAV_MCP_PUBLIC: `true` }
    if (proxies !== undefined) env.CALDAV_MCP_TRUSTED_PROXIES = proxies
    const err = assertThrows(() => checkPublicRoute(envOf(env)), Error)
    assertStringIncludes(err.message, `CALDAV_MCP_TRUSTED_PROXIES`)
    assertStringIncludes(err.message, `"Public with OAuth"`)
  }
})

Deno.test("caldav-mcp hook: every value Traefik reads as true counts as a public route", () => {
  for (const value of [`1`, `t`, `T`, `TRUE`, `True`]) {
    assertThrows(
      () => checkPublicRoute(envOf({ CALDAV_MCP_PUBLIC: value })),
      Error,
      `CALDAV_MCP_TRUSTED_PROXIES`,
      `CALDAV_MCP_PUBLIC=${value}`,
    )
  }
})

Deno.test("caldav-mcp hook: a public route with a trusted proxy deploys", () => {
  checkPublicRoute(
    envOf({ CALDAV_MCP_PUBLIC: `true`, CALDAV_MCP_TRUSTED_PROXIES: `192.0.2.10/32` }),
  )
})

/** Runs the hook as deploy does, with only `env` set, and returns its exit code and stderr. */
async function runHook(env: Record<string, string>): Promise<{ code: number; stderr: string }> {
  const { code, stderr } = await new Deno.Command(Deno.execPath(), {
    args: [`run`, `--allow-env`, fromFileUrl(new URL(`./before.deploy.ts`, import.meta.url))],
    env,
    clearEnv: true,
    stdout: `null`,
    stderr: `piped`,
  }).output()
  return { code, stderr: new TextDecoder().decode(stderr) }
}

Deno.test("caldav-mcp hook: run as a process, a public route with a blank trusted proxy exits non-zero", async () => {
  const { code, stderr } = await runHook({ CALDAV_MCP_PUBLIC: `true` })
  assertNotEquals(code, 0)
  assertStringIncludes(stderr, `CALDAV_MCP_TRUSTED_PROXIES`)
})

Deno.test("caldav-mcp hook: run as a process, a public route with a trusted proxy exits 0", async () => {
  const env = { CALDAV_MCP_PUBLIC: `true`, CALDAV_MCP_TRUSTED_PROXIES: `192.0.2.10/32` }
  assertEquals((await runHook(env)).code, 0)
})

Deno.test("caldav-mcp hook: with the route off a blank trusted proxy still deploys", () => {
  for (const publicRoute of [undefined, `false`, ``]) {
    checkPublicRoute(envOf(publicRoute === undefined ? {} : { CALDAV_MCP_PUBLIC: publicRoute }))
  }
})
