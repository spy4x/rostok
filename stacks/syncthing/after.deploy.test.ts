// Tests for stacks/syncthing/after.deploy.ts pure reconciliation logic.

import { assertEquals, assertRejects, assertThrows } from "@std/assert"

import { type Device, type FolderRef, validateConfig } from "./before.deploy.ts"
import {
  type ApiDevice,
  type ApiFolder,
  buildRunRemoteScriptArgs,
  deepEqual,
  desiredDevice,
  desiredFolder,
  dockerExecStdin,
  folderEqual,
  isDeviceArray,
  isFolderArray,
  isSystemStatus,
  main,
  type MainDeps,
  PRIVACY_OPTIONS,
  resolveFolderDeviceIds,
  runRemote,
  sshOptionArgs,
  withLiveSelf,
} from "./after.deploy.ts"

const HOME_ID = "HOME-LOCAL-DEVICE-IDENTIFIER-PLACEHOLDER-DUMMY0"
const OFFSITE_ID = "SXYX5HB-OFFSITE-PLACEHOLDER-IDENTIFIER-DUMMY0"
const LAPTOP_ID = "LAPTOP-PLACEHOLDER-IDENTIFIER-DUMMY0"

const nameMap = new Map<string, string>([
  ["alice-home", HOME_ID],
  ["alice-offsite", OFFSITE_ID],
  ["alice-laptop", LAPTOP_ID],
])

const currentFolder: ApiFolder = {
  id: "archive",
  label: "archive",
  path: "/OLD/path",
  type: "sendreceive",
  paused: false,
  versioning: {
    type: "",
    params: {},
    cleanupIntervalS: 3600,
    fsPath: "",
    fsType: "basic",
  },
  devices: [
    { deviceID: HOME_ID, encryptionPassword: "home-secret" },
    { deviceID: OFFSITE_ID, encryptionPassword: "offsite-secret" },
  ],
}

// ── deepEqual ─────────────────────────────────────────────────────────

Deno.test("deepEqual: primitives", () => {
  assertEquals(deepEqual(1, 1), true)
  assertEquals(deepEqual("a", "a"), true)
  assertEquals(deepEqual(null, undefined), true)
  assertEquals(deepEqual(undefined, undefined), true)
  assertEquals(deepEqual(1, "1"), false)
})

Deno.test("deepEqual: arrays", () => {
  assertEquals(deepEqual([1, 2, 3], [1, 2, 3]), true)
  assertEquals(deepEqual([1, 2], [1, 2, 3]), false)
  assertEquals(deepEqual([1, 2, 3], [1, 3, 2]), false)
})

Deno.test("deepEqual: nested objects", () => {
  assertEquals(
    deepEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } }),
    true,
  )
  assertEquals(
    deepEqual({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } }),
    false,
  )
  // Absent key is treated as undefined: same as explicit undefined
  assertEquals(deepEqual({ a: 1 }, { a: 1, b: undefined }), true)
  // Absent key is NOT same as a defined value
  assertEquals(deepEqual({ a: 1 }, { a: 1, b: 2 }), false)
})

Deno.test("deepEqual: treats null and undefined equivalently", () => {
  assertEquals(deepEqual({ a: null }, { a: undefined }), true)
  assertEquals(deepEqual({ a: null }, { b: undefined }), true)
  assertEquals(deepEqual({ a: null }, {}), true)
})

// ── resolveFolderDeviceIds ────────────────────────────────────────────

Deno.test("resolveFolderDeviceIds: maps names to IDs", () => {
  const folder: FolderRef = {
    id: "f",
    path: "/sync/f",
    devices: ["alice-home", "alice-offsite"],
  }
  assertEquals(resolveFolderDeviceIds(folder, nameMap), [
    HOME_ID,
    OFFSITE_ID,
  ])
})

Deno.test("resolveFolderDeviceIds: throws on unknown name", () => {
  const folder: FolderRef = {
    id: "f",
    path: "/sync/f",
    devices: ["does-not-exist"],
  }
  let threw = false
  try {
    resolveFolderDeviceIds(folder, nameMap)
  } catch (err) {
    threw = true
    assertEquals((err as Error).message.includes("does-not-exist"), true)
  }
  assertEquals(threw, true)
})

// ── desiredFolder ─────────────────────────────────────────────────────

Deno.test("desiredFolder: applies YAML overrides on top of current", () => {
  const yaml: FolderRef = {
    id: "archive",
    path: "/sync/archive",
    type: "sendreceive",
    devices: ["alice-home", "alice-laptop"],
  }
  const desired = desiredFolder(yaml, currentFolder, nameMap)
  assertEquals(desired.path, "/sync/archive")
  assertEquals(desired.devices.length, 2)
  // Encryption passwords preserved
  const home = desired.devices.find((d) => d.deviceID === HOME_ID)
  assertEquals(home?.encryptionPassword, "home-secret")
  // Laptop is new in YAML, gets empty password
  const laptop = desired.devices.find((d) => d.deviceID === LAPTOP_ID)
  assertEquals(laptop?.encryptionPassword, "")
  // Offsite dropped from YAML → not in desired.devices
  assertEquals(desired.devices.some((d) => d.deviceID === OFFSITE_ID), false)
})

Deno.test("desiredFolder: applies versioning override", () => {
  const yaml: FolderRef = {
    id: "archive",
    path: "/sync/archive",
    versioning: {
      type: "trashcan",
      params: { cleanoutDays: "180", keep: "5" },
    },
    devices: ["alice-home"],
  }
  const desired = desiredFolder(yaml, currentFolder, nameMap)
  assertEquals(desired.versioning?.type, "trashcan")
  assertEquals(desired.versioning?.params?.cleanoutDays, "180")
  assertEquals(desired.versioning?.params?.keep, "5")
  // Other versioning fields preserved
  assertEquals(desired.versioning?.cleanupIntervalS, 3600)
})

Deno.test("desiredFolder: preserves undeclared fields (deep snapshot)", () => {
  const yaml: FolderRef = {
    id: "archive",
    path: "/sync/archive",
    devices: ["alice-home"],
  }
  const desired = desiredFolder(yaml, currentFolder, nameMap)
  // current has paused:false — preserved
  assertEquals(desired.paused, false)
})

Deno.test("desiredFolder: applies paused override", () => {
  const yaml: FolderRef = {
    id: "archive",
    path: "/sync/archive",
    paused: true,
    devices: ["alice-home"],
  }
  const desired = desiredFolder(yaml, currentFolder, nameMap)
  assertEquals(desired.paused, true)
})

// ── desiredDevice ─────────────────────────────────────────────────────

Deno.test("desiredDevice: applies addresses override", () => {
  const current: ApiDevice = {
    deviceID: OFFSITE_ID,
    name: "alice-offsite",
    addresses: ["dynamic"],
    compression: "metadata",
  }
  const desired = desiredDevice(
    { id: OFFSITE_ID, name: "alice-offsite", addresses: ["tcp://203.0.113.4:22000"] },
    current,
  )
  assertEquals(desired.addresses, ["tcp://203.0.113.4:22000"])
})

Deno.test("desiredDevice: applies untrusted override", () => {
  const current: ApiDevice = {
    deviceID: OFFSITE_ID,
    name: "alice-offsite",
    addresses: ["dynamic"],
    untrusted: false,
  }
  const desired = desiredDevice(
    { id: OFFSITE_ID, name: "alice-offsite", untrusted: true },
    current,
  )
  assertEquals(desired.untrusted, true)
})

Deno.test("desiredDevice: preserves undeclared fields", () => {
  const current: ApiDevice = {
    deviceID: OFFSITE_ID,
    name: "alice-offsite",
    addresses: ["dynamic"],
    compression: "metadata",
    paused: true,
    introducer: true,
  }
  const desired = desiredDevice(
    { id: OFFSITE_ID, name: "alice-offsite" },
    current,
  )
  assertEquals(desired.compression, "metadata")
  assertEquals(desired.paused, true)
  assertEquals(desired.introducer, true)
})

// ── validation rejects new fields with wrong types ───────────────────

Deno.test("validateConfig: rejects non-string addresses", () => {
  try {
    validateConfig({
      data_dir: "~/x",
      devices: [{ id: "A-A-A", name: "n", addresses: [123] }],
    })
    throw new Error("should have thrown")
  } catch (err) {
    assertEquals(
      (err as { errors: string[] }).errors.some((e) => e.includes("addresses")),
      true,
    )
  }
})

Deno.test("validateConfig: rejects versioning without type", () => {
  try {
    validateConfig({
      data_dir: "~/x",
      folders: [{
        id: "f",
        path: "/sync/f",
        versioning: { params: {} } as never, // missing type
        devices: [],
      }],
      devices: [],
    })
    throw new Error("should have thrown")
  } catch (err) {
    assertEquals(
      (err as { errors: string[] }).errors.some((e) => e.includes("versioning.type")),
      true,
    )
  }
})

Deno.test("validateConfig: accepts full folder + device options", () => {
  validateConfig({
    data_dir: "~/x",
    mounts: [{ host: "~/x", container: "/x" }],
    folders: [{
      id: "f",
      path: "/x/f",
      type: "sendreceive",
      paused: true,
      versioning: { type: "trashcan", params: { cleanoutDays: "180" } },
      devices: ["a"],
    }],
    devices: [{ id: "A-A", name: "a", addresses: ["tcp://1.1.1.1:22000"], untrusted: true }],
  })
})

void validateConfig as never // suppress unused warning when test file imports for type only

void (function devTypeCheck(): Device {
  // Ensure Device exported type stays valid against current usage
  return { id: "x", name: "y" }
})()

// ── API response validators (runtime shape checks) ────────────────────

Deno.test("isSystemStatus: accepts valid shape, rejects garbage", () => {
  assertEquals(isSystemStatus({ myID: "AAA-BBB-CCC" }), true)
  assertEquals(isSystemStatus({}), false)
  assertEquals(isSystemStatus({ myID: 42 }), false)
  assertEquals(isSystemStatus({ myID: "no_dashes_here" }), false)
  assertEquals(isSystemStatus(null), false)
  assertEquals(isSystemStatus("string"), false)
})

Deno.test("isFolderArray: accepts valid, rejects bad entries", () => {
  assertEquals(isFolderArray([]), true)
  assertEquals(
    isFolderArray([
      { id: "f1", path: "/x/f1", devices: [{ deviceID: "X" }] },
    ]),
    true,
  )
  assertEquals(isFolderArray([{ id: "f", path: "/x" }]), false) // missing devices
  assertEquals(isFolderArray([{ id: "f", devices: [] }]), false) // missing path
  assertEquals(isFolderArray([{ id: 42, path: "/x", devices: [] }]), false)
})

Deno.test("isDeviceArray: accepts valid, rejects bad entries", () => {
  assertEquals(isDeviceArray([]), true)
  assertEquals(
    isDeviceArray([
      { deviceID: "X-X-X", name: "n" },
    ]),
    true,
  )
  assertEquals(isDeviceArray([{ deviceID: "X" }]), false) // missing name
  assertEquals(isDeviceArray([{ name: "n" }]), false) // missing deviceID
  assertEquals(isDeviceArray([{ deviceID: 42, name: "n" }]), false)
})

/** Install a fake `ssh` on PATH that prints its own argv, one per line, as its own stdout. */
async function withFakeSsh<T>(fn: () => Promise<T>): Promise<T> {
  const binDir = await Deno.makeTempDir({ prefix: "rostok-fake-ssh-syncthing-after-" })
  try {
    const script = `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done\n`
    await Deno.writeTextFile(`${binDir}/ssh`, script, { mode: 0o755 })
    const previousPath = Deno.env.get("PATH") ?? ""
    Deno.env.set("PATH", `${binDir}:${previousPath}`)
    try {
      return await fn()
    } finally {
      Deno.env.set("PATH", previousPath)
    }
  } finally {
    await Deno.remove(binDir, { recursive: true })
  }
}

/** Set `keys` for the duration of `fn`, restoring whatever was there afterward. */
async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(vars).map((k) => [k, Deno.env.get(k)]))
  for (const [k, v] of Object.entries(vars)) Deno.env.set(k, v)
  try {
    return await fn()
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}

Deno.test("runRemote: SSH_ADDRESS=root@192.0.2.1:2222 (parsed to SSH_HOST/SSH_PORT/SSH_USER) reaches ssh as -p 2222 (#229)", async () => {
  await withFakeSsh(async () => {
    await withEnv({ SSH_HOST: "192.0.2.1", SSH_PORT: "2222", SSH_USER: "root" }, async () => {
      const result = await runRemote(["docker", "exec", "hl-syncthing", "id"])
      const argv = result.stdout.split("\n").filter((l) => l.length > 0)
      assertEquals(argv, [
        "-p",
        "2222",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "BatchMode=yes",
        "--",
        "root@192.0.2.1",
        "docker",
        "exec",
        "hl-syncthing",
        "id",
      ])
    })
  })
})

Deno.test("runRemote: no SSH_PORT — omits -p entirely (an ssh_config alias's own Port wins)", async () => {
  await withFakeSsh(async () => {
    await withEnv({ SSH_HOST: "homelab", SSH_USER: "root" }, async () => {
      Deno.env.delete("SSH_PORT")
      const result = await runRemote(["id"])
      const argv = result.stdout.split("\n").filter((l) => l.length > 0)
      assertEquals(argv, [
        "-o",
        "ConnectTimeout=10",
        "-o",
        "BatchMode=yes",
        "--",
        "root@homelab",
        "id",
      ])
    })
  })
})

Deno.test("sshOptionArgs: rejects a non-numeric SSH_PORT", async () => {
  await withEnv({ SSH_HOST: "homelab", SSH_PORT: "abc" }, async () => {
    assertThrows(() => sshOptionArgs(), Error, "invalid SSH_PORT")
  })
})

Deno.test("buildRunRemoteScriptArgs: -T is ssh's own option, placed before '--', not after the target", async () => {
  await withEnv({ SSH_HOST: "192.0.2.1", SSH_PORT: "2222", SSH_USER: "root" }, async () => {
    const args = buildRunRemoteScriptArgs(["arg1"])
    const dashDashIdx = args.indexOf("--")
    const tIdx = args.indexOf("-T")
    assertEquals(tIdx, 0)
    assertEquals(tIdx < dashDashIdx, true, `-T (${tIdx}) must come before -- (${dashDashIdx})`)
    assertEquals(args, [
      "-T",
      "-p",
      "2222",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "BatchMode=yes",
      "--",
      "root@192.0.2.1",
      "bash",
      "-s",
      "arg1",
    ])
  })
})

/**
 * Install a fake `ssh` on PATH that prints its own argv (one per line)
 * then drains and discards stdin before exiting — dockerExecStdin pipes
 * a payload in, and a fake that doesn't read it risks the writer seeing
 * EPIPE before the argv is even captured.
 */
async function withFakeSshDrainingStdin<T>(fn: () => Promise<T>): Promise<T> {
  const binDir = await Deno.makeTempDir({ prefix: "rostok-fake-ssh-syncthing-stdin-" })
  try {
    const script = `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done\ncat > /dev/null\n`
    await Deno.writeTextFile(`${binDir}/ssh`, script, { mode: 0o755 })
    const previousPath = Deno.env.get("PATH") ?? ""
    Deno.env.set("PATH", `${binDir}:${previousPath}`)
    try {
      return await fn()
    } finally {
      Deno.env.set("PATH", previousPath)
    }
  } finally {
    await Deno.remove(binDir, { recursive: true })
  }
}

Deno.test("dockerExecStdin: -- reaches ssh before the target (review round — this call site was untested)", async () => {
  await withFakeSshDrainingStdin(async () => {
    await withEnv({ SSH_HOST: "192.0.2.1", SSH_PORT: "2222", SSH_USER: "root" }, async () => {
      const result = await dockerExecStdin(
        ["curl", "-s", "http://localhost:8384/"],
        new Uint8Array(),
      )
      const argv = result.stdout.split("\n").filter((l) => l.length > 0)
      assertEquals(argv, [
        "-p",
        "2222",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "BatchMode=yes",
        "--",
        "root@192.0.2.1",
        "docker",
        "exec",
        "-i",
        "hl-syncthing",
        "curl",
        "-s",
        "http://localhost:8384/",
      ])
    })
  })
})

Deno.test("runRemote: without SSH_HOST it runs on this machine only when SSH_LOCAL=true", async () => {
  const dir = await Deno.makeTempDir({ prefix: "rostok-syncthing-local-" })
  const saved = ["SSH_HOST", "SSH_LOCAL"].map((k) => [k, Deno.env.get(k)] as const)
  const exists = (path: string) => Deno.lstat(path).then(() => true, () => false)
  try {
    Deno.env.delete("SSH_HOST")
    Deno.env.delete("SSH_LOCAL")
    // A hook run by hand, outside a deploy: nothing says the server is this machine.
    await assertRejects(
      () => runRemote(["touch", `${dir}/refused`]),
      Error,
      "SSH_LOCAL is not true",
    )
    assertEquals(await exists(`${dir}/refused`), false)
    Deno.env.set("SSH_LOCAL", "true")
    assertEquals((await runRemote(["touch", `${dir}/local`])).code, 0)
    assertEquals(await exists(`${dir}/local`), true)
  } finally {
    for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
    await Deno.remove(dir, { recursive: true })
  }
})

// ── #317: a rebuilt server's new identity, and device order ──────────

const NEW_HOME_ID = "HOME-REBUILT-DEVICE-IDENTIFIER-PLACEHOLDER-DUMMY"

Deno.test("withLiveSelf: the self entry takes the live ID in place of a stale one, with a warning", () => {
  const config = validateConfig({
    data_dir: "~/x",
    self: "alice-home",
    devices: [{ id: HOME_ID, name: "alice-home" }, { id: OFFSITE_ID, name: "alice-offsite" }],
  })
  const { devices, warnings } = withLiveSelf(config, NEW_HOME_ID)
  assertEquals(devices.map((d) => d.id), [NEW_HOME_ID, OFFSITE_ID])
  assertEquals(warnings.length, 1)
  assertEquals(warnings[0].includes(HOME_ID) && warnings[0].includes(NEW_HOME_ID), true)
})

Deno.test("withLiveSelf: a self entry that already has the live ID changes nothing and warns nothing", () => {
  const config = validateConfig({
    data_dir: "~/x",
    self: "alice-home",
    devices: [{ id: HOME_ID, name: "alice-home" }, { id: OFFSITE_ID, name: "alice-offsite" }],
  })
  assertEquals(withLiveSelf(config, HOME_ID), { devices: config.devices!, warnings: [] })
})

Deno.test("withLiveSelf: without self, warns when no listed device is this server", () => {
  const config = validateConfig({
    data_dir: "~/x",
    devices: [{ id: HOME_ID, name: "alice-home" }],
  })
  const { devices, warnings } = withLiveSelf(config, NEW_HOME_ID)
  assertEquals(devices, config.devices)
  assertEquals(warnings.length, 1)
  assertEquals(withLiveSelf(config, HOME_ID).warnings, [])
})

Deno.test("validateConfig: rejects a self that names no declared device", () => {
  assertThrows(
    () =>
      validateConfig({ data_dir: "~/x", self: "nobody", devices: [{ id: HOME_ID, name: "a" }] }),
    Error,
    "`self` must be the name of a device",
  )
})

Deno.test("folderEqual: a folder whose file lists its devices in another order needs no update", () => {
  const yaml: FolderRef = {
    id: "archive",
    path: "/OLD/path",
    type: "sendreceive",
    devices: ["alice-offsite", "alice-home"],
  }
  const desired = desiredFolder(yaml, currentFolder, nameMap)
  assertEquals(desired.devices.map((d) => d.deviceID), [OFFSITE_ID, HOME_ID])
  assertEquals(folderEqual(currentFolder, desired), true)
})

Deno.test("folderEqual: a different device set or another changed field is still a difference", () => {
  const otherSet = { ...currentFolder, devices: [currentFolder.devices[0]] }
  assertEquals(folderEqual(currentFolder, otherSet), false)
  const otherPath = { ...currentFolder, devices: [...currentFolder.devices].reverse(), path: "/x" }
  assertEquals(folderEqual(currentFolder, otherPath), false)
})

/** Fake I/O for `main()` that records every call in order (#569). */
function recordingDeps(config: string | undefined): { deps: MainDeps; calls: unknown[][] } {
  const calls: unknown[][] = []
  const deps: MainDeps = {
    apiKey: "test-key",
    waitForApi: () => {
      calls.push(["wait"])
      return Promise.resolve()
    },
    apiSend: (method, path, body) => {
      calls.push([method, path, body])
      return Promise.resolve()
    },
    apiGet: <T>(path: string) => {
      calls.push(["GET", path])
      const reply = path === "/rest/system/status" ? { myID: HOME_ID } : []
      return Promise.resolve(reply as T)
    },
    readConfig: () => {
      calls.push(["read configs/syncthing.yml"])
      if (config === undefined) return Promise.reject(new Deno.errors.NotFound("no file"))
      return Promise.resolve(config)
    },
  }
  return { deps, calls }
}

const PRIVACY_PATCH = ["PATCH", "/rest/config/options", PRIVACY_OPTIONS]

Deno.test("main: without configs/syncthing.yml it still turns crash and usage reports off", async () => {
  const { deps, calls } = recordingDeps(undefined)
  await main(deps)
  assertEquals(calls, [["wait"], PRIVACY_PATCH, ["read configs/syncthing.yml"]])
})

Deno.test("main: with configs/syncthing.yml it turns reports off before reading the file", async () => {
  const { deps, calls } = recordingDeps("data_dir: /srv/sync\n")
  await main(deps)
  assertEquals(calls.slice(0, 3), [["wait"], PRIVACY_PATCH, ["read configs/syncthing.yml"]])
  assertEquals(calls.filter((c) => c[0] === "PATCH"), [PRIVACY_PATCH])
})
