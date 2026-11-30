// caldav-mcp-specific checks. The checks every +meta.ts shares live in stacks/meta.test.ts.

import { assertEquals } from "@std/assert"
import meta from "./+meta.ts"

Deno.test("caldav-mcp meta: CALDAV_MCP_TOOLS defaults to no-delete, so a stolen token cannot delete", () => {
  const tools = meta.variables.find((v) => v.key === "CALDAV_MCP_TOOLS")
  assertEquals(tools?.default, "no-delete")
})
