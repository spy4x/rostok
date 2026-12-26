// Guards the self-hosted GitHub Actions runner stack.

import { assertEquals } from "@std/assert"
import { parse } from "yaml"
import { extractVolumePaths } from "../../cli/deploy/volumes.ts"
import { renderCompose } from "../compose-interpolate.ts"

interface Service {
  container_name: string
  image: string
  profiles?: string[]
  user?: string
  environment: string[]
  volumes: string[]
  restart: string
  shm_size?: string
  pids_limit?: string | number
  deploy?: {
    resources?: {
      limits?: {
        memory?: string
        cpus?: string
        pids?: number | string
      }
    }
  }
  security_opt?: string[]
  labels?: string[]
  depends_on?: unknown
}

const env: Record<string, string> = {
  VOLUMES_PATH: "/srv/volumes",
  GH_RUNNER_ORG_NAME: "example-org",
  GH_RUNNER_ACCESS_TOKEN: "ghp_testtoken",
}

/** Services of a stack's compose.yml as written, before interpolation. */
async function rawServices(stack: string): Promise<Record<string, Service>> {
  const text = await Deno.readTextFile(new URL(`../${stack}/compose.yml`, import.meta.url))
  return (parse(text) as { services: Record<string, Service> }).services
}

/** A service after interpolating compose.yml with `vars`. */
async function runner(vars: Record<string, string>, name = "gh-runner"): Promise<Service> {
  const compose = parse(await renderCompose("gh-runner", vars)) as {
    services: Record<string, Service>
  }
  return compose.services[name]
}

Deno.test("gh-runner compose.yml: defaults to ephemeral non-root org runner with pinned auto-update disabled", async () => {
  const service = await runner(env)
  assertEquals(service.container_name, "hl-gh-runner")
  assertEquals(service.image, "myoung34/github-runner:2.339.1")
  assertEquals(service.restart, "unless-stopped")
  assertEquals(service.user, undefined)
  assertEquals(service.labels, undefined)
  assertEquals(service.depends_on, undefined)

  for (
    const expected of [
      "RUNNER_SCOPE=org",
      "ORG_NAME=example-org",
      "REPO_URL=",
      "ACCESS_TOKEN=ghp_testtoken",
      "APP_ID=",
      "APP_PRIVATE_KEY=",
      "EPHEMERAL=true",
      "RUN_AS_ROOT=false",
      "RUNNER_NAME_PREFIX=hl-gh-runner",
      "RANDOM_RUNNER_SUFFIX=true",
      "LABELS=docker",
      "RUNNER_GROUP=",
      "RUNNER_WORKDIR=/srv/volumes/gh-runner",
      "DISABLE_AUTO_UPDATE=true",
    ]
  ) {
    assertEquals(service.environment.includes(expected), true, `missing env: ${expected}`)
  }
})

Deno.test("gh-runner compose.yml: supports repo scope and GitHub App auth", async () => {
  const service = await runner({
    VOLUMES_PATH: "/srv/volumes",
    GH_RUNNER_SCOPE: "repo",
    GH_RUNNER_REPO_URL: "https://github.com/example-org/private-repo",
    GH_RUNNER_APP_ID: "123456",
    GH_RUNNER_APP_PRIVATE_KEY: "test-private-key",
    GH_RUNNER_EPHEMERAL: "false",
    GH_RUNNER_LABELS: "docker,heavy",
    GH_RUNNER_GROUP: "private-ci",
    GH_RUNNER_NAME_PREFIX: "ci-box",
  })

  for (
    const expected of [
      "RUNNER_SCOPE=repo",
      "ORG_NAME=",
      "REPO_URL=https://github.com/example-org/private-repo",
      "ACCESS_TOKEN=",
      "APP_ID=123456",
      "APP_PRIVATE_KEY=test-private-key",
      "EPHEMERAL=false",
      "RUN_AS_ROOT=false",
      "RUNNER_NAME_PREFIX=ci-box",
      "LABELS=docker,heavy",
      "RUNNER_GROUP=private-ci",
    ]
  ) {
    assertEquals(service.environment.includes(expected), true, `missing env: ${expected}`)
  }
})

Deno.test("gh-runner compose.yml: applies deploy limits including pids, matching workdir mount, and security_opt", async () => {
  const service = await runner(env)
  assertEquals(service.pids_limit, undefined)
  assertEquals(service.volumes, [
    "/var/run/docker.sock:/var/run/docker.sock",
    "/srv/volumes/gh-runner:/srv/volumes/gh-runner:z",
  ])
  assertEquals(service.shm_size, "2G")
  assertEquals(service.deploy?.resources?.limits, {
    memory: "8G",
    cpus: "4",
    pids: 2048,
  })
  assertEquals(service.security_opt, [
    "no-new-privileges:true",
    "label=type:container_runtime_t",
    "label=level:s0",
  ])

  const custom = await runner({
    ...env,
    GH_RUNNER_MEM_LIMIT: "12G",
    GH_RUNNER_CPUS: "6",
    GH_RUNNER_PIDS_LIMIT: "4096",
    GH_RUNNER_SHM_SIZE: "4G",
  })
  assertEquals(custom.pids_limit, undefined)
  assertEquals(custom.shm_size, "4G")
  assertEquals(custom.deploy?.resources?.limits, {
    memory: "12G",
    cpus: "6",
    pids: 4096,
  })
})

Deno.test("gh-runner compose.yml: gh-runner-2 is opt-in with its own matching workdir, non-root execution, and prefix", async () => {
  const services = await rawServices("gh-runner")
  const base = services["gh-runner"]
  const second = services["gh-runner-2"]
  assertEquals(second.container_name, "hl-gh-runner-2")
  assertEquals(second.profiles, ["gh-runner-2"])
  assertEquals(second.image, base.image)
  assertEquals(second.restart, base.restart)
  assertEquals(second.pids_limit, undefined)
  assertEquals(second.deploy, base.deploy)
  assertEquals(second.security_opt, base.security_opt)
  assertEquals(second.labels, undefined)
  assertEquals(second.depends_on, undefined)

  const composeText = await Deno.readTextFile(new URL("./compose.yml", import.meta.url))
  assertEquals(extractVolumePaths([composeText], env), [
    "/srv/volumes/gh-runner",
    "/srv/volumes/gh-runner-2",
  ])

  const rendered = await runner(env, "gh-runner-2")
  assertEquals(rendered.volumes, [
    "/var/run/docker.sock:/var/run/docker.sock",
    "/srv/volumes/gh-runner-2:/srv/volumes/gh-runner-2:z",
  ])
  assertEquals(rendered.environment.includes("RUN_AS_ROOT=false"), true)
  assertEquals(rendered.environment.includes("RUNNER_WORKDIR=/srv/volumes/gh-runner-2"), true)
  assertEquals(rendered.environment.includes("RUNNER_NAME_PREFIX=hl-gh-runner-2"), true)
})

Deno.test("gh-runner compose.yml: does not collide with ci-agent or woodpecker", async () => {
  const mine = await rawServices("gh-runner")
  for (const other of ["ci-agent", "woodpecker"]) {
    const theirs = await rawServices(other)
    assertEquals(Object.keys(mine).filter((name) => name in theirs), [])
    const names = new Set(Object.values(theirs).map((s) => s.container_name))
    assertEquals(Object.values(mine).filter((s) => names.has(s.container_name)), [])
  }
})
