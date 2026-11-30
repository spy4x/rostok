// Stack metadata for `glitchtip`.
//
// GlitchTip error tracking (one app container, its own PostgreSQL and Valkey) at
// `errors.${DOMAIN}`. Apps on any host send events to it with a Sentry SDK and a project's DSN.
// It has its own sign-in and its ingest API takes posts from any origin, so no Authelia. The
// database password and Django's SECRET_KEY are generated at `stack add`.
//
// Mail is optional: with the default `consolemail://`, mail goes to the container log.

import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "glitchtip",
  description: "Error tracking for apps that use a Sentry SDK (GlitchTip)",
  category: "monitoring",
  requires: ["traefik"],
  // Postgres and Valkey run as their own users and set their folders' owner on first start.
  keepOwner: ["glitchtip/postgres", "glitchtip/valkey"],
  // The GlitchTip image runs as uid 5000, whatever PUID is.
  owner: { "glitchtip/uploads": "5000:5000" },
  variables: [
    {
      key: "GLITCHTIP_IMAGE_TAG",
      default: "7.0.0",
      required: false,
    },
    {
      key: "GLITCHTIP_DB_IMAGE_TAG",
      default: "18-alpine",
      required: false,
    },
    {
      key: "GLITCHTIP_VALKEY_IMAGE_TAG",
      default: "9.2.1-alpine",
      required: false,
    },
    {
      key: "GLITCHTIP_DOMAIN",
      question: "Public domain for GlitchTip?",
      default: "errors.${DOMAIN}",
      required: true,
    },
    {
      key: "GLITCHTIP_DB_PASSWORD",
      default: () => generatePassword(32),
      required: true,
      secret: true,
    },
    {
      key: "GLITCHTIP_SECRET_KEY",
      default: () => generatePassword(50),
      required: true,
      secret: true,
    },
    {
      key: "GLITCHTIP_RETENTION_DAYS",
      question: "Days to keep events?",
      default: "90",
      required: false,
    },
    {
      key: "GLITCHTIP_EMAIL_URL",
      question: "SMTP URL (smtp+tls://user:password@host:587), or consolemail:// to log mail?",
      default: "consolemail://",
      required: false,
      secret: true,
    },
    {
      key: "GLITCHTIP_FROM_EMAIL",
      question: "From address for mails? Leave blank for glitchtip@<your domain>",
      required: false,
    },
  ],
} satisfies StackMeta
