// Stack metadata for `postgres`.
//
// A plain PostgreSQL 18 database for a project on the server, with backups. No Traefik router:
// apps on the same server reach it on the `hl-postgres` network, and a script on the host through
// an optional port on 127.0.0.1. The password is generated.

import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "postgres",
  description: "PostgreSQL database for a project on this server, with backups",
  category: "infra",
  // Postgres runs as its own user: deploy must not chown the folder to PUID:PGID.
  keepOwner: ["postgres/data"],
  variables: [
    {
      key: "POSTGRES_IMAGE_TAG",
      default: "18.7-alpine",
      required: false,
    },
    {
      key: "POSTGRES_DB_NAME",
      question: "Database name?",
      default: "app",
      required: true,
    },
    {
      key: "POSTGRES_DB_USER",
      question: "Database user?",
      default: "app",
      required: true,
    },
    {
      key: "POSTGRES_DB_PASSWORD",
      default: () => generatePassword(32),
      required: true,
      secret: true,
    },
    {
      key: "POSTGRES_HOST_PORT",
      // Empty: Docker picks a free port, still on 127.0.0.1 only (see compose.yml).
      question: "Port on 127.0.0.1 for scripts on this server (empty: any free port)?",
      default: "",
      required: false,
    },
  ],
} satisfies StackMeta
