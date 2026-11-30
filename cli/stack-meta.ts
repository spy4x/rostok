// StackMeta type + arktype schema.
//
// Per docs/v1-cli.md §4, each stack ships a `+meta.ts` that exports
// `default { ... } satisfies StackMeta`. This module defines the contract:
// the runtime shape (arktype schema) and the compile-time type that
// `satisfies` checks against.
//
// Validation library: arktype 2.x (https://arktype.io). Chosen over zod
// for "faster + leaner" claim; composes with cliffy via Type<T> wrapping
// (see cli/arktype-type.ts).

import { ArkErrors, type } from "arktype"
import { ALLOWED_REFERENCES, unsupportedReferences } from "./defaults.ts"

/**
 * One environment variable a stack declares in its `+meta.ts`. The wizard
 * and `rostok stack add` resolve it to a value, prompt for it, or skip it.
 */
export interface VariableSpec {
  /** Env-var style identifier. Required. */
  key: string
  /** Interactive prompt text. Optional — when omitted and required=true, default is the key. */
  question?: string
  /**
   * Default value. Two forms:
   * - string: stored verbatim, with its allowed `${...}` references (`ALLOWED_REFERENCES`)
   *   substituted at resolution.
   * - () => string | undefined: called lazily; undefined falls through to prompt/skip.
   */
  default?: string | (() => string | undefined)
  /** When true (default), missing value requires prompt. When false, variable is omitted. */
  required?: boolean
  /** When true, value is never echoed/logged. Routed through age64 by the writer. */
  secret?: boolean
}

/**
 * The contract of a stack's `+meta.ts`: its name, description and the
 * variables it needs. Authors write `export default { ... } satisfies StackMeta`.
 *
 * @example
 * ```ts
 * import { generatePassword, type StackMeta } from "jsr:@rostok/cli/lib"
 *
 * export default {
 *   name: "whoami",
 *   description: "Echo server that prints the request it received",
 *   requires: ["traefik"],
 *   variables: [
 *     { key: "WHOAMI_HOST", default: "whoami.${DOMAIN}" },
 *     { key: "WHOAMI_TOKEN", default: () => generatePassword(32), secret: true },
 *   ],
 * } satisfies StackMeta
 * ```
 */
export interface StackMeta {
  /** Stack identifier — matches directory name under `stacks/`. */
  name: string
  /** One-line description shown in catalog listings. */
  description: string
  /** Catalog grouping: proxy, monitoring, media, productivity, infra. */
  category?: string
  /** Ordered list of environment variables this stack declares. */
  variables: VariableSpec[]
  /**
   * Other catalog stack names this one needs on the same server before it
   * can work — v1's only case is `["traefik"]` for every web stack (one
   * with a `Host()` Traefik router label in its `compose.yml`). #212:
   * `stack add`/the wizard offer to add a missing requirement first
   * (non-interactive mode adds it automatically), resolved recursively —
   * `stackAdd` calls itself for each unmet requirement, which resolves
   * its own requirements the same way, so a chain longer than one hop
   * (`a` requires `b` requires `c`) still works; a cycle anywhere in the
   * chain is caught and reported instead of recursing forever. v2 can
   * still grow this into a richer dependency graph (version constraints,
   * optional deps, ...).
   */
  requires?: string[]
  /**
   * Volume paths, relative to VOLUMES_PATH, that this stack mounts as a
   * FILE rather than a folder, e.g. `traefik/letsencrypt/acme.json`
   * (#258). Deploy never creates one and never targets it with mkdir or
   * chown; before stale cleanup, file sync or any container change, it
   * checks that each one is already a regular file and stops otherwise,
   * because Docker would create a folder in place of a missing file. Each
   * entry must match the path after `${VOLUMES_PATH}/` in `compose.yml`.
   */
  fileMounts?: string[]
  /**
   * Volume folders, relative to VOLUMES_PATH, whose owner deploy must not
   * change (#312): a database or service that runs as its own user, such
   * as postgres (uid 70 or 999) or redis. A `chown -R` to PUID:PGID makes
   * every new connection to a running database fail while the container
   * still shows "Up". Deploy still creates a missing folder (with the
   * deploy user's own rights, never chowned: the image sets the owner on
   * first start) and still refuses a symlink out of VOLUMES_PATH. Each
   * entry must match the path after `${VOLUMES_PATH}/` in `compose.yml`.
   */
  keepOwner?: string[]
  /**
   * The `uid:gid` owner of a volume folder whose container runs as a fixed
   * user that cannot set the owner itself (#509), such as Healthchecks
   * (`user: "999:999"`): `{ "healthchecks": "999:999" }`. Deploy chowns
   * the folder (not recursively) only when it creates it; an existing
   * folder keeps its owner, exactly as under `keepOwner`, which a folder
   * listed here needs no entry in. Keys are paths relative to
   * VOLUMES_PATH, like `keepOwner`; values are numeric `uid:gid`.
   */
  owner?: Record<string, string>
}

// Runtime schemas — defense-in-depth beyond TypeScript's `satisfies` check.
// Authors who hand-author a malformed `+meta.ts` get a clean error from
// `validateStackMeta()` rather than a cryptic TypeScript diagnostic.

/** Runtime schema behind {@linkcode VariableSpecSchema}; shares its name with the interface. */
const VariableSpec: type.Any = type({
  key: "string > 0",
  "question?": "string",
  // `default` accepts string or function. arktype's DSL can't type
  // functions, so we declare it `unknown` and narrow below.
  "default?": "unknown",
  "required?": "boolean",
  "secret?": "boolean",
}).narrow((value, ctx) => {
  // Narrow the `default` field: must be string, function, or undefined.
  const def = value.default
  if (def !== undefined && typeof def !== "string" && typeof def !== "function") {
    return ctx.mustBe("a string or function")
  }
  return true
})

/**
 * arktype schema for one {@linkcode VariableSpec}. Call it on a value to get
 * the value back or an `ArkErrors` instance describing what is wrong.
 */
export const VariableSpecSchema: type.Any = VariableSpec

/**
 * arktype schema for a whole {@linkcode StackMeta}. Prefer
 * {@linkcode validateStackMeta}, which also checks `${...}` references.
 */
export const StackMetaSchema: type.Any = type({
  name: "string > 0",
  description: "string > 0",
  "category?": "string",
  variables: VariableSpec.array(),
  "requires?": "string[]",
  "fileMounts?": "string[]",
  "keepOwner?": "string[]",
  "owner?": "Record<string, string>",
})

/**
 * Validate an unknown value as a StackMeta. Throws with a human-readable
 * message on failure. Phase 5's loader will call this after importing
 * `+meta.ts` from each catalog entry.
 */
export function validateStackMeta(input: unknown): StackMeta {
  const result = StackMetaSchema(input)
  if (result instanceof ArkErrors) {
    throw new Error(`Invalid +meta.ts: ${summarizeArkErrors(result)}`)
  }
  // Secondary pass: reject unsupported `${...}` references in string defaults.
  // The allow-list lives in defaults.ts (`EXACT_REFS` and the `PATH_` prefix).
  for (const v of result.variables) {
    if (typeof v.default === "string") {
      const bad = unsupportedReferences(v.default)
      if (bad.length > 0) {
        throw new Error(
          `Invalid +meta.ts: variable "${v.key}" uses unsupported reference(s): ${
            bad.join(", ")
          }. Allowed: ${ALLOWED_REFERENCES}.`,
        )
      }
    }
  }
  for (const mount of result.fileMounts ?? []) {
    if (!isVolumeRelative(mount)) {
      throw new Error(
        `Invalid +meta.ts: fileMounts entry "${mount}" must be a path relative to VOLUMES_PATH, ` +
          `with no ".." component (e.g. "traefik/letsencrypt/acme.json").`,
      )
    }
  }
  for (const dir of result.keepOwner ?? []) {
    if (!isVolumeRelative(dir)) {
      throw new Error(
        `Invalid +meta.ts: keepOwner entry "${dir}" must be a path relative to VOLUMES_PATH, ` +
          `with no ".." component (e.g. "immich/postgres").`,
      )
    }
  }
  for (const [dir, id] of Object.entries(result.owner ?? {}) as [string, string][]) {
    if (!isVolumeRelative(dir)) {
      throw new Error(
        `Invalid +meta.ts: owner entry "${dir}" must be a path relative to VOLUMES_PATH, ` +
          `with no ".." component (e.g. "healthchecks").`,
      )
    }
    if (!/^[0-9]+:[0-9]+$/.test(id)) {
      throw new Error(
        `Invalid +meta.ts: owner of "${dir}" is "${id}"; it must be a numeric uid:gid ` +
          `(e.g. "999:999").`,
      )
    }
  }
  return result as StackMeta
}

/** True when `dir` is relative to VOLUMES_PATH: not absolute, no `..`, not empty or only `.`. */
function isVolumeRelative(dir: string): boolean {
  const parts = dir.split("/")
  return !dir.startsWith("/") && !parts.includes("..") && parts.some((p) => p && p !== ".")
}

/**
 * arktype's `ArkErrors.summary` returns one line per failing field, joined
 * with `\n`. CLI output wants a single line. Normalize for thrown messages.
 */
function summarizeArkErrors(errors: ArkErrors): string {
  return errors.summary.replace(/\n+/g, "; ")
}

/**
 * Normalize a VariableSpec by filling in defaults for optional fields.
 * Caller is responsible for applying this to every spec before evaluating
 * the prompt rule.
 */
export function normalizeVariableSpec(
  spec: VariableSpec,
): Required<Pick<VariableSpec, "required" | "secret">> & VariableSpec {
  return {
    ...spec,
    required: spec.required ?? true,
    secret: spec.secret ?? false,
  }
}
