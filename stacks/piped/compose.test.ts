// Guards the sign-in in front of Piped's three public hosts (spy4x/rostok#608): an open instance
// let a crawler proxy YouTube through the server until YouTube flagged its address.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface Compose {
  services: Record<string, { labels?: string[] }>
}

const compose = parse(
  await Deno.readTextFile(new URL("./compose.yml", import.meta.url)),
) as Compose

/** The middlewares a router gets when its override variable is unset, or null without a label. */
function defaultMiddlewares(service: string, router: string): string[] | null {
  const prefix = `traefik.http.routers.${router}.middlewares=`
  const label = compose.services[service]?.labels?.find((l) => l.startsWith(prefix))
  if (!label) return null
  const value = label.slice(prefix.length)
  const fallback = value.match(/^\$\{[A-Z_]+:-(.*)\}$/)?.[1] ?? value
  return fallback.split(",")
}

for (
  const [service, router, variable] of [
    ["frontend", "hl-piped", "PIPED_MIDDLEWARES"],
    ["backend", "hl-piped-api", "PIPED_API_MIDDLEWARES"],
    ["proxy", "hl-piped-proxy", "PIPED_PROXY_MIDDLEWARES"],
  ]
) {
  Deno.test(`piped: the ${router} router asks Authelia unless ${variable} opts out`, () => {
    assertEquals(defaultMiddlewares(service, router)?.includes("authelia@file"), true)
  })
}
