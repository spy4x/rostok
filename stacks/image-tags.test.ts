// Every catalog image takes its tag from its own variable, `image: repo:${<STACK>_<SERVICE>_IMAGE_TAG:-<default>}`,
// in the one shape `rostok stack add` and `rostok images` discover (cli/images/compose-images.ts).
// An image with a hardcoded tag, no tag, or a variable shared with another service cannot be
// pinned or updated on its own, so the test fails on it. A service built from a Dockerfile whose
// `FROM` tag is a build argument passed as `${VAR:-default}` follows the same naming rule.

import { assert, assertEquals } from "@std/assert"
import { parse } from "yaml"
import { composeDockerfiles, parseComposeImages } from "../cli/images/compose-images.ts"

const stacksDir = new URL("./", import.meta.url)

// Tag variables named before the `_IMAGE_TAG` convention. Renaming them would drop the value a
// user already set in a server's `.env`, and the next deploy would switch image.
const LEGACY_NAMES = new Set(["CALDIY_VERSION", "IMMICH_VERSION"])

// Images whose tag is derived from another service's variable on purpose, by stack/service.
const DERIVED = new Map([
  // Immich requires the machine-learning image on the same release as the server, so it reads
  // the server's IMMICH_VERSION with the `-cuda` suffix instead of a variable of its own.
  ["immich/machine-learning", "${IMMICH_VERSION:-v4}-cuda"],
  // solidtime runs one image three times (web, scheduler, queue), and all three must be the same
  // release.
  ["solidtime/solidtime-scheduler", "${SOLIDTIME_IMAGE_TAG:-0.23.0}"],
  ["solidtime/solidtime-queue", "${SOLIDTIME_IMAGE_TAG:-0.23.0}"],
  // Both ci-agent lanes run the same Woodpecker agent image tag.
  ["ci-agent/ci-agent-extra", "${CI_AGENT_IMAGE_TAG:-v3.19.0}"],
  // Both gh-runner services run the same GitHub Actions runner image tag.
  ["gh-runner/gh-runner-2", "${GH_RUNNER_IMAGE_TAG:-2.339.1}"],
])

interface Service {
  image?: unknown
  build?: unknown
}

/** Stack directory names that have a compose.yml, sorted. */
function stacksWithCompose(): string[] {
  const names: string[] = []
  for (const entry of Deno.readDirSync(stacksDir)) {
    if (!entry.isDirectory) continue
    try {
      Deno.statSync(new URL(`./${entry.name}/compose.yml`, stacksDir))
      names.push(entry.name)
    } catch {
      // a stack without containers (deepseek-harness runs under systemd)
    }
  }
  return names.sort()
}

/** The problems with the image lines of one compose file; empty when it follows the rule. */
function tagProblems(
  stack: string,
  composeText: string,
  dockerfiles: ReadonlyMap<string, string> = new Map(),
): string[] {
  const services = (parse(composeText) as { services?: Record<string, Service> }).services ?? {}
  const prefix = `${stack.toUpperCase().replaceAll("-", "_")}_`
  const discovered = new Map(
    parseComposeImages(composeText, dockerfiles).map((i) => [i.variable, i]),
  )
  const seen = new Map<string, string>()
  const problems: string[] = []
  for (const [name, service] of Object.entries(services)) {
    const image = service?.image
    if (typeof image !== "string") {
      // Built from the stack's own Dockerfile: no registry, so no tag to pin.
      if (service?.build === undefined) problems.push(`${name}: no image and no build`)
      continue
    }
    const derived = DERIVED.get(`${stack}/${name}`)
    if (derived !== undefined) {
      if (!image.endsWith(`:${derived}`)) problems.push(`${name}: expected tag ${derived}`)
      continue
    }
    const variable = /:\$\{([A-Za-z0-9_]+)[:-]/.exec(image)?.[1]
    if (!variable || !discovered.has(variable) || !image.trim().endsWith("}")) {
      problems.push(`${name}: tag of "${image}" is not one variable with a default`)
      continue
    }
    if (!variable.startsWith(prefix)) problems.push(`${name}: ${variable} lacks ${prefix}`)
    if (!variable.endsWith("_IMAGE_TAG") && !LEGACY_NAMES.has(variable)) {
      problems.push(`${name}: ${variable} does not end in _IMAGE_TAG`)
    }
    const other = seen.get(variable)
    if (other) problems.push(`${name}: ${variable} is shared with ${other}`)
    seen.set(variable, name)
  }
  // The rest were found through a built service's build argument and its Dockerfile's FROM.
  for (const { variable, image } of discovered.values()) {
    if (seen.has(variable)) continue
    if (!variable.startsWith(prefix)) problems.push(`${image} base: ${variable} lacks ${prefix}`)
    if (!variable.endsWith("_IMAGE_TAG")) {
      problems.push(`${image} base: ${variable} does not end in _IMAGE_TAG`)
    }
  }
  return problems
}

/** The Dockerfiles of a stack's built services, by path relative to the stack directory. */
function readDockerfiles(stack: string, composeText: string): Map<string, string> {
  return new Map(
    composeDockerfiles(composeText).map((
      path,
    ) => [path, Deno.readTextFileSync(new URL(`./${stack}/${path}`, stacksDir))]),
  )
}

Deno.test("image tags: a hardcoded, missing or shared tag is reported", () => {
  const compose = (images: string[]) =>
    `services:\n${images.map((image, i) => `  s${i}:\n    image: "${image}"\n`).join("")}`
  assertEquals(tagProblems("demo", compose(["demo/app:${DEMO_IMAGE_TAG:-latest}"])), [])
  assertEquals(tagProblems("demo", compose(["demo/app:1.2.3"])).length, 1)
  assertEquals(tagProblems("demo", compose(["demo/app"])).length, 1)
  assertEquals(tagProblems("demo", compose(["demo/app:${DEMO_IMAGE_TAG}"])).length, 1)
  assertEquals(tagProblems("demo", compose(["demo/app:${DEMO_IMAGE_TAG:-}"])).length, 1)
  assertEquals(tagProblems("demo", compose(["demo/app:${DEMO_IMAGE_TAG:?unset}"])).length, 1)
  assertEquals(tagProblems("demo", compose(["demo/app:${OTHER_IMAGE_TAG:-1}"])).length, 1)
  assertEquals(
    tagProblems(
      "demo",
      compose(["demo/a:${DEMO_IMAGE_TAG:-1}", "demo/b:${DEMO_IMAGE_TAG:-1}"]),
    ).length,
    1,
  )
  assertEquals(tagProblems("demo", "services:\n  s:\n    restart: always\n").length, 1)
  assertEquals(tagProblems("demo", "services:\n  s:\n    build: .\n"), [])
})

Deno.test("image tags: a built service's base image tag variable is held to the same naming rule", () => {
  const built = (variable: string) =>
    `services:\n  s:\n    build:\n      context: .\n      args:\n        TAG: \${${variable}:-1}\n`
  const dockerfiles = new Map([["Dockerfile", "ARG TAG\nFROM demo/base:${TAG}\n"]])
  assertEquals(tagProblems("demo", built("DEMO_BASE_IMAGE_TAG"), dockerfiles), [])
  assertEquals(tagProblems("demo", built("OTHER_BASE_IMAGE_TAG"), dockerfiles).length, 1)
  assertEquals(tagProblems("demo", built("DEMO_BASE_VERSION"), dockerfiles).length, 1)
})

Deno.test("image tags: the playwright and open-webui base images are discovered through their Dockerfiles", () => {
  for (
    const [stack, variable] of [
      ["playwright", "PLAYWRIGHT_IMAGE_TAG"],
      ["open-webui", "OPEN_WEBUI_MCPO_IMAGE_TAG"],
    ]
  ) {
    const text = Deno.readTextFileSync(new URL(`./${stack}/compose.yml`, stacksDir))
    const variables = parseComposeImages(text, readDockerfiles(stack, text)).map((i) => i.variable)
    assert(variables.includes(variable), `${stack}: ${variable} not in ${variables}`)
  }
})

const stacks = stacksWithCompose()

Deno.test("image tags: the catalog has compose files to check", () => {
  assert(stacks.length > 10)
})

for (const stack of stacks) {
  Deno.test(`${stack} compose.yml: every image tag is its own variable`, async () => {
    const text = await Deno.readTextFile(new URL(`./${stack}/compose.yml`, stacksDir))
    assertEquals(tagProblems(stack, text, readDockerfiles(stack, text)), [])
  })
}
