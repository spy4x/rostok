// A hook runs from its jsr.io URL, outside the package's module graph, so
// the import map in deno.jsonc does not apply to it. A bare specifier
// like `"yaml"` fails there with `Import "yaml" not a dependency`.
// Every import in a `*.deploy.ts` hook, and in each file it imports, must be relative, `npm:`,
// `node:` or a URL. A relative import must also stay inside the hook's own stack folder:
// only `stacks/<name>/` ships with the hook, so `../../scripts/+lib.ts` does not exist there.
// The compiled binary runs a hook too, and it cannot download modules: so no `jsr:` import, and
// an `npm:` import only at an exact version the binary bundles, which is one `deno.lock`
// resolves (`deno compile` embeds the npm packages the lockfile resolves, stacks included).

import { assert, assertEquals } from "@std/assert"
import { fromFileUrl, join, relative, resolve, SEPARATOR } from "@std/path"

/** Every module specifier a text imports, exports from or dynamically imports. */
function importSpecifiers(text: string): string[] {
  return [
    ...text.matchAll(/^\s*(?:import|export)\b[^"'`;]*?\bfrom\s*["']([^"']+)["']/gm),
    ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
    ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
  ].map((m) => m[1])
}

/** Import specifiers in `text` that are neither relative nor fully qualified. */
export function findBareImports(text: string): string[] {
  return importSpecifiers(text).filter((s) => !/^(\.\.?\/|npm:|jsr:|node:|https?:|file:)/.test(s))
}

/**
 * The `name@version` of every npm package the binary bundles: each version `deno.lock` resolves
 * an `npm:` specifier to. `lock` is the parsed lockfile.
 */
export function bundledNpmPackages(lock: { specifiers?: Record<string, string> }): Set<string> {
  const out = new Set<string>()
  for (const [spec, version] of Object.entries(lock.specifiers ?? {})) {
    if (!spec.startsWith("npm:")) continue
    const name = spec.slice(4, spec.lastIndexOf("@"))
    // A package resolved against a peer has a suffix (`1.2.3_bar@4.0.0`); the version a hook
    // imports is the part before it. Semver has no `_`, so the cut is safe.
    out.add(`${name}@${version.split("_")[0]}`)
  }
  return out
}

/**
 * Import specifiers in `text` the compiled binary cannot load: every `jsr:` one, and every `npm:`
 * one whose `name@version` is not exactly in `bundled` (a range or a missing version included).
 */
export function findUnbundledImports(text: string, bundled: Set<string>): string[] {
  return importSpecifiers(text).filter((s) => {
    if (s.startsWith("jsr:")) return true
    if (!s.startsWith("npm:")) return false
    const m = s.slice(4).match(/^((?:@[^/]+\/)?[^/@]+)(?:@([^/]+))?/)
    return !m || !m[2] || !bundled.has(`${m[1]}@${m[2]}`)
  })
}

/**
 * Relative import specifiers in `text`, a file in `fileDir`, that resolve outside `stackDir`.
 * Both are absolute directory paths.
 */
export function findEscapingImports(text: string, fileDir: string, stackDir: string): string[] {
  return importSpecifiers(text).filter((s) => {
    if (!/^\.\.?\//.test(s)) return false
    return !(resolve(fileDir, s) + SEPARATOR).startsWith(resolve(stackDir) + SEPARATOR)
  })
}

/**
 * Relative imports in `text` of a script module, the files whose own imports must be checked too:
 * static, re-exported, side-effect and dynamic ones alike. A JSON or text import has none.
 */
export function localModuleImports(text: string): string[] {
  return importSpecifiers(text).filter((s) => /^\.\.?\/.*\.(?:[mc]?[jt]s|[jt]sx)$/.test(s))
}

Deno.test("localModuleImports: follows static, side-effect, re-exported and dynamic imports", () => {
  const text = [
    `import { a } from "./a.ts"`,
    `import "./side-effect.ts"`,
    `export * from "./re-export.js"`,
    `const m = await import("./lazy.ts")`,
    `import data from "./data.json" with { type: "json" }`,
    `import { y } from "npm:yaml@2.8.2"`,
  ].join("\n")
  assertEquals(localModuleImports(text), [
    "./a.ts",
    "./re-export.js",
    "./side-effect.ts",
    "./lazy.ts",
  ])
})

Deno.test("findBareImports: flags an import-map name, accepts qualified and relative ones", () => {
  const text = [
    `import { parse } from "yaml"`,
    `import { a } from "npm:yaml@2.8.2"`,
    `import { b } from "./b.ts"`,
    `import { c } from "jsr:@std/path"`,
    `import { d } from "node:fs"`,
    `import "side-effect"`,
    `const m = await import("lazy")`,
  ].join("\n")
  assertEquals(findBareImports(text), ["yaml", "side-effect", "lazy"])
})

Deno.test("findEscapingImports: flags a relative import that leaves the stack folder", () => {
  const text = [
    `import { a } from "./a.ts"`,
    `import { b } from "./lib/b.ts"`,
    `import { c } from "../../scripts/+lib.ts"`,
    `import { d } from "../other/d.ts"`,
    `import { e } from "npm:yaml@2.8.2"`,
    `const m = await import("../../x.ts")`,
  ].join("\n")
  assertEquals(findEscapingImports(text, "/repo/stacks/piped", "/repo/stacks/piped"), [
    "../../scripts/+lib.ts",
    "../other/d.ts",
    "../../x.ts",
  ])
  assertEquals(
    findEscapingImports(`import "../piped-x/a.ts"`, "/repo/stacks/piped", "/repo/stacks/piped"),
    ["../piped-x/a.ts"],
  )
  assertEquals(
    findEscapingImports(`import "../a.ts"`, "/repo/stacks/piped/sub", "/repo/stacks/piped"),
    [],
  )
})

Deno.test("bundledNpmPackages: takes each npm specifier's resolved version, without a peer suffix", () => {
  const lock = {
    specifiers: {
      "npm:yaml@^2.8.2": "2.8.2",
      "npm:@noble/hashes@^2.0.1": "2.0.1",
      "npm:preact-render@^6.1.0": "6.1.0_preact@10.27.2",
      "jsr:@std/path@^1.1.4": "1.1.4",
    },
  }
  assertEquals([...bundledNpmPackages(lock)], [
    "yaml@2.8.2",
    "@noble/hashes@2.0.1",
    "preact-render@6.1.0",
  ])
})

Deno.test("findUnbundledImports: flags jsr and npm versions the binary lacks", () => {
  const bundled = new Set(["yaml@2.8.2", "@noble/hashes@2.0.1"])
  const text = [
    `import { join } from "jsr:@std/path"`,
    `import { a } from "npm:yaml@2.8.2"`,
    `import { b } from "npm:yaml@2.7.0"`,
    `import { c } from "npm:yaml@^2.8.2"`,
    `import { d } from "npm:yaml"`,
    `import { e } from "npm:@noble/hashes@2.0.1/sha2"`,
    `import { f } from "npm:left-pad@1.3.0"`,
    `import { g } from "node:path"`,
    `import { h } from "./h.ts"`,
  ].join("\n")
  assertEquals(findUnbundledImports(text, bundled), [
    "jsr:@std/path",
    "npm:yaml@2.7.0",
    "npm:yaml@^2.8.2",
    "npm:yaml",
    "npm:left-pad@1.3.0",
  ])
})

Deno.test("stacks: no hook, or file a hook imports, uses an import the binary cannot load", async () => {
  const root = fromFileUrl(new URL("./", import.meta.url))
  const violations: string[] = []
  const seen = new Set<string>()
  const repoRoot = resolve(root, "..")
  const bundled = bundledNpmPackages(
    JSON.parse(await Deno.readTextFile(join(repoRoot, "deno.lock"))),
  )
  assert(bundled.size > 0, "deno.lock lists no npm packages: is the lockfile path wrong?")
  async function check(path: string, stackDir: string): Promise<void> {
    if (seen.has(path)) return
    seen.add(path)
    const text = await Deno.readTextFile(path)
    for (const s of findBareImports(text)) {
      violations.push(`${relative(repoRoot, path)} imports "${s}"`)
    }
    for (const s of findUnbundledImports(text, bundled)) {
      violations.push(
        `${relative(repoRoot, path)} imports "${s}", which the rostok binary does not bundle ` +
          `(no jsr:, and npm: only at a version deno.lock resolves)`,
      )
    }
    for (const s of findEscapingImports(text, join(path, ".."), stackDir)) {
      const target = relative(repoRoot, resolve(path, "..", s))
      violations.push(
        `${relative(repoRoot, path)} imports "${s}", which is ${target}, outside ` +
          `${relative(repoRoot, stackDir)}${SEPARATOR}`,
      )
    }
    const fileDir = join(path, "..")
    const escaping = findEscapingImports(text, fileDir, stackDir)
    for (const s of localModuleImports(text)) {
      if (!escaping.includes(s)) await check(join(fileDir, s), stackDir)
    }
  }
  const hooks: string[] = []
  async function walk(dir: string): Promise<void> {
    for await (const e of Deno.readDir(dir)) {
      const p = join(dir, e.name)
      if (e.isDirectory) await walk(p)
      else if (/\.deploy\.ts$/.test(e.name)) hooks.push(p)
    }
  }
  await walk(root)
  assert(hooks.length > 0, "found no *.deploy.ts hooks: is the walk broken?")
  for (const h of hooks) await check(h, join(root, relative(root, h).split(SEPARATOR)[0]))
  assertEquals(violations, [])
})
