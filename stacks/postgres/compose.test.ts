// Guards how the plain Postgres stack can be reached (spy4x/rostok#599): a host port on 127.0.0.1
// only, no Traefik router, no shared `proxy` network, and data where Postgres 18 keeps it.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface Port {
  target?: number
  host_ip?: string
  published?: string
}

interface Service {
  ports?: (Port | string)[]
  networks?: string[]
  labels?: string[]
  volumes?: string[]
  security_opt?: string[]
}

interface Compose {
  networks: Record<string, { name?: string; external?: boolean } | null>
  services: Record<string, Service>
}

const compose = parse(
  await Deno.readTextFile(new URL("./compose.yml", import.meta.url)),
) as Compose
const db = compose.services["postgres"]

Deno.test("postgres: the host port is bound to 127.0.0.1 and the variable sets only its number", () => {
  // Long syntax with a fixed `host_ip`: Docker refuses `0.0.0.0:5432` or `5432:5432` as a
  // `published` value, so no value of POSTGRES_HOST_PORT can open it on another interface.
  assertEquals(db.ports, [
    { target: 5432, host_ip: "127.0.0.1", published: "${POSTGRES_HOST_PORT:-}" },
  ])
})

Deno.test("postgres: the database is on its own named network only, never on proxy", () => {
  assertEquals(db.networks, ["postgres"])
  assertEquals(compose.networks["postgres"], { name: "hl-postgres" })
  assertEquals(Object.keys(compose.networks), ["postgres"])
})

Deno.test("postgres: the stack has no Traefik labels", () => {
  assertEquals(db.labels, undefined)
})

Deno.test("postgres: the container cannot gain privileges after it starts", () => {
  // The entrypoint drops from root to the postgres user; no-new-privileges keeps a setuid binary
  // from taking them back.
  assertEquals(db.security_opt, ["no-new-privileges:true"])
})

Deno.test("postgres: the data folder is mounted where Postgres 18 keeps its data", () => {
  assertEquals(db.volumes, ["${VOLUMES_PATH}/postgres/data:/var/lib/postgresql:z"])
})
