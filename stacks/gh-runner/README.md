# GitHub Actions runner

A self-hosted [GitHub Actions](https://docs.github.com/en/actions) runner built on
[`myoung34/github-runner`](https://github.com/myoung34/docker-github-runner). It dials out to GitHub
over HTTPS, needs no Traefik and no open port, and can run alongside
[`ci-agent`](../ci-agent/README.md) (Woodpecker) on the same server.

Runners are ephemeral by default (`EPHEMERAL=true`): each container handles one job, unregisters
cleanly, and restarts fresh via `restart: unless-stopped`.

## Setup

1. Create credentials for the scope you want:
   - **Organization runner** (`GH_RUNNER_SCOPE=org`, default): set `GH_RUNNER_ORG_NAME` to your
     org slug. Use a fine-grained PAT with **Organization permissions → Self-hosted runners: Read
     and write**, or a GitHub App with the same permission installed on the org.
   - **Repository runner** (`GH_RUNNER_SCOPE=repo`): set `GH_RUNNER_REPO_URL` to
     `https://github.com/<owner>/<repo>`. Use a fine-grained PAT with **Repository permissions →
     Administration: Read and write** on that private repository, or a GitHub App with the same
     permission.
2. Add the stack: `rostok stack add gh-runner`.
3. Set the scope and auth variables in `servers/<server>/.env` (and run `rostok env encrypt`).
4. `rostok deploy`. The runner registers with GitHub and shows up under **Settings → Actions →
   Runners**.

## Variables

Declared in `+meta.ts`. Server-level key `VOLUMES_PATH` is shared by every stack.

| Key                         | Default                 | Meaning                                                          |
| --------------------------- | ----------------------- | ---------------------------------------------------------------- |
| `GH_RUNNER_IMAGE_TAG`       | `2.339.1`               | `myoung34/github-runner` tag (`DISABLE_AUTO_UPDATE=true`)        |
| `GH_RUNNER_SCOPE`           | `org`                   | `org` or `repo`                                                  |
| `GH_RUNNER_ORG_NAME`        | empty                   | GitHub org slug when `GH_RUNNER_SCOPE=org`                       |
| `GH_RUNNER_REPO_URL`        | empty                   | Full repo URL when `GH_RUNNER_SCOPE=repo`                        |
| `GH_RUNNER_ACCESS_TOKEN`    | empty, secret           | Fine-grained PAT (alternative to GitHub App auth)                |
| `GH_RUNNER_APP_ID`          | empty                   | GitHub App ID (alternative to `GH_RUNNER_ACCESS_TOKEN`)          |
| `GH_RUNNER_APP_PRIVATE_KEY` | empty, secret           | GitHub App private key (PEM)                                     |
| `GH_RUNNER_EPHEMERAL`       | `true`                  | Unregister and restart after each job                            |
| `GH_RUNNER_NAME_PREFIX`     | `hl-gh-runner`          | Prefix for registered runner names (`RANDOM_RUNNER_SUFFIX=true`) |
| `GH_RUNNER_LABELS`          | `self-hosted,linux,x64` | Comma-separated runner labels                                    |
| `GH_RUNNER_GROUP`           | empty                   | Optional org runner group name                                   |
| `GH_RUNNER_MEM_LIMIT`       | `8G`                    | Container memory limit                                           |
| `GH_RUNNER_CPUS`            | `4`                     | Container CPU limit                                              |
| `GH_RUNNER_PIDS_LIMIT`      | `2048`                  | Max processes/threads in the runner container                    |
| `GH_RUNNER_SHM_SIZE`        | `2G`                    | `/dev/shm` size for browser or database steps                    |

Set either `GH_RUNNER_ACCESS_TOKEN` or both `GH_RUNNER_APP_ID` and `GH_RUNNER_APP_PRIVATE_KEY`.
The container entrypoint validates the scope and auth combination on startup.

## Second concurrent runner (`gh-runner-2`)

To run two jobs concurrently on the same host, enable the opt-in `gh-runner-2` Compose profile in
`servers/<server>/.env`:

```sh
COMPOSE_PROFILES=gh-runner-2
```

`gh-runner-2` shares the image tag, scope, auth, and resource limit variables with `gh-runner`,
registers with `<GH_RUNNER_NAME_PREFIX>-2`, and mounts its own workdir
(`${VOLUMES_PATH}/gh-runner-2`).

To disable it later after removing `gh-runner-2` from `COMPOSE_PROFILES`, wait for any running job
to finish and remove the container with `docker rm -f hl-gh-runner-2`.

## Running alongside `ci-agent` (Woodpecker)

`gh-runner` and `ci-agent` use different service names, container names (`hl-gh-runner` vs
`hl-ci-agent`), volume directories, and variable prefixes, so both can live on the same host.

- Cap `GH_RUNNER_MEM_LIMIT` and `GH_RUNNER_CPUS` so GitHub Actions jobs leave headroom for
  Woodpecker workflow containers and host services.
- Remember that containers started by a job through `/var/run/docker.sock` run as sibling
  containers on the host, outside this container's `deploy.resources.limits`.
- If running `gh-runner-2`, size limits for both runners plus `CI_AGENT_MAX_WORKFLOWS` together.

## Security

> **Never attach a Docker-socket self-hosted runner to a public repository.**

- **Public repositories / forks:** Any workflow run on a self-hosted runner executes arbitrary code
  on the host's Docker daemon. Attach this runner only to **private repositories**, or to an
  organization whose runner group and fork-PR policy strictly prevent untrusted code from running.
- **Docker socket access:** Mounting `/var/run/docker.sock` grants root-equivalent access to the
  host. Run it only on machines that do not hold secrets or data a CI job must not reach.
- **Privileges:** The `myoung34/github-runner` entrypoint starts as root to configure the `docker`
  group and workdir ownership before dropping to the `runner` user, so `user:` and
  `no-new-privileges:true` are not set. SELinux hosts use `label=type:container_runtime_t` and
  `label=level:s0`, matching `ci-agent`.
- **Keep credentials minimal:** Prefer a scoped fine-grained PAT or a GitHub App restricted to the
  repositories that need this runner. Rotate the token or key immediately if leaked.

## Data

Stateless: `${VOLUMES_PATH}/gh-runner` (and `${VOLUMES_PATH}/gh-runner-2` if enabled) hold only
ephemeral job workspaces (`/tmp/runner`). No backup is configured.

## Image tags

Under `IMAGE_POLICY=pinned`, `rostok stack add` writes the exact version, and `rostok images update`
moves it (see [commands](../../docs/commands.md)). `DISABLE_AUTO_UPDATE=true` prevents the runner
from self-updating away from the pinned tag.

| Variable              | Default   | Image                                                             |
| --------------------- | --------- | ----------------------------------------------------------------- |
| `GH_RUNNER_IMAGE_TAG` | `2.339.1` | `myoung34/github-runner` (services `gh-runner` and `gh-runner-2`) |
