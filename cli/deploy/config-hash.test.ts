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
