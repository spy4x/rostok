// Stack metadata for `gh-runner`.
//
// Self-hosted ephemeral GitHub Actions runner built on `myoung34/github-runner`. Supports org or
// repo scope and fine-grained PAT or GitHub App authentication. Keys carry this stack's prefix so
// it can run side-by-side with `ci-agent` (Woodpecker) on the same host.

import type { StackMeta } from "@rostok/cli"

export default {
  name: "gh-runner",
  description: "Self-hosted ephemeral GitHub Actions runner for private orgs or repos",
  category: "devtools",
  variables: [
    {
      key: "GH_RUNNER_IMAGE_TAG",
      default: "2.339.1",
      required: false,
    },
    {
      key: "GH_RUNNER_SCOPE",
      default: "org",
      required: false,
    },
    {
      key: "GH_RUNNER_ORG_NAME",
      default: "",
      required: false,
    },
    {
      key: "GH_RUNNER_REPO_URL",
      default: "",
      required: false,
    },
    {
      key: "GH_RUNNER_ACCESS_TOKEN",
      required: false,
      secret: true,
    },
    {
      key: "GH_RUNNER_APP_ID",
      required: false,
    },
    {
      key: "GH_RUNNER_APP_PRIVATE_KEY",
      required: false,
      secret: true,
    },
    {
      key: "GH_RUNNER_EPHEMERAL",
      default: "true",
      required: false,
    },
    {
      key: "GH_RUNNER_NAME_PREFIX",
      default: "hl-gh-runner",
      required: false,
    },
    {
      key: "GH_RUNNER_LABELS",
      default: "self-hosted,linux,x64",
      required: false,
    },
    {
      key: "GH_RUNNER_GROUP",
      default: "",
      required: false,
    },
    {
      key: "GH_RUNNER_MEM_LIMIT",
      default: "8G",
      required: false,
    },
    {
      key: "GH_RUNNER_CPUS",
      default: "4",
      required: false,
    },
    {
      key: "GH_RUNNER_PIDS_LIMIT",
      default: "2048",
      required: false,
    },
    {
      key: "GH_RUNNER_SHM_SIZE",
      default: "2G",
      required: false,
    },
  ],
} satisfies StackMeta
