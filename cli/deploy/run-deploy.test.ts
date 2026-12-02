import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert"
import { dirname, join } from "@std/path"
import {
  envDefinesKey,
  handleStagingSignal,
  installStagingSignalCleanup,
  namesProxyNetwork,
  runDeploy,
  type RunDeployIO,
  STAGING_CLEANUP_SIGNALS,
} from "./run-deploy.ts"
import type { CommandResult } from "./exec.ts"
import { HOST_CPUS_SCRIPT } from "./cpu-cap.ts"
import { UserError } from "../errors.ts"

// #233 review: an earlier version of this file faked `ssh`/`rsync` as
// PATH binaries — a fake `rsync` recursed into itself through a PATH
// lookup and spawned ~4,900 processes (73 GB RAM, load 1,100) on the
// dev box. No test in this file spawns any process at all now:
// `runDeploy` takes an injectable `RunDeployIO` (run-deploy.ts), and
// every fake below is a plain in-process TypeScript object that
// records calls and does its own file I/O directly through Deno's fs
// APIs — never a subprocess, never a name resolved through PATH.

function ok(output = ""): CommandResult {
  return { success: true, code: 0, output, error: "" }
}

/** A real temp directory standing in for the "remote" filesystem, plus the call log the fakes below record into. */
interface FakeRemote {
  root: string
  /** Every IO call, in order: "docker-group" | "sudo" | "readlink" | "mkdir" | "stale-cleanup" | "rsync:root" | "rsync:entry:<name>" | "checksums" | "network" | "deploy-script". */
  calls: string[]
  /** Every runRemoteShell script, in the order it ran. */
  shellScripts: string[]
  rsyncCalls: { entry: boolean; src: string; destParent: string; flags: string[] }[]
  failStaleCleanup?: boolean
  /** Stdout the stale-stack cleanup script "prints" on the remote. */
  staleCleanupOutput?: string
  /** Stderr of a failed stale-stack cleanup (default: a fixed message). */
  staleCleanupError?: string
  /** What needsRemoteSudo answers (default false: the remote user is root). */
  remoteNeedsSudo?: boolean
  /** The needsSudo value runDeploy handed to checkRemotePathsNotNested. */
  pathsCheckSudo?: boolean
  failDeployStack?: string
  /** What the remote Docker prints as its CPU count (default "8"). */
  hostCpus?: string
}

/**
 * Copy `src` into `destParent` the way `runRemoteSync`/`runRemoteSyncEntry`
 * copy onto a real remote — CONTENTS-merge (root sync) or AS ONE NAMED
 * ENTRY (per-stack sync), matching the trailing-slash distinction those
 * two functions encode in their own argv (exec.ts). Fails, the same
 * way a real rsync does, when `destParent` doesn't already exist (no
 * `--mkpath`) — the fresh-server tests below rely on this to prove the
 * explicit `mkdir -p` call actually matters.
 */
async function copyEntry(
  src: string,
  destParent: string,
  entry: boolean,
  excludeStacks: boolean,
): Promise<CommandResult> {
  const parentExists = await Deno.stat(destParent).then((s) => s.isDirectory).catch(() => false)
  if (!parentExists) {
    return {
      success: false,
      code: 11,
      output: "",
      error: `mkdir "${destParent}" failed: No such file or directory`,
    }
  }
  if (entry) {
    const base = src.split("/").filter((p) => p.length > 0).pop()!
    const dest = join(destParent, base)
    await Deno.remove(dest, { recursive: true }).catch(() => {})
    await copyRecursive(src, dest)
  } else {
    for await (const e of Deno.readDir(src)) {
      if (excludeStacks && e.name === "stacks") continue
      await copyRecursive(join(src, e.name), join(destParent, e.name))
    }
  }
  return ok()
}

async function copyRecursive(src: string, dest: string): Promise<void> {
  const info = await Deno.stat(src)
  if (info.isDirectory) {
    await Deno.mkdir(dest, { recursive: true })
    for await (const e of Deno.readDir(src)) {
      await copyRecursive(join(src, e.name), join(dest, e.name))
    }
  } else {
    await Deno.mkdir(dirname(dest), { recursive: true })
    await Deno.copyFile(src, dest)
  }
}

/** Build a `RunDeployIO` whose every method is a plain in-process function — see the module comment. */
function makeFakeIO(remote: FakeRemote): RunDeployIO {
  return {
    checkDockerGroup: async () => {
      remote.calls.push("docker-group")
    },
    needsRemoteSudo: async () => {
      remote.calls.push("sudo")
      return remote.remoteNeedsSudo ?? false
    },
    checkRemotePathsNotNested: async (_address, _pathApps, _volumesPath, needsSudo) => {
      remote.calls.push("readlink")
      remote.pathsCheckSudo = needsSudo
    },
    runRemoteShell: async (_address: string, script: string) => {
      remote.shellScripts.push(script)
      const mkdirMatch = script.match(/^mkdir -p -- '(.*)'$/)
      if (mkdirMatch) {
        remote.calls.push("mkdir")
        await Deno.mkdir(remote.root + mkdirMatch[1], { recursive: true })
        return ok()
      }
      if (script.includes("stop_and_remove")) {
        remote.calls.push("stale-cleanup")
        const output = remote.staleCleanupOutput ?? ""
        if (remote.failStaleCleanup) {
          return {
            success: false,
            code: 1,
            output,
            error: remote.staleCleanupError ?? "simulated stale-cleanup failure",
          }
        }
        return ok(output)
      }
      const shaMatch = script.match(/^sha256sum '([^']*)'/)
      if (shaMatch) {
        remote.calls.push("checksums")
        const exists = await Deno.stat(remote.root + shaMatch[1]).then(() => true).catch(() =>
          false
        )
        return ok(exists ? `${"a".repeat(64)}  ${shaMatch[1]}` : "")
      }
      if (script === HOST_CPUS_SCRIPT) {
        remote.calls.push("host-cpus")
        return ok(`${remote.hostCpus ?? "8"}\n`)
      }
      if (script.includes("docker network inspect proxy")) {
        remote.calls.push("network")
        return ok()
      }
      if (script.includes("DEPLOY_START:")) {
        remote.calls.push("deploy-script")
        const lines: string[] = []
        for (const m of script.matchAll(/DEPLOY_START:(\S+):(\S+)/g)) {
          lines.push(`DEPLOY_START:${m[1]}:${m[2]}`)
          if (m[1] === remote.failDeployStack) {
            lines.push("simulated docker compose failure")
            lines.push(`DEPLOY_FAILED:${m[1]}:${m[2]}`)
          } else {
            lines.push(`DEPLOY_SUCCESS:${m[1]}:${m[2]}`)
          }
        }
        return ok(lines.join("\n"))
      }
      // Volume mkdir/chown script, or anything else this fixture
      // doesn't need to distinguish — a healthy remote just succeeds.
      return ok()
    },
    runRemoteSync: async (
      _address: string,
      localDir: string,
      remotePath: string,
      extraArgs = [],
    ) => {
      remote.calls.push("rsync:root")
      const destParent = remote.root + remotePath
      remote.rsyncCalls.push({ entry: false, src: localDir, destParent, flags: extraArgs })
      return await copyEntry(localDir, destParent, false, extraArgs.includes("--exclude=/stacks"))
    },
    runRemoteSyncEntry: async (
      _address: string,
      localEntryDir: string,
      remoteParentPath: string,
      extraArgs = [],
    ) => {
      const name = localEntryDir.split("/").filter((p) => p.length > 0).pop()!
      remote.calls.push(`rsync:entry:${name}`)
      const destParent = remote.root + remoteParentPath
      remote.rsyncCalls.push({ entry: true, src: localEntryDir, destParent, flags: extraArgs })
      return await copyEntry(localEntryDir, destParent, true, false)
    },
    getRemoteChecksums: async (_address: string, pathApps: string, files: string[]) => {
      const map = new Map<string, string>()
      for (const f of files) {
        const exists = await Deno.stat(join(remote.root + pathApps, f)).then(() => true).catch(
          () => false,
        )
        if (exists) map.set(f, "a".repeat(64))
      }
      return map
    },
  }
}

interface RunDeployFixture {
  projectDir: string
  remote: FakeRemote
  io: RunDeployIO
}

async function setupRunDeployFixture(): Promise<RunDeployFixture> {
  const projectDir = await Deno.makeTempDir({ prefix: "rostok-rundeploy-test-project-" })
  const root = await Deno.makeTempDir({ prefix: "rostok-rundeploy-test-remote-" })
  const remote: FakeRemote = { root, calls: [], shellScripts: [], rsyncCalls: [] }
  return { projectDir, remote, io: makeFakeIO(remote) }
}

async function teardownRunDeployFixture(f: RunDeployFixture): Promise<void> {
  await Deno.remove(f.projectDir, { recursive: true })
  await Deno.remove(f.remote.root, { recursive: true })
}

async function writeLocalStack(projectDir: string, name: string): Promise<void> {
  const stackDir = join(projectDir, "stacks", name)
  await Deno.mkdir(stackDir, { recursive: true })
  await Deno.writeTextFile(
    join(stackDir, "compose.yml"),
    `name: \${PROJECT}\nservices:\n  ${name.replace(/-/g, "_")}:\n    image: busybox\n`,
  )
  // Each stack's own file, so a rsync scoped to the wrong stack's
  // directory would still be provable by which files landed where.
  await Deno.writeTextFile(join(stackDir, `${name}-marker.txt`), name)
}

async function writeRunDeployServer(projectDir: string, stackNames: string[]): Promise<void> {
  const serverDir = join(projectDir, "servers", "test")
  await Deno.mkdir(serverDir, { recursive: true })
  const envLines = [
    "SSH_ADDRESS=deploy@remote.test",
    "SSH_USER=deploy",
    "PATH_APPS=/srv/apps",
    "VOLUMES_PATH=/srv/volumes",
    "PUID=1000",
    "PGID=1000",
    "DOCKER_GROUP_ID=988",
  ]
  await Deno.writeTextFile(join(serverDir, ".env"), envLines.join("\n") + "\n")
  await Deno.writeTextFile(
    join(serverDir, "config.json"),
    JSON.stringify({ stacks: stackNames.map((name) => ({ name })) }),
  )
}

Deno.test("runDeploy: a .. volume path is refused before any hook, sync, cleanup or volume script", async () => {
  // #250: the refusal used to come after both syncs and the stale
  // cleanup. Now only the preflight (docker group, remote uid, the
  // PATH_APPS/VOLUMES_PATH check, which may create those two folders)
  // runs before it.
  const f = await setupRunDeployFixture()
  try {
    const stackDir = join(f.projectDir, "stacks", "escape")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "name: ${PROJECT}\nservices:\n  esc:\n    image: busybox\n    volumes:\n" +
        "      - ${VOLUMES_PATH}/../../etc:/x\n",
    )
    // A before-hook can change the server (syncthing's runs mkdir/chown
    // over ssh), so the refusal must also come before every hook.
    const marker = join(f.projectDir, "before-hook-ran")
    await Deno.writeTextFile(
      join(stackDir, "before.deploy.ts"),
      `await Deno.writeTextFile(${JSON.stringify(marker)}, "ran")\n`,
    )
    await writeRunDeployServer(f.projectDir, ["escape"])
    f.remote.remoteNeedsSudo = true

    await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
      `contains a ".." component`,
    )
    assertEquals(f.remote.calls, ["docker-group", "sudo", "readlink"])
    assertEquals(f.remote.shellScripts, [])
    assertEquals(f.remote.rsyncCalls, [])
    assertEquals(await Deno.stat(marker).then(() => true).catch(() => false), false)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a volume that contains a keepOwner folder is refused before any remote script or sync (#324)", async () => {
  const f = await setupRunDeployFixture()
  try {
    const stackDir = join(f.projectDir, "stacks", "nested")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "name: ${PROJECT}\nservices:\n  app:\n    image: busybox\n    volumes:\n" +
        "      - ${VOLUMES_PATH}/nested:/a\n      - ${VOLUMES_PATH}/nested/db:/b\n",
    )
    await Deno.writeTextFile(
      join(stackDir, "+meta.ts"),
      `export default { name: "nested", description: "d", variables: [], keepOwner: ["nested/db"] }\n`,
    )
    await writeRunDeployServer(f.projectDir, ["nested"])

    await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
      "keep-owner folder",
    )
    assertEquals(f.remote.shellScripts, [])
    assertEquals(f.remote.rsyncCalls, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

/** A local stack with one `${VOLUMES_PATH}/shared/hc` volume that its `+meta.ts` gives `owner`. */
async function writeOwnerStack(projectDir: string, name: string, owner: string): Promise<void> {
  const stackDir = join(projectDir, "stacks", name)
  await Deno.mkdir(stackDir, { recursive: true })
  await Deno.writeTextFile(
    join(stackDir, "compose.yml"),
    `name: \${PROJECT}\nservices:\n  ${name}:\n    image: busybox\n    volumes:\n` +
      "      - ${VOLUMES_PATH}/shared/hc:/hc\n",
  )
  await Deno.writeTextFile(
    join(stackDir, "+meta.ts"),
    `export default { name: "${name}", description: "d", variables: [], ` +
      `owner: { "shared/hc": "${owner}" } }\n`,
  )
}

Deno.test("runDeploy: two stacks giving one folder different owners are refused before any remote script or sync, naming both (#522)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeOwnerStack(f.projectDir, "alpha", "999:999")
    await writeOwnerStack(f.projectDir, "beta", "70:70")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(
      err.message,
      `stacks "alpha" and "beta" give the folder "/srv/volumes/shared/hc" different owners`,
    )
    assertStringIncludes(err.message, "999:999 and 70:70")
    assertEquals(f.remote.shellScripts, [])
    assertEquals(f.remote.rsyncCalls, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: two stacks giving one folder the same owner deploy, and the folder gets that owner (#522)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeOwnerStack(f.projectDir, "alpha", "999:999")
    await writeOwnerStack(f.projectDir, "beta", "999:999")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    assert(
      f.remote.shellScripts.some((s) =>
        s.includes(`rostok_create_owned '/srv/volumes/shared/hc' '999:999'`)
      ),
      JSON.stringify(f.remote.shellScripts),
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a full deploy's root rsync carries --delete, excludes /stacks, and drops -u (#233)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const rootCall = f.remote.rsyncCalls.find((c) => !c.entry)
    assert(rootCall, `expected a root rsync call, got:\n${JSON.stringify(f.remote.rsyncCalls)}`)
    assert(rootCall!.flags.includes("--exclude=/stacks"), JSON.stringify(rootCall))
    assert(rootCall!.flags.includes("--delete"), "a full deploy's root sync must carry --delete")
    assert(
      !rootCall!.flags.some((a) => /^-[a-z]*u[a-z]*$/.test(a)),
      `root sync must never carry -u, got: ${JSON.stringify(rootCall!.flags)}`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a single-stack deploy's root rsync never carries --delete (#233)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test", stack: "alpha" }, f.io)

    const rootCall = f.remote.rsyncCalls.find((c) => !c.entry)
    assert(rootCall, `expected a root rsync call, got:\n${JSON.stringify(f.remote.rsyncCalls)}`)
    assertEquals(
      rootCall!.flags.includes("--delete"),
      false,
      "a single-stack deploy's root sync must never delete server-level files it isn't touching",
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a single-stack deploy only rsyncs the requested stack's own stacks/ dir, never another stack's (#233)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test", stack: "alpha" }, f.io)

    const entryCalls = f.remote.rsyncCalls.filter((c) => c.entry)
    assertEquals(
      entryCalls.length,
      1,
      `expected exactly one stack rsync, got:\n${JSON.stringify(entryCalls)}`,
    )
    const [call] = entryCalls
    // No trailing slash on the source (runRemoteSyncEntry, exec.ts) —
    // rsync transfers "alpha" as one named entry, never merges its
    // CONTENTS into the destination (which is why the destination
    // below is the PARENT "stacks", not "stacks/alpha").
    assert(call.src.endsWith("/stacks/alpha"), `source must be alpha's own dir: ${call.src}`)
    assert(
      call.destParent.endsWith("/stacks"),
      `destination must be the stacks PARENT dir, not alpha's own: ${call.destParent}`,
    )
    assert(!call.src.includes("beta"), `must never reference beta at all: ${call.src}`)
    assert(
      call.flags.includes("--delete"),
      "a stack's own scoped sync always deletes stale files inside it",
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a single-stack deploy leaves another stack's remote files completely untouched (#233)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    // Stage an extra file on alpha before the FIRST (full) deploy, so
    // it genuinely exists on the remote to begin with.
    const alphaExtra = join(f.projectDir, "stacks", "alpha", "extra.txt")
    await Deno.writeTextFile(alphaExtra, "will be removed before the next deploy")

    // Full deploy first, so both stacks' files (including alpha's extra
    // one) exist on the "remote".
    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    const betaMarker = join(f.remote.root, "srv", "apps", "stacks", "beta", "beta-marker.txt")
    assertEquals(await Deno.readTextFile(betaMarker), "beta")
    const alphaDir = join(f.remote.root, "srv", "apps", "stacks", "alpha")
    assertEquals(
      await Deno.readTextFile(join(alphaDir, "extra.txt")),
      "will be removed before the next deploy",
    )

    // Now change beta's local marker, and remove alpha's extra file —
    // a single-stack deploy of alpha only must not pick up beta's
    // change, and must remove alpha's own stale file via its scoped
    // --delete.
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "beta", "beta-marker.txt"),
      "beta-changed-locally",
    )
    await Deno.remove(alphaExtra)
    await runDeploy({ cwd: f.projectDir, server: "test", stack: "alpha" }, f.io)

    // beta's remote copy is exactly what the FULL deploy shipped —
    // never touched by the single-stack deploy of alpha.
    assertEquals(await Deno.readTextFile(betaMarker), "beta")

    // alpha's remote copy reflects the single-stack deploy: the marker
    // is still there, and the stale extra file is gone (--delete).
    assertEquals(await Deno.readTextFile(join(alphaDir, "alpha-marker.txt")), "alpha")
    const extraStillThere = await Deno.stat(join(alphaDir, "extra.txt")).then(() => true).catch(
      () => false,
    )
    assertEquals(extraStillThere, false, "alpha's own stale file must be gone after --delete")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: calls io.checkRemotePathsNotNested before any sync (review round)", async () => {
  // Nothing else in this file asserted this call ever happens at all —
  // deleting it from run-deploy.ts stayed green under every other test
  // here, silently dropping the ONLY check that can catch a symlink an
  // attacker (or a stale mistake) put in place directly on the server
  // itself (docker-preflight.ts's own doc comment: env.ts's
  // pathsNestedOrEqual only ever sees the .env strings, never the real
  // resolved paths).
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    assert(
      f.remote.calls.includes("readlink"),
      `expected checkRemotePathsNotNested to run, got: ${JSON.stringify(f.remote.calls)}`,
    )
    const readlinkIdx = f.remote.calls.indexOf("readlink")
    const firstRsyncIdx = f.remote.calls.findIndex((c) => c.startsWith("rsync:"))
    assert(
      firstRsyncIdx === -1 || readlinkIdx < firstRsyncIdx,
      `checkRemotePathsNotNested must run before any sync, got order: ${
        JSON.stringify(f.remote.calls)
      }`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: passes the remote's sudo need to the paths check, so VOLUMES_PATH is created with sudo -n", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    f.remote.remoteNeedsSudo = true

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    assertEquals(f.remote.pathsCheckSudo, true)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: control characters in the stale-stack cleanup's output never reach the terminal", async () => {
  // Folder names and docker labels on the server end up in this output;
  // anyone with access there could shape them into escape sequences.
  const f = await setupRunDeployFixture()
  const logged: string[] = []
  const originalLog = console.log
  console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "))
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    f.remote.staleCleanupOutput = "skipped 'x\x1b]0;PWNED\x07\x1b[31mRED': unsafe name\n"

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const line = logged.find((l) => l.includes("unsafe name"))
    assertEquals(line, "skipped 'xRED': unsafe name")
  } finally {
    console.log = originalLog
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a failed stale-stack cleanup's error message carries no control characters", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    f.remote.failStaleCleanup = true
    f.remote.staleCleanupError = "docker: bad label 'x\x1b[2J'\n"

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, "docker: bad label 'x'")
    assertEquals(err.message.includes("\x1b"), false, err.message)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the stale-stack cleanup runs before any rsync (#233 point 4)", async () => {
  // docker compose down needs the stack's folder to still exist to find
  // its compose.yml — once a rsync --delete removes it, there's nothing
  // left to stop. The cleanup must run first.
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const cleanupIdx = f.remote.calls.indexOf("stale-cleanup")
    const firstRsyncIdx = f.remote.calls.findIndex((c) => c.startsWith("rsync:"))
    assert(
      cleanupIdx !== -1,
      `expected a stale-cleanup call, got: ${JSON.stringify(f.remote.calls)}`,
    )
    assert(
      firstRsyncIdx !== -1,
      `expected at least one rsync call, got: ${JSON.stringify(f.remote.calls)}`,
    )
    assert(
      cleanupIdx < firstRsyncIdx,
      `stale-cleanup must run before the first rsync, got order: ${JSON.stringify(f.remote.calls)}`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a failed stale-stack cleanup throws a UserError, never just logs and continues (review round)", async () => {
  // A stack that couldn't be stopped is still running, unmanaged — the
  // whole point of run-deploy.ts's own doc comment on this call.
  // Downgrading this to a console.error (swallowing it) would let a
  // deploy report success while a stale container never actually
  // stopped, and would still sync files right past it.
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    f.remote.failStaleCleanup = true

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, "failed to clean up stale stacks")
    assertStringIncludes(err.message, "simulated stale-cleanup failure")
    // The failure must stop the deploy right there — no sync after it.
    assertEquals(
      f.remote.calls.some((c) => c.startsWith("rsync:")),
      false,
      `a failed stale-cleanup must never let a sync run, got: ${JSON.stringify(f.remote.calls)}`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a single-stack deploy never invokes the stale-stack cleanup at all (#233 point 3, decision A)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test", stack: "alpha" }, f.io)

    assertEquals(
      f.remote.calls.includes("stale-cleanup"),
      false,
      `a single-stack deploy must never run stale-stack cleanup, got: ${
        JSON.stringify(f.remote.calls)
      }`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a full deploy's stale-stack cleanup uses the FULL config.stacks list, never the filtered one (#233/#234)", async () => {
  // Proven directly on the generated script text, not just inferred
  // from behaviour — a mutation that passed `stacks` (filtered) instead
  // of `allStackNames` would silently keep "beta" out of the
  // active-stack pattern, which this test catches by requiring BOTH
  // names to appear as "kept" in the same script.
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const cleanupScript = f.remote.shellScripts.find((s) => s.includes("stop_and_remove"))
    assert(
      cleanupScript,
      `expected a stale-cleanup script, got:\n${f.remote.shellScripts.join("\n---\n")}`,
    )
    assertStringIncludes(cleanupScript!, "' alpha '")
    assertStringIncludes(cleanupScript!, "' beta '")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the stale-stack cleanup protects a deployAs alias's compose project (#250)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    await Deno.writeTextFile(
      join(f.projectDir, "servers", "test", "config.json"),
      JSON.stringify({ stacks: [{ name: "alpha", deployAs: "alpha-prod" }] }),
    )

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const cleanupScript = f.remote.shellScripts.find((s) => s.includes("stop_and_remove"))
    assert(cleanupScript, "expected a stale-cleanup script")
    const protectArm = cleanupScript!.slice(cleanupScript!.indexOf(`case " $proj " in`))
    assertStringIncludes(protectArm, "' alpha-prod '")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: hooks get the FULL config.stacks list even during a single-stack deploy, never the filtered one (#234)", async () => {
  // buildHookEnv (hooks.ts) only stays silent about another stack's own
  // key when that stack is in HookContext.installedStackNames — if
  // run-deploy.ts passed the FILTERED `stacks` list instead of
  // `allStackNames` there, a single-stack deploy of "alpha" would warn
  // about "beta"'s own keys again, even though beta is genuinely
  // installed on this server. Proven by making the warning itself the
  // assertion, not just inspecting run-deploy.ts's own source.
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeLocalStack(f.projectDir, "beta")
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])
    // A key that carries beta's own prefix, sitting in the server .env
    // (as it would for a real second installed stack) — alpha's hook
    // never gets it (that part of the allow-list is unchanged, #234),
    // but the DROP must be silent, since beta is installed here too.
    await Deno.writeTextFile(
      join(f.projectDir, "servers", "test", ".env"),
      (await Deno.readTextFile(join(f.projectDir, "servers", "test", ".env"))) +
        "BETA_IMAGE_TAG=latest\n",
    )
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "alpha", "before.deploy.ts"),
      `// no-op — presence alone is enough to make run-deploy.ts run the hook\n`,
    )

    const originalConsoleError = console.error
    const errorLines: string[] = []
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(" "))
    }
    try {
      await runDeploy({ cwd: f.projectDir, server: "test", stack: "alpha" }, f.io)
    } finally {
      console.error = originalConsoleError
    }

    const droppedWarning = errorLines.find((l) =>
      l.includes("dropped") && l.includes("BETA_IMAGE_TAG")
    )
    assertEquals(
      droppedWarning,
      undefined,
      `expected no warning for beta's own key during a single-stack deploy of alpha, got: ${
        JSON.stringify(errorLines)
      }`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a hook gets the stack's config.json envs and the expanded VOLUMES_PATH (#657)", async () => {
  const f = await setupRunDeployFixture()
  const out = await Deno.makeTempFile({ prefix: "rostok-rundeploy-hook-env-" })
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const serverDir = join(f.projectDir, "servers", "test")
    const envText = (await Deno.readTextFile(join(serverDir, ".env")))
      .replace("VOLUMES_PATH=/srv/volumes", "BASE_PATH=/srv\nVOLUMES_PATH=${BASE_PATH}/volumes")
    await Deno.writeTextFile(join(serverDir, ".env"), envText)
    await Deno.writeTextFile(
      join(serverDir, "config.json"),
      JSON.stringify({ stacks: [{ name: "alpha", envs: { ALPHA_DB_IMAGE_TAG: "16" } }] }),
    )
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "alpha", "before.deploy.ts"),
      `await Deno.writeTextFile(${JSON.stringify(out)}, JSON.stringify(Deno.env.toObject()))\n`,
    )

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const env = JSON.parse(await Deno.readTextFile(out))
    assertEquals(env.ALPHA_DB_IMAGE_TAG, "16")
    assertEquals(env.VOLUMES_PATH, "/srv/volumes")
  } finally {
    await Deno.remove(out)
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: ships a config-hash file that changes with the inline config and the env it reads (#601)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha", "beta"])
    await writeLocalStack(f.projectDir, "beta")
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.mkdir(stackDir, { recursive: true })
    const writeAlpha = (rule: string) =>
      Deno.writeTextFile(
        join(stackDir, "compose.yml"),
        `services:\n  app:\n    image: busybox\n    configs: [rules]\n` +
          `configs:\n  rules:\n    content: |\n      ${rule} \${RULE_LIMIT}\n`,
      )
    const shipped = (name: string) =>
      Deno.readTextFile(
        join(f.remote.root, "srv", "apps", "stacks", name, "rostok.config-hash.yml"),
      )
    const envPath = join(f.projectDir, "servers", "test", ".env")
    const env = await Deno.readTextFile(envPath)
    const deploy = async (rule: string, limit: string) => {
      await writeAlpha(rule)
      await Deno.writeTextFile(envPath, `${env}RULE_LIMIT=${limit}\n`)
      await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
      return await shipped("alpha")
    }

    const first = await deploy("temp >", "90")
    assertStringIncludes(first, `"rostok.config-hash"`)
    assertEquals(await deploy("temp >", "90"), first)
    assertNotEquals(await deploy("temp >=", "90"), first)
    assertNotEquals(await deploy("temp >", "95"), first)
    // A stack without an inline config gets no file, so its services are left alone.
    await assertRejects(() => shipped("beta"), Deno.errors.NotFound)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: ships a config-hash file that changes with a bind-mounted stack file (#600)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.mkdir(join(stackDir, "data"), { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      `services:\n  app:\n    image: busybox\n    volumes:\n` +
        `      - ./config.toml:/config.toml:ro\n      - ./data:/data\n`,
    )
    const deploy = async (config: string) => {
      await Deno.writeTextFile(join(stackDir, "config.toml"), config)
      await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
      return await Deno.readTextFile(
        join(f.remote.root, "srv", "apps", "stacks", "alpha", "rostok.config-hash.yml"),
      )
    }

    const first = await deploy(`password = "a"`)
    assertStringIncludes(first, `"rostok.config-hash"`)
    assertEquals(await deploy(`password = "a"`), first)
    assertNotEquals(await deploy(`password = "b"`), first)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the config-hash covers a \${PATH_APPS}/stacks/<name>/ file as the before-hook rendered it (#643)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      `services:\n  app:\n    image: busybox\n    volumes:\n` +
        `      - \${PATH_APPS}/stacks/alpha/settings.yml:/settings.yml:ro,z\n`,
    )
    // The project copy never changes; only the hook's rendering does, the
    // way searxng's before-hook fills settings.yml from the .env.
    await Deno.writeTextFile(join(stackDir, "settings.yml"), "template\n")
    const deploy = async (rendered: string) => {
      await Deno.writeTextFile(
        join(stackDir, "before.deploy.ts"),
        `Deno.writeTextFileSync("stacks/alpha/settings.yml", ${JSON.stringify(rendered)})\n`,
      )
      await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
      return await Deno.readTextFile(
        join(f.remote.root, "srv", "apps", "stacks", "alpha", "rostok.config-hash.yml"),
      )
    }

    const first = await deploy("secret: a\n")
    assertStringIncludes(first, `"rostok.config-hash"`)
    assertEquals(await deploy("secret: a\n"), first)
    assertNotEquals(await deploy("secret: b\n"), first)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a compose file the yaml package rejects still deploys, with no config-hash file (#643)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(join(stackDir, "compose.yml"), "services:\n  app: [\n")
    const original = console.error
    const errors: string[] = []
    console.error = (...args: unknown[]) => errors.push(args.join(" "))
    try {
      await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    } finally {
      console.error = original
    }
    assert(errors.some((line) => line.includes("config-hash")), JSON.stringify(errors))
    await assertRejects(
      () =>
        Deno.readTextFile(
          join(f.remote.root, "srv", "apps", "stacks", "alpha", "rostok.config-hash.yml"),
        ),
      Deno.errors.NotFound,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: ships a cpu-cap file lowering caps to the server's CPU count (#584)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      `services:\n  app:\n    image: busybox\n    deploy:\n      resources:\n` +
        `        limits:\n          cpus: "2"\n`,
    )
    const shipped = join(f.remote.root, "srv", "apps", "stacks", "alpha", "rostok.cpu-cap.yml")

    f.remote.hostCpus = "1"
    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assertEquals(JSON.parse(await Deno.readTextFile(shipped)), {
      services: { app: { deploy: { resources: { limits: { cpus: "1" } } } } },
    })
    // On a server with CPUs to spare the cap stays as written, and the
    // file from the smaller server is gone.
    f.remote.hostCpus = "2"
    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    await assertRejects(() => Deno.readTextFile(shipped), Deno.errors.NotFound)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: deploys successfully to a fresh remote with no PATH_APPS directory at all (#233 point 2)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    // f.remote.root starts completely empty — no /srv/apps, no /srv at
    // all — the closest thing to a genuinely fresh server this fixture
    // can represent without an actual VM.
    const entriesBefore = [...Deno.readDirSync(f.remote.root)]
    assertEquals(entriesBefore, [])

    const result = await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assertEquals(result.deployedStacks, ["alpha"])
    assert(f.remote.calls.includes("mkdir"), "expected an explicit mkdir -p call")

    const marker = join(f.remote.root, "srv", "apps", "stacks", "alpha", "alpha-marker.txt")
    assertEquals(await Deno.readTextFile(marker), "alpha")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the server's configs/ gets each .env but never its .age copy (#481)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const configsDir = join(f.projectDir, "servers", "test", "configs", "alpha")
    await Deno.mkdir(configsDir, { recursive: true })
    await Deno.writeTextFile(join(configsDir, "app.env"), "APP_KEY=plain\n")
    await Deno.writeTextFile(join(configsDir, "app.env.age"), "APP_KEY=age64:cipher\n")

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const remoteConfigs = join(f.remote.root, "srv", "apps", "configs", "alpha")
    const names = [...Deno.readDirSync(remoteConfigs)].map((e) => e.name).sort()
    assertEquals(names, ["app.env"])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: config.json missing entirely skips stale cleanup and the root sync's --delete, never wipes anything (#233 point 6)", async () => {
  const f = await setupRunDeployFixture()
  try {
    // A server dir with an .env but genuinely no config.json — never
    // written yet, distinct from an explicit "stacks": [].
    const serverDir = join(f.projectDir, "servers", "test")
    await Deno.mkdir(serverDir, { recursive: true })
    await Deno.writeTextFile(
      join(serverDir, ".env"),
      [
        "SSH_ADDRESS=deploy@remote.test",
        "SSH_USER=deploy",
        "PATH_APPS=/srv/apps",
        "VOLUMES_PATH=/srv/volumes",
        "PUID=1000",
        "PGID=1000",
        "DOCKER_GROUP_ID=988",
      ].join("\n") + "\n",
    )

    const result = await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assertEquals(result.deployedStacks, [])

    assertEquals(
      f.remote.calls.includes("stale-cleanup"),
      false,
      `a missing config.json must never trigger stale cleanup, got: ${
        JSON.stringify(f.remote.calls)
      }`,
    )
    const rootCall = f.remote.rsyncCalls.find((c) => !c.entry)
    assert(rootCall, `expected a root rsync call, got:\n${JSON.stringify(f.remote.rsyncCalls)}`)
    assertEquals(
      rootCall!.flags.includes("--delete"),
      false,
      "a missing config.json must never trigger --delete on the root sync either",
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a malformed config.json is a UserError naming the file, never its contents, before any sync (#576)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["alpha"])
    await Deno.writeTextFile(
      join(f.projectDir, "servers", "test", "config.json"),
      `{"stacks": [hunter2-secret]}`,
    )
    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, `${join("servers", "test", "config.json")} is not valid JSON`)
    assertEquals(err.message.includes("hunter2"), false, err.message)
    assertEquals(f.remote.rsyncCalls, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a watched file that a later deploy no longer ships still triggers a restart (#233 point 8)", async () => {
  // Regression: the restart check used to iterate only the AFTER
  // snapshot's own keys — a file present in the BEFORE snapshot but
  // entirely gone from AFTER (never re-staged, so this fake's own
  // --delete-equivalent replacement removed it from the remote between
  // the two scans) has no key in AFTER at all, and was never visited.
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await Deno.writeTextFile(join(f.projectDir, "stacks", "alpha", "watched.txt"), "v1")
    const serverDir = join(f.projectDir, "servers", "test")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    await Deno.writeTextFile(
      join(serverDir, "config.json"),
      JSON.stringify({
        stacks: [{ name: "alpha", watchFilesAndRestartIfChanged: ["stacks/alpha/watched.txt"] }],
      }),
    )

    // First deploy: the watched file exists, ships, lands on the fake remote.
    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    const remoteWatched = join(f.remote.root, "srv", "apps", "stacks", "alpha", "watched.txt")
    assertEquals(await Deno.readTextFile(remoteWatched), "v1")

    // Second deploy: the file is gone locally — the per-stack sync's
    // own entry-replacement (rm -rf then re-copy, copyEntry above)
    // removes it from the remote for real, between this run's own
    // before/after checksum snapshots.
    await Deno.remove(join(f.projectDir, "stacks", "alpha", "watched.txt"))
    const result = await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const remoteStillThere = await Deno.stat(remoteWatched).then(() => true).catch(() => false)
    assertEquals(remoteStillThere, false, "the watched file must actually be gone from the remote")
    const deployedAlpha = result.results.some((r) => r.name === "alpha" && r.success)
    assert(deployedAlpha, "alpha must still have deployed successfully")

    // generateDeployScript (deploy-script.ts) only embeds a
    // "RESTARTING:<name>:<name>" block for a stack the restart-check
    // actually flagged — its presence in the SECOND deploy's own
    // generated script is the real proof a restart was requested, not
    // just that the deploy succeeded (which it would regardless).
    const deployScripts = f.remote.shellScripts.filter((s) => s.includes("DEPLOY_START:"))
    const secondDeployScript = deployScripts[deployScripts.length - 1]
    assert(secondDeployScript, "expected a second deploy-script run")
    assertStringIncludes(secondDeployScript, "RESTARTING:alpha:alpha")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the per-stack sync never carries -u either (#233 mutation-gap)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)

    const entryCall = f.remote.rsyncCalls.find((c) => c.entry)
    assert(
      entryCall,
      `expected the per-stack rsync call, got:\n${JSON.stringify(f.remote.rsyncCalls)}`,
    )
    assert(
      !entryCall!.flags.some((a) => /^-[a-z]*u[a-z]*$/.test(a)),
      `per-stack sync must never carry -u either, got: ${JSON.stringify(entryCall!.flags)}`,
    )
  } finally {
    await teardownRunDeployFixture(f)
  }
})

class ExitCalled extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`)
  }
}

Deno.test("handleStagingSignal: removes the staging dir before it returns control, then exits", async () => {
  // Regression for #219's staging race: an async handler yields to the
  // event loop between its steps, and the deploy's pending writes then
  // recreate the dir. The handler must finish its cleanup synchronously,
  // so the dir is gone by the time exit() is reached, with no await.
  const stagingDir = await Deno.makeTempDir({ prefix: "rostok-deploy-test-" })
  await Deno.mkdir(join(stagingDir, "stacks", "demo"), { recursive: true })
  await Deno.writeTextFile(join(stagingDir, ".env"), "SECRET=x")
  let dirGoneAtExit: boolean | undefined
  const exit = (code: number) => {
    try {
      Deno.statSync(stagingDir)
      dirGoneAtExit = false
    } catch (err) {
      dirGoneAtExit = err instanceof Deno.errors.NotFound
    }
    throw new ExitCalled(code)
  }
  const error = assertThrows(() => handleStagingSignal(stagingDir, 129, exit), ExitCalled)
  assertEquals(error.code, 129)
  assertEquals(dirGoneAtExit, true)
})

Deno.test("installStagingSignalCleanup: covers SIGHUP, SIGINT, SIGQUIT and SIGTERM and removes them again", () => {
  const added: string[] = []
  const removed: string[] = []
  const originalAdd = Deno.addSignalListener
  const originalRemove = Deno.removeSignalListener
  Deno.addSignalListener = (signal: Deno.Signal) => void added.push(signal)
  Deno.removeSignalListener = (signal: Deno.Signal) => void removed.push(signal)
  try {
    const uninstall = installStagingSignalCleanup("/nonexistent/rostok-deploy-x")
    assertEquals(added.sort(), ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"])
    uninstall()
    assertEquals(removed.sort(), added)
  } finally {
    Deno.addSignalListener = originalAdd
    Deno.removeSignalListener = originalRemove
  }
})

Deno.test("STAGING_CLEANUP_SIGNALS: exit codes follow the shell's 128 + signal number", () => {
  const codes = Object.fromEntries(STAGING_CLEANUP_SIGNALS.map((s) => [s.signal, s.code]))
  assertEquals(codes, { SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 })
  assert(STAGING_CLEANUP_SIGNALS.length === 4)
})

// #282 — a local server (SSH_ADDRESS=local) runs two guards before any step.

async function writeLocalServer(
  projectDir: string,
  pathApps: string,
  volumesPath = "/srv/volumes",
): Promise<void> {
  const serverDir = join(projectDir, "servers", "test")
  await Deno.mkdir(serverDir, { recursive: true })
  const envLines = [
    "SSH_ADDRESS=local",
    "SSH_USER=deploy",
    `PATH_APPS=${pathApps}`,
    `VOLUMES_PATH=${volumesPath}`,
    "PUID=1000",
    "PGID=1000",
    "DOCKER_GROUP_ID=988",
  ]
  await Deno.writeTextFile(join(serverDir, ".env"), envLines.join("\n") + "\n")
  await Deno.writeTextFile(join(serverDir, "config.json"), JSON.stringify({ stacks: [] }))
}

Deno.test("runDeploy: a local server whose PATH_APPS is the project folder is refused before any step", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalServer(f.projectDir, f.projectDir)
    const endpointChecks: string[] = []
    const io: RunDeployIO = {
      ...f.io,
      checkLocalDockerEndpoint: async (address) => {
        endpointChecks.push(address)
      },
    }
    await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, io),
      UserError,
      "overlaps the project folder",
    )
    assertEquals(f.remote.calls, [])
    assertEquals(endpointChecks, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a local server with a non-local Docker endpoint is refused before any step", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalServer(f.projectDir, "/srv/apps")
    const io: RunDeployIO = {
      ...f.io,
      checkLocalDockerEndpoint: () => Promise.reject(new UserError("endpoint is tcp://192.0.2.1")),
    }
    await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, io),
      UserError,
      "tcp://192.0.2.1",
    )
    assertEquals(f.remote.calls, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a local server reached through a symlinked project folder is still refused", async () => {
  // cwd is a symlink to the project; PATH_APPS names the real folder, so
  // only the symlink-resolved comparison can see they are the same.
  const f = await setupRunDeployFixture()
  const linkParent = await Deno.makeTempDir({ prefix: "rostok-rundeploy-link-" })
  try {
    const realProject = await Deno.realPath(f.projectDir)
    await writeLocalServer(f.projectDir, realProject)
    const link = join(linkParent, "project")
    await Deno.symlink(realProject, link)
    const io: RunDeployIO = { ...f.io, checkLocalDockerEndpoint: async () => {} }
    await assertRejects(
      () => runDeploy({ cwd: link, server: "test" }, io),
      UserError,
      "overlaps the project folder",
    )
    assertEquals(f.remote.calls, [])
  } finally {
    await Deno.remove(linkParent, { recursive: true })
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a not-yet-created local PATH_APPS under a symlink into the project is refused", async () => {
  const f = await setupRunDeployFixture()
  const linkParent = await Deno.makeTempDir({ prefix: "rostok-rundeploy-link-" })
  try {
    const link = join(linkParent, "to-project")
    await Deno.symlink(await Deno.realPath(f.projectDir), link)
    await writeLocalServer(f.projectDir, `${link}/apps`)
    const io: RunDeployIO = { ...f.io, checkLocalDockerEndpoint: async () => {} }
    await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, io),
      UserError,
      "overlaps the project folder",
    )
    assertEquals(f.remote.calls, [])
  } finally {
    await Deno.remove(linkParent, { recursive: true })
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a local PATH_APPS under a file is refused with a UserError that names PATH_APPS and the path (#291)", async () => {
  const f = await setupRunDeployFixture()
  const elsewhere = await Deno.makeTempDir({ prefix: "rostok-rundeploy-elsewhere-" })
  try {
    // Like /etc/passwd/apps: a parent of PATH_APPS is a file.
    const file = join(await Deno.realPath(elsewhere), "a-file")
    await Deno.writeTextFile(file, "")
    const pathApps = `${file}/apps`
    await writeLocalServer(f.projectDir, pathApps)
    const endpointChecks: string[] = []
    const io: RunDeployIO = {
      ...f.io,
      checkLocalDockerEndpoint: async (address) => {
        endpointChecks.push(address)
      },
    }
    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, io),
      UserError,
    )
    assertStringIncludes(err.message, `cannot resolve PATH_APPS (${pathApps})`)
    assertEquals(f.remote.calls, [])
    assertEquals(endpointChecks, [])
  } finally {
    await Deno.remove(elsewhere, { recursive: true })
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a local PATH_APPS that does not exist yet passes the path guard (#291)", async () => {
  const f = await setupRunDeployFixture()
  const elsewhere = await Deno.makeTempDir({ prefix: "rostok-rundeploy-elsewhere-" })
  try {
    await writeLocalServer(f.projectDir, join(elsewhere, "not", "yet", "apps"))
    const endpointChecks: string[] = []
    const io: RunDeployIO = {
      ...f.io,
      checkLocalDockerEndpoint: async (address) => {
        endpointChecks.push(address)
      },
    }
    await runDeploy({ cwd: f.projectDir, server: "test" }, io)
    assertEquals(endpointChecks, ["local"])
  } finally {
    await Deno.remove(elsewhere, { recursive: true })
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a local VOLUMES_PATH under a file is refused with a UserError that names VOLUMES_PATH, not PATH_APPS (#291)", async () => {
  const f = await setupRunDeployFixture()
  const elsewhere = await Deno.makeTempDir({ prefix: "rostok-rundeploy-elsewhere-" })
  try {
    const dir = await Deno.realPath(elsewhere)
    const file = join(dir, "a-file")
    await Deno.writeTextFile(file, "")
    const volumesPath = `${file}/volumes`
    await writeLocalServer(f.projectDir, join(dir, "apps"), volumesPath)
    const io: RunDeployIO = { ...f.io, checkLocalDockerEndpoint: async () => {} }
    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, io),
      UserError,
    )
    assertStringIncludes(err.message, `cannot resolve VOLUMES_PATH (${volumesPath})`)
    assertEquals(f.remote.calls, [])
  } finally {
    await Deno.remove(elsewhere, { recursive: true })
    await teardownRunDeployFixture(f)
  }
})

// #310 — the proxy network is created only for a compose file that names it.

Deno.test("runDeploy: a deploy whose only stack does not name the proxy network never creates it (#310)", async () => {
  const f = await setupRunDeployFixture()
  try {
    const stackDir = join(f.projectDir, "stacks", "hostnet")
    await Deno.mkdir(stackDir, { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "# Add an override to put it on the proxy network.\nservices:\n  hostnet:\n" +
        "    image: busybox\n    network_mode: host\n",
    )
    await writeRunDeployServer(f.projectDir, ["hostnet"])

    const result = await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assertEquals(result.deployedStacks, ["hostnet"])
    assert(f.remote.calls.includes("deploy-script"))
    assertEquals(f.remote.shellScripts.filter((s) => s.includes("docker network")), [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a stack that names the proxy network gets it created before docker compose up (#310)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "alpha", "compose.yml"),
      "name: ${PROJECT}\nnetworks:\n  proxy:\n    external: true\nservices:\n  alpha:\n" +
        "    image: busybox\n    networks:\n      - proxy\n",
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    const network = f.remote.calls.indexOf("network")
    assert(network !== -1, "expected the proxy network step")
    assert(network < f.remote.calls.indexOf("deploy-script"), "network must come before up")
    assertStringIncludes(f.remote.shellScripts.join("\n"), "docker network create proxy")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: the proxy network is created when only the server's compose-override file names it (#310)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await writeRunDeployServer(f.projectDir, ["alpha"])
    const overrideDir = join(f.projectDir, "servers", "test", "compose-override")
    await Deno.mkdir(overrideDir, { recursive: true })
    await Deno.writeTextFile(
      join(overrideDir, "alpha.yml"),
      "networks:\n  default:\n    external: true\n    name: proxy\n",
    )

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assert(f.remote.calls.includes("network"), "expected the proxy network step")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a stack that names the network only as ${PROXY_NETWORK:-proxy} gets it created (#449)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "alpha", "compose.yml"),
      "name: ${PROJECT}\nnetworks:\n  default:\n    external: true\n" +
        "    name: ${PROXY_NETWORK:-proxy}\nservices:\n  alpha:\n    image: busybox\n",
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assert(f.remote.calls.includes("network"), "expected the proxy network step")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a stack whose compose file names the network only in a file it includes gets it created (#449)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "name: ${PROJECT}\ninclude:\n  - path: [parts/web.yml]\n",
    )
    await Deno.mkdir(join(stackDir, "parts"))
    await Deno.writeTextFile(
      join(stackDir, "parts", "web.yml"),
      "include:\n  - net.yml\nservices:\n  alpha:\n    image: busybox\n",
    )
    await Deno.writeTextFile(
      join(stackDir, "parts", "net.yml"),
      "networks:\n  proxy:\n    external: true\n",
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assert(f.remote.calls.includes("network"), "expected the proxy network step")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: an include that names a pipe is skipped with a warning, and the deploy finishes (#456)", async () => {
  const f = await setupRunDeployFixture()
  const warnings: string[] = []
  const originalError = console.error
  try {
    await writeLocalStack(f.projectDir, "alpha")
    const fifo = join(f.projectDir, "pipe.yml")
    const mkfifo = await new Deno.Command("mkfifo", { args: [fifo] }).output()
    assert(mkfifo.success, `mkfifo failed: ${new TextDecoder().decode(mkfifo.stderr)}`)
    await Deno.writeTextFile(
      join(f.projectDir, "stacks", "alpha", "compose.yml"),
      `name: \${PROJECT}\ninclude:\n  - ${fifo}\nservices:\n  alpha:\n    image: busybox\n`,
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])
    console.error = (...args: unknown[]) => warnings.push(args.map(String).join(" "))

    // Reading the pipe would wait for a writer forever: fail instead, and
    // open it for writing once so the stuck read ends with the test.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(async () => {
        ;(await Deno.open(fifo, { write: true })).close()
        reject(new Error("the deploy hung reading the pipe"))
      }, 10_000)
    })
    try {
      await Promise.race([runDeploy({ cwd: f.projectDir, server: "test" }, f.io), timeout])
    } finally {
      clearTimeout(timer)
    }
    assert(
      warnings.some((w) => w.includes(fifo) && w.includes("not a regular file")),
      warnings.join("\n"),
    )
  } finally {
    console.error = originalError
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a deploy with no stacks creates the proxy network (#449)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, [])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assert(f.remote.calls.includes("network"), "expected the proxy network step")
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a compose file whose include points back to itself is read once and the deploy finishes (#455)", async () => {
  const f = await setupRunDeployFixture()
  // A loop would never end: the deadline turns it into a failure instead of a hung test.
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await writeLocalStack(f.projectDir, "alpha")
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "name: ${PROJECT}\ninclude:\n  - compose.yml\n  - web.yml\n",
    )
    await Deno.writeTextFile(
      join(stackDir, "web.yml"),
      "include:\n  - ./compose.yml\nnetworks:\n  proxy:\n    external: true\n" +
        "services:\n  alpha:\n    image: busybox\n",
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the include loop never ended")), 20_000)
    })
    await Promise.race([runDeploy({ cwd: f.projectDir, server: "test" }, f.io), deadline])
    assert(f.remote.calls.includes("network"), "expected the proxy network step")
  } finally {
    clearTimeout(timer)
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a remote https include is skipped, never read as a local path (#455)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeLocalStack(f.projectDir, "alpha")
    const stackDir = join(f.projectDir, "stacks", "alpha")
    await Deno.writeTextFile(
      join(stackDir, "compose.yml"),
      "name: ${PROJECT}\ninclude:\n  - https://example.com/net.yml\n" +
        "services:\n  alpha:\n    image: busybox\n    network_mode: host\n",
    )
    // Where the remote reference would land if it were resolved as a local path: a file that
    // names the proxy network, so reading it would create the network.
    await Deno.mkdir(join(stackDir, "https:", "example.com"), { recursive: true })
    await Deno.writeTextFile(
      join(stackDir, "https:", "example.com", "net.yml"),
      "networks:\n  proxy:\n    external: true\n",
    )
    await writeRunDeployServer(f.projectDir, ["alpha"])

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assert(f.remote.calls.includes("deploy-script"))
    assertEquals(f.remote.shellScripts.filter((s) => s.includes("docker network")), [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("namesProxyNetwork: every way a compose file names the network counts, a comment or a longer name does not (#310)", () => {
  for (
    const line of [
      "  proxy:",
      "      - proxy",
      "    name: proxy",
      "    networks: [proxy]",
      '    networks: ["proxy"]',
      '      - "traefik.docker.network=proxy"',
      "      - proxy # routed by Traefik",
      "    name: ${PROXY_NETWORK:-proxy}",
      "    name: ${PROXY_NETWORK-proxy}",
    ]
  ) {
    assert(namesProxyNetwork(`services:\n${line}\n`), line)
  }
  for (
    const line of [
      "  # joins the proxy network",
      "  docker-sock-proxy:",
      "    container_name: hl-piped-proxy",
      "    image: 1337kavin/piped-proxy:latest",
      "      - NTFY_BEHIND_PROXY=true",
      "      dockerfile: Dockerfile.mcp-proxy",
      "    network_mode: host",
    ]
  ) {
    assert(!namesProxyNetwork(`services:\n${line}\n`), line)
  }
})

/** A project stack `needy` whose +meta.ts marks NEEDY_TOKEN and NEEDY_PORT required; returns its hook marker's path. */
async function writeNeedyStack(projectDir: string): Promise<string> {
  const stackDir = join(projectDir, "stacks", "needy")
  await Deno.mkdir(stackDir, { recursive: true })
  await Deno.writeTextFile(
    join(stackDir, "compose.yml"),
    "name: ${PROJECT}\nservices:\n  needy:\n    image: busybox\n    environment:\n" +
      "      TOKEN: ${NEEDY_TOKEN}\n      PORT: ${NEEDY_PORT:-80}\n      EXTRA: ${NEEDY_EXTRA}\n",
  )
  await Deno.writeTextFile(
    join(stackDir, "+meta.ts"),
    `export default { name: "needy", description: "d", variables: [\n` +
      `  { key: "NEEDY_TOKEN", required: true },\n` +
      `  { key: "NEEDY_PORT", default: "80", required: true },\n` +
      `  { key: "NEEDY_EXTRA", required: false },\n` +
      `] }\n`,
  )
  // A before-hook can change the server, so the refusal must come before it.
  const marker = join(projectDir, "before-hook-ran")
  await Deno.writeTextFile(
    join(stackDir, "before.deploy.ts"),
    `await Deno.writeTextFile(${JSON.stringify(marker)}, "ran")\n`,
  )
  return marker
}

Deno.test("runDeploy: a missing required key stops the deploy before any hook, sync or remote script, and names the key and the stack (#383)", async () => {
  const f = await setupRunDeployFixture()
  try {
    const marker = await writeNeedyStack(f.projectDir)
    await writeLocalStack(f.projectDir, "plain")
    await writeRunDeployServer(f.projectDir, ["plain", "needy"])

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, "\n  needy: NEEDY_TOKEN\n")
    // NEEDY_PORT has a fallback in compose.yml, NEEDY_EXTRA is optional, `plain` has no +meta.ts.
    assertEquals(/NEEDY_PORT|NEEDY_EXTRA|plain/.test(err.message), false, err.message)
    assertEquals(f.remote.calls, ["docker-group", "sudo", "readlink"])
    assertEquals(f.remote.shellScripts, [])
    assertEquals(f.remote.rsyncCalls, [])
    assertEquals(await Deno.stat(marker).then(() => true).catch(() => false), false)
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a required key set only in .env.root lets the deploy through (#383)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeNeedyStack(f.projectDir)
    await writeRunDeployServer(f.projectDir, ["needy"])
    await Deno.writeTextFile(join(f.projectDir, ".env.root"), "NEEDY_TOKEN=abc\n")

    const result = await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    assertEquals(result.deployedStacks, ["needy"])
    assert(f.remote.calls.includes("deploy-script"), f.remote.calls.join(", "))
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a required key used without a fallback only in the stack's compose-override file stops the deploy (#383)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeNeedyStack(f.projectDir)
    await writeRunDeployServer(f.projectDir, ["needy"])
    await Deno.writeTextFile(join(f.projectDir, ".env.root"), "NEEDY_TOKEN=abc\n")
    const overrideDir = join(f.projectDir, "servers", "test", "compose-override")
    await Deno.mkdir(overrideDir, { recursive: true })
    await Deno.writeTextFile(
      join(overrideDir, "needy.yml"),
      "services:\n  needy:\n    ports:\n      - ${NEEDY_PORT}:80\n",
    )

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, "\n  needy: NEEDY_PORT\n")
    assertEquals(f.remote.shellScripts, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("runDeploy: a catalog stack is checked against the bundled +meta.ts when the project has none of its own (#383)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeRunDeployServer(f.projectDir, ["vaultwarden"])

    const err = await assertRejects(
      () => runDeploy({ cwd: f.projectDir, server: "test" }, f.io),
      UserError,
    )
    assertStringIncludes(err.message, "\n  vaultwarden: VAULTWARDEN_DOMAIN")
    assertEquals(f.remote.shellScripts, [])
    assertEquals(f.remote.rsyncCalls, [])
  } finally {
    await teardownRunDeployFixture(f)
  }
})

Deno.test("envDefinesKey: a longer key that ends in the same name or a comment does not set it", () => {
  assert(envDefinesKey(`A=1\nTOKEN=x\n`, `TOKEN`))
  assert(envDefinesKey(`  export TOKEN=x`, `TOKEN`))
  assert(envDefinesKey(`TOKEN=`, `TOKEN`))
  assert(!envDefinesKey(`API_TOKEN=x\n`, `TOKEN`))
  assert(!envDefinesKey(`OLD_SITE_NAME=x\n# SITE_NAME=y\n`, `SITE_NAME`))
})

Deno.test("envDefinesKey: a key with spaces around = sets it, as compose reads it (#458)", () => {
  assert(envDefinesKey(`TOKEN = mine\n`, `TOKEN`))
})

Deno.test("runDeploy: an envs key that only .env.root sets is not appended to the server .env (#458)", async () => {
  const f = await setupRunDeployFixture()
  try {
    await writeNeedyStack(f.projectDir)
    await writeRunDeployServer(f.projectDir, ["needy"])
    await Deno.writeTextFile(
      join(f.projectDir, "servers", "test", "config.json"),
      JSON.stringify({ stacks: [{ name: "needy", envs: { NEEDY_TOKEN: "from-envs" } }] }),
    )
    await Deno.writeTextFile(join(f.projectDir, ".env.root"), "NEEDY_TOKEN=from-root\n")

    await runDeploy({ cwd: f.projectDir, server: "test" }, f.io)
    const shipped = await Deno.readTextFile(join(f.remote.root, "srv", "apps", ".env"))
    assertEquals(shipped.includes("NEEDY_TOKEN"), false, shipped)
  } finally {
    await teardownRunDeployFixture(f)
  }
})
