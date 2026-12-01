import { assert, assertEquals } from "@std/assert"

const pipeline = await Deno.readTextFile(new URL("../../.woodpecker.yml", import.meta.url))

Deno.test("every .woodpecker.yml image is pinned by digest (#487)", () => {
  const images = [...pipeline.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) => m[1])
  assert(images.length > 0, "no image: lines found")
  assertEquals(images.filter((image) => !/@sha256:[0-9a-f]{64}$/.test(image)), [])
})

Deno.test("the publish retry kills an attempt that ignores SIGTERM (#487)", () => {
  const publishes = pipeline.split("\n").filter((line) => line.includes("deno publish --token"))
  assert(publishes.length > 0, "no deno publish line found")
  for (const line of publishes) assert(/timeout -k \d+ \d+ deno publish/.test(line), line)
})
