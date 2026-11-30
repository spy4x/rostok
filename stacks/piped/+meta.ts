// Stack metadata for `piped`.
//
// Privacy-friendly YouTube front end: frontend, API, proxy, PoToken helper and a Postgres
// database. Three hosts behind Traefik (`piped.`, `pipedapi.`, `pipedproxy.` + `${DOMAIN}`),
// so the stack requires it. `before.deploy.ts` renders `config.properties` from the template
// with the database variables below.
//
// All three routers sit behind the `authelia@file` middleware by default (#608): an open Piped
// let a crawler proxy YouTube through the server until YouTube flagged its address.
//
// Variable shape:
//   - PIPED_MIDDLEWARES / PIPED_API_MIDDLEWARES / PIPED_PROXY_MIDDLEWARES: each router's
//     Traefik middlewares; a list without `authelia@file` makes that host public on purpose.
//   - PIPED_DB_NAME / PIPED_DB_USER: default `piped`.
//   - PIPED_DB_PASSWORD: secret, generated at `stack add`. `generatePassword` is URL-safe
//     base64, so it needs no escaping in the JDBC settings the template writes.
//
// Server-level vars (DOMAIN, VOLUMES_PATH) intentionally NOT declared here.

import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "piped",
  description: "Privacy-friendly YouTube front end (TeamPiped/Piped)",
  category: "media",
  requires: ["traefik"],
  // Postgres runs as its own user: deploy must not chown its folder to PUID:PGID (#312).
  keepOwner: ["piped/postgres"],
  variables: [
    {
      key: "PIPED_FRONTEND_IMAGE_TAG",
      default: "latest",
      required: false,
    },
    {
      key: "PIPED_BACKEND_IMAGE_TAG",
      default: "latest",
      required: false,
    },
    {
      key: "PIPED_PROXY_IMAGE_TAG",
      default: "latest",
      required: false,
    },
    {
      key: "PIPED_BG_HELPER_IMAGE_TAG",
      default: "latest",
      required: false,
    },
    {
      key: "PIPED_DB_IMAGE_TAG",
      default: "16-alpine",
      required: false,
    },
    {
      key: "PIPED_DOMAIN",
      question: "Public domain for the Piped frontend?",
      default: "piped.${DOMAIN}",
      required: true,
    },
    {
      key: "PIPED_API_DOMAIN",
      question: "Public domain for the Piped API?",
      default: "pipedapi.${DOMAIN}",
      required: true,
    },
    {
      key: "PIPED_PROXY_DOMAIN",
      question: "Public domain for the Piped video proxy?",
      default: "pipedproxy.${DOMAIN}",
      required: true,
    },
    {
      key: "PIPED_MIDDLEWARES",
      default: "frame-deny@file,authelia@file,robots-deny@file",
      required: false,
    },
    {
      key: "PIPED_API_MIDDLEWARES",
      default: "frame-deny@file,authelia@file,robots-deny@file",
      required: false,
    },
    {
      key: "PIPED_PROXY_MIDDLEWARES",
      default: "frame-deny@file,authelia@file,robots-deny@file",
      required: false,
    },
    {
      key: "PIPED_DB_NAME",
      question: "Postgres database name?",
      default: "piped",
      required: true,
    },
    {
      key: "PIPED_DB_USER",
      question: "Postgres user?",
      default: "piped",
      required: true,
    },
    {
      key: "PIPED_DB_PASSWORD",
      question: "Postgres password (auto-generated)?",
      default: () => generatePassword(32),
      required: true,
      secret: true,
    },
  ],
} satisfies StackMeta
