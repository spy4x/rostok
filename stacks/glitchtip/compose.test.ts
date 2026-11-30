// Guards the choices in the GlitchTip stack's compose.yml (spy4x/rostok#577): who can reach the
// stores, that sign-up and uptime checks stay off, and that the public URL GlitchTip builds DSNs
// from matches the host Traefik routes.

import { assert, assertEquals } from "@std/assert"
import { parse } from "yaml"
import { hostsIn, renderCompose } from "../compose-interpolate.ts"

interface Service {
  image: string
  command?: string[]
  environment?: string[]
  networks?: string[]
  labels?: string[]
}

interface Compose {
  networks: Record<string, { external?: boolean; internal?: boolean; name?: string } | null>
  services: Record<string, Service>
}

const env = { DOMAIN: "example.com", VOLUMES_PATH: "/srv", PROJECT: "glitchtip" }
const rendered = await renderCompose("glitchtip", env)
const compose = parse(rendered) as Compose

/** The `KEY=value` environment of a service as a map. */
function envOf(service: string): Map<string, string> {
  return new Map(
    (compose.services[service].environment ?? []).map((line) => {
      const at = line.indexOf("=")
      return [line.slice(0, at), line.slice(at + 1)]
    }),
  )
}

Deno.test("glitchtip: the database and Valkey join only the stack's internal network", () => {
  assertEquals(compose.services["glitchtip-db"].networks, ["glitchtip"])
  assertEquals(compose.services["glitchtip-valkey"].networks, ["glitchtip"])
  assertEquals(compose.networks["glitchtip"], { internal: true })
})

Deno.test("glitchtip: the app joins the proxy network for Traefik and the stack's network", () => {
  assertEquals(compose.services["glitchtip"].networks, ["proxy", "glitchtip"])
})

Deno.test("glitchtip: one app container, no separate worker", () => {
  // GlitchTip 7 refuses a worker role; the app process runs the queue itself.
  assertEquals(Object.keys(compose.services).sort(), [
    "glitchtip",
    "glitchtip-db",
    "glitchtip-valkey",
  ])
})

Deno.test("glitchtip: sign-up and organization creation are off", () => {
  const app = envOf("glitchtip")
  assertEquals(app.get("ENABLE_USER_REGISTRATION"), "false")
  assertEquals(app.get("ENABLE_ORGANIZATION_CREATION"), "false")
})

Deno.test("glitchtip: its own uptime monitoring is off", () => {
  assertEquals(envOf("glitchtip").get("GLITCHTIP_ENABLE_UPTIME"), "false")
})

Deno.test("glitchtip: DSNs use the same HTTPS host that Traefik routes", () => {
  const app = envOf("glitchtip")
  assertEquals(hostsIn(rendered), ["errors.example.com"])
  assertEquals(app.get("GLITCHTIP_DOMAIN"), "https://errors.example.com")
  assertEquals(app.get("CSRF_TRUSTED_ORIGINS"), "https://errors.example.com")
  assertEquals(app.get("ALLOWED_HOSTS"), "errors.example.com,localhost")
})

Deno.test("glitchtip: a set GLITCHTIP_DOMAIN moves the router and the DSN host together", async () => {
  const moved = await renderCompose("glitchtip", { ...env, GLITCHTIP_DOMAIN: "bugs.example.net" })
  assertEquals(hostsIn(moved), ["bugs.example.net"])
  assert(moved.includes("GLITCHTIP_DOMAIN=https://bugs.example.net\n"))
})

Deno.test("glitchtip: the router has no sign-in middleware, so SDKs can post events", () => {
  const middlewares = (compose.services["glitchtip"].labels ?? [])
    .filter((l) => l.includes(".middlewares="))
  assertEquals(middlewares, [
    "traefik.http.routers.hl-glitchtip.middlewares=frame-deny@file,robots-deny@file",
  ])
})

Deno.test("glitchtip: the database runs Postgres 18 with the lock budget GlitchTip asks for", () => {
  const db = compose.services["glitchtip-db"]
  assertEquals(db.image, "postgres:18-alpine")
  assertEquals(db.command, ["postgres", "-c", "max_locks_per_transaction=512"])
})
