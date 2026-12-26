# Catalog

The `stacks/` directory. Every entry is a generic, reusable
self-hosted service.

The catalog is what the `rostok` CLI bundles. Users browse it with
`rostok stack list`. Every stack has a `+meta.ts`.

Before you expose a stack, check its row in the [security matrix](security-matrix.md). How the
monitoring stacks work together: [monitoring](monitoring.md).

## Categories

### Proxy & TLS

- [traefik](../../stacks/traefik/README.md) — reverse proxy with
  auto-TLS via Let's Encrypt
- [cloudflared](../../stacks/cloudflared/README.md) — secure Cloudflare
  tunnel for boxes without a public IP
- [nginx](../../stacks/nginx/README.md) — reverse proxy (alternative
  to Traefik)
- [pangolin](../../stacks/pangolin/README.md) — tunnel broker
  (alternative to Cloudflare Tunnel)

### Auth

- [authelia](../../stacks/authelia/README.md) — SSO provider (single
  sign-on for all services)

### Monitoring

- [gatus](../../stacks/gatus/README.md) — health checks + status page
- [glitchtip](../../stacks/glitchtip/README.md) — error tracking for apps with a Sentry SDK
- [healthchecks](../../stacks/healthchecks/README.md) — cron-based
  health monitoring
- [ntfy](../../stacks/ntfy/README.md) — push notifications / alerting
- [victoria-metrics](../../stacks/victoria-metrics/README.md) — metrics, logs, alerts to ntfy and
  Grafana (VictoriaMetrics + VictoriaLogs)
- [watchtower](../../stacks/watchtower/README.md) — automatic container
  updates
- [zond](../../stacks/zond/README.md) — internal health probe bridge
  (companion to Gatus)

### Data

- [vaultwarden](../../stacks/vaultwarden/README.md) — password manager
  (Bitwarden-compatible)
- [immich](../../stacks/immich/README.md) — photo/video backup (Google
  Photos alternative)
- [jellyfin](../../stacks/jellyfin/README.md) — media server (Plex
  alternative)
- [audiobookshelf](../../stacks/audiobookshelf/README.md) — audiobook +
  podcast server
- [filebrowser](../../stacks/filebrowser/README.md) — web-based file
  manager (archived upstream; use quantum-filebrowser)
- [quantum-filebrowser](../../stacks/quantum-filebrowser/README.md) —
  web-based file manager, the maintained File Browser fork
- [metube](../../stacks/metube/README.md) — YouTube/bandcamp downloader,
  behind an Authelia sign-in

### Communication

- [stalwart](../../stacks/stalwart/README.md) — mail server (SMTP,
  IMAP, JMAP)
- [bulwark](../../stacks/bulwark/README.md) — JMAP webmail UI (frontend
  for Stalwart)
- [caldav-mcp](../../stacks/caldav-mcp/README.md) — CalDAV/cardDAV
  bridge for AI agents
- [email-mcp](../../stacks/email-mcp/README.md) — email bridge for AI
  agents, behind a guard that asks for a token and allows no delete

### Dev

- [gitea](../../stacks/gitea/README.md) — self-hosted Git (GitHub
  alternative)
- [github-mirror](../../stacks/github-mirror/README.md) — mirrors
  every GitHub repository of one account into Gitea
- [woodpecker](../../stacks/woodpecker/README.md) — CI/CD pipeline
- [ci-agent](../../stacks/ci-agent/README.md) — extra
  Woodpecker agent on a second machine
- [gh-runner](../../stacks/gh-runner/README.md) — self-hosted
  ephemeral GitHub Actions runner for private orgs or repos
- [docker-registry](../../stacks/docker-registry/README.md) — private
  Docker image registry
- [docker-sock-proxy](../../stacks/docker-sock-proxy/README.md) —
  restricted Docker socket proxy
- [playwright](../../stacks/playwright/README.md) — headless browser
  for testing
- [github-mcp](../../stacks/github-mcp/README.md) — GitHub bridge for
  AI agents
- [google-maps-mcp](../../stacks/google-maps-mcp/README.md) — Google
  Maps bridge for AI agents

### Productivity

- [home-assistant](../../stacks/home-assistant/README.md) — smart-home
  hub
- [open-webui](../../stacks/open-webui/README.md) — chat UI for local
  LLMs
- [ollama](../../stacks/ollama/README.md) — local LLM runner
- [piped](../../stacks/piped/README.md) — YouTube/fediverse frontend
  (Invidious alternative), behind an Authelia sign-in
- [searxng](../../stacks/searxng/README.md) — meta-search engine,
  behind an Authelia sign-in
- [umami](../../stacks/umami/README.md) — privacy-friendly analytics
- [usememos](../../stacks/usememos/README.md) — note-taking
  (self-hosted)
- [transmission](../../stacks/transmission/README.md) — BitTorrent
  client
- [mirotalk](../../stacks/mirotalk/README.md) — WebRTC video calls
- [omni-tools](../../stacks/omni-tools/README.md) — web developer
  toolbox
- [deepseek-harness](../../stacks/deepseek-harness/README.md) — AI
  agent harness with plugin-based web UI (DeepSeek)

### Infrastructure

- [syncthing](../../stacks/syncthing/README.md) — file sync between
  machines
- [wireguard](../../stacks/wireguard/README.md) — VPN
- [postgres](../../stacks/postgres/README.md) — PostgreSQL database for a project, with backups
- [xray](../../stacks/xray/README.md) — VPN that passes censors
  which block plain VPNs (VLESS + Reality)

### Misc

- [adguard](../../stacks/adguard/README.md) — DNS-level ad-blocker
- [akaunting](../../stacks/akaunting/README.md) — accounting software
- [caldiy](../../stacks/caldiy/README.md) — DIY CalDAV server (older
  setup, replaced by Stalwart)
- [librespeed](../../stacks/librespeed/README.md) — LAN speed test
- [solidtime](../../stacks/solidtime/README.md) — time tracking with reports and a desktop
  app
- [traggo](../../stacks/traggo/README.md) — time tracking

## Listing programmatically

```bash
rostok stack list                     # human-readable
rostok stack list --format json       # machine-readable
rostok stack list --tree              # show intra-catalog deps
```

Tree mode shows dependencies between stacks (e.g., Vaultwarden needs
Traefik for routing). The cross-stack wiring engine itself is a v2
feature (see [`v2-cli.md`](../design/v2-cli.md)).

## Adding to the catalog

See [`adding-services.md`](../contributing/adding-services.md) for the
full author guide. TL;DR: 4 files per stack, `+meta.ts` declares
variables, no hardcoded secrets.

## Removing from the catalog

Open a PR with `git rm stacks/<name>/`. Provide a brief rationale
(superseded by another stack, abandoned upstream, security issue).