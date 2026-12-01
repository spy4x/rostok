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

Deno.test("immich: each allowed @docker middleware is defined here and in no other stack", async () => {
  // Traefik's Docker provider merges labels of every container on the host, so another stack that
  // defines `hl-immich-kiosk-cors` could add a request header the tests above never see. A stack
  // of the user's own outside the catalog stays out of reach of this test.
  const docker = allowedMiddlewares.filter((m) => m.endsWith("@docker")).map((m) => m.slice(0, -7))
  const definedBy = (text: string, name: string) =>
    text.includes(`traefik.http.middlewares.${name}.`)
  const stacks = new URL("../", import.meta.url)
  for await (const stack of Deno.readDir(stacks)) {
    if (!stack.isDirectory) continue
    for await (const file of Deno.readDir(new URL(`${stack.name}/`, stacks))) {
      if (!/^compose.*\.ya?ml$/.test(file.name)) continue
      const text = await Deno.readTextFile(new URL(`${stack.name}/${file.name}`, stacks))
      for (const name of docker) {
        const here = stack.name === "immich" && file.name === "compose.yml"
        assertEquals(definedBy(text, name), here, `${stack.name}/${file.name} and ${name}`)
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
