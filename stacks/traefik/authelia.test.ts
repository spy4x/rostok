// Guards the authelia middleware in dynamic/authelia.yml (spy4x/rostok#557). Seven stacks name
// `authelia@file`; the middleware must reach the authelia stack's container and strip the identity
// headers a client could forge.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface ForwardAuth {
  forwardAuth: { address: string; authResponseHeaders?: string[]; trustForwardHeader?: boolean }
}

const shipped = parse(
  await Deno.readTextFile(new URL("./dynamic/authelia.yml", import.meta.url)),
) as { http: { middlewares: Record<string, ForwardAuth> } }

const compose = parse(
  await Deno.readTextFile(new URL("../authelia/compose.yml", import.meta.url)),
) as { services: { authelia: { container_name: string; labels: string[] } } }

const authelia = shipped.http.middlewares["authelia"]!.forwardAuth

Deno.test("the authelia middleware asks the authelia stack's container on its Traefik port", () => {
  const { container_name, labels } = compose.services.authelia
  const port = labels
    .map((label) =>
      /^traefik\.http\.services\.[^.]+\.loadbalancer\.server\.port=(\d+)$/.exec(label)
    )
    .find((match) => match)?.[1]
  assertEquals(authelia.address, `http://${container_name}:${port}/api/authz/forward-auth`)
})

Deno.test("the authelia middleware replaces the identity headers a client could send", () => {
  assertEquals(authelia.authResponseHeaders, [
    "Remote-User",
    "Remote-Groups",
    "Remote-Email",
    "Remote-Name",
  ])
})

Deno.test("authelia.yml defines only the authelia middleware, so dropping it drops nothing else", () => {
  assertEquals(Object.keys(shipped), ["http"])
  assertEquals(Object.keys(shipped.http), ["middlewares"])
  assertEquals(Object.keys(shipped.http.middlewares), ["authelia"])
})
