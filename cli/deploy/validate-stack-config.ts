// Validates every stack's `name` and `deployAs` from config.json before
// anything is built (#203 hardening, requested in review).
//
// Neither ships with its own character-set restriction (unlike a server
// name, which `serverDirFor` restricts to `^[a-z0-9][a-z0-9-]{0,62}$`).
// Every value that reaches a remote command is single-quoted (see
// exec.ts's `shQuote`), which stops `$(...)`/backtick execution and
// embedded-quote breakage — but a literal newline in a stack name or
// `deployAs` could still break out of one of the generated deploy
// script's `#` comment lines into executable text (comments don't get
// quoted; there's nothing to quote a comment against). This closes that
// gap at the source instead: reject anything outside a safe character
// set before staging even starts.

import { relative } from "@std/path"
import { UserError } from "../errors.ts"
import { loadCatalog } from "../catalog.ts"
import {
  hasReservedStackKeyPrefix,
  nestedStackKeyPrefixMessage,
  nestedStackKeyPrefixOwner,
  stackKeyPrefix,
} from "../server-keys.ts"
import type { StackConfig } from "./deploy-script.ts"

/** Lowercase letters, digits, dashes and underscores; starts with a letter or digit; at most 63 characters. */
export const STACK_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/

function validateStackValue(value: string, field: string, configPath: string): void {
  if (!STACK_NAME_PATTERN.test(value)) {
    throw new UserError(
      `invalid ${field} "${value}" in ${configPath}: use lowercase letters, digits, dashes ` +
        `and underscores, start with a letter or digit, at most 63 characters.`,
    )
  }
}

/**
 * Parse the text of a server's `config.json`. Malformed JSON is a `UserError` naming the file,
 * relative to the project root `cwd`, and the parse error. The file's contents never reach the
 * message: V8's "Unexpected token" error quotes the token and the input, so only its first two
 * words are kept. The other V8 parse errors give a position and no input. Valid JSON that is not
 * an object (`null`, `[]`, a number) is a `UserError` too, and so is a `stacks` that is set but
 * is not an array of objects with a string `name`. A missing `stacks` is allowed.
 */
export function parseServerConfig(
  text: string,
  configPath: string,
  cwd: string,
): { stacks?: StackConfig[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    // "Unexpected token 'x', "...input..." is not valid JSON" quotes the token and the input.
    const reason = (err instanceof Error ? err.message : String(err))
      .replace(/^Unexpected token .*$/s, "Unexpected token")
    throw new UserError(`${relative(cwd, configPath)} is not valid JSON: ${reason}.`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UserError(
      `${relative(cwd, configPath)} must hold a JSON object, such as {"stacks": []}.`,
    )
  }
  const { stacks } = parsed as { stacks?: unknown }
  if (stacks !== undefined && !(Array.isArray(stacks) && stacks.every(isStackEntry))) {
    throw new UserError(
      `${relative(cwd, configPath)}: "stacks" must be a list of stack entries, ` +
        `such as [{"name": "traefik"}].`,
    )
  }
  return parsed
}

/** An object with a string `name`, the one field every config.json stack entry has. */
function isStackEntry(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    typeof (value as { name?: unknown }).name === "string"
}

/** Refuse a stack's optional `field` when it is set to something other than a `type` value. */
function validateOptionalType(
  stack: StackConfig,
  field: "aiCanUse" | "aiNotes",
  type: "boolean" | "string",
  configPath: string,
): void {
  const value = stack[field]
  if (value !== undefined && typeof value !== type) {
    throw new UserError(
      `stack "${stack.name}" in ${configPath}: "${field}" must be a ${type}, got ${
        JSON.stringify(value)
      }.`,
    )
  }
}

/**
 * Validate every stack's `name` and `deployAs` (when set), and the types of
 * `aiCanUse` and `aiNotes`. Throws on the
 * first bad value, naming it, the field, and `configPath`. A name whose
 * key prefix nests with another configured stack's or a `catalogNames`
 * stack's is refused too (#265).
 */
export function validateStackConfigs(
  stacks: StackConfig[],
  configPath: string,
  catalogNames: readonly string[] = loadCatalog().map((entry) => entry.name),
): void {
  for (const stack of stacks) {
    validateStackValue(stack.name, "stack name", configPath)
    if (stack.deployAs !== undefined) {
      validateStackValue(stack.deployAs, "deployAs", configPath)
    }
    validateOptionalType(stack, "aiCanUse", "boolean", configPath)
    validateOptionalType(stack, "aiNotes", "string", configPath)
    // A stack whose own key-prefix (stackKeyPrefix) starts with a
    // reserved prefix (GIT_, DOCKER_, SSH_, ...) would let its
    // .env-sourced keys collide with names tools a hook spawns treat
    // specially — reject it at deploy time, not just at `stack add`
    // (a project's stacks/<name>/ can bypass `stack add` entirely).
    if (hasReservedStackKeyPrefix(stack.name)) {
      throw new UserError(
        `stack "${stack.name}" in ${configPath}: its own key prefix "${
          stackKeyPrefix(stack.name)
        }" is reserved — rename the stack.`,
      )
    }
    const nestedWith = nestedStackKeyPrefixOwner(stack.name, [
      ...stacks.map((s) => s.name),
      ...catalogNames,
    ])
    if (nestedWith !== undefined) {
      throw new UserError(`${nestedStackKeyPrefixMessage(stack.name, nestedWith)} (${configPath})`)
    }
  }
}
