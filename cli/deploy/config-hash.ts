// Makes `docker compose up -d` recreate a service whose inline config
// changed (#601). Compose leaves a container as it is when only the
// `content:` of a top-level `configs:` entry it mounts changed, so the old
// file stayed inside it. Deploy writes an extra compose file that gives every
// service mounting an inline config a label holding a hash of that config:
// a changed config changes the label, compose sees a changed service and
// recreates exactly that one; an unchanged config leaves everything alone.

import { parse } from "yaml"

/** Name of the generated compose file, next to the stack's `compose.yml`. */
export const CONFIG_HASH_FILE = "rostok.config-hash.yml"

/** The label each service that mounts an inline config gets. */
export const CONFIG_HASH_LABEL = "rostok.config-hash"

interface ComposeDoc {
  services?: Record<string, { configs?: unknown[] } | null>
  configs?: Record<string, { content?: unknown } | null>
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
 */
export async function configHashCompose(
  composeTexts: string[],
  env: Record<string, string>,
): Promise<string | undefined> {
  const contents = new Map<string, string>()
  const mounts = new Map<string, Set<string>>()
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
    }
  }

  const services: Record<string, { labels: Record<string, string> }> = {}
  for (const [service, sources] of [...mounts].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = [...sources].sort().filter((s) => contents.has(s)).map((name) => {
      const content = contents.get(name)!
      const names = [...new Set(content.match(/(?<=\$\{?)[A-Za-z_][A-Za-z0-9_]*/g))].sort()
      return [name, content, ...names.map((key) => `${key}=${env[key] ?? ""}`)].join("\0")
    })
    if (parts.length === 0) continue
    services[service] = { labels: { [CONFIG_HASH_LABEL]: await sha256Hex(parts.join("\0\0")) } }
  }
  if (Object.keys(services).length === 0) return undefined
  // JSON is YAML, and needs no quoting rules of its own for odd service names.
  return `${JSON.stringify({ services }, null, 2)}\n`
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}
