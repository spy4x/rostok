// Stack metadata for `vaultwarden`.
//
// First 6 stacks tracked by the v1 catalog (docs/v1-cli.md §11, Phase 4).
// Vaultwarden is a Bitwarden-compatible password manager. SMTP settings
// drive email notifications (signups, invites, password hints).
//
// Strictness (per Phase 4 user feedback): keep onboarding easy.
// - VAULTWARDEN_DOMAIN: single var, default `passwords.${DOMAIN}`, holds
//   the full host — compose reads Host(`${VAULTWARDEN_DOMAIN}`) directly.
// - All VAULTWARDEN_* tunables: required:false with sensible defaults
//   written to .env so compose doesn't see empty strings. Wizard can
//   offer to change them but doesn't block.
// - VAULTWARDEN_SMTP_*: required:false, no default → omitted unless user
//   opts in via --var or wizard. Vaultwarden runs without SMTP (no email
//   notifications, but invites and password resets still work).

import type { StackMeta } from "@rostok/cli"

export default {
  name: "vaultwarden",
  description: "Bitwarden-compatible password manager with SMTP notifications",
  category: "security",
  requires: ["traefik"],
  variables: [
    {
      key: "VAULTWARDEN_IMAGE_TAG",
      default: "1.37.5",
      required: false,
    },
    {
      key: "VAULTWARDEN_DOMAIN",
      question: "Public domain for Vaultwarden?",
      default: "passwords.${DOMAIN}",
      required: true,
    },
    {
      // Off, so a stranger cannot open an account on a public host (spy4x/rostok#551). The
      // README says how the first user signs up.
      key: "VAULTWARDEN_SIGNUPS_ALLOWED",
      default: "false",
      required: false,
    },
    {
      key: "VAULTWARDEN_INVITATIONS_ALLOWED",
      default: "true",
      required: false,
    },
    {
      // Header Vaultwarden reads the client address from (spy4x/rostok#553). Traefik sets
      // X-Real-Ip itself; the README says when to use CF-Connecting-IP instead.
      key: "VAULTWARDEN_IP_HEADER",
      default: "X-Real-Ip",
      required: false,
    },
    {
      key: "VAULTWARDEN_SHOW_PASSWORD_HINT",
      default: "false",
      required: false,
    },
    {
      key: "VAULTWARDEN_LOGIN_RATELIMIT_MAX_BURST",
      default: "10",
      required: false,
    },
    {
      key: "VAULTWARDEN_LOGIN_RATELIMIT_SECONDS",
      default: "60",
      required: false,
    },
    {
      key: "VAULTWARDEN_INCOMPLETE_2FA_TIME_LIMIT",
      // Minutes, as Vaultwarden reads it; 0 turns the check off.
      default: "3",
      required: false,
    },
    {
      key: "VAULTWARDEN_LOG_LEVEL",
      default: "info",
      required: false,
    },
    {
      key: "VAULTWARDEN_EMERGENCY_ACCESS_ALLOWED",
      default: "true",
      required: false,
    },
    {
      key: "VAULTWARDEN_SMTP_HOST",
      // required:false + no default → omitted from .env if not provided.
      // Vaultwarden runs without SMTP; only notifications need it.
      required: false,
    },
    {
      key: "VAULTWARDEN_SMTP_PORT",
      required: false,
    },
    {
      key: "VAULTWARDEN_SMTP_FROM",
      required: false,
    },
    {
      key: "VAULTWARDEN_SMTP_USERNAME",
      required: false,
    },
    {
      key: "VAULTWARDEN_SMTP_PASSWORD",
      required: false,
      secret: true,
    },
  ],
} satisfies StackMeta
