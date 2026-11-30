// Guards Immich's exposure (spy4x/rostok#551): no Traefik router adds an API key to a request,
// which would let anyone without a login read what that key reads, and no service publishes a
// port that skips Traefik and TLS.

import { assert, assertEquals } from "@std/assert"
import { parse } from "yaml"
import { renderCompose } from "../compose-interpolate.ts"

interface Compose {
  services: Record<string, { labels?: string[]; ports?: unknown[] }>
}

const compose = parse(
  await renderCompose("immich", { IMMICH_DOMAIN: "photos.example.com" }),
) as Compose

Deno.test("immich: no router adds a request header such as an API key", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    const added = (service.labels ?? []).filter((l) => /customrequestheaders/i.test(l))
    assertEquals(added, [], `${name} adds request headers at Traefik`)
  }
})

// The only middlewares an Immich router may use. None adds a request header: frame-deny@file and
// robots-deny@file (stacks/traefik/dynamic/00-base.yml) set response headers only, and
// hl-immich-kiosk-cors@docker is defined in compose.yml, where the test below holds it to response
// headers. Any other middleware, from a file or a label, could add an API key to the request.
const allowedMiddlewares = ["frame-deny@file", "robots-deny@file", "hl-immich-kiosk-cors@docker"]

Deno.test("immich: routers use only middlewares that add no request header", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    for (const label of service.labels ?? []) {
      const match = label.match(/^traefik\.http\.routers\.([^.=]+)\.middlewares=(.*)$/i)
      if (!match) continue
      for (const middleware of match[2].split(",").map((m) => m.trim()).filter(Boolean)) {
        assert(
          allowedMiddlewares.includes(middleware),
          `${name}: router ${match[1]} uses ${middleware}, which is not on the allow-list; a ` +
            `middleware can add a request header such as an API key (spy4x/rostok#551). Allow it ` +
            `in compose.test.ts only after checking it sets no request header.`,
        )
      }
    }
  }
})

Deno.test("immich: middlewares defined in labels set only response headers", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    const defined = (service.labels ?? []).filter((l) => /^traefik\.http\.middlewares\./i.test(l))
    for (const label of defined) {
      assert(
        /^traefik\.http\.middlewares\.[^.=]+\.headers\.customresponseheaders\./i.test(label),
        `${name}: ${label} is more than a response header; a middleware here must not touch ` +
          `the request (spy4x/rostok#551)`,
      )
    }
  }
})

Deno.test("immich: no service publishes a port on the host", () => {
  for (const [name, service] of Object.entries(compose.services)) {
    assert(!service.ports?.length, `${name} publishes ${JSON.stringify(service.ports)}`)
  }
})
