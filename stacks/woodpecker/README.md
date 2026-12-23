# Woodpecker CI

Self-hosted CI/CD with GitHub/Gitea/GitLab integration.

## Features

- Pipeline automation
- Docker-based builds
- GitHub/GitLab integration
- Matrix builds
- Secrets management

## Setup

1. Create OAuth app in GitHub/GitLab
2. Configure in `.env`:

```bash
HOME_WOODPECKER_GITHUB_CLIENT=...
HOME_WOODPECKER_GITHUB_SECRET=...
HOME_WOODPECKER_ADMIN=your-username
```

3. Redeploy

## Access

Web UI: `https://${WOODPECKER_DOMAIN}`

## Pipeline Config

Add `.woodpecker.yml` to repository:

```yaml
steps:
  - name: test
    image: node:22
    commands:
      - npm install
      - npm test
```

## Resources

- [Woodpecker Documentation](https://woodpecker-ci.org/docs/intro)
- [Pipeline Syntax](https://woodpecker-ci.org/docs/usage/intro)

## Variables

Declared in `+meta.ts`. Requires the `traefik` stack. Server-level keys `DOCKER_GROUP_ID`,
`PUID` and `PGID` are shared by every stack.

| Key                          | Default           | Meaning                                             |
| ---------------------------- | ----------------- | --------------------------------------------------- |
| `WOODPECKER_DOMAIN`          | `ci.${DOMAIN}`    | Public host of the web UI and OAuth callback        |
| `WOODPECKER_AGENT_SECRET`    | generated, secret | Shared secret between server and agent              |
| `WOODPECKER_GITHUB_CLIENT`   | asked             | Client ID of the GitHub OAuth app                   |
| `WOODPECKER_GITHUB_SECRET`   | asked, secret     | Client secret of the GitHub OAuth app               |
| `WOODPECKER_ADMIN`           | asked             | GitHub login that administers Woodpecker            |
| `WOODPECKER_MAX_WORKFLOWS`   | `4`               | Workflows the agent runs at once                    |
| `WOODPECKER_CI_CPU_SET`      | empty (all)       | CPUs workflows may use, such as `2-5,8-11`          |
| `WOODPECKER_CI_CPU_SHARES`   | `0` (1024)        | CPU priority of a workflow container, such as `256` |
| `WOODPECKER_CI_MEM_LIMIT`    | `0` (none)        | Memory per workflow container in bytes              |
| `WOODPECKER_CI_SHM_SIZE`     | `0` (64 MB)       | `/dev/shm` per workflow container in bytes          |
| `WOODPECKER_CI_AGENT_LABELS` | empty             | Labels the agent reports                            |
| `WOODPECKER_GRPC_DOMAIN`     | unset             | gRPC host for agents on other machines              |

Each workflow runs as its own containers next to the agent, outside the agent's memory and CPU
limits. Before raising `WOODPECKER_MAX_WORKFLOWS`, check that the host's free memory holds that
many of your heaviest pipelines at their peak (`docker stats` on the `wp_*` containers during a
run). On a host that also serves other things, set `WOODPECKER_CI_CPU_SET` to all but a core or
two (`lscpu -e=CPU,CORE` lists which CPU numbers share a core), so a busy CI never starves them,
and `WOODPECKER_CI_MEM_LIMIT` so one step cannot take all its memory. `WOODPECKER_CI_CPU_SHARES`
below 1024 makes CI yield to the host's other containers, but only while CPUs are contended.
`WOODPECKER_CI_SHM_SIZE` enlarges `/dev/shm`; what a step writes there counts towards its memory
limit. More on both: the `ci-agent` stack's README, "Variables". Labels, which send only light
workflows to a weaker agent: the same README, "Labels".

## Agents on other machines

To run workflows on a second machine as well, set `WOODPECKER_GRPC_DOMAIN` (for example
`grpc.ci.example.com`), point its DNS at this server, deploy, then add the
[`ci-agent`](../ci-agent/README.md) stack on the other machine. Traefik then serves
the server's gRPC port on that host over TLS, on 443.

The agent secret is the only authentication on that host: anyone who has it can connect an agent
and receive your pipelines, with their secrets. Keep the generated secret, and never put it in a
repository.

Unset or empty, the route matches no connection, so gRPC stays reachable only by the agent in this
stack.

## Security

The agent mounts `/var/run/docker.sock` read-write, because it creates a container for every step
and a volume and a network for every workflow. Whoever controls the agent process controls the
host's Docker, which is root on the host. Making the mount `:ro` changes nothing (a read-only socket
still accepts every API call), and a socket proxy would have to allow the same calls the agent
needs.

A pipeline cannot reach the socket on its own: mounting it or any host path into a step needs
`volumes` or `privileged`, which Woodpecker refuses unless an admin ticks the repository's "volumes"
or "security" trust setting. The exception is a plugin image listed in the server's
`WOODPECKER_PLUGINS_PRIVILEGED`, which this stack leaves empty. So:

- Keep every repository untrusted, above all one that builds pull requests from forks.
- Run the agent on a host that holds nothing else of value, or move builds to another machine with
  the [`ci-agent`](../ci-agent/README.md) stack.

## Agent id

`${VOLUMES_PATH}/woodpecker-agent/config/agent.conf` keeps the id the server gave the agent, so a
recreated container (a deploy, an image update) does not register a new agent. It has no backup:
when it is lost, the agent registers again once, and you can delete the old entry in the server's
agent list.

## Database and build logs

The server keeps its state in SQLite at `${VOLUMES_PATH}/woodpecker-server/woodpecker.sqlite`,
and each step's build log in its own file under `logs/` next to it. Compose opens the database in
WAL mode with a 30 s busy timeout, so parallel pipelines wait for the write lock instead of
failing with `database is locked`. The `woodpecker.sqlite-wal` and `-shm` files beside it belong
to the database.

The `woodpecker-db` service ([`db-helper.ts`](db-helper.ts)) looks after the database:

- **Older installs.** Woodpecker used to keep build logs inside the database, where they grew it
  by gigabytes. On its first start, `woodpecker-db` writes those logs to `logs/`, removes them
  from the database and shrinks the file. The server waits for it: about 6 minutes per 4 GB of
  database. When a step had the same line twice (a workflow that ran twice), the first copy is
  kept.
- **Backup copy.** Every 15 minutes it writes a consistent copy of the live database to
  `backup/woodpecker.sqlite`.
- **Restore.** When the live database is missing at start and `backup/woodpecker.sqlite` exists,
  it puts the copy in place before the server starts.

### Backups

The nightly backup saves `backup/` and `logs/` and stops nothing, so pipelines keep running
through it. The database in a backup is at most 15 minutes older than the backup; a log file
copied while its step ran misses that step's last lines.

To restore, stop the stack, move the live `woodpecker.sqlite`, `-wal` and `-shm` files aside, run
the restore, and start the stack: `woodpecker-db` copies the restored database into place. Without
that, the restore puts back only the copy in `backup/`, the server keeps its current database, and
the next copy overwrites the restored one.

## Image tags

Each image takes its tag from its own variable; unset, compose uses the default below.
Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and
`rostok images update` moves it (see [commands](../../docs/commands.md)).

| Variable                      | Default   | Image                                                          |
| ----------------------------- | --------- | -------------------------------------------------------------- |
| `WOODPECKER_SERVER_IMAGE_TAG` | `v3.19.0` | `woodpeckerci/woodpecker-server` (service `woodpecker-server`) |
| `WOODPECKER_AGENT_IMAGE_TAG`  | `v3.19.0` | `woodpeckerci/woodpecker-agent` (service `woodpecker-agent`)   |
| `WOODPECKER_DB_IMAGE_TAG`     | `2.9.0`   | `denoland/deno` (service `woodpecker-db`)                      |
