// Makes `docker compose up -d` recreate a service whose inline config
// changed (#601). Compose leaves a container as it is when only the
// `content:` of a top-level `configs:` entry it mounts changed, so the old
// file stayed inside it. Deploy writes an extra compose file that gives every
// service mounting an inline config a label holding a hash of that config:
// a changed config changes the label, compose sees a changed service and
// recreates exactly that one; an unchanged config leaves everything alone.
//
// The same holds for a single file a service bind-mounts from its stack
// directory, such as a `config.toml` a before-deploy hook renders (#600):
// the sync renames a new file over the old one, the container keeps the old
// inode and reads the old file until it is recreated. So the label covers
// those files too.

import { parse } from "yaml"

/** Name of the generated compose file, next to the stack's `compose.yml`. */
export const CONFIG_HASH_FILE = "rostok.config-hash.yml"

/** The label each service that mounts an inline config gets. */
export const CONFIG_HASH_LABEL = "rostok.config-hash"

interface ComposeDoc {
  services?: Record<string, { configs?: unknown[]; volumes?: unknown[] } | null>
  configs?: Record<string, { content?: unknown } | null>
}

/**
 * Reads a file by its path relative to the stack directory: its bytes, or
 * `undefined` when there is no such file or it is a directory.
 */
export type ReadStackFile = (relativePath: string) => Promise<Uint8Array | undefined>

/**
 * The stack-relative path of a bind mount's source when it is a plain
 * `./` path inside the stack directory, else `undefined`: a named volume,
 * an absolute path, a path with `..` or an interpolated `${...}`.
 */
function stackMountSource(entry: unknown): string | undefined {
  const source = typeof entry === "string"
    ? entry.split(":")[0]
    : (entry as { type?: unknown; source?: unknown } | null)?.type === "bind"
    ? (entry as { source?: unknown }).source
    : undefined
  if (typeof source !== "string" || !source.startsWith("./") || source.includes("$")) return
  const parts = source.slice(2).split("/").filter((p) => p && p !== ".")
  if (parts.length === 0 || parts.includes("..")) return
  return parts.join("/")
}

/**
 * The text of the compose file that labels each service mounting an inline
 * config with a hash of what it mounts, or `undefined` when no service
 * mounts one.
 *
 * `composeTexts` are the stack's compose files in `-f` order: a later
 * file's config of the same name wins, and a service mounts a config named
 * in any of them. A config's hash covers its content as written and the
 * value of every variable the content names, from `env`, so a changed
 * `.env` value interpolated into the content recreates the service too. The
 * label holds only the hash, never the content, which can carry secrets.
 *
 * With `readStackFile`, the hash also covers every single file a service
 * bind-mounts from the stack directory (`./config.toml:/config.toml`), read
 * through it, so a changed rendered file recreates the service (#600). A
 * folder mount is left out: its contents stay visible in the container.
 */
export async function configHashCompose(
  composeTexts: string[],
  env: Record<string, string>,
  readStackFile?: ReadStackFile,
): Promise<string | undefined> {
  const contents = new Map<string, string>()
  const mounts = new Map<string, Set<string>>()
  const fileMounts = new Map<string, Set<string>>()
  for (const text of composeTexts) {
    const doc = (parse(text) ?? {}) as ComposeDoc
    for (const [name, config] of Object.entries(doc.configs ?? {})) {
      if (typeof config?.content === "string") contents.set(name, config.content)
    }
    for (const [service, def] of Object.entries(doc.services ?? {})) {
      for (const entry of def?.configs ?? []) {
        const source = typeof entry === "string"
          ? entry
          : (entry as { source?: unknown } | null)?.source
        if (typeof source !== "string") continue
        if (!mounts.has(service)) mounts.set(service, new Set())
        mounts.get(service)!.add(source)
      }
      for (const entry of readStackFile ? def?.volumes ?? [] : []) {
        const path = stackMountSource(entry)
        if (!path) continue
        if (!fileMounts.has(service)) fileMounts.set(service, new Set())
        fileMounts.get(service)!.add(path)
      }
    }
  }

  const services: Record<string, { labels: Record<string, string> }> = {}
  const names = [...new Set([...mounts.keys(), ...fileMounts.keys()])].sort()
  for (const service of names) {
    const parts = [...mounts.get(service) ?? []].sort().filter((s) => contents.has(s)).map(
      (name) => {
        const content = contents.get(name)!
        const keys = [...new Set(content.match(/(?<=\$\{?)[A-Za-z_][A-Za-z0-9_]*/g))].sort()
        return [name, content, ...keys.map((key) => `${key}=${env[key] ?? ""}`)].join("\0")
      },
    )
    // Appended after the configs, so a service that mounts no file keeps the
    // hash it had before files were covered and is not recreated for it.
    for (const path of [...fileMounts.get(service) ?? []].sort()) {
      const bytes = await readStackFile!(path)
      if (bytes) parts.push(`file:${path}\0${await sha256Hex(bytes)}`)
    }
    if (parts.length === 0) continue
    services[service] = { labels: { [CONFIG_HASH_LABEL]: await sha256Hex(parts.join("\0\0")) } }
  }
  if (Object.keys(services).length === 0) return undefined
  // JSON is YAML, and needs no quoting rules of its own for odd service names.
  return `${JSON.stringify({ services }, null, 2)}\n`
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}
