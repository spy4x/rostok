// Tests for cli/stack-meta.ts — validateStackMeta + normalizeVariableSpec.

import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { type } from "arktype"
import { normalizeVariableSpec, validateStackMeta } from "./stack-meta.ts"

const validStack = {
  name: "traefik",
  description: "Reverse proxy with auto-TLS",
  category: "proxy",
  variables: [
    { key: "IMAGE_TAG", default: "3.5", required: false },
    {
      key: "TRAEFIK_BASIC_AUTH_PASSWORD",
      question: "Password?",
      default: () => "x",
      required: true,
      secret: true,
    },
  ],
}

Deno.test("validateStackMeta: accepts a fully-populated stack", () => {
  const result = validateStackMeta(validStack)
  assertEquals(result.name, "traefik")
  assertEquals(result.variables.length, 2)
})

Deno.test("validateStackMeta: accepts function defaults for `default`", () => {
  const stack = {
    name: "t",
    description: "test",
    variables: [{ key: "PW", default: () => "generated" }],
  }
  const result = validateStackMeta(stack)
  assertEquals(typeof result.variables[0].default, "function")
})

Deno.test("validateStackMeta: rejects empty `key`", () => {
  const bad = { ...validStack, variables: [{ key: "" }] }
  assertThrows(() => validateStackMeta(bad), Error, "non-empty")
})

Deno.test("validateStackMeta: rejects missing `name`", () => {
  const bad = { description: "x", variables: [] }
  assertThrows(() => validateStackMeta(bad), Error)
})

Deno.test("validateStackMeta: rejects empty `description`", () => {
  const bad = { name: "x", description: "", variables: [] }
  assertThrows(() => validateStackMeta(bad), Error, "non-empty")
})

Deno.test("validateStackMeta: rejects non-string-or-function `default`", () => {
  const bad = {
    name: "t",
    description: "x",
    variables: [{ key: "X", default: 42 }],
  }
  assertThrows(() => validateStackMeta(bad), Error, "string or function")
})

Deno.test("validateStackMeta: rejects non-boolean `required`", () => {
  const bad = {
    name: "t",
    description: "x",
    variables: [{ key: "X", required: "yes" }],
  }
  assertThrows(() => validateStackMeta(bad), Error)
})

Deno.test("validateStackMeta: rejects unsupported ${...} references in string defaults", () => {
  // v1 allow-list: ${SERVER_NAME}, ${DOMAIN}, ${TIMEZONE}, ${PUID},
  // ${PGID}, ${VOLUMES_PATH}, ${PATH_*}. Anything else fails.
  const bad = {
    name: "t",
    description: "x",
    variables: [{ key: "X", default: "${FOOBAR}.example" }],
  }
  assertThrows(
    () => validateStackMeta(bad),
    Error,
    "unsupported reference",
  )
})

Deno.test("validateStackMeta: the unsupported-reference error names every allowed reference", () => {
  const bad = {
    name: "t",
    description: "x",
    variables: [{ key: "X", default: "${FOOBAR}" }],
  }
  const err = assertThrows(() => validateStackMeta(bad), Error)
  for (
    const ref of [
      "${SERVER_NAME}",
      "${DOMAIN}",
      "${TIMEZONE}",
      "${PUID}",
      "${PGID}",
      "${VOLUMES_PATH}",
      "${PATH_<NAME>}",
    ]
  ) {
    assertStringIncludes(err.message, ref)
  }
})

Deno.test("validateStackMeta: allows ${SERVER_NAME}, ${DOMAIN}, ${TIMEZONE}, ${PUID}, ${PGID}, ${VOLUMES_PATH}, ${PATH_*} in string defaults", () => {
  const ok = {
    name: "t",
    description: "x",
    variables: [
      { key: "A", default: "${SERVER_NAME}.example" },
      { key: "B", default: "files.${DOMAIN}" },
      { key: "C", default: "${TIMEZONE}" },
      { key: "D", default: "${PUID}:${PGID}" },
      { key: "E", default: "${VOLUMES_PATH}/data" },
      { key: "F", default: "${PATH_MEDIA}" },
    ],
  }
  const result = validateStackMeta(ok)
  assertEquals(result.variables.length, 6)
})

Deno.test("validateStackMeta: skips ref check for function defaults", () => {
  // Functions aren't string-replaceable — skip the ref check.
  const ok = {
    name: "t",
    description: "x",
    variables: [{ key: "PW", default: () => "x" }],
  }
  const result = validateStackMeta(ok)
  assertEquals(typeof result.variables[0].default, "function")
})

Deno.test("validateStackMeta: multi-error summary is flattened to one line", () => {
  // arktype joins per-field summaries with \n; CLI output wants one line.
  const bad = {
    name: "",
    description: "",
    variables: [],
  }
  try {
    validateStackMeta(bad)
    throw new Error("should have thrown")
  } catch (e) {
    const msg = (e as Error).message
    assertEquals(msg.includes("\n"), false, `multi-line error: ${msg}`)
    assertStringIncludes(msg, "; ")
  }
})

Deno.test("validateStackMeta: accepts empty `variables` array", () => {
  // A stateless stack (e.g. a pure proxy) may declare no env vars.
  const result = validateStackMeta({
    name: "t",
    description: "x",
    variables: [],
  })
  assertEquals(result.variables, [])
})

Deno.test("validateStackMeta: optional `category`", () => {
  const noCategory = validateStackMeta({
    name: "t",
    description: "x",
    variables: [],
  })
  assertEquals(noCategory.category, undefined)
})

Deno.test("validateStackMeta: accepts fileMounts relative to VOLUMES_PATH", () => {
  const meta = validateStackMeta({ ...validStack, fileMounts: ["traefik/letsencrypt/acme.json"] })
  assertEquals(meta.fileMounts, ["traefik/letsencrypt/acme.json"])
})

Deno.test("validateStackMeta: rejects an absolute or .. fileMounts entry", () => {
  for (const bad of ["/etc/passwd", "traefik/../../etc/passwd", ".", ""]) {
    assertThrows(
      () => validateStackMeta({ ...validStack, fileMounts: [bad] }),
      Error,
      `fileMounts entry "${bad}" must be a path relative to VOLUMES_PATH`,
    )
  }
})

Deno.test("normalizeVariableSpec: defaults required=true when missing", () => {
  const spec = normalizeVariableSpec({ key: "X" })
  assertEquals(spec.required, true)
})

Deno.test("normalizeVariableSpec: defaults secret=false when missing", () => {
  const spec = normalizeVariableSpec({ key: "X" })
  assertEquals(spec.secret, false)
})

Deno.test("normalizeVariableSpec: preserves explicit overrides", () => {
  const spec = normalizeVariableSpec({
    key: "X",
    required: false,
    secret: true,
  })
  assertEquals(spec.required, false)
  assertEquals(spec.secret, true)
})

Deno.test("normalizeVariableSpec: preserves default function and question", () => {
  const fn = () => "x"
  const spec = normalizeVariableSpec({
    key: "X",
    question: "Q?",
    default: fn,
  })
  assertEquals(spec.question, "Q?")
  assertEquals(spec.default, fn)
})

Deno.test("arktype smoke: narrow() with arktype 2.x API used in production", () => {
  // Sanity check that the API used by VariableSpecSchema still works —
  // catches accidental arktype major-version drift in deno.lock.
  const T = type({
    key: "string > 0",
    "default?": "unknown",
  }).narrow((v, ctx) => {
    if (
      v.default !== undefined && typeof v.default !== "string" &&
      typeof v.default !== "function"
    ) {
      return ctx.mustBe("a string or function")
    }
    return true
  })
  assertEquals(T({ key: "k", default: "x" }), { key: "k", default: "x" })
  assertEquals(T({ key: "k" }), { key: "k" })
  // arktype 2.x returns errors as values, not thrown — check the summary.
  const bad = T({ key: "k", default: 99 }) as { summary: string }
  assertEquals(typeof bad.summary, "string")
  assertStringIncludes(bad.summary, "string or function")
})

Deno.test("validateStackMeta: accepts keepOwner relative to VOLUMES_PATH", () => {
  const meta = validateStackMeta({ ...validStack, keepOwner: ["gitea/db"] })
  assertEquals(meta.keepOwner, ["gitea/db"])
})

Deno.test("validateStackMeta: accepts an owner map of relative folders to numeric uid:gid", () => {
  const meta = validateStackMeta({ ...validStack, owner: { "healthchecks": "999:999" } })
  assertEquals(meta.owner, { "healthchecks": "999:999" })
})

Deno.test("validateStackMeta: rejects an absolute or .. owner folder", () => {
  for (const bad of ["/healthchecks", "../hc", "a/../../hc", "", "."]) {
    assertThrows(
      () => validateStackMeta({ ...validStack, owner: { [bad]: "999:999" } }),
      Error,
      `owner entry "${bad}" must be a path relative to VOLUMES_PATH`,
    )
  }
})

Deno.test("validateStackMeta: rejects an owner that is not a numeric uid:gid", () => {
  for (const bad of ["999", "hc:hc", "999:999 ", "999:999;id", ":999", ""]) {
    assertThrows(
      () => validateStackMeta({ ...validStack, owner: { "healthchecks": bad } }),
      Error,
      `it must be a numeric uid:gid`,
    )
  }
})

Deno.test("validateStackMeta: rejects an absolute or .. keepOwner entry", () => {
  for (const bad of ["/gitea/db", "../db", "a/../../db", "", "."]) {
    assertThrows(
      () => validateStackMeta({ ...validStack, keepOwner: [bad] }),
      Error,
      `keepOwner entry "${bad}" must be a path relative to VOLUMES_PATH`,
    )
  }
})
