// Guards the sign-in in front of SearXNG (spy4x/rostok#608): an open instance lets strangers
// search through the server until the search engines flag its address.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface Compose {
  services: Record<string, { labels?: string[] }>
}

const compose = parse(
  await Deno.readTextFile(new URL("./compose.yml", import.meta.url)),
) as Compose

Deno.test("searxng: the hl-searxng router asks Authelia unless SEARXNG_MIDDLEWARES opts out", () => {
  const prefix = "traefik.http.routers.hl-searxng.middlewares="
  const label = compose.services.searxng?.labels?.find((l) => l.startsWith(prefix)) ?? ""
  const value = label.slice(prefix.length)
  const fallback = value.match(/^\$\{SEARXNG_MIDDLEWARES:-(.*)\}$/)?.[1] ?? value
  assertEquals(fallback.split(",").includes("authelia@file"), true)
})
