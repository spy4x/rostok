// Tests for cli/commands/deploy.ts — pre-flight validation.
//
// We test validateDeployArgs directly (the pure-function layer). The
// cliffy wrapper just calls it + exits, which is exercised by the
// --help test in cli/+main.test.ts.

import { assertEquals, assertStringIncludes } from "@std/assert"
import { join } from "@std/path"
import { validateDeployArgs } from "./deploy.ts"

async function fixture(): Promise<string> {
  return await Deno.makeTempDir({ prefix: "rostok-deploy-" })
}

Deno.test("validateDeployArgs: ok when server exists + stack arg matches", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "FOO=bar\n")
    await Deno.writeTextFile(
      join(tmp, "servers", "home", "config.json"),
      JSON.stringify({ stacks: [{ name: "traefik" }, { name: "gatus" }] }),
    )
    const result = await validateDeployArgs(tmp, "home", "traefik")
    assertEquals(result.ok, true)
    assertEquals(result.availableStacks, ["traefik", "gatus"])
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: ok when server exists + no stack arg (deploy all)", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
    await Deno.writeTextFile(
      join(tmp, "servers", "home", "config.json"),
      JSON.stringify({ stacks: [{ name: "traefik" }] }),
    )
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, true)
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: error when servers/<server>/ is missing", async () => {
  const tmp = await fixture()
  try {
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, false)
    // #236: exact text — matches cli/deploy/run-deploy.ts:108 and
    // stack-remove.ts's own "server not found" wording, which used to
    // differ from this one.
    const envPath = join(tmp, "servers", "home", ".env")
    assertEquals(
      result.error,
      `server 'home' not found at ${envPath}. Run \`rostok server create home\` first.`,
    )
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: error when .env is missing in server dir", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    // No .env file.
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, false)
    const envPath = join(tmp, "servers", "home", ".env")
    assertEquals(
      result.error,
      `server 'home' not found at ${envPath}. Run \`rostok server create home\` first.`,
    )
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: error when config.json is missing", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, false)
    assertStringIncludes(result.error ?? "", "config.json missing")
    assertStringIncludes(result.error ?? "", "rostok stack add")
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: error when config.json has no stacks", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
    await Deno.writeTextFile(
      join(tmp, "servers", "home", "config.json"),
      JSON.stringify({ stacks: [] }),
    )
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, false)
    assertStringIncludes(result.error ?? "", "no stacks")
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: error when requested stack not in config.json", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
    await Deno.writeTextFile(
      join(tmp, "servers", "home", "config.json"),
      JSON.stringify({ stacks: [{ name: "traefik" }] }),
    )
    const result = await validateDeployArgs(tmp, "home", "ghost")
    assertEquals(result.ok, false)
    assertStringIncludes(result.error ?? "", "stack 'ghost' not found")
    assertStringIncludes(result.error ?? "", "traefik") // lists available
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: rejects a path-traversal server name before reading anything", async () => {
  const tmp = await fixture()
  try {
    // No servers/ dir at all — if validateDeployArgs read anything before
    // validating the name, this would throw NotFound instead of returning
    // a clean UserError-shaped result.
    const result = await validateDeployArgs(tmp, "../escaped", undefined)
    assertEquals(result.ok, false)
    assertStringIncludes(result.error ?? "", "invalid server name")
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: rejects an absolute-path server name", async () => {
  const tmp = await fixture()
  try {
    const result = await validateDeployArgs(tmp, "/etc/passwd", undefined)
    assertEquals(result.ok, false)
    assertStringIncludes(result.error ?? "", "invalid server name")
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test("validateDeployArgs: a malformed config.json names the file, never its contents", async () => {
  const tmp = await fixture()
  try {
    await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
    await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
    await Deno.writeTextFile(
      join(tmp, "servers", "home", "config.json"),
      `{"stacks": [hunter2-secret]}`,
    )
    const result = await validateDeployArgs(tmp, "home", undefined)
    assertEquals(result.ok, false)
    const error = result.error ?? ""
    assertStringIncludes(error, `${join("servers", "home", "config.json")} is not valid JSON`)
    assertEquals(error.includes("hunter2"), false, error)
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

for (const text of [`{"stacks": "x"}`, `{"stacks": 5}`]) {
  Deno.test(`validateDeployArgs: error naming the file when config.json is ${text}`, async () => {
    const tmp = await fixture()
    try {
      await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
      await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
      await Deno.writeTextFile(join(tmp, "servers", "home", "config.json"), text)
      const result = await validateDeployArgs(tmp, "home", undefined)
      assertEquals(result.ok, false)
      assertStringIncludes(
        result.error ?? "",
        `${join("servers", "home", "config.json")}: "stacks" must be a list of stack entries`,
      )
    } finally {
      await Deno.remove(tmp, { recursive: true })
    }
  })
}

for (const text of ["null", "[]"]) {
  Deno.test(`validateDeployArgs: error naming the file when config.json is ${text}`, async () => {
    const tmp = await fixture()
    try {
      await Deno.mkdir(join(tmp, "servers", "home"), { recursive: true })
      await Deno.writeTextFile(join(tmp, "servers", "home", ".env"), "")
      await Deno.writeTextFile(join(tmp, "servers", "home", "config.json"), text)
      const result = await validateDeployArgs(tmp, "home", undefined)
      assertEquals(result.ok, false)
      assertStringIncludes(
        result.error ?? "",
        `${join("servers", "home", "config.json")} must hold a JSON object`,
      )
    } finally {
      await Deno.remove(tmp, { recursive: true })
    }
  })
}
