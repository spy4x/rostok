// `domains.json`: a plaintext copy of the domain keys of one encrypted env file (#588).
//
// `rostok llms` builds each stack's URLs from `SERVER_NAME`, `DOMAIN` and `*_DOMAIN`. Those live
// in `.env.root` and `servers/<server>/.env`, which are gitignored; the committed copies are
// age64-encrypted, and age64 has no plaintext lines (its decrypt refuses one). So a clone without
// the age key (CI) could not run `rostok llms --check`. Domains are not secrets (they are public in
// DNS and certificate transparency logs), so every encrypt also writes the domain keys, in
// plaintext, to a `domains.json` next to the env file:
//
//   .env.root            → domains.json
//   servers/<server>/.env → servers/<server>/domains.json
//
// Each entry keeps the SHA-256 of the key's `.env.age` ciphertext. age64 reuses an unchanged
// value's ciphertext byte for byte, so the hash stays put until the value changes, and a reader
// without the key can tell a stale copy from a current one.

import { encryptEnvFiles } from "@spy4x/server/env-age64"
import { encodeHex } from "@std/encoding/hex"
import { join } from "@std/path"
import { type EnvEntry, parseEnv, readEnvFile } from "./env-files.ts"
import { UserError } from "./errors.ts"

/** The plaintext copy's file name, next to the env file it copies. */
export const DOMAINS_FILE = "domains.json"

/** One domain key's plaintext value and the SHA-256 (hex) of its `.env.age` ciphertext. */
export interface DomainCopy {
  value: string
  ciphertextSha256: string
}

/** True for the keys `rostok llms` reads: `SERVER_NAME`, `DOMAIN` and every `*_DOMAIN`. */
export function isDomainKey(key: string): boolean {
  return key === "SERVER_NAME" || key === "DOMAIN" || key.endsWith("_DOMAIN")
}

async function sha256Hex(text: string): Promise<string> {
  return encodeHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))
}

/** The last value of each domain key in `entries`, the way compose reads a repeated key. */
function domainValues(entries: EnvEntry[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const { key, value } of entries) if (isDomainKey(key)) values.set(key, value)
  return values
}

/** The env files whose domains `rostok llms` reads, each with its `domains.json` path. */
async function domainSources(cwd: string): Promise<{ envPath: string; domainsPath: string }[]> {
  const sources = [{ envPath: join(cwd, ".env.root"), domainsPath: join(cwd, DOMAINS_FILE) }]
  try {
    for await (const entry of Deno.readDir(join(cwd, "servers"))) {
      if (!entry.isDirectory) continue
      const dir = join(cwd, "servers", entry.name)
      sources.push({ envPath: join(dir, ".env"), domainsPath: join(dir, DOMAINS_FILE) })
    }
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err
  }
  return sources
}

/**
 * Write the `domains.json` of every plaintext `.env.root` and `servers/<server>/.env` under
 * `cwd` from the file and its freshly encrypted `.env.age`. A file with no domain key gets no
 * `domains.json` (an old one is removed); an env file that is not decrypted here is skipped, so
 * its committed copy stays as it was. Returns the paths written.
 */
export async function writeDomainFiles(cwd: string): Promise<string[]> {
  const written: string[] = []
  for (const { envPath, domainsPath } of await domainSources(cwd)) {
    let plain: string
    try {
      plain = await Deno.readTextFile(envPath)
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) continue
      throw err
    }
    const values = domainValues(parseEnv(plain))
    if (values.size === 0) {
      await Deno.remove(domainsPath).catch((err) => {
        if (!(err instanceof Deno.errors.NotFound)) throw err
      })
      continue
    }
    const ciphertexts = domainValues(await readEnvFile(`${envPath}.age`))
    const copies: Record<string, DomainCopy> = {}
    for (const key of [...values.keys()].sort()) {
      const ciphertext = ciphertexts.get(key)
      if (ciphertext === undefined) throw new Error(`${envPath}.age has no ${key}: encrypt first`)
      copies[key] = { value: values.get(key)!, ciphertextSha256: await sha256Hex(ciphertext) }
    }
    await Deno.writeTextFile(domainsPath, JSON.stringify(copies, null, 2) + "\n", { mode: 0o644 })
    written.push(domainsPath)
  }
  return written
}

/** Encrypt every env file of the project, then refresh its `domains.json` files. */
export async function encryptProjectEnv(cwd: string): Promise<void> {
  try {
    await encryptEnvFiles(cwd)
  } catch (err) {
    throw explainEncryptError(err, cwd)
  }
  await writeDomainFiles(cwd)
}

/** What the env-age64 library's messages say about a line it cannot parse (never its text). */
const UNPARSEABLE = /unsupported env syntax|CRLF line endings/

/**
 * Turn `encryptEnvFiles`' combined failure into a `UserError` that names each file relative to
 * `cwd` and, when a file could not be parsed, says what each line must look like (#481). The
 * library's reasons are fixed phrases plus a line number, never a line's value, so the message
 * is safe to print. Any other error is returned unchanged.
 */
export function explainEncryptError(err: unknown, cwd: string): unknown {
  const prefix = "env:encrypt failed for:\n"
  if (!(err instanceof Error) || !err.message.startsWith(prefix)) return err
  const failures = err.message.slice(prefix.length).split("\n")
    .map((line) => line.startsWith(`${cwd}/`) ? line.slice(cwd.length + 1) : line)
  const lines = [`could not encrypt ${failures.length === 1 ? "this file" : "these files"}:`]
  lines.push(...failures.map((line) => `  ${line}`))
  if (failures.some((line) => UNPARSEABLE.test(line))) {
    lines.push(
      "Each line of an env file must be KEY=value, a # comment, or blank. Windows line endings " +
        "(CRLF) are a likely cause: save the file with LF line endings (for example with " +
        "`dos2unix <file>`), fix any other line the message names, then run " +
        "`rostok env encrypt` again.",
    )
  }
  return new UserError(lines.join("\n"))
}

/**
 * The domain keys of `envPath` without needing it decrypted: from the plaintext file when it has
 * any line, else from `domainsPath` for each domain key of `${envPath}.age`. Throws a
 * `UserError` naming the key when the copy lacks it or holds an older value than `.env.age`.
 * Returns `undefined` when neither the env file nor its `.age` copy exists.
 */
export async function readDomains(
  envPath: string,
  domainsPath: string,
): Promise<EnvEntry[] | undefined> {
  const plain = await readEnvFile(envPath)
  if (plain.length > 0) return [...domainValues(plain)].map(([key, value]) => ({ key, value }))
  let encrypted: EnvEntry[]
  try {
    encrypted = parseEnv(await Deno.readTextFile(`${envPath}.age`))
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return undefined
    throw err
  }
  const ciphertexts = domainValues(encrypted)
  let copies: Record<string, DomainCopy> = {}
  if (ciphertexts.size > 0) {
    try {
      copies = JSON.parse(await Deno.readTextFile(domainsPath))
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err
    }
  }
  const entries: EnvEntry[] = []
  for (const [key, ciphertext] of ciphertexts) {
    const copy = Object.hasOwn(copies, key) ? copies[key] : undefined
    if (
      copy === undefined || typeof copy.value !== "string" ||
      copy.ciphertextSha256 !== await sha256Hex(ciphertext)
    ) {
      throw new UserError(
        `${key} in ${envPath}.age has no current plaintext copy in ${domainsPath}: run ` +
          "`rostok env encrypt` where the age key is and commit domains.json, or " +
          "`rostok env decrypt` first.",
      )
    }
    entries.push({ key, value: copy.value })
  }
  return entries
}
