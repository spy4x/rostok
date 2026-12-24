// Stack metadata for `ci-agent`.
//
// A Woodpecker agent alone, for a second machine. It connects to the gRPC host the `woodpecker`
// stack publishes when its WOODPECKER_GRPC_DOMAIN is set. Keys carry this stack's own prefix,
// because the catalog keeps every key to one stack; the secret is asked, since it must be a copy
// of the server's.

import type { StackMeta } from "@rostok/cli"

export default {
  name: "ci-agent",
  description: "Woodpecker CI agent for a second machine, connecting to a woodpecker server",
  category: "devtools",
  variables: [
    {
      key: "CI_AGENT_IMAGE_TAG",
      default: "v3.19.0",
      required: false,
    },
    {
      key: "CI_AGENT_GRPC_DOMAIN",
      question: "gRPC host of the Woodpecker server (its WOODPECKER_GRPC_DOMAIN)?",
      required: true,
    },
    {
      key: "CI_AGENT_SECRET",
      question: "Agent secret of the Woodpecker server (its WOODPECKER_AGENT_SECRET)?",
      required: true,
      secret: true,
    },
    {
      key: "CI_AGENT_MAX_WORKFLOWS",
      default: "4",
      required: false,
    },
    {
      key: "CI_AGENT_CPU_SET",
      default: "",
      required: false,
    },
    {
      key: "CI_AGENT_CPU_SHARES",
      default: "0",
      required: false,
    },
    {
      key: "CI_AGENT_MEM_LIMIT",
      default: "0",
      required: false,
    },
    {
      key: "CI_AGENT_SHM_SIZE",
      default: "0",
      required: false,
    },
    {
      key: "CI_AGENT_AGENT_LABELS",
      default: "",
      required: false,
    },
    // Optional second lane (`COMPOSE_PROFILES=ci-agent-extra`). Keys whose compose fallback
    // references the matching `CI_AGENT_*` variable omit `default` here.
    {
      key: "CI_AGENT_EXTRA_SECRET",
      required: false,
      secret: true,
    },
    {
      key: "CI_AGENT_EXTRA_MAX_WORKFLOWS",
      default: "1",
      required: false,
    },
    {
      key: "CI_AGENT_EXTRA_CPU_SET",
      required: false,
    },
    {
      key: "CI_AGENT_EXTRA_CPU_SHARES",
      required: false,
    },
    {
      key: "CI_AGENT_EXTRA_MEM_LIMIT",
      required: false,
    },
    {
      key: "CI_AGENT_EXTRA_SHM_SIZE",
      required: false,
    },
    {
      key: "CI_AGENT_EXTRA_AGENT_LABELS",
      default: "",
      required: false,
    },
  ],
} satisfies StackMeta
