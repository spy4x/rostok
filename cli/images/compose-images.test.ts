import { assertEquals, assertRejects } from "@std/assert"
import { join } from "@std/path"
import {
  composeDockerfiles,
  ComposeReadError,
  parseComposeImages,
  stackImages,
} from "./compose-images.ts"

Deno.test("parseComposeImages finds variable-tagged images and leaves hardcoded, untagged and suffixed ones alone", () => {
  const images = parseComposeImages(`
services:
  gatus:
    image: ghcr.io/twin/gatus:\${GATUS_IMAGE_TAG:-latest}
  proxy:
    image: "traefik:\${TRAEFIK_IMAGE_TAG:-3.7.6}"
  db:
    image: postgres:\${DB_IMAGE_TAG-16}
  hardcoded:
    image: redis:7.4
  untagged:
    image: busybox
  no-default:
    image: nginx:\${NGINX_IMAGE_TAG}
  suffixed:
    image: ghcr.io/immich-app/immich-machine-learning:\${IMMICH_VERSION:-release}-cuda
  built:
    build: .
`)
  assertEquals(images, [
    { image: "ghcr.io/twin/gatus", variable: "GATUS_IMAGE_TAG", defaultTag: "latest" },
    { image: "traefik", variable: "TRAEFIK_IMAGE_TAG", defaultTag: "3.7.6" },
    { image: "postgres", variable: "DB_IMAGE_TAG", defaultTag: "16" },
  ])
})

Deno.test("parseComposeImages gives one entry when two services share a tag variable", () => {
  const images = parseComposeImages(`
services:
  server:
    image: ghcr.io/immich-app/immich-server:\${IMMICH_VERSION:-release}
  worker:
    image: ghcr.io/immich-app/immich-worker:\${IMMICH_VERSION:-release}
`)
  assertEquals(images.map((i) => i.image), ["ghcr.io/immich-app/immich-server"])
})

// spy4x/rostok#471: a built service passes its base image's tag as a build argument.
const BUILT_COMPOSE = `
services:
  server:
    build:
      context: .
      dockerfile: Dockerfile.server
      args:
        TAG: \${DEMO_SERVER_IMAGE_TAG:-v1.60.0-noble}
  listed:
    build:
      context: ./tools
      args:
        - BASE_TAG=\${DEMO_TOOLS_IMAGE_TAG:-3.21}
        - PLAIN=1
  hardcoded:
    build:
      context: .
      dockerfile: Dockerfile.hardcoded
      args:
        TAG: "1.0"
  not-in-from:
    build:
      context: .
      dockerfile: Dockerfile.version
      args:
        APP_VERSION: \${DEMO_APP_VERSION:-v1.5.0}
  missing:
    build:
      context: .
      dockerfile: Dockerfile.missing
      args:
        TAG: \${DEMO_MISSING_IMAGE_TAG:-1}
  outside:
    build:
      context: ../elsewhere
      args:
        TAG: \${DEMO_OUTSIDE_IMAGE_TAG:-1}
`
const BUILT_DOCKERFILES = new Map([
  [
    "Dockerfile.server",
    "ARG TAG=v1.60.0-noble\nFROM mcr.microsoft.com/playwright:${TAG}\nARG TAG\n",
  ],
  ["tools/Dockerfile", "ARG BASE_TAG\nFROM --platform=linux/amd64 alpine:$BASE_TAG AS build\n"],
  ["Dockerfile.hardcoded", "ARG TAG\nFROM node:${TAG}\n"],
  ["Dockerfile.version", "FROM alpine:3.21\nARG APP_VERSION\nRUN echo ${APP_VERSION}\n"],
  ["../elsewhere/Dockerfile", "ARG TAG\nFROM node:${TAG}\n"],
])

Deno.test("parseComposeImages reads a built service's base image from the FROM line its tag build argument feeds", () => {
  assertEquals(parseComposeImages(BUILT_COMPOSE, BUILT_DOCKERFILES), [
    {
      image: "mcr.microsoft.com/playwright",
      variable: "DEMO_SERVER_IMAGE_TAG",
      defaultTag: "v1.60.0-noble",
    },
    { image: "alpine", variable: "DEMO_TOOLS_IMAGE_TAG", defaultTag: "3.21" },
  ])
})

Deno.test("composeDockerfiles lists only the Dockerfiles of services passing a variable build argument, inside the stack", () => {
  assertEquals(composeDockerfiles(BUILT_COMPOSE), [
    "Dockerfile.server",
    "tools/Dockerfile",
    "Dockerfile.version",
    "Dockerfile.missing",
  ])
})

Deno.test("stackImages reads the Dockerfiles of built services next to the compose file", async () => {
  const dir = await Deno.makeTempDir({ prefix: "rostok-compose-images-" })
  try {
    await Deno.mkdir(join(dir, "demo", "tools"), { recursive: true })
    await Deno.writeTextFile(join(dir, "demo", "compose.yml"), BUILT_COMPOSE)
    for (const [path, text] of BUILT_DOCKERFILES) {
      if (!path.startsWith("..")) await Deno.writeTextFile(join(dir, "demo", path), text)
    }
    assertEquals(
      (await stackImages("/nowhere", "demo", { catalogDir: dir })).map((i) => i.variable),
      ["DEMO_SERVER_IMAGE_TAG", "DEMO_TOOLS_IMAGE_TAG"],
    )
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test("stackImages finds the built base images of the shipped playwright and open-webui stacks", async () => {
  const dir = await Deno.makeTempDir({ prefix: "rostok-compose-images-" })
  try {
    const playwright = await stackImages(dir, "playwright")
    assertEquals(
      playwright.find((i) => i.variable === "PLAYWRIGHT_IMAGE_TAG")?.image,
      "mcr.microsoft.com/playwright",
    )
    const openWebui = await stackImages(dir, "open-webui")
    assertEquals(
      openWebui.find((i) => i.variable === "OPEN_WEBUI_MCPO_IMAGE_TAG")?.image,
      "ghcr.io/open-webui/mcpo",
    )
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test("stackImages: a shipped Dockerfile that cannot be downloaded fails with an error naming it", async () => {
  const fetchFn = ((input: string | URL | Request) =>
    Promise.resolve(
      String(input) === COMPOSE_URL
        ? new Response(BUILT_COMPOSE)
        : new Response("not found", { status: 404 }),
    )) as typeof fetch
  const resolveFiles = () =>
    Promise.resolve({
      files: new Map([
        ["compose.yml", COMPOSE_URL],
        ["Dockerfile.server", "https://packages.example.com/stacks/gatus/Dockerfile.server"],
      ]),
      origin: "shipped" as const,
    })
  await assertRejects(
    () => stackImages("/nowhere", "gatus", { fetch: fetchFn, resolveFiles }),
    ComposeReadError,
    "could not read Dockerfile.server of stack 'gatus' (packages.example.com answered HTTP 404)",
  )
})

Deno.test("stackImages reads the compose file shipped with the CLI, and the project's own copy first", async () => {
  const dir = await Deno.makeTempDir({ prefix: "rostok-compose-images-" })
  try {
    assertEquals(await stackImages(dir, "gatus"), [
      { image: "twinproduction/gatus", variable: "GATUS_IMAGE_TAG", defaultTag: "latest" },
    ])
    await Deno.mkdir(join(dir, "stacks", "gatus"), { recursive: true })
    await Deno.writeTextFile(
      join(dir, "stacks", "gatus", "compose.yml"),
      "services:\n  gatus:\n    image: ghcr.io/twin/gatus:${GATUS_IMAGE_TAG:-stable}\n",
    )
    assertEquals(await stackImages(dir, "gatus"), [
      { image: "ghcr.io/twin/gatus", variable: "GATUS_IMAGE_TAG", defaultTag: "stable" },
    ])
    assertEquals(await stackImages(dir, "not-a-stack"), [])
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

// A CLI installed from a package host gets its shipped files as https
// URLs. These tests stand in for that host with a resolver and a fetch.
const COMPOSE_URL = "https://packages.example.com/stacks/gatus/compose.yml"
const shipped = () =>
  Promise.resolve({ files: new Map([["compose.yml", COMPOSE_URL]]), origin: "shipped" as const })

Deno.test("stackImages downloads the shipped compose file through the given fetch", async () => {
  const asked: string[] = []
  const fetchFn = ((input: string | URL | Request) => {
    asked.push(String(input))
    return Promise.resolve(
      new Response(
        "services:\n  gatus:\n    image: ghcr.io/twin/gatus:${GATUS_IMAGE_TAG:-latest}\n",
      ),
    )
  }) as typeof fetch
  assertEquals(await stackImages("/nowhere", "gatus", { fetch: fetchFn, resolveFiles: shipped }), [
    { image: "ghcr.io/twin/gatus", variable: "GATUS_IMAGE_TAG", defaultTag: "latest" },
  ])
  assertEquals(asked, [COMPOSE_URL])
})

Deno.test("stackImages: a package host that refuses the connection fails with an error naming the stack", async () => {
  const fetchFn = (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch
  await assertRejects(
    () => stackImages("/nowhere", "gatus", { fetch: fetchFn, resolveFiles: shipped }),
    ComposeReadError,
    "could not read the compose file of stack 'gatus' (packages.example.com unreachable)",
  )
})

Deno.test("stackImages: a package host that answers 404 for the compose file fails, it is not read as a stack without images", async () => {
  const fetchFn =
    (() => Promise.resolve(new Response("not found", { status: 404 }))) as typeof fetch
  await assertRejects(
    () => stackImages("/nowhere", "gatus", { fetch: fetchFn, resolveFiles: shipped }),
    ComposeReadError,
    "could not read the compose file of stack 'gatus' (packages.example.com answered HTTP 404)",
  )
})

Deno.test("stackImages: a package host that never answers is given up on after the timeout", async () => {
  // Hangs until the request's own signal aborts it, like a real stalled connection.
  const fetchFn =
    ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))
      })) as typeof fetch
  await assertRejects(
    () =>
      stackImages("/nowhere", "gatus", { fetch: fetchFn, resolveFiles: shipped, timeoutMs: 20 }),
    ComposeReadError,
    "could not read the compose file of stack 'gatus' (no answer within 0.02s from packages.example.com)",
  )
})
