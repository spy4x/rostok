import { assertEquals, assertStringIncludes } from "@std/assert"
import { join } from "@std/path"
import { generateAgeKey } from "@spy4x/server/env-age64"
import { reencryptAfterWrite } from "./reencrypt.ts"

/** The warnings `reencryptAfterWrite` prints for a project that `setup` fills after the key. */
async function warningsFor(setup: (dir: string) => Promise<void>): Promise<string[]> {
  const dir = await Deno.makeTempDir({ prefix: "rostok-reencrypt-" })
  const warnings: string[] = []
  const originalWarn = console.warn
  try {
    await generateAgeKey(dir)
    await setup(dir)
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "))
    await reencryptAfterWrite(dir)
  } finally {
    console.warn = originalWarn
    await Deno.remove(dir, { recursive: true })
  }
  return warnings
}

Deno.test("a CRLF .env warns once, naming `rostok env encrypt` once and ending in one full stop", async () => {
  const warnings = await warningsFor((dir) =>
    Deno.writeTextFile(join(dir, ".env"), "A=1\r\nB=2\r\n")
  )
  assertEquals(warnings.length, 1, warnings.join("\n"))
  const [warning] = warnings
  assertStringIncludes(warning, ".env.age NOT updated")
  assertEquals(warning.split("rostok env encrypt").length - 1, 1, warning)
  assertEquals(warning.includes(".."), false, warning)
  assertEquals(warning.endsWith("again."), true, warning)
})

Deno.test("a failure without its own advice warns with 'Fix it, then run `rostok env encrypt`.'", async () => {
  const warnings = await warningsFor(async (dir) => {
    await Deno.writeTextFile(join(dir, "elsewhere"), "A=1\n")
    await Deno.symlink(join(dir, "elsewhere"), join(dir, ".env"))
  })
  assertEquals(warnings.length, 1, warnings.join("\n"))
  const [warning] = warnings
  assertStringIncludes(warning, ".env.age NOT updated")
  assertEquals(warning.endsWith(". Fix it, then run `rostok env encrypt`."), true, warning)
  assertEquals(warning.includes(".."), false, warning)
})
