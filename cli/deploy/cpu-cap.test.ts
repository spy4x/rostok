import { assertEquals } from "@std/assert"
import { fromFileUrl } from "@std/path"
import { parse } from "yaml"
import { cpuCapCompose, parseHostCpus } from "./cpu-cap.ts"

/** The generated file, parsed, or `undefined` when none was generated. */
function caps(texts: string[], hostCpus: number, env: Record<string, string> = {}) {
  const out = cpuCapCompose(texts, env, hostCpus)
  return out === undefined ? undefined : parse(out)
}

const limit = (cpus: string) => ({ deploy: { resources: { limits: { cpus } } } })

const service = (name: string, cpus: string) =>
  `  ${name}:\n    image: busybox\n    deploy:\n      resources:\n        limits:\n          cpus: ${cpus}\n`

Deno.test("lowers every piped cap above one CPU to one on a 1-CPU server (#584)", async () => {
  const piped = await Deno.readTextFile(
    fromFileUrl(new URL("../../stacks/piped/compose.yml", import.meta.url)),
  )
  assertEquals(caps([piped], 1), { services: { backend: limit("1"), db: limit("1") } })
})

Deno.test("leaves caps at or below the server's CPU count alone", () => {
  const text = `services:\n${service("app", `"2"`)}${service("db", `"0.5"`)}`
  assertEquals(caps([text], 2), undefined)
  assertEquals(caps([text], 1), { services: { app: limit("1") } })
})

Deno.test("lowers a service-level cpus key too", () => {
  const text = `services:\n  app:\n    image: busybox\n    cpus: 3\n`
  assertEquals(caps([text], 2), { services: { app: { cpus: "2" } } })
})

Deno.test("reads a cap set from a variable the way compose interpolates it", () => {
  const text = `services:\n${service("app", "${APP_CPU_LIMIT:-2}")}`
  assertEquals(caps([text], 1), { services: { app: limit("1") } })
  assertEquals(caps([text], 1, { APP_CPU_LIMIT: "0.5" }), undefined)
  assertEquals(caps([text], 1, { APP_CPU_LIMIT: "" }), { services: { app: limit("1") } })
  const plain = `services:\n${service("app", "${APP_CPU_LIMIT}")}`
  assertEquals(caps([plain], 1), undefined)
  assertEquals(caps([plain], 1, { APP_CPU_LIMIT: "4" }), { services: { app: limit("1") } })
})

Deno.test("a later compose file's cap of the same service wins", () => {
  const base = `services:\n${service("app", `"4"`)}`
  assertEquals(caps([base, `services:\n${service("app", `"1"`)}`], 2), undefined)
  assertEquals(caps([`services:\n${service("app", `"1"`)}`, base], 2), {
    services: { app: limit("2") },
  })
})

Deno.test("a compose file the yaml package rejects keeps its caps as written, never an error (#643)", () => {
  assertEquals(caps([`services:\n${service("app", `"4"`)}`, "services:\n  app: [\n"], 1), undefined)
})

Deno.test("reads the host CPU count only from a positive integer", () => {
  assertEquals(parseHostCpus("1\n"), 1)
  assertEquals(parseHostCpus(" 16 "), 16)
  assertEquals(parseHostCpus(""), undefined)
  assertEquals(parseHostCpus("0"), undefined)
  assertEquals(parseHostCpus("permission denied"), undefined)
})
