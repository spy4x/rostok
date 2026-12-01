import { assert, assertEquals, assertNotEquals } from "@std/assert"
import { parse } from "yaml"
import { CONFIG_HASH_LABEL, configHashCompose } from "./config-hash.ts"

const compose = (rules: string, datasources = "url: http://vm:8428") =>
  `services:
  vmalert:
    image: vmalert
    configs:
      - source: host-alerts
        target: /etc/alerts/host.yml
  grafana:
    image: grafana
    labels:
      - "traefik.enable=true"
    configs:
      - grafana-datasources
  victoria-metrics:
    image: vm
configs:
  host-alerts:
    content: |
      ${rules}
  grafana-datasources:
    content: |
      ${datasources}
  scrape:
    file: ./scrape.yml
`

/** Each service's label from the generated file, by service. */
async function labels(texts: string[], env: Record<string, string> = {}) {
  const out = await configHashCompose(texts, env)
  assert(out, "expected a generated compose file")
  const doc = parse(out) as { services: Record<string, { labels: Record<string, string> }> }
  return Object.fromEntries(
    Object.entries(doc.services).map(([name, def]) => [name, def.labels[CONFIG_HASH_LABEL]]),
  )
}

Deno.test("configHashCompose: changed config content changes only the label of the service that mounts it", async () => {
  const before = await labels([compose("expr: temp > 90")])
  const after = await labels([compose("expr: temp > 95")])
  assertNotEquals(after.vmalert, before.vmalert)
  assertEquals(after.grafana, before.grafana)
})

Deno.test("configHashCompose: unchanged config gives the same file, so compose recreates nothing", async () => {
  const env = { DOMAIN: "example.com" }
  assertEquals(
    await configHashCompose([compose("expr: up == 0")], env),
    await configHashCompose([compose("expr: up == 0")], { ...env }),
  )
})

Deno.test("configHashCompose: labels only services that mount an inline config", async () => {
  assertEquals(Object.keys(await labels([compose("x")])).sort(), ["grafana", "vmalert"])
  assertEquals(
    await configHashCompose([`services:\n  a:\n    image: a\nconfigs:\n  f:\n    file: ./f\n`], {}),
    undefined,
  )
})

Deno.test("configHashCompose: a changed env value the content interpolates changes the label", async () => {
  const text = [compose("x", `clients: \${XRAY_CLIENTS}`)]
  const before = await labels(text, { XRAY_CLIENTS: "[1]", OTHER: "a" })
  assertNotEquals((await labels(text, { XRAY_CLIENTS: "[2]", OTHER: "a" })).grafana, before.grafana)
  assertEquals((await labels(text, { XRAY_CLIENTS: "[1]", OTHER: "b" })).grafana, before.grafana)
})

Deno.test("configHashCompose: a per-server override's config content wins over the stack's", async () => {
  const override = `configs:\n  host-alerts:\n    content: |\n      expr: temp > 99\n`
  const base = await labels([compose("expr: temp > 90")])
  const overridden = await labels([compose("expr: temp > 90"), override])
  assertNotEquals(overridden.vmalert, base.vmalert)
  assertEquals(overridden.grafana, base.grafana)
})

Deno.test("configHashCompose: the generated file holds a hash, never the content", async () => {
  const out = await configHashCompose([compose("token: \${SECRET}")], { SECRET: "s3cr3t-value" })
  assert(out && !out.includes("s3cr3t-value") && !out.includes("token:"))
  assert(/"rostok\.config-hash": "[0-9a-f]{64}"/.test(out))
})

const mounts = `services:
  app:
    image: app
    volumes:
      - ./config.toml:/config.toml:ro
      - ./data:/data
      - named:/cache
      - /etc/hosts:/etc/hosts:ro
      - ../other/secret.txt:/secret.txt
      - \${CONF}:/conf
  long:
    image: long
    volumes:
      - type: bind
        source: ./nested/./rules.yml
        target: /rules.yml
  sidecar:
    image: sidecar
`

/** A reader over in-memory stack files; a name not in `files` reads as missing or a folder. */
function reader(files: Record<string, string>, asked: string[] = []) {
  return (path: string) => {
    asked.push(path)
    return Promise.resolve(path in files ? new TextEncoder().encode(files[path]) : undefined)
  }
}

Deno.test("configHashCompose: a changed bind-mounted stack file changes only the label of the service that mounts it", async () => {
  const files = { "config.toml": `password = "a"`, "nested/rules.yml": "r" }
  const before = await configHashCompose([mounts], {}, reader(files))
  const changed = await configHashCompose(
    [mounts],
    {},
    reader({ ...files, "config.toml": `password = "b"` }),
  )
  const parseLabels = (out?: string) => {
    assert(out, "expected a generated compose file")
    const doc = parse(out) as { services: Record<string, { labels: Record<string, string> }> }
    return Object.fromEntries(
      Object.entries(doc.services).map(([name, def]) => [name, def.labels[CONFIG_HASH_LABEL]]),
    )
  }
  assertEquals(Object.keys(parseLabels(before)).sort(), ["app", "long"])
  assertNotEquals(parseLabels(changed).app, parseLabels(before).app)
  assertEquals(parseLabels(changed).long, parseLabels(before).long)
})

Deno.test("configHashCompose: an unchanged bind-mounted stack file gives the same file, so compose recreates nothing", async () => {
  const files = { "config.toml": `password = "a"`, "nested/rules.yml": "r" }
  assertEquals(
    await configHashCompose([mounts], {}, reader(files)),
    await configHashCompose([mounts], {}, reader({ ...files })),
  )
})

Deno.test("configHashCompose: reads only plain ./ files inside the stack directory", async () => {
  const asked: string[] = []
  await configHashCompose([mounts], {}, reader({}, asked))
  assertEquals(asked.sort(), ["config.toml", "data", "nested/rules.yml"])
  // A folder or a missing file reads as undefined and labels nothing.
  assertEquals(await configHashCompose([mounts], {}, reader({})), undefined)
})

Deno.test("configHashCompose: a service with only an inline config keeps its label when files are read too", async () => {
  const text = compose("expr: temp > 90")
  assertEquals(await configHashCompose([text], {}, reader({})), await configHashCompose([text], {}))
})

const searxng = `services:
  searxng:
    image: searxng
    volumes:
      - \${PATH_APPS}/stacks/searxng/settings.yml:/etc/searxng/settings.yml:ro,z
  redis:
    image: redis
`

Deno.test("configHashCompose: a changed file mounted from \${PATH_APPS}/stacks/<name>/ changes the label (#643)", async () => {
  const before = await configHashCompose([searxng], {}, reader({ "settings.yml": "a" }), "searxng")
  const changed = await configHashCompose([searxng], {}, reader({ "settings.yml": "b" }), "searxng")
  assert(before?.includes(`"searxng"`) && !before.includes(`"redis"`), before)
  assertNotEquals(changed, before)
})

Deno.test("configHashCompose: never reads a mount that leaves the stack directory or interpolates", async () => {
  const text = `services:
  app:
    image: app
    volumes:
      - ./../secret.txt:/a
      - ./\${CONF}.toml:/b
      - \${PATH_APPS}/stacks/app/../other/secret.txt:/c
      - \${PATH_APPS}/stacks/app/\${CONF}:/d
      - \${PATH_APPS}/stacks/other/secret.txt:/e
      - \${PATH_APPS}/stacks/app/ok.yml:/f
      - $PATH_APPS/stacks/app/also.yml:/g
`
  const asked: string[] = []
  await configHashCompose([text], {}, reader({}, asked), "app")
  assertEquals(asked.sort(), ["also.yml", "ok.yml"])
})

Deno.test("configHashCompose: a compose file the yaml package rejects gives no label and a warning, never an error (#643)", async () => {
  const original = console.error
  const warnings: string[] = []
  console.error = (...args: unknown[]) => warnings.push(args.join(" "))
  try {
    const out = await configHashCompose(
      [compose("expr: temp > 90"), "services:\n  app: [\n"],
      {},
      reader({}),
      "broken",
    )
    assertEquals(out, undefined)
  } finally {
    console.error = original
  }
  assertEquals(warnings.length, 1)
  assert(warnings[0].includes("broken") && warnings[0].includes("config-hash"), warnings[0])
})

Deno.test("configHashCompose: the label of a bind-mounted file holds a hash, never the file", async () => {
  const out = await configHashCompose([mounts], {}, reader({ "config.toml": "s3cr3t-value" }))
  assert(out && !out.includes("s3cr3t-value") && !out.includes("config.toml"))
})
