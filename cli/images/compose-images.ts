// Finds the images of a stack whose tag is a variable.
//
// The catalog's pattern is `image: twinproduction/gatus:${GATUS_IMAGE_TAG:-latest}`:
// the tag is one variable with a default. Only that exact shape is read.
// An image with a hardcoded tag, no tag, or text after the variable
// (`…:${IMMICH_VERSION:-release}-cuda`) is left alone.
//
// A service built from a Dockerfile counts too when it passes the tag as
// a build argument, `args: { TAG: ${PLAYWRIGHT_IMAGE_TAG:-v1.60.0-noble} }`,
// and the Dockerfile's `FROM` is `mcr.microsoft.com/playwright:${TAG}`
// (spy4x/rostok#471). The image is read from that `FROM` line.

import { join } from "@std/path"
import { join as joinPosix, normalize as normalizePosix } from "@std/path/posix"
import { parse } from "yaml"
import { UserError } from "../errors.ts"
import { resolveStackFiles } from "../deploy/stack-files.ts"

/** One compose image whose tag comes from a variable. */
export interface ComposeImage {
  /** Image name without the tag, e.g. `ghcr.io/twin/gatus`. */
  image: string
  /** The variable that holds the tag, e.g. `GATUS_IMAGE_TAG`. */
  variable: string
  /** The tag compose uses when the variable is unset, e.g. `latest`. */
  defaultTag: string
}

const VARIABLE_TAG = /^([^\s$]+):\$\{([A-Za-z_][A-Za-z0-9_]*):?-([^}]+)\}$/
const VARIABLE_VALUE = /^\$\{([A-Za-z_][A-Za-z0-9_]*):?-([^}]+)\}$/
// `FROM [--platform=…] image:${ARG} [AS name]`, the tag being one build argument and nothing else.
const FROM_ARG_TAG =
  /^\s*FROM\s+(?:--\S+\s+)*([^\s$]+):\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:\s+AS\s+\S+)?\s*$/i

interface Service {
  image?: unknown
  build?: unknown
}

/** A built service's Dockerfile and the build arguments whose value is `${VAR:-default}`. */
interface TaggedBuild {
  /** The Dockerfile's path relative to the stack directory, e.g. `Dockerfile.server`. */
  dockerfile: string
  /** Build argument name → the compose variable and its default. */
  args: Map<string, { variable: string; defaultTag: string }>
}

function services(composeText: string): Service[] {
  const doc = parse(composeText)
  const services = doc && typeof doc === "object" ? doc.services : undefined
  if (!services || typeof services !== "object") return []
  return Object.values(services as Record<string, unknown>).map((s) =>
    s && typeof s === "object" ? s as Service : {}
  )
}

/**
 * The service's Dockerfile and its variable build arguments, or undefined
 * when it is not built, its Dockerfile lies outside the stack directory
 * (a remote or absolute context, `..`), or it passes no such argument.
 */
function taggedBuild(service: Service): TaggedBuild | undefined {
  const build = service.build
  if (!build || typeof build !== "object") return undefined
  const { context = ".", dockerfile = "Dockerfile", args } = build as Record<string, unknown>
  if (typeof context !== "string" || typeof dockerfile !== "string") return undefined
  if (context.includes("://") || context.startsWith("/") || dockerfile.startsWith("/")) {
    return undefined
  }
  const path = normalizePosix(joinPosix(context, dockerfile))
  if (path === ".." || path.startsWith("../")) return undefined
  // `args` is a map, or a list of `NAME=value`.
  const pairs: [string, unknown][] = Array.isArray(args)
    ? args.flatMap((a) => {
      if (typeof a !== "string" || !a.includes("=")) return []
      const at = a.indexOf("=")
      return [[a.slice(0, at), a.slice(at + 1)] as [string, unknown]]
    })
    : args && typeof args === "object"
    ? Object.entries(args)
    : []
  const tagged = new Map<string, { variable: string; defaultTag: string }>()
  for (const [name, value] of pairs) {
    const match = typeof value === "string" ? VARIABLE_VALUE.exec(value.trim()) : null
    if (match) tagged.set(name, { variable: match[1], defaultTag: match[2] })
  }
  return tagged.size ? { dockerfile: path, args: tagged } : undefined
}

/**
 * The Dockerfiles `parseComposeImages` needs to read the built services
 * of this compose file: those of services that pass a `${VAR:-default}`
 * build argument. Paths are relative to the stack directory.
 */
export function composeDockerfiles(composeText: string): string[] {
  const paths = services(composeText).map(taggedBuild).flatMap((b) => b ? [b.dockerfile] : [])
  return [...new Set(paths)]
}

/**
 * Read the variable-tagged images out of a compose file's text. Two
 * services that share one variable give one entry (the first), since
 * one variable can hold one pin. A built service counts when its
 * Dockerfile, looked up in `dockerfiles` by the path
 * `composeDockerfiles` gives, has a `FROM image:${ARG}` line and the
 * service passes `ARG` as `${VAR:-default}`; a Dockerfile missing from
 * `dockerfiles` leaves its service out.
 */
export function parseComposeImages(
  composeText: string,
  dockerfiles: ReadonlyMap<string, string> = new Map(),
): ComposeImage[] {
  const images: ComposeImage[] = []
  const add = (image: ComposeImage) => {
    if (!images.some((i) => i.variable === image.variable)) images.push(image)
  }
  for (const service of services(composeText)) {
    if (typeof service.image === "string") {
      const match = VARIABLE_TAG.exec(service.image.trim())
      if (match) add({ image: match[1], variable: match[2], defaultTag: match[3] })
      continue
    }
    const build = taggedBuild(service)
    const text = build && dockerfiles.get(build.dockerfile)
    if (!build || text === undefined) continue
    for (const line of text.split("\n")) {
      const match = FROM_ARG_TAG.exec(line)
      const arg = match && build.args.get(match[2] ?? match[3])
      if (match && arg) add({ image: match[1], ...arg })
    }
  }
  return images
}

/** The stack has a compose file, but it could not be downloaded. The message names the stack. */
export class ComposeReadError extends UserError {
  constructor(message: string) {
    super(message)
    this.name = "ComposeReadError"
  }
}

/** Where `stackImages` reads from. Everything is optional; tests inject all four. */
export interface ComposeSource {
  /**
   * `--catalog`: read `<catalogDir>/<stack>/compose.yml` and the Dockerfiles of its built services,
   * nothing else.
   */
  catalogDir?: string
  /** Used when the CLI is installed from a package host and the file is an https URL. */
  fetch?: typeof fetch
  /** Timeout of that download. */
  timeoutMs?: number
  /** Defaults to the resolver `rostok deploy` uses. */
  resolveFiles?: typeof resolveStackFiles
}

/**
 * The variable-tagged images of `stackName`, or [] when the stack has no
 * compose file. With `catalogDir` (`--catalog`) the compose file is the
 * one next to that catalog's `+meta.ts`; otherwise it is the file
 * `rostok deploy` would use (the project's own `stacks/<name>/`, then
 * the one shipped with the CLI). The Dockerfiles of built services come
 * from the same place. A CLI installed from a package host downloads the
 * shipped files; when that fails (no connection, no answer in time, any
 * status but 200) this throws a ComposeReadError.
 */
export async function stackImages(
  cwd: string,
  stackName: string,
  source: ComposeSource = {},
): Promise<ComposeImage[]> {
  const read = source.catalogDir
    ? (rel: string) => readLocal(join(source.catalogDir!, stackName, rel))
    : await resolvedReader(cwd, stackName, source)
  const text = await read("compose.yml")
  if (text === undefined) return []
  const dockerfiles = new Map<string, string>()
  for (const path of composeDockerfiles(text)) {
    const dockerfile = await read(path)
    if (dockerfile !== undefined) dockerfiles.set(path, dockerfile)
  }
  return parseComposeImages(text, dockerfiles)
}

async function readLocal(path: string | URL): Promise<string | undefined> {
  try {
    return await Deno.readTextFile(path)
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined
    throw error
  }
}

/** Reads a stack file by its path relative to the stack directory; undefined when there is none. */
type StackFileReader = (rel: string) => Promise<string | undefined>

async function resolvedReader(
  cwd: string,
  stackName: string,
  source: ComposeSource,
): Promise<StackFileReader> {
  let files: Map<string, string>
  try {
    files = (await (source.resolveFiles ?? resolveStackFiles)(cwd, stackName)).files
  } catch (error) {
    // Neither in the project nor shipped: a stack without files.
    if (error instanceof UserError) return () => Promise.resolve(undefined)
    throw error
  }
  return async (rel) => {
    const url = files.get(rel)
    if (!url) return undefined
    if (url.startsWith("file:")) return await readLocal(new URL(url))
    return await download(url, rel === "compose.yml" ? "the compose file" : rel, stackName, source)
  }
}

/** Download a shipped stack file; a JSR install serves them over https. */
async function download(
  url: string,
  label: string,
  stackName: string,
  source: ComposeSource,
): Promise<string> {
  const timeoutMs = source.timeoutMs ?? 10_000
  const host = new URL(url).host
  const fail = (reason: string) =>
    new ComposeReadError(`could not read ${label} of stack '${stackName}' (${reason})`)
  let response: Response
  try {
    response = await (source.fetch ?? fetch)(url, { signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const name = error instanceof Error ? error.name : ""
    throw fail(
      name === "TimeoutError" || name === "AbortError"
        ? `no answer within ${timeoutMs / 1000}s from ${host}`
        : `${host} unreachable`,
    )
  }
  if (response.status !== 200) {
    await response.body?.cancel()
    throw fail(`${host} answered HTTP ${response.status}`)
  }
  try {
    return await response.text()
  } catch {
    throw fail(`the download from ${host} broke off`)
  }
}
