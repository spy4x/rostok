// Stack metadata for `caldav-mcp`.
//
// spy4x/caldav-mcp built from the stack's own Dockerfile: a CalDAV MCP server (events and tasks)
// over HTTP on port 3000. Internal by default: the Traefik route is off unless the server sets
// CALDAV_MCP_PUBLIC=true (README "Public with OAuth"), so there is no domain question. It joins
// the `proxy` network, which `rostok deploy` creates when a deployed compose file names it, and
// still requires traefik for the optional route. Other containers on that network reach it as
// `http://hl-caldav-mcp:3000`.
//
// The three CALDAV_MCP_* keys point at the CalDAV server the operator already runs, so they have
// no default: `stack add` asks for them. The password is secret.
//
// CALDAV_MCP_TOKEN is the bearer token clients send to the HTTP endpoint, generated at `stack add`.
// open-webui sends it through its own OPEN_WEBUI_CALDAV_MCP_TOKEN, set to `${CALDAV_MCP_TOKEN}`.
// A public OAuth-only server clears it: caldav-mcp refuses it while OAuth is on unless
// CALDAV_MCP_ALLOW_TOKEN_WITH_OAUTH=true, and refuses to start with neither the token nor OAuth.
//
// CALDAV_MCP_TOOLS defaults to `no-delete`: a stolen or misused token cannot delete calendars,
// events or tasks. `all` adds the delete tools back; `read-only` leaves every write tool out.

import type { StackMeta } from "@rostok/cli"
import { generatePassword } from "@rostok/cli"

export default {
  name: "caldav-mcp",
  description: "CalDAV MCP server for AI assistants: events and tasks (spy4x/caldav-mcp)",
  category: "ai",
  requires: ["traefik"],
  variables: [
    {
      key: "CALDAV_MCP_SERVER_URL",
      question: "CalDAV server URL (e.g. https://cal.example.com)?",
      required: true,
    },
    {
      key: "CALDAV_MCP_USERNAME",
      question: "CalDAV username?",
      required: true,
    },
    {
      key: "CALDAV_MCP_PASSWORD",
      question: "CalDAV password?",
      required: true,
      secret: true,
    },
    {
      key: "CALDAV_MCP_TOKEN",
      question: "Bearer token MCP clients send (auto-generated)?",
      default: () => generatePassword(32),
      required: true,
      secret: true,
    },
    {
      key: "CALDAV_MCP_PUBLIC",
      default: "false",
      required: false,
    },
    {
      key: "CALDAV_MCP_DOMAIN",
      default: "mcp.${DOMAIN}",
      required: false,
    },
    {
      key: "CALDAV_MCP_MIDDLEWARES",
      default: "security-headers@file,robots-deny@file",
      required: false,
    },
    {
      key: "CALDAV_MCP_TRUSTED_PROXIES",
      required: false,
    },
    {
      key: "CALDAV_MCP_PUBLIC_URL",
      required: false,
    },
    {
      key: "CALDAV_MCP_OWNER_PASSWORD_HASH",
      required: false,
      secret: true,
    },
    {
      key: "CALDAV_MCP_AUTH_PEPPER",
      required: false,
      secret: true,
    },
    {
      key: "CALDAV_MCP_TOOLS",
      default: "no-delete",
      required: false,
    },
    {
      key: "CALDAV_MCP_ALLOW_TOKEN_WITH_OAUTH",
      default: "false",
      required: false,
    },
    {
      // No default: blank keeps caldav-mcp on the container's zone, UTC.
      key: "CALDAV_MCP_TIME_ZONE",
      required: false,
    },
  ],
} satisfies StackMeta
