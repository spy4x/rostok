// From Postgres 18 the Immich database image keeps its cluster one folder down
// (`immich/postgres/19`) and gives only that folder back to the `postgres` user on start. A backup
// that changes the owner of `immich/postgres` locks Postgres out of its own data, and the database
// no longer starts (spy4x/rostok#694).

import { assert } from "@std/assert"

// The backup library reads the runner's env when imported: set it for the import, then put it
// back so other test files in the same process see the env they started with.
const RUNNER_ENV = {
  SSH_USER: `tester`,
  PATH_APPS: `/nonexistent/apps`,
  VOLUMES_PATH: `/nonexistent/volumes`,
  PATH_SYNC: `/nonexistent/sync`,
  SERVER_NAME: `test`,
}
const saved = Object.keys(RUNNER_ENV).map((k) => [k, Deno.env.get(k)] as const)
for (const [k, v] of Object.entries(RUNNER_ENV)) Deno.env.set(k, v)
const { default: backupConfig } = await import(`./backup.ts`)
for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)

Deno.test(`immich backup: never changes the owner of the Postgres folder`, () => {
  const postgres = `${RUNNER_ENV.VOLUMES_PATH}/immich/postgres`
  const paths = backupConfig.pathsToChangeOwnership
  assert(Array.isArray(paths), `list the paths explicitly, never "default"`)
  for (const path of paths) {
    const target = path.replace(/\/+$/, ``)
    assert(
      !(postgres === target || postgres.startsWith(`${target}/`) ||
        target.startsWith(`${postgres}/`)),
      `${path} covers ${postgres}`,
    )
  }
})
