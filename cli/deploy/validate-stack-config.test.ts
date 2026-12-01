import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { UserError } from "../errors.ts"
import { loadCatalog } from "../catalog.ts"
import { nestedStackKeyPrefixOwner } from "../server-keys.ts"
import { parseServerConfig, validateStackConfigs } from "./validate-stack-config.ts"

const CONFIG_PATH = "servers/home/config.json"

for (
  const text of [
    `{"stacks": "x"}`,
    `{"stacks": 5}`,
    `{"stacks": null}`,
    `{"stacks": ["traefik"]}`,
    `{"stacks": [{"name": 5}]}`,
    `{"stacks": [null]}`,
  ]
) {
  Deno.test(`parseServerConfig: refuses ${text}, naming the file`, () => {
    assertThrows(
      () => parseServerConfig(text, "/p/servers/home/config.json", "/p"),
      UserError,
      `servers/home/config.json: "stacks" must be a list of stack entries`,
    )
  })
}

Deno.test("parseServerConfig: accepts a missing stacks and a list of named entries", () => {
  assertEquals(parseServerConfig(`{}`, "/p/c.json", "/p"), {})
  assertEquals(
    parseServerConfig(`{"stacks": [{"name": "traefik", "aiCanUse": true}]}`, "/p/c.json", "/p"),
    { stacks: [{ name: "traefik", aiCanUse: true }] },
  )
})

Deno.test("validateStackConfigs: accepts every real catalog/owner stack name on disk", async () => {
  // Every directory under stacks/ in this repo must fit the pattern —
  // the real config.json values this validator has to accept.
  const names: string[] = []
  for await (const entry of Deno.readDir(new URL("../../stacks/", import.meta.url))) {
    if (entry.isDirectory) names.push(entry.name)
  }
  // Should not throw.
  validateStackConfigs(names.map((name) => ({ name })), CONFIG_PATH)
})

Deno.test("validateStackConfigs: accepts a plain lowercase name and deployAs", () => {
  validateStackConfigs(
    [{ name: "librespeed", deployAs: "librespeed-2" }],
    CONFIG_PATH,
  )
})

Deno.test("validateStackConfigs: rejects a name containing a newline", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "evil\ninjected" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "stack name")
  assertStringIncludes(err.message, CONFIG_PATH)
})

Deno.test("validateStackConfigs: rejects a name containing a space", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "evil name" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "stack name")
})

Deno.test("validateStackConfigs: rejects a name containing ..", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "../escaped" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "stack name")
})

Deno.test("validateStackConfigs: rejects a name containing $(x)", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "evil$(x)" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "stack name")
})

Deno.test("validateStackConfigs: rejects a bad deployAs even when name is fine", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "librespeed", deployAs: "evil\ninjected" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "deployAs")
  assertStringIncludes(err.message, "evil\ninjected")
})

Deno.test("validateStackConfigs: rejects a stack whose own prefix is reserved (#5)", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "git-mirror" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "git-mirror")
  assertStringIncludes(err.message, "reserved")
})

Deno.test("validateStackConfigs: accepts the two pre-existing docker-* catalog stacks despite DOCKER_ being reserved", () => {
  // Should not throw — see hasReservedStackKeyPrefix's exemption.
  validateStackConfigs([{ name: "docker-registry" }, { name: "docker-sock-proxy" }], CONFIG_PATH)
})

Deno.test("validateStackConfigs: names the bad value in the error", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "evil name" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "evil name")
})

Deno.test("no two catalog stacks have nested key prefixes (#265)", () => {
  const names = loadCatalog().map((entry) => entry.name)
  for (const name of names) {
    assertEquals(nestedStackKeyPrefixOwner(name, names), undefined, name)
  }
})

Deno.test("validateStackConfigs: refuses traefik-extra next to an installed traefik, naming both (#265)", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "traefik" }, { name: "traefik-extra" }], CONFIG_PATH, []),
    UserError,
  )
  // The installed traefik comes first, yet the message asks to rename traefik-extra.
  assertStringIncludes(
    err.message,
    `stack "traefik-extra"'s key prefix "TRAEFIK_EXTRA_" starts with stack "traefik"'s "TRAEFIK_"`,
  )
  assertStringIncludes(err.message, `rename "traefik-extra"`)
  assertStringIncludes(err.message, CONFIG_PATH)
})

Deno.test("validateStackConfigs: refuses traefik-extra when only the catalog has traefik (#265)", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "traefik-extra" }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, `rename "traefik-extra"`)
  assertStringIncludes(err.message, `stack "traefik"'s "TRAEFIK_"`)
})

Deno.test("validateStackConfigs: rejects a non-string aiNotes, naming stack and field", () => {
  const err = assertThrows(
    () => validateStackConfigs([{ name: "ntfy", aiNotes: 5 as unknown as string }], CONFIG_PATH),
    UserError,
  )
  assertStringIncludes(err.message, `stack "ntfy" in ${CONFIG_PATH}: "aiNotes" must be a string`)
})
