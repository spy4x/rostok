// Guards the JSR package's file list: the "publish" block in deno.jsonc. Every file in the
// package ships to every user, so a new top-level folder (media/, a fixture tree) must be
// excluded there, or added below on purpose.

import { assertEquals } from "@std/assert"

/** The top-level folders the published CLI needs: its source, and the catalog it bundles. */
const SHIPPED_FOLDERS = ["cli", "stacks"]

const ROOT = new URL("../../", import.meta.url).href

/** The files `deno publish --dry-run` would upload, relative to the repository root. */
async function packageFiles(): Promise<string[]> {
  const { success, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["publish", "--dry-run", "--allow-dirty", "--no-check"],
    cwd: new URL(ROOT),
    stdout: "piped",
    stderr: "piped",
    env: { NO_COLOR: "1", DENO_NO_UPDATE_CHECK: "1" },
  }).output()
  const out = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr)
  if (!success) throw new Error(`deno publish --dry-run failed:\n${out}`)
  const files = [...out.matchAll(/^\s+(file:\/\/\S+) \(/gm)].map((m) => m[1].slice(ROOT.length))
  // A changed output format would list nothing and let every folder through: fail instead.
  if (files.length === 0) throw new Error(`no file found in the dry run's output:\n${out}`)
  return files
}

Deno.test("the JSR package ships only the cli and stacks folders", async () => {
  const folders = new Set(
    (await packageFiles()).filter((file) => file.includes("/")).map((file) => file.split("/")[0]),
  )
  assertEquals([...folders].sort(), SHIPPED_FOLDERS)
})
