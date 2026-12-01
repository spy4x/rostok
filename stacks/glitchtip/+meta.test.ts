// Guards which GlitchTip settings `rostok` treats as secrets: a secret is encrypted in `.env.age`
// and never printed, so dropping the flag would leak the value.

import { assertEquals } from "@std/assert"
import meta from "./+meta.ts"

Deno.test("glitchtip: the database password, the Django secret key and the mail URL are secret", () => {
  const secret = meta.variables.filter((v) => "secret" in v && v.secret).map((v) => v.key)
  // The SMTP URL carries the mail password.
  assertEquals(secret, ["GLITCHTIP_DB_PASSWORD", "GLITCHTIP_SECRET_KEY", "GLITCHTIP_EMAIL_URL"])
})
