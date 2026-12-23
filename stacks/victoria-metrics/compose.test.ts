// Guards who can read the stack's stores, which take no password, and how long they keep data
// (spy4x/rostok#470).

import { assertEquals } from "@std/assert"
import { parse } from "yaml"

interface Network {
  external?: boolean
  internal?: boolean
  name?: string
}

interface Compose {
  networks: Record<string, Network | null>
  services: Record<string, { networks?: string[]; command?: string[]; ports?: string[] }>
}

const compose = parse(
  await Deno.readTextFile(new URL("./compose.yml", import.meta.url)),
) as Compose

/** Services whose `networks` list holds `network`. */
function on(network: string): string[] {
  return Object.keys(compose.services)
    .filter((s) => compose.services[s].networks?.includes(network))
    .toSorted()
}

Deno.test("victoria-metrics: no network of the stack is shared with other stacks", () => {
  // The old file aliased `default` to the external `proxy` network, so every container on it could
  // query both stores. Now a container reaches them only when someone attaches it on purpose.
  // `alerts` and `grafana` are the stack's own too, left non-internal for ntfy and the host port.
  assertEquals(compose.networks, {
    metrics: { internal: true },
    logs: { internal: true },
    alerts: null,
    grafana: null,
  })
})

Deno.test("victoria-metrics: every service lists its networks", () => {
  // A service without `networks` joins the project's default network, which the list must avoid.
  for (const [name, service] of Object.entries(compose.services)) {
    assertEquals(Array.isArray(service.networks), true, name)
  }
})

Deno.test("victoria-metrics: only promtail and Grafana reach VictoriaLogs", () => {
  // Grafana asks for a password; promtail only writes.
  assertEquals(compose.services["victoria-logs"].networks, ["logs"])
  assertEquals(on("logs"), ["grafana", "promtail", "victoria-logs"])
})

Deno.test("victoria-metrics: vmagent reaches VictoriaMetrics and both exporters", () => {
  assertEquals(on("metrics"), [
    "cadvisor",
    "grafana",
    "node-exporter",
    "victoria-metrics",
    "vmagent",
    "vmalert",
  ])
})

Deno.test("victoria-metrics: neither store is on a network that leaves the host", () => {
  // `alerts` and `grafana` are not internal, so no store may join them.
  assertEquals(on("alerts"), ["alertmanager", "vmalert"])
  assertEquals(on("grafana"), ["grafana"])
})

Deno.test("victoria-metrics: both stores keep data for 14 days", () => {
  // A number without a unit is months: `--retentionPeriod=14` kept data for 14 months.
  for (const store of ["victoria-metrics", "victoria-logs"]) {
    const flags = compose.services[store].command?.filter((f) => f.startsWith("--retentionPeriod"))
    assertEquals(flags, ["--retentionPeriod=14d"], store)
  }
})

interface Service {
  volumes?: string[]
  security_opt?: string[]
  command?: string[]
}

const services = compose.services as Record<string, Service>

/** Host-system paths an SELinux-enforcing Docker refuses to relabel, or must never relabel. */
const HOST_PATHS = ["/", "/proc", "/sys", "/var/run", "/var/lib/docker", "/var/log"]

Deno.test("victoria-metrics: no host-system mount asks Docker to relabel it", () => {
  // `:z` on `/`, `/sys` or `/var/log` stops the container on an SELinux host (spy4x/rostok#580).
  for (const [name, service] of Object.entries(services)) {
    for (const volume of service.volumes ?? []) {
      const [source, , mode = ""] = volume.split(":")
      const host = HOST_PATHS.some((p) => source === p || source.startsWith(`${p}/`))
      if (host) assertEquals(/\bz\b|\bZ\b/.test(mode), false, `${name}: ${volume}`)
    }
  }
})

Deno.test("victoria-metrics: containers reading host files run unlabelled", () => {
  for (const name of ["node-exporter", "cadvisor", "promtail"]) {
    assertEquals(services[name].security_opt?.includes("label=disable"), true, name)
  }
})

Deno.test("victoria-metrics: cAdvisor watches Docker containers only", () => {
  // Walking every cgroup of a workstation got it killed and timed out every scrape.
  assertEquals(services.cadvisor.command?.includes("--docker_only=true"), true)
})

Deno.test("victoria-metrics: Grafana listens on loopback unless told otherwise", () => {
  // Grafana has no route through Traefik; a port open on every interface would publish it.
  assertEquals(compose.services.grafana.ports, [
    "${VICTORIA_METRICS_GRAFANA_PORT:-127.0.0.1:3000}:3000",
  ])
})

Deno.test("victoria-metrics: no service but Grafana publishes a port or uses the host network", () => {
  // Neither store asks for a password: a host port or `network_mode: host` exposes it again
  // (spy4x/rostok#511). Grafana's loopback port is guarded by the test above.
  for (const [name, service] of Object.entries(compose.services)) {
    const s = service as { ports?: unknown; network_mode?: unknown }
    if (name !== "grafana") assertEquals(s.ports, undefined, `${name}: ports`)
    assertEquals(s.network_mode, undefined, `${name}: network_mode`)
  }
})

/**
 * The `-promscrape.config` paths a compose `command` passes, in the `-flag=path` and the
 * `-flag path` form, from a list or from a string compose splits on spaces.
 */
export function scrapeConfigs(command: string[] | string | undefined): string[] {
  const args = typeof command === "string" ? command.trim().split(/\s+/) : command ?? []
  const paths: string[] = []
  args.forEach((arg, i) => {
    const m = arg.match(/^--?promscrape\.config(?:=(.*))?$/)
    if (m) paths.push(m[1] ?? args[i + 1] ?? "")
  })
  return paths
}

Deno.test("scrapeConfigs: reads the flag in both forms, from a list or a string", () => {
  assertEquals(scrapeConfigs(["-promscrape.config=/a.yml", "-x=1"]), ["/a.yml"])
  assertEquals(scrapeConfigs(["--promscrape.config", "/b.yml"]), ["/b.yml"])
  assertEquals(scrapeConfigs("-x=1 -promscrape.config /c.yml"), ["/c.yml"])
  assertEquals(scrapeConfigs(["-promscrape.configCheckInterval=1m"]), [])
  assertEquals(scrapeConfigs(undefined), [])
})

Deno.test("victoria-metrics: the sample scrape.yml scrapes vmagent itself", async () => {
  // vmagent is the only scraper: without its own metrics nothing shows that it dropped samples or
  // fell behind on remote write.
  const readme = await Deno.readTextFile(new URL("./README.md", import.meta.url))
  const block = readme.slice(readme.indexOf("`scrape.yml`, the scrape targets:"))
  const start = block.indexOf("```yaml") + 7
  const yaml = block.slice(start, block.indexOf("```", start))
  const scrape = parse(yaml) as {
    scrape_configs: { job_name: string; static_configs: { targets: string[] }[] }[]
  }
  const job = scrape.scrape_configs.find((j) => j.job_name === "vmagent")
  assertEquals(job?.static_configs.flatMap((c) => c.targets), ["hl-vmagent:8429"])
})

Deno.test("victoria-metrics: only vmagent scrapes, so each target is stored once", () => {
  // VictoriaMetrics loaded the same `scrape.yml`, so every sample was scraped and written twice.
  for (const name of Object.keys(compose.services)) {
    const want = name === "vmagent" ? ["/etc/vmagent/prometheus.yml"] : []
    assertEquals(scrapeConfigs(compose.services[name].command), want, name)
  }
  assertEquals(
    compose.services.vmagent.command?.includes(
      "-remoteWrite.url=http://hl-victoria-metrics:8428/api/v1/write",
    ),
    true,
  )
})

Deno.test("victoria-metrics: vmalert reads the host rules and the server's own rule files", () => {
  const rules = compose.services.vmalert.command?.filter((f) => f.startsWith("-rule="))
  assertEquals(rules, ["-rule=/etc/vmalert/host.yml", "-rule=/etc/vmalert/extra/*.yml"])
})

Deno.test("victoria-metrics: an ntfy title falls back to the project label", () => {
  // A Seed project ships series with `project` and no `server`, so its alerts arrived titled
  // ": ApiErrors" (spy4x/rostok#592).
  const env = (compose.services.alertmanager as { environment?: string[] }).environment ?? []
  const query = env.find((e) => e.startsWith("NTFY_TEMPLATE="))?.slice("NTFY_TEMPLATE=".length)
  const title = new URLSearchParams(query).get("t") ?? ""
  assertEquals(
    title,
    "{{or (index .alerts 0).labels.server (index .alerts 0).labels.project}}: " +
      '{{(index .alerts 0).labels.alertname}}{{if eq .status "resolved"}} resolved{{end}}',
  )
})

Deno.test("victoria-metrics: TargetDown names the project of a series", async () => {
  // `up == 0` matches a project's own scrape jobs too, which carry `project` and no `server`.
  const text = await Deno.readTextFile(new URL("./compose.yml", import.meta.url))
  const rule = text.slice(
    text.indexOf("alert: TargetDown"),
    text.indexOf("alert: HostDiskSpaceLow"),
  )
  assertEquals(rule.includes('summary: "{{ or $$labels.server $$labels.project }}: '), true, rule)
  // Two projects firing the same alert at once arrive as two pushes, each titled by its project.
  assertEquals(text.includes("group_by: [alertname, server, project]"), true)
})

/** The value of a `--flag=value` in a service's command, with compose's `$$` read as `$`. */
function flag(service: string, name: string): string | undefined {
  const arg = services[service].command?.find((f) => f.startsWith(`--${name}=`))
  return arg?.slice(name.length + 3).replaceAll("$$", "$")
}

/** The README's sample config file that follows `heading`. */
async function sample<T>(heading: string): Promise<T> {
  const readme = await Deno.readTextFile(new URL("./README.md", import.meta.url))
  const block = readme.slice(readme.indexOf(heading))
  const start = block.indexOf("```yaml") + 7
  return parse(block.slice(start, block.indexOf("```", start))) as T
}

Deno.test("victoria-metrics: cAdvisor comes from the registry that has Docker 29 support", async () => {
  // v0.49.2 on gcr.io speaks Docker API 1.24: Docker 29 refuses it, so cAdvisor exported no
  // container while its target stayed up. Newer images are on ghcr.io only, tagged without a `v`.
  const image = (services.cadvisor as { image?: string }).image
  assertEquals(image, "ghcr.io/google/cadvisor:${VICTORIA_METRICS_CADVISOR_IMAGE_TAG:-0.61.1}")
  const { default: meta } = await import("./+meta.ts")
  const tag = meta.variables.find((v) => v.key === "VICTORIA_METRICS_CADVISOR_IMAGE_TAG")
  assertEquals(tag?.default, "0.61.1")
})

Deno.test("victoria-metrics: cAdvisor exports the compose labels and no other label", () => {
  // Every other container label would be stored with each series. `scrape.yml` filters on these.
  assertEquals(flag("cadvisor", "store_container_labels"), "false")
  assertEquals(flag("cadvisor", "whitelisted_container_labels")?.split(","), [
    "com.docker.compose.project",
    "com.docker.compose.service",
    "com.docker.compose.project.working_dir",
  ])
})

Deno.test("victoria-metrics: cAdvisor skips the load and pressure metrics nobody reads", () => {
  const disabled = flag("cadvisor", "disable_metrics")?.split(",") ?? []
  assertEquals(["cpuLoad", "pressure"].filter((m) => !disabled.includes(m)), [])
})

Deno.test("victoria-metrics: cAdvisor reads and is scraped every 30 seconds", async () => {
  assertEquals(flag("cadvisor", "housekeeping_interval"), "30s")
  const scrape = await sample<{ scrape_configs: { job_name: string; scrape_interval?: string }[] }>(
    "`scrape.yml`, the scrape targets:",
  )
  const job = scrape.scrape_configs.find((j) => j.job_name === "cadvisor")
  assertEquals(job?.scrape_interval, "30s")
})

Deno.test("victoria-metrics: the sample scrape.yml drops containers of no compose project", async () => {
  const scrape = await sample<
    { scrape_configs: { job_name: string; metric_relabel_configs?: unknown }[] }
  >("`scrape.yml`, the scrape targets:")
  const job = scrape.scrape_configs.find((j) => j.job_name === "cadvisor")
  assertEquals(job?.metric_relabel_configs, [
    { action: "drop", if: '{name!="",container_label_com_docker_compose_project=""}' },
  ])
})

Deno.test("victoria-metrics: node-exporter skips container interfaces and keeps the others", () => {
  // Each container's short-lived `veth*` left its own set of series behind.
  for (
    const name of [
      "collector.netdev.device-exclude",
      "collector.netclass.ignored-devices",
      "collector.arp.device-exclude",
    ]
  ) {
    const skipped = new RegExp(flag("node-exporter", name) ?? "^$")
    const devices = ["veth1a2b3c4", "br-0123456789ab", "eth0", "enp5s0", "wg0", "docker0", "br-lan"]
    assertEquals(devices.filter((d) => skipped.test(d)), ["veth1a2b3c4", "br-0123456789ab"], name)
  }
})

Deno.test("victoria-metrics: both stores write recent data to disk once a minute", () => {
  // The default of 5 seconds wrote small files to the SSD all day.
  for (const store of ["victoria-metrics", "victoria-logs"]) {
    assertEquals(flag(store, "inmemoryDataFlushInterval"), "60s", store)
  }
})

interface Promtail {
  positions: { filename: string }
  scrape_configs: { docker_sd_configs: { filters?: { name: string; values: string[] }[] }[] }[]
}

Deno.test("victoria-metrics: promtail's positions survive a recreated container", async () => {
  // In the container's own layer they were lost, and every log was read and stored again. The
  // mount is a directory: promtail replaces the file by rename, which a mounted file refuses.
  const promtail = await sample<Promtail>("`promtail.yml`, docker container logs")
  assertEquals(promtail.positions.filename, "/var/lib/promtail/positions.yaml")
  assertEquals(
    services.promtail.volumes?.includes(
      "${VOLUMES_PATH}/victoria-metrics/promtail:/var/lib/promtail:z",
    ),
    true,
  )
})

Deno.test("victoria-metrics: the sample promtail.yml reads compose projects only", async () => {
  // Only `filters` keep promtail off a container: a relabel `keep` rule still attaches to it.
  const promtail = await sample<Promtail>("`promtail.yml`, docker container logs")
  const filters = promtail.scrape_configs.flatMap((j) => j.docker_sd_configs.map((d) => d.filters))
  assertEquals(filters, [[{ name: "label", values: ["com.docker.compose.project"] }]])
})

Deno.test("victoria-metrics: an alert fires when cAdvisor answers but reports no container", () => {
  // TargetDown cannot see it: `up` stays 1. The join holds without a `server` label.
  const { content } = (compose as unknown as { configs: Record<string, { content: string }> })
    .configs["host-alerts"]
  const { groups } = parse(content) as {
    groups: { rules: { alert: string; expr: string; for: string }[] }[]
  }
  const rule = groups[0].rules.find((r) => r.alert === "ContainerMetricsMissing")
  assertEquals(
    [rule?.expr, rule?.for],
    [
      'up{job="cadvisor"} == 1 unless on(server, project, job, instance) container_last_seen{name!=""}',
      "10m",
    ],
  )
})
