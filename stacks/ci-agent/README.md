# Woodpecker agent

A [Woodpecker CI](https://woodpecker-ci.org) agent on its own, for a machine other than the one
running the [`woodpecker`](../woodpecker/README.md) server. Add it where you have spare cores, and
the server spreads workflows across both agents.

## Setup

1. On the server's machine, set `WOODPECKER_GRPC_DOMAIN` (for example `grpc.ci.example.com`),
   point its DNS at that machine and deploy the `woodpecker` stack again. Its README, "Agents on
   other machines", explains the route.
2. On the second machine: `rostok stack add ci-agent`. It asks for the gRPC host and the
   server's `WOODPECKER_AGENT_SECRET`.
3. `rostok deploy`. The agent shows up as connected in the server's admin settings, under
   "Agents".

The agent needs no Traefik and no open port: it connects out to the server on 443.

## Variables

Declared in `+meta.ts`. Server-level keys `DOCKER_GROUP_ID`, `PUID`, `PGID` and `VOLUMES_PATH`
are shared by every stack. Keys carry this stack's prefix because the catalog lets only one stack
declare a key, so both stacks can live on one server.

| Key                      | Default       | Meaning                                                        |
| ------------------------ | ------------- | -------------------------------------------------------------- |
| `CI_AGENT_GRPC_DOMAIN`   | asked         | The server's `WOODPECKER_GRPC_DOMAIN`; the agent uses port 443 |
| `CI_AGENT_SECRET`        | asked, secret | A copy of the server's `WOODPECKER_AGENT_SECRET`               |
| `CI_AGENT_MAX_WORKFLOWS` | `4`           | Workflows the agent runs at once                               |
| `CI_AGENT_CPU_SET`       | empty (all)   | CPUs workflows may use, such as `2-5,8-11`                     |
| `CI_AGENT_CPU_SHARES`    | `0` (1024)    | CPU priority of a workflow container, such as `256`            |
| `CI_AGENT_MEM_LIMIT`     | `0` (none)    | Memory per workflow container in bytes, swap included          |
| `CI_AGENT_SHM_SIZE`      | `0` (64 MB)   | `/dev/shm` per workflow container in bytes                     |
| `CI_AGENT_AGENT_LABELS`  | empty         | Labels the agent reports, such as `!size=small` ("Labels")     |

Deploy stops with an error while the gRPC host or the secret is empty.

### Extra lane (`ci-agent-extra`)

To run a second Woodpecker agent on the same machine alongside `ci-agent` (for example, a reserved
label-routed lane), add the `ci-agent-extra` Compose profile to `servers/<server>/.env` (every
stack on that server reads `COMPOSE_PROFILES`):

```sh
COMPOSE_PROFILES=ci-agent-extra
```

On a fresh deploy without that profile, only `ci-agent` starts. Removing `ci-agent-extra` from
`COMPOSE_PROFILES` later leaves a running extra agent up because `rostok deploy` does not pass
`--remove-orphans`: to turn it off, pause the agent in Woodpecker, wait for it to go idle, and run
`docker rm -f hl-ci-agent-extra`.

The extra lane shares `CI_AGENT_IMAGE_TAG` and `CI_AGENT_GRPC_DOMAIN` with `ci-agent`. Only the
secret and step limits fall back to `CI_AGENT_*` when unset or empty; `CI_AGENT_EXTRA_MAX_WORKFLOWS`
defaults to `1` and `CI_AGENT_EXTRA_AGENT_LABELS` defaults to empty:

| Key                            | Default               | Meaning                                                            |
| ------------------------------ | --------------------- | ------------------------------------------------------------------ |
| `CI_AGENT_EXTRA_SECRET`        | `CI_AGENT_SECRET`     | Optional per-agent secret; falls back to `CI_AGENT_SECRET`         |
| `CI_AGENT_EXTRA_MAX_WORKFLOWS` | `1`                   | Workflows the extra lane runs at once                              |
| `CI_AGENT_EXTRA_CPU_SET`       | `CI_AGENT_CPU_SET`    | CPUs extra-lane workflows may use, such as `6-7`                   |
| `CI_AGENT_EXTRA_CPU_SHARES`    | `CI_AGENT_CPU_SHARES` | CPU priority of extra-lane workflow containers                     |
| `CI_AGENT_EXTRA_MEM_LIMIT`     | `CI_AGENT_MEM_LIMIT`  | Memory per extra-lane workflow container in bytes, swap included   |
| `CI_AGENT_EXTRA_SHM_SIZE`      | `CI_AGENT_SHM_SIZE`   | `/dev/shm` per extra-lane workflow container in bytes              |
| `CI_AGENT_EXTRA_AGENT_LABELS`  | empty                 | Labels the extra lane reports, such as `!lane=priority` ("Labels") |

Each workflow runs as its own containers next to the agent, outside the agent's memory and CPU
limits. Size `CI_AGENT_MAX_WORKFLOWS` to the machine's free memory and cores, and set
`CI_AGENT_CPU_SET` to keep a core or two free for the machine's other work. Set
`CI_AGENT_MEM_LIMIT` (for example `10737418240`, 10 GiB) so one step that leaks or builds something
large hits its own limit instead of pushing the machine's other work into swap. Measure first:
`docker stats` on the `wp_*` containers during your heaviest pipeline.

`CI_AGENT_CPU_SHARES` sets how much CPU a workflow container gets against the machine's other
containers, which have 1024 unless set otherwise. A lower value, such as `256`, makes CI yield to
them. It only matters while CPUs are contended: on an idle machine a step still uses every CPU it
is allowed.

`CI_AGENT_SHM_SIZE` sets the size of `/dev/shm`, a folder kept in memory. Docker's 64 MB is too
small for a browser profile or a throwaway database; with more (for example `2147483648`, 2 GiB) a
step can keep them there instead of writing to the disk. What a step writes to `/dev/shm` counts
towards `CI_AGENT_MEM_LIMIT`, so a process that goes over that limit is killed even while `/dev/shm`
has room. Raise both together.

## Labels

Without labels any agent takes any workflow, so a weak second machine (a laptop, a small board)
takes browser suites and image builds it runs several times slower than the main agent. One label
routes by size:

- the main agent: `size=small` (`CI_AGENT_AGENT_LABELS`, or `WOODPECKER_CI_AGENT_LABELS` in the
  `woodpecker` stack). It takes every workflow, labelled or not;
- the weaker agent: `!size=small`. The `!` makes it take only workflows that set the label;
- a project's light workflow (format, lint, type-check, unit tests): `labels: { size: small }`.

To keep a reserved lane on the same host with `ci-agent-extra`, pair a wildcard label on general
agents with an exclusive label on the extra lane:

- general agents: `lane=*` (they take unlabelled workflows and any `lane` value);
- extra lane: `!lane=priority` (`CI_AGENT_EXTRA_AGENT_LABELS`). It takes only workflows that set
  `labels: { lane: priority }`, keeping it free when the general queue is full.

A workflow that sets a label waits until an agent reports it, so give the agents their labels
before any workflow sets one.

Labels route work; they are not a security boundary. An agent reports its own labels, so a
compromised agent can claim any of them. To restrict which workflows an agent may receive, use the
server's agent filter (Settings → Agents), which overrides the agent's labels.

## Security

The agent secret is the only thing that stops anyone on the internet from connecting an agent to
your server, then receiving your pipelines with their secrets. Keep it as long as the generated
one, and change it on the server and every agent at once if it leaks.

The agent runs workflows through the machine's Docker socket, so a pipeline can do anything Docker
can on this machine. Run it only for repositories you trust, on a machine that holds nothing a
pipeline should not reach.

## Data

`${VOLUMES_PATH}/ci-agent/agent.conf` keeps the id the server gave `ci-agent`, and
`${VOLUMES_PATH}/ci-agent/agent-extra.conf` (via `WOODPECKER_AGENT_CONFIG_FILE`) keeps the id for
`ci-agent-extra` in the same folder, so a restart does not register a new agent. Neither has a
backup: when one is lost, that agent registers again once, and you can delete the old entry in the
server's agent list.

## Image tags

Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)). Keep it on the server's
version.

| Variable             | Default   | Image                                                                      |
| -------------------- | --------- | -------------------------------------------------------------------------- |
| `CI_AGENT_IMAGE_TAG` | `v3.19.0` | `woodpeckerci/woodpecker-agent` (services `ci-agent` and `ci-agent-extra`) |
