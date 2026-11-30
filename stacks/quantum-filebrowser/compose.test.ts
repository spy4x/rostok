// Guards how compose hands the reviewed config.yaml to the app (spy4x/rostok#610): without
// FILEBROWSER_CONFIG pointing at the mounted file the app starts on its own defaults, and without
// `:ro` the app could rewrite its sign-in settings.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"
import { renderCompose } from "../compose-interpolate.ts"
import meta from "./+meta.ts"

interface Service {
  image: string
  environment: string[]
  volumes: string[]
}

const compose = parse(
  await renderCompose("quantum-filebrowser", { QUANTUM_FILEBROWSER_ADMIN_PASSWORD: "test" }),
) as { services: { "quantum-filebrowser": Service } }
const service = compose.services["quantum-filebrowser"]

/** The `source:target:options` parts of the volume that mounts `./config.yaml`. */
function configMount(): { target: string; options: string[] } | undefined {
  const line = service.volumes.find((v) => v.startsWith("./config.yaml:"))
  if (!line) return undefined
  const [, target, options = ""] = line.split(":")
  return { target, options: options.split(",") }
}

Deno.test("quantum-filebrowser: the app reads its settings from the mounted config.yaml", () => {
  const line = service.environment.find((e) => e.startsWith("FILEBROWSER_CONFIG="))
  assertEquals(line?.slice("FILEBROWSER_CONFIG=".length), configMount()?.target)
  assertEquals(configMount()?.target, "/home/filebrowser/config.yaml")
})

Deno.test("quantum-filebrowser: config.yaml is mounted read-only", () => {
  assertEquals(configMount()?.options.includes("ro"), true)
})

Deno.test("quantum-filebrowser: the image tag defaults to a stable release, in compose and +meta.ts", () => {
  const tag = String(meta.variables.find((v) => v.key === "QUANTUM_FILEBROWSER_IMAGE_TAG")?.default)
  assertEquals(service.image, `ghcr.io/gtsteffaniak/filebrowser:${tag}`)
  assertEquals(/^\d+\.\d+\.\d+-stable$/.test(tag), true, tag)
})
