import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { parseEnv } from "../env-files.ts"
import { UserError } from "../errors.ts"
import {
  assertNoBareDollar,
  assertRequiredStackKeys,
  composeNeedsKey,
  expandEnvRefs,
  resolveDeployEnv,
  resolvePathApps,
  resolvePgid,
  resolvePuid,
  resolveSshUser,
} from "./env.ts"

const ROOT_ENV_PATH = ".env.root"

Deno.test("resolveSshUser: uses SSH_USER when present", () => {
  assertEquals(resolveSshUser({ SSH_USER: "deploy" }), "deploy")
})

Deno.test("resolveSshUser: a .env with only HOMELAB_USER has no remote user", () => {
  assertEquals(resolveSshUser({ HOMELAB_USER: "homelab" }), "")
})

Deno.test("resolveSshUser: a .env with only USER (the pre-1.0.4 wizard key) has no remote user", () => {
  assertEquals(resolveSshUser({ USER: "x" }), "")
})

Deno.test("resolveSshUser: never reads the shell's own USER — only the given map", () => {
  const previous = Deno.env.get("USER")
  Deno.env.set("USER", "shell-user-should-be-ignored")
  try {
    assertEquals(resolveSshUser({}), "")
  } finally {
    if (previous === undefined) Deno.env.delete("USER")
    else Deno.env.set("USER", previous)
  }
})

Deno.test("resolvePathApps: uses PATH_APPS when present, no notice", () => {
  const result = resolvePathApps({ PATH_APPS: "/srv/apps" })
  assertEquals(result.value, "/srv/apps")
  assertEquals(result.notice, undefined)
})

Deno.test("resolvePathApps: falls back to the default with a notice", () => {
  const result = resolvePathApps({})
  assertEquals(result.value, "/srv/apps")
  assertStringIncludes(result.notice ?? "", "PATH_APPS not set")
})

Deno.test("resolvePuid: falls back to 1000 with a notice", () => {
  const result = resolvePuid({})
  assertEquals(result.value, "1000")
  assertStringIncludes(result.notice ?? "", "PUID not set")
})

Deno.test("resolvePuid: uses PUID when present, no notice", () => {
  const result = resolvePuid({ PUID: "1001" })
  assertEquals(result.value, "1001")
  assertEquals(result.notice, undefined)
})

Deno.test("resolvePgid: falls back to 1000 with a notice", () => {
  const result = resolvePgid({})
  assertEquals(result.value, "1000")
  assertStringIncludes(result.notice ?? "", "PGID not set")
})

Deno.test("resolveDeployEnv: throws UserError naming every missing key and both files", () => {
  const err = assertThrows(
    () => resolveDeployEnv({ SSH_ADDRESS: "root@example.com" }, "servers/home/.env", ROOT_ENV_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "servers/home/.env")
  assertStringIncludes(err.message, ROOT_ENV_PATH)
  // PATH_APPS/PUID/PGID are never reported missing — they always resolve
  // via their own defaults.
  for (const key of ["SSH_USER", "VOLUMES_PATH", "DOCKER_GROUP_ID"]) {
    assertStringIncludes(err.message, key)
  }
  assertEquals(err.message.includes("PATH_APPS"), false)
  assertEquals(err.message.includes("PUID"), false)
  assertEquals(err.message.includes("PGID"), false)
  // SSH_ADDRESS was supplied — must not be reported missing.
  assertEquals(err.message.includes("SSH_ADDRESS,"), false)
})

Deno.test("resolveDeployEnv: succeeds and fills SSH_USER/PATH_APPS/PUID/PGID when all keys resolve", () => {
  const { env, notices } = resolveDeployEnv(
    {
      // A bare ssh_config alias (no user@ part) has nothing to compare
      // against SSH_USER, so it can differ freely — see the
      // SSH_USER/SSH_ADDRESS agreement tests below for the mismatch case.
      SSH_ADDRESS: "home-alias",
      SSH_USER: "deploy",
      VOLUMES_PATH: "/srv/volumes",
      DOCKER_GROUP_ID: "988",
    },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(env.SSH_USER, "deploy")
  assertEquals(env.PATH_APPS, "/srv/apps")
  assertEquals(env.PUID, "1000")
  assertEquals(env.PGID, "1000")
  // PATH_APPS, PUID, PGID notices.
  assertEquals(notices.length, 3)
})

Deno.test("resolveDeployEnv: a key present only in .env.root satisfies the required-key check", () => {
  // compose reads --env-file=.env.root --env-file=.env, so a required key
  // declared only in .env.root (a cross-server value) is not "missing" —
  // the caller merges .env.root into `env` before calling this.
  const merged = {
    // from .env.root
    VOLUMES_PATH: "/srv/volumes",
    // from servers/<server>/.env — a bare alias, no user@ part to
    // disagree with SSH_USER.
    SSH_ADDRESS: "home-alias",
    SSH_USER: "deploy",
    DOCKER_GROUP_ID: "988",
  }
  const { env } = resolveDeployEnv(merged, "servers/home/.env", ROOT_ENV_PATH)
  assertEquals(env.VOLUMES_PATH, "/srv/volumes")
})

Deno.test("resolveDeployEnv: the server .env value wins over .env.root on conflict", () => {
  // Caller merge order is {...rootEnv, ...serverEnv} — assert that shape
  // produces the expected winner, since resolveDeployEnv itself trusts
  // whatever the caller already merged.
  const rootEnv = { SSH_USER: "root-value" }
  const serverEnv = { SSH_USER: "server-value" }
  const merged = { ...rootEnv, ...serverEnv }
  assertEquals(merged.SSH_USER, "server-value")
})

const VALID_BASE = {
  SSH_ADDRESS: "root@example.com",
  // Must agree with SSH_ADDRESS's own user part ("root") — see the
  // SSH_USER/SSH_ADDRESS agreement tests below for the mismatch case.
  SSH_USER: "root",
  PATH_APPS: "/srv/apps",
  VOLUMES_PATH: "/srv/volumes",
  PUID: "1000",
  PGID: "1000",
  DOCKER_GROUP_ID: "988",
}

const SERVER_ENV_PATH = "servers/home/.env"

Deno.test("assertNoBareDollar: refuses a bare $ in the server .env, naming the key but no part of the value (#313)", () => {
  const err = assertThrows(
    () =>
      assertNoBareDollar(
        {},
        { EMAIL_MCP_PASSWORD_2: "p$ssw0rd", OTHER_PW: "x${y" },
        ROOT_ENV_PATH,
        SERVER_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, `EMAIL_MCP_PASSWORD_2, OTHER_PW in ${SERVER_ENV_PATH}`)
  assertEquals(err.message.includes("ssw0rd"), false)
  assertEquals(err.message.includes("{y"), false)
})

Deno.test("assertNoBareDollar: refuses a bare $ in a .env.root value the server .env overrides (#313)", () => {
  const err = assertThrows(
    () => assertNoBareDollar({ PW: "p$ssroot" }, { PW: "'ok'" }, ROOT_ENV_PATH, SERVER_ENV_PATH),
    UserError,
  )
  assertStringIncludes(err.message, `PW in ${ROOT_ENV_PATH}`)
  assertEquals(err.message.includes(SERVER_ENV_PATH), false)
  assertEquals(err.message.includes("ssroot"), false)
})

Deno.test("assertNoBareDollar: a .env.root value may not refer to a key only the server .env defines (#313)", () => {
  const err = assertThrows(
    () =>
      assertNoBareDollar(
        { MAIL_HOST: "mail.${DOMAIN}" },
        { DOMAIN: "example.com" },
        ROOT_ENV_PATH,
        SERVER_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, `MAIL_HOST in ${ROOT_ENV_PATH}`)
})

Deno.test("assertNoBareDollar: accepts single quotes, $$ and a server value that refers to a root key (#313)", () => {
  assertNoBareDollar(
    { DOMAIN: "example.com", ROOT_PW: "'r$ot'" },
    { A_PW: "'p$ssw0rd'", B_PW: "p$$ssw0rd", MAIL_HOST: "mail.${DOMAIN}" },
    ROOT_ENV_PATH,
    SERVER_ENV_PATH,
  )
})

Deno.test("assertNoBareDollar: recommends single quotes and warns that $$ breaks Deno --env-file (#313)", () => {
  const err = assertThrows(
    () => assertNoBareDollar({}, { PW: "a$b" }, ROOT_ENV_PATH, SERVER_ENV_PATH),
    UserError,
  )
  assertStringIncludes(err.message, "Put each value in single quotes")
  assertStringIncludes(err.message, `Deno's --env-file`)
})

Deno.test("resolveDeployEnv: rejects an SSH_ADDRESS starting with -", () => {
  // -oProxyCommand=<cmd> runs <cmd> locally the moment ssh (or rsync,
  // which re-spawns ssh with the same target) parses it as an option.
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, SSH_ADDRESS: "-oProxyCommand=touch /tmp/PWNED" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid SSH_ADDRESS")
})

Deno.test("resolveDeployEnv: accepts a plain user@host SSH_ADDRESS", () => {
  // Should not throw.
  resolveDeployEnv(VALID_BASE, "servers/home/.env", ROOT_ENV_PATH)
})

Deno.test("resolveDeployEnv: rejects a PATH_APPS containing $(...)", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "/srv/apps/$(touch /tmp/PWNED)" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid PATH_APPS")
})

Deno.test("resolveDeployEnv: rejects a VOLUMES_PATH with a .. segment", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, VOLUMES_PATH: "/srv/volumes/../../etc" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid VOLUMES_PATH")
})

Deno.test("expandEnvRefs: ${VAR} expands against the given env", () => {
  assertEquals(
    expandEnvRefs("VOLUMES_PATH", "${PATH_APPS}/.volumes", { PATH_APPS: "/srv/apps" }),
    "/srv/apps/.volumes",
  )
})

Deno.test("expandEnvRefs: bare $VAR (no braces) also expands", () => {
  assertEquals(
    expandEnvRefs("VOLUMES_PATH", "$PATH_APPS/.volumes", { PATH_APPS: "/srv/apps" }),
    "/srv/apps/.volumes",
  )
})

Deno.test("expandEnvRefs: a value with no reference passes through unchanged", () => {
  assertEquals(
    expandEnvRefs("VOLUMES_PATH", "/srv/volumes", { PATH_APPS: "/srv/apps" }),
    "/srv/volumes",
  )
})

Deno.test("expandEnvRefs: throws a UserError naming an undefined reference", () => {
  const err = assertThrows(
    () => expandEnvRefs("VOLUMES_PATH", "${TYPO_PATH}/.volumes", { PATH_APPS: "/srv/apps" }),
    UserError,
  )
  assertStringIncludes(err.message, "invalid VOLUMES_PATH")
  assertStringIncludes(err.message, "TYPO_PATH")
})

Deno.test("resolveDeployEnv: VOLUMES_PATH=${BASE_PATH}/volumes expands and passes validation (#223)", () => {
  // Was VOLUMES_PATH=${PATH_APPS}/.volumes before #233 — that's now the
  // exact shape #233 refuses (see the dedicated nesting tests below), so
  // this proves the SAME expansion mechanism against a sibling path
  // instead, one that doesn't nest under PATH_APPS.
  const resolved = resolveDeployEnv(
    {
      ...VALID_BASE,
      PATH_APPS: "/srv/apps",
      VOLUMES_PATH: "${BASE_PATH}/volumes",
      BASE_PATH: "/srv",
    },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(resolved.env.VOLUMES_PATH, "/srv/volumes")
})

Deno.test("resolveDeployEnv: VOLUMES_PATH=$BASE_PATH/volumes (no braces) also expands (#223)", () => {
  const resolved = resolveDeployEnv(
    {
      ...VALID_BASE,
      PATH_APPS: "/srv/apps",
      VOLUMES_PATH: "$BASE_PATH/volumes",
      BASE_PATH: "/srv",
    },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(resolved.env.VOLUMES_PATH, "/srv/volumes")
})

Deno.test("resolveDeployEnv: accepts a ONE-component VOLUMES_PATH like /data (review round)", () => {
  // The two-component floor (validateRemotePath's minComponents) is a
  // "rostok owns this whole directory" guard that only makes sense for
  // PATH_APPS, which a deploy's rsync --delete actually syncs and
  // deletes stale files under. VOLUMES_PATH is never synced as a whole
  // tree, so a shallow, common layout like /data must resolve cleanly,
  // not be rejected by the same floor PATH_APPS needs.
  const resolved = resolveDeployEnv(
    { ...VALID_BASE, VOLUMES_PATH: "/data" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(resolved.env.VOLUMES_PATH, "/data")
})

Deno.test("resolveDeployEnv: a VOLUMES_PATH referencing an undefined var still fails loudly", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, VOLUMES_PATH: "${TYPO_PATH}/.volumes" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid VOLUMES_PATH")
  assertStringIncludes(err.message, "TYPO_PATH")
})

Deno.test("resolveDeployEnv: an expanded VOLUMES_PATH that still isn't absolute is rejected", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "relative/apps", VOLUMES_PATH: "${PATH_APPS}/.volumes" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid PATH_APPS")
})

Deno.test("resolveDeployEnv: rejects a SSH_ADDRESS user that disagrees with SSH_USER", () => {
  // A hook logs in as SSH_USER (cli/deploy/hooks.ts's contract key);
  // deploy's own ssh/rsync calls log in as SSH_ADDRESS's own user. If
  // they differ, a hook would silently reach a different account than
  // the rest of deploy.
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, SSH_ADDRESS: "root@example.com", SSH_USER: "deploy" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "root")
  assertStringIncludes(err.message, "deploy")
  assertStringIncludes(err.message, "servers/home/.env")
})

Deno.test("resolveDeployEnv: accepts a matching SSH_ADDRESS user and SSH_USER", () => {
  // Should not throw.
  resolveDeployEnv(
    { ...VALID_BASE, SSH_ADDRESS: "deploy@example.com", SSH_USER: "deploy" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
})

Deno.test("resolveDeployEnv: a bare ssh_config alias (no user@) never conflicts with SSH_USER", () => {
  // Should not throw — nothing in SSH_ADDRESS to compare against.
  resolveDeployEnv(
    { ...VALID_BASE, SSH_ADDRESS: "home-alias", SSH_USER: "whoever" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
})

Deno.test("resolveDeployEnv: rejects an unsafe SSH_USER even behind a bare ssh_config alias (review round)", () => {
  // A bare alias has no user@ part for parseSshAddress to validate on its
  // own, so nothing else would ever catch a shell-metacharacter SSH_USER
  // reaching a hook's unquoted remote command (e.g. syncthing's own
  // `chown ${user}:${user} <path>`) — "x $HOME" would expand $HOME on
  // the remote host.
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, SSH_ADDRESS: "home-alias", SSH_USER: "x $HOME" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid SSH_USER")
})

Deno.test("resolveDeployEnv: rejects an unsafe SSH_USER even when SSH_ADDRESS has a matching user@ part", () => {
  // parseSshAddress's own SSH_USER_PATTERN check runs on the ADDRESS's
  // user substring — this proves resolveDeployEnv validates the
  // separate SSH_USER key too, not just whatever SSH_ADDRESS embeds.
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, SSH_ADDRESS: "root@example.com", SSH_USER: "root; rm -rf /" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "invalid SSH_USER")
})

Deno.test("expandEnvRefs: refuses a reference to a non-path key, naming only the key (review round)", () => {
  // validateRemotePath echoes its argument back in its own error, so a
  // secret referenced here (a stack's own key can live in the same
  // server .env, e.g. STALWART_ADMIN_PASSWORD) would otherwise leak
  // into a UserError. The secret's VALUE must never appear anywhere in
  // the thrown message — only the key name.
  const err = assertThrows(
    () =>
      expandEnvRefs("VOLUMES_PATH", "/x/${STALWART_ADMIN_PASSWORD}", {
        STALWART_ADMIN_PASSWORD: "super-secret-value",
      }),
    UserError,
  )
  assertStringIncludes(err.message, "STALWART_ADMIN_PASSWORD")
  assertEquals(err.message.includes("super-secret-value"), false)
})

Deno.test("expandEnvRefs: PATH_MEDIA (another PATH_* server key) is expandable", () => {
  assertEquals(
    expandEnvRefs("VOLUMES_PATH", "${PATH_MEDIA}/x", { PATH_MEDIA: "/srv/media" }),
    "/srv/media/x",
  )
})

Deno.test("expandEnvRefs: DOMAIN (a server key, but not a path key) is refused", () => {
  const err = assertThrows(
    () => expandEnvRefs("VOLUMES_PATH", "/x/${DOMAIN}", { DOMAIN: "example.com" }),
    UserError,
  )
  assertStringIncludes(err.message, "DOMAIN")
  assertEquals(err.message.includes("example.com"), false)
})

Deno.test("expandEnvRefs: $$ is compose's escape for a literal $, never a reference", () => {
  assertEquals(
    expandEnvRefs("VOLUMES_PATH", "/x/$$literal", { PATH_APPS: "/srv/apps" }),
    "/x/$literal",
  )
})

Deno.test("resolveDeployEnv: a VOLUMES_PATH referencing a stack secret in the same .env never leaks it (review round)", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        {
          ...VALID_BASE,
          VOLUMES_PATH: "/srv/volumes/${STALWART_ADMIN_PASSWORD}",
          STALWART_ADMIN_PASSWORD: "super-secret-value",
        },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "STALWART_ADMIN_PASSWORD")
  assertEquals(err.message.includes("super-secret-value"), false)
})

Deno.test("expandEnvRefs: BASE_PATH (a *_PATH name, not PATH_*) is expandable (review round)", () => {
  // The owner's own home server sets PATH_APPS=${BASE_PATH}/rostok —
  // BASE_PATH doesn't match the PATH_* prefix pattern, only the *_PATH
  // suffix one. Both are path-shaped names, not secrets.
  assertEquals(
    expandEnvRefs("PATH_APPS", "${BASE_PATH}/rostok", { BASE_PATH: "/home/user/apps" }),
    "/home/user/apps/rostok",
  )
})

Deno.test("resolveDeployEnv: PATH_APPS=${BASE_PATH}/rostok expands and passes validation (review round)", () => {
  const resolved = resolveDeployEnv(
    { ...VALID_BASE, PATH_APPS: "${BASE_PATH}/rostok", BASE_PATH: "/home/user/apps" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(resolved.env.PATH_APPS, "/home/user/apps/rostok")
})

Deno.test("resolveDeployEnv: normalises PATH_APPS itself, not just VOLUMES_PATH (review round)", () => {
  // env.ts normalises PATH_APPS and VOLUMES_PATH right after validation
  // so every later consumer (run-deploy.ts's rsync/cleanup scripts, the
  // remote readlink -f guard) works from the exact same string. Nothing
  // in this file proved the PATH_APPS half of that — only VOLUMES_PATH
  // had its own doubled-slash/trailing-slash coverage elsewhere.
  const resolved = resolveDeployEnv(
    { ...VALID_BASE, PATH_APPS: "/srv//apps/" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(resolved.env.PATH_APPS, "/srv/apps")
})

Deno.test("expandEnvRefs: a key merely containing PATH_ or ending in PATH-like text, not shaped as PATH_*/*_PATH, is refused (#236)", () => {
  // isExpandablePathKey's patterns are anchored (^...$) — each of the
  // four cases below is chosen so ONLY ONE of the pattern's two anchors
  // being removed would let it through, catching that specific mutation
  // (proven — see the PR body's mutation list):
  //   - "XPATH_FOO"    → PATH_*'s   front anchor (^) removed
  //   - "PATH_FOOevil" → PATH_*'s   end   anchor ($) removed
  //   - "FOO_PATHX"    → *_PATH's   end   anchor ($) removed
  //   - "zEVIL_PATH"   → *_PATH's   front anchor (^) removed
  for (const key of ["XPATH_FOO", "PATH_FOOevil", "FOO_PATHX", "zEVIL_PATH"]) {
    const err = assertThrows(
      () => expandEnvRefs("VOLUMES_PATH", `/x/\${${key}}`, { [key]: "/should/not/expand" }),
      UserError,
    )
    assertStringIncludes(err.message, key)
  }
})

Deno.test("resolveDeployEnv: refuses a one-folder PATH_APPS such as /srv", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "/srv", VOLUMES_PATH: "/data" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "PATH_APPS")
})

Deno.test("resolveDeployEnv: accepts a one-folder VOLUMES_PATH such as /data", () => {
  const env = resolveDeployEnv(
    { ...VALID_BASE, VOLUMES_PATH: "/data" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
  assertEquals(env.env.VOLUMES_PATH, "/data")
})

Deno.test("resolveDeployEnv: refuses VOLUMES_PATH inside PATH_APPS, with migration steps (#233)", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "/srv/apps", VOLUMES_PATH: "${PATH_APPS}/.volumes" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "/srv/apps/.volumes")
  assertStringIncludes(err.message, "/srv/apps")
  assertStringIncludes(err.message, "docker compose -p <project> down --remove-orphans")
  assertStringIncludes(err.message, "com.docker.compose.project.working_dir")
  assertEquals(err.message.includes("-p <name>"), false, "an aliased stack runs under deployAs")
  assertStringIncludes(err.message, "mv ")
  assertStringIncludes(err.message, "rostok env encrypt")
})

Deno.test("resolveDeployEnv: refuses PATH_APPS inside VOLUMES_PATH, the other nesting (#233)", () => {
  // The reverse nesting: VOLUMES_PATH is the ANCESTOR here (it contains
  // PATH_APPS), so the message must never tell the operator to `mv` it —
  // that would move PATH_APPS along with it.
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "/srv/volumes/apps", VOLUMES_PATH: "/srv/volumes" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "must live outside VOLUMES_PATH")
  assertStringIncludes(err.message, "never move VOLUMES_PATH here")
  assertEquals(err.message.includes("mv /srv/volumes "), false)
})

Deno.test("resolveDeployEnv: refuses an equal PATH_APPS and VOLUMES_PATH", () => {
  const err = assertThrows(
    () =>
      resolveDeployEnv(
        { ...VALID_BASE, PATH_APPS: "/srv/apps", VOLUMES_PATH: "/srv/apps" },
        "servers/home/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
  assertStringIncludes(err.message, "must not be the same directory")
})

Deno.test("resolveDeployEnv: a sibling VOLUMES_PATH is accepted, even one sharing a string prefix", () => {
  // Not "/srv/apps2 IS inside /srv/apps" — a raw string-prefix bug would
  // wrongly refuse this pair.
  resolveDeployEnv(
    { ...VALID_BASE, PATH_APPS: "/srv/apps", VOLUMES_PATH: "/srv/apps2" },
    "servers/home/.env",
    ROOT_ENV_PATH,
  )
})

Deno.test("composeNeedsKey: true only when a use of the key has no fallback", () => {
  const cases: [string, boolean][] = [
    ["a: ${APP_KEY}", true],
    ["a: $APP_KEY", true],
    ["a: ${APP_KEY:?must be set}", true],
    ["a: ${APP_KEY:+x}", true],
    ["a: ${APP_KEY:-x}\nb: ${APP_KEY}", true],
    ["a: ${APP_KEY:-x}", false],
    ["a: ${APP_KEY-x}", false],
    ["a: ${APP_KEY:-}", false],
    ["a: ${APP_KEY:-${OTHER}}\nb: ${APP_KEY:-y}", false],
    // Never mentioned: only a hook can read it, and hooks check their own keys.
    ["a: ${OTHER}", false],
    ["", false],
    // Another key that only starts with the same letters is not a use.
    ["a: ${APP_KEY_TWO}\nb: $APP_KEY_TWO", false],
    ["a: ${APP_KEY_TWO:-x}\nb: ${APP_KEY}", true],
    // `$$` is compose's escape for a literal `$`: not a use.
    ["a: $${APP_KEY}\nb: ${APP_KEY:-x}", false],
  ]
  for (const [compose, expected] of cases) {
    assertEquals(composeNeedsKey(compose, "APP_KEY"), expected, compose)
  }
})

Deno.test("assertRequiredStackKeys: lists every missing key under its stack and names both env files", () => {
  const err = assertThrows(
    () =>
      assertRequiredStackKeys(
        { ONE_TOKEN: "set", TWO_URL: "set" },
        [
          {
            stack: "one",
            keys: ["ONE_TOKEN", "ONE_SECRET", "ONE_USER"],
            compose: "a: ${ONE_TOKEN}\nb: ${ONE_SECRET}\nc: $ONE_USER",
          },
          { stack: "two", keys: ["TWO_URL"], compose: "a: ${TWO_URL}" },
          { stack: "three", keys: ["THREE_KEY"], compose: "a: ${THREE_KEY:?set it}" },
        ],
        "/p/servers/s/.env",
        "/p/.env.root",
      ),
    UserError,
  )
  assertStringIncludes(err.message, "\n  one: ONE_SECRET, ONE_USER\n  three: THREE_KEY\n")
  assertEquals(err.message.includes("two:"), false, err.message)
  assertEquals(err.message.includes("ONE_TOKEN"), false, err.message)
  assertStringIncludes(err.message, "/p/servers/s/.env")
  assertStringIncludes(err.message, "/p/.env.root")
})

Deno.test("assertRequiredStackKeys: a blank export KEY= line counts as missing although envs sets the key (#458)", () => {
  // The deploy appends no envs key the .env already sets, so compose gets the blank.
  const env = Object.fromEntries(parseEnv("export APP_KEY=\n").map((e) => [e.key, e.value]))
  assertThrows(
    () =>
      assertRequiredStackKeys(
        env,
        [{ stack: "app", keys: ["APP_KEY"], compose: "a: ${APP_KEY}", envs: { APP_KEY: "x" } }],
        "/p/servers/s/.env",
        ROOT_ENV_PATH,
      ),
    UserError,
  )
})

Deno.test("assertRequiredStackKeys: a key with a blank or whitespace-only value counts as missing", () => {
  for (const value of ["", "   "]) {
    assertThrows(
      () =>
        assertRequiredStackKeys(
          { APP_KEY: value },
          [{ stack: "app", keys: ["APP_KEY"], compose: "a: ${APP_KEY}" }],
          "/p/servers/s/.env",
          "/p/.env.root",
        ),
      UserError,
      "app: APP_KEY",
    )
  }
})

Deno.test("assertRequiredStackKeys: a missing key that the compose file always gives a fallback, or never uses, is not reported", () => {
  assertRequiredStackKeys(
    {},
    [{
      stack: "app",
      keys: ["APP_CPU_LIMIT", "APP_HOOK_USER"],
      compose: "cpus: ${APP_CPU_LIMIT:-0.5}",
    }],
    "/p/servers/s/.env",
    "/p/.env.root",
  )
})

Deno.test("assertRequiredStackKeys: a key that any stack sets in its config.json envs is not reported for any stack, since all share one .env", () => {
  const compose = "a: ${SITE_NAME}"
  assertRequiredStackKeys(
    {},
    [
      { stack: "site", keys: ["SITE_NAME"], compose, envs: { SITE_NAME: "one" } },
      { stack: "site-two", keys: ["SITE_NAME"], compose },
    ],
    "/p/servers/s/.env",
    "/p/.env.root",
  )
})

Deno.test("assertRequiredStackKeys: a key blank in the server env is missing even when a stack's config.json envs set it, since the deploy keeps the blank line", () => {
  assertThrows(
    () =>
      assertRequiredStackKeys(
        { SITE_NAME: "" },
        [{
          stack: "site",
          keys: ["SITE_NAME"],
          compose: "a: ${SITE_NAME}",
          envs: { SITE_NAME: "x" },
        }],
        "/p/servers/s/.env",
        "/p/.env.root",
      ),
    UserError,
    "site: SITE_NAME",
  )
})

Deno.test("composeNeedsKey: a large compose file full of unclosed ${KEY is scanned in well under a second, and a later $KEY still counts", () => {
  const compose = "a: ${APP_KEY ".repeat(20_000) + "\nb: $APP_KEY"
  const started = performance.now()
  assertEquals(composeNeedsKey(compose, "APP_KEY"), true)
  assertEquals(composeNeedsKey("${APP_KEY ".repeat(20_000), "APP_KEY"), false)
  const elapsed = performance.now() - started
  assert(elapsed < 250, `took ${Math.round(elapsed)} ms`)
})
