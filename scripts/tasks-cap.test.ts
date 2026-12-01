import { assert } from "@std/assert"

const wrapper = new URL("./tasks-cap.sh", import.meta.url).pathname
const denoJsonc = new URL("../deno.jsonc", import.meta.url).pathname

// Prints the pids.max of the cgroup the probe runs in (cgroup v2 only) and its `ulimit -u`.
const probe = `cg=$(cut -d: -f3 /proc/self/cgroup 2>/dev/null | head -n1)
cat "/sys/fs/cgroup$cg/pids.max" 2>/dev/null || true
ulimit -u 2>/dev/null || ulimit -p`

Deno.test("tasks-cap runs the command under the task cap it is given", async () => {
  const { code, stdout, stderr } = await new Deno.Command("sh", {
    args: [wrapper, "sh", "-c", probe],
    env: { TASKS_MAX: "321" },
  }).output()
  const out = new TextDecoder().decode(stdout)
  assert(code === 0, `wrapper failed: ${new TextDecoder().decode(stderr)}`)
  // 321 is neither the default cap nor a usual limit, so only the wrapper can have set it.
  assert(out.split("\n").includes("321"), `no cap of 321 in:\n${out}`)
})

Deno.test("deno task test runs through tasks-cap", async () => {
  const text = await Deno.readTextFile(denoJsonc)
  assert(
    /"test": \{[^}]*"command": "sh scripts\/tasks-cap\.sh deno test /.test(text),
    "the test task must start with `sh scripts/tasks-cap.sh deno test`",
  )
})
