// Guards who can reach the mail tools (spy4x/rostok#143): only Open WebUI reaches the guard, only
// the guard reaches the upstream server, which asks for no credential, and no port is published.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface Compose {
  networks: Record<string, { name?: string; external?: boolean; internal?: boolean }>
  services: Record<
    string,
    {
      container_name: string
      networks: string[]
      ports?: string[]
      environment?: string[]
      entrypoint?: string[]
      command?: string[]
      memswap_limit?: string
      restart?: string
      healthcheck?: { test: string[]; timeout: string; retries: number }
      deploy?: { resources: { limits: { memory: string } } }
    }
  >
}

const compose = parse(
  await Deno.readTextFile(new URL("./compose.yml", import.meta.url)),
) as Compose

Deno.test("email-mcp: the network Open WebUI joins keeps its name and holds only the guard", () => {
  // Compose creates it under a fixed name, which Open WebUI's after.deploy.ts connects to.
  assertEquals(compose.networks.mcp, { name: "hl-email-mcp" })
  const onIt = Object.keys(compose.services).filter((s) =>
    compose.services[s].networks.includes("mcp")
  )
  assertEquals(onIt, ["email-mcp"])
  // Open WebUI's URL http://hl-email-mcp:9557/mcp reaches the guard.
  assertEquals(compose.services["email-mcp"].container_name, "hl-email-mcp")
  assertEquals(compose.services["email-mcp"].networks, ["mcp", "upstream"])
})

Deno.test("email-mcp: the upstream server is reachable only on an internal network it shares with the guard", () => {
  assertEquals(compose.networks.upstream, { name: "hl-email-mcp-upstream", internal: true })
  // Its other network is its way out to the mail host; no other service joins it.
  assertEquals(compose.networks.egress, { name: "hl-email-mcp-egress" })
  assertEquals(compose.services.upstream.networks, ["upstream", "egress"])
  const onEgress = Object.keys(compose.services).filter((s) =>
    compose.services[s].networks.includes("egress")
  )
  assertEquals(onEgress, ["upstream"])
})

Deno.test("email-mcp: no service is on the shared proxy network or publishes a port", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    assertEquals(service.ports, undefined, name)
    assertEquals(service.networks.includes("proxy"), false, name)
  }
  assertEquals(Object.keys(compose.networks).toSorted(), ["egress", "mcp", "upstream"])
  for (const network of Object.values(compose.networks)) assertEquals(network.external, undefined)
})

Deno.test("email-mcp: compose refuses to start the guard without EMAIL_MCP_TOKEN", () => {
  assertEquals(
    compose.services["email-mcp"].environment?.includes("EMAIL_MCP_TOKEN=${EMAIL_MCP_TOKEN:?}"),
    true,
  )
})

Deno.test("email-mcp: the upstream server starts the installed program, not uv run", () => {
  // The image's own entrypoint, `uv run mcp-email-server`, rebuilds the project at every start and
  // fetches its build tool from PyPI (spy4x/rostok#410).
  const [init, separator, program, flag, code] = compose.services.upstream.entrypoint ?? []
  assertEquals([init, separator, program, flag], [`tini`, `--`, `/app/.venv/bin/python`, `-c`])
  assertEquals(code.endsWith(`from mcp_email_server.cli import app; app()`), true, code)
  assertEquals(compose.services.upstream.command, [`streamable-http`])
})

Deno.test("email-mcp: the upstream server turns on stateless HTTP before its CLI starts", () => {
  // In stateful mode every initialize, the healthcheck's included, leaves a session in memory until
  // a restart: about 45 MiB per 1000, so the server ran out of memory and hung within days.
  // Every statement exactly, in order: a `#` in front of the setting, which a search for its text
  // would still find, fails here (spy4x/rostok#575).
  const code = compose.services.upstream.entrypoint?.[4] ?? ``
  assertEquals(code.split(`; `), [
    `from mcp_email_server.app import mcp`,
    `mcp.settings.stateless_http = True`,
    `from mcp_email_server.cli import app`,
    `app()`,
  ])
})

Deno.test("email-mcp: both services restart after a crash or an out-of-memory kill", () => {
  // With no swap, an out-of-memory kill is how a leak ends; only this policy starts it again.
  for (const name of ["email-mcp", "upstream"]) {
    assertEquals(compose.services[name].restart, `unless-stopped`, name)
  }
})

Deno.test("email-mcp: the guard's healthcheck asks /healthz, which calls upstream", () => {
  // guard.ts answers /healthz only after upstream answers, within 3 seconds; Docker's timeout must
  // be longer, or a slow upstream reads as a dead guard.
  const check = compose.services["email-mcp"].healthcheck
  assertEquals(check?.test, [
    "CMD",
    "wget",
    "-q",
    "-O",
    "/dev/null",
    "http://127.0.0.1:9557/healthz",
  ])
  assertEquals(check?.timeout, `5s`)
  assertEquals(check?.retries, 3)
})

Deno.test("email-mcp: no service has swap on top of its memory limit", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    assertEquals(service.memswap_limit, service.deploy?.resources.limits.memory, name)
    assertEquals(service.memswap_limit !== undefined, true, name)
  }
})
