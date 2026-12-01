// Lets a stack deploy to a server with fewer CPUs than its caps (#584).
// Docker refuses a `cpus` limit above the host's CPU count ("range of CPUs is
// from 0.01 to 1.00, as there are only 1 CPUs available"), so a catalog stack
// that caps a service at 2 CPUs failed on a 1-CPU server. Deploy asks the
// server's Docker for its CPU count and writes an extra compose file that
// lowers each cap above it to that count. A cap only keeps a service from
// starving its neighbours, and a host has no more CPUs to give than it has.

import { parse } from "yaml"

/** Name of the generated compose file, next to the stack's `compose.yml`. */
export const CPU_CAP_FILE = "rostok.cpu-cap.yml"

/**
 * The remote command that prints the CPU count Docker checks a `cpus` limit
 * against. A constant: nothing from the user's files goes into it.
 */
export const HOST_CPUS_SCRIPT = `docker info --format '{{.NCPU}}'`

/** The CPU count `HOST_CPUS_SCRIPT` printed, or `undefined` when it is not a positive integer. */
export function parseHostCpus(output: string): number | undefined {
  const text = output.trim()
  if (!/^[1-9][0-9]*$/.test(text)) return undefined
  return Number(text)
}

interface ServiceDef {
  cpus?: unknown
  deploy?: { resources?: { limits?: { cpus?: unknown } | null } | null } | null
}

/**
 * A `cpus` value as compose reads it, as a number, or `undefined` when it
 * is not one. A string that is only `${NAME}`, `${NAME:-default}` or
 * `${NAME-default}` is resolved from `env` the way compose interpolates it.
 */
function cpusValue(value: unknown, env: Record<string, string>): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined
  let text = String(value)
  const ref = text.match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)(.*))?\}$/)
  if (ref) {
    const [, name, op, fallback] = ref
    const set = Object.hasOwn(env, name)
    text = op === ":-"
      ? (set && env[name] !== "" ? env[name] : fallback)
      : op === "-"
      ? (set ? env[name] : fallback)
      : env[name] ?? ""
  }
  text = text.trim()
  return /^[0-9]+(\.[0-9]+)?$/.test(text) ? Number(text) : undefined
}

/**
 * The text of the compose file that lowers every `cpus` cap above
 * `hostCpus` to `hostCpus`, or `undefined` when no cap is above it.
 *
 * `composeTexts` are the stack's compose files in `-f` order, the server's
 * compose override included: a later file's cap of the same service wins.
 * Both the service-level `cpus` key and `deploy.resources.limits.cpus` are
 * covered; `env` resolves a cap set from a variable. The generated file goes
 * last in `-f` order, so it lowers a cap from the override too.
 */
export function cpuCapCompose(
  composeTexts: string[],
  env: Record<string, string>,
  hostCpus: number,
): string | undefined {
  const caps = new Map<string, { cpus?: unknown; limit?: unknown }>()
  for (const text of composeTexts) {
    let doc: { services?: Record<string, ServiceDef | null> }
    try {
      doc = parse(text) ?? {}
    } catch {
      // A file the yaml package rejects keeps its caps as written; the
      // config-hash step already warned about it (#643).
      return undefined
    }
    for (const [service, def] of Object.entries(doc.services ?? {})) {
      const cap = caps.get(service) ?? {}
      if (def?.cpus !== undefined) cap.cpus = def.cpus
      const limit = def?.deploy?.resources?.limits?.cpus
      if (limit !== undefined) cap.limit = limit
      caps.set(service, cap)
    }
  }

  const max = String(hostCpus)
  const services: Record<string, ServiceDef> = {}
  for (const service of [...caps.keys()].sort()) {
    const cap = caps.get(service)!
    const over = (value: unknown) => (cpusValue(value, env) ?? 0) > hostCpus
    const def: ServiceDef = {}
    if (over(cap.cpus)) def.cpus = max
    if (over(cap.limit)) def.deploy = { resources: { limits: { cpus: max } } }
    if (Object.keys(def).length > 0) services[service] = def
  }
  if (Object.keys(services).length === 0) return undefined
  // JSON is YAML, and needs no quoting rules of its own for odd service names.
  return `${JSON.stringify({ services }, null, 2)}\n`
}
