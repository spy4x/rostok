import { assert, assertEquals, assertRejects } from "@std/assert"
import { logPass, type MirrorConfig, mirrorNew, type MirrorResult } from "./mirror.ts"

const config: MirrorConfig = {
  githubToken: "gh-test",
  giteaUrl: "http://gitea.test",
  giteaToken: "gt-test",
}

interface Call {
  method: string
  url: string
  body?: Record<string, unknown>
  signal?: AbortSignal | null
}

/** A Gitea repository as the fake returns it. */
interface FakeGiteaRepo {
  mirror: boolean
  private: boolean
}

const repo = (name: string, isPrivate = false) => ({
  name,
  clone_url: `https://github.com/someone/${name}.git`,
  private: isPrivate,
  description: null,
  owner: { login: "someone" },
})

const mirror = (isPrivate = false): FakeGiteaRepo => ({ mirror: true, private: isPrivate })

const empty: MirrorResult = { created: [], updated: [], skipped: [], failed: [] }

/** A fake GitHub and Gitea: `githubPages` are the repository pages, `giteaRepos` what exists. */
function fakeFetch(
  githubPages: unknown[][],
  giteaRepos: Record<string, FakeGiteaRepo>,
  overrides: Record<string, number> = {},
) {
  const calls: Call[] = []
  const fn = (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? "GET"
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, url, body, signal: init?.signal })
    const json = (status: number, data: unknown = {}) =>
      Promise.resolve(new Response(JSON.stringify(data), { status }))
    const forced = overrides[`${method} ${url}`]
    if (forced) return json(forced)
    const page = /api\.github\.com\/user\/repos\?.*page=(\d+)/.exec(url)
    if (page) return json(200, githubPages[Number(page[1]) - 1] ?? [])
    if (url === "http://gitea.test/api/v1/user") return json(200, { login: "me" })
    const existing = /\/api\/v1\/repos\/me\/(.+)$/.exec(url)
    if (existing && method === "GET") {
      const found = giteaRepos[existing[1]]
      return found ? json(200, found) : json(404)
    }
    if (existing && method === "PATCH" && giteaRepos[existing[1]]) return json(200)
    if (method === "POST" && url.endsWith("/api/v1/repos/migrate")) return json(201)
    return json(500)
  }
  return { fn: fn as typeof fetch, calls }
}

Deno.test("mirrorNew: creates a mirror only for repositories Gitea does not have", async () => {
  const { fn, calls } = fakeFetch([[repo("kept"), repo("new", true)]], { kept: mirror() })
  assertEquals(await mirrorNew(config, fn), { ...empty, created: ["new"] })
  const migrations = calls.filter((c) => c.method === "POST")
  assertEquals(migrations.map((c) => c.body), [{
    clone_addr: "https://github.com/someone/new.git",
    repo_name: "new",
    repo_owner: "me",
    mirror: true,
    private: true,
    description: "",
    service: "git",
    auth_username: "someone",
    auth_password: "gh-test",
  }])
})

Deno.test("mirrorNew: reads every GitHub page until a short one", async () => {
  const full = Array.from({ length: 100 }, (_, i) => repo(`r${i}`))
  const all = Object.fromEntries(full.map((r) => [r.name, mirror()]))
  const { fn } = fakeFetch([full, [repo("last")]], all)
  assertEquals(await mirrorNew(config, fn), { ...empty, created: ["last"] })
})

Deno.test("mirrorNew: one failed migration does not stop the next", async () => {
  const { fn } = fakeFetch([[repo("broken"), repo("fine")]], {})
  let first = true
  const flaky: typeof fetch = (input, init) => {
    if (init?.method === "POST" && first) {
      first = false
      return Promise.resolve(new Response("{}", { status: 422 }))
    }
    return fn(input, init)
  }
  assertEquals(await mirrorNew(config, flaky), {
    ...empty,
    created: ["fine"],
    failed: ["broken (migrate 422)"],
  })
})

Deno.test("mirrorNew: a hung migration is a failure and the next repository still mirrors", async () => {
  const { fn } = fakeFetch([[repo("huge"), repo("fine")]], {})
  let first = true
  const hung: typeof fetch = (input, init) => {
    if (init?.method === "POST" && first) {
      first = false
      return Promise.reject(new DOMException("Signal timed out.", "TimeoutError"))
    }
    return fn(input, init)
  }
  assertEquals(await mirrorNew(config, hung), {
    ...empty,
    created: ["fine"],
    failed: ["huge (migrate timed out)"],
  })
})

Deno.test("mirrorNew: every request carries a timeout signal", async () => {
  const { fn, calls } = fakeFetch(
    [[repo("new"), repo("flipped", true)]],
    { flipped: mirror(false) },
  )
  await mirrorNew(config, fn)
  assertEquals(calls.map((c) => c.method).sort(), ["GET", "GET", "GET", "GET", "PATCH", "POST"])
  for (const call of calls) {
    assert(call.signal instanceof AbortSignal, `${call.method} ${call.url} has no signal`)
  }
})

Deno.test("mirrorNew: a Gitea lookup error is a failure, not a new mirror", async () => {
  const { fn, calls } = fakeFetch([[repo("odd")]], {}, {
    "GET http://gitea.test/api/v1/repos/me/odd": 500,
  })
  assertEquals(await mirrorNew(config, fn), { ...empty, failed: ["odd (lookup 500)"] })
  assertEquals(calls.filter((c) => c.method === "POST"), [])
})

Deno.test("mirrorNew: a Gitea repository that is not a mirror is skipped by name", async () => {
  const { fn, calls } = fakeFetch([[repo("own")]], { own: { mirror: false, private: true } })
  assertEquals(await mirrorNew(config, fn), { ...empty, skipped: ["own"] })
  assertEquals(calls.filter((c) => c.method !== "GET"), [])
})

Deno.test("mirrorNew: a visibility change on GitHub reaches the Gitea mirror", async () => {
  const { fn, calls } = fakeFetch(
    [[repo("hidden", true), repo("opened"), repo("same", true)]],
    { hidden: mirror(false), opened: mirror(true), same: mirror(true) },
  )
  assertEquals(await mirrorNew(config, fn), { ...empty, updated: ["hidden", "opened"] })
  assertEquals(calls.filter((c) => c.method === "PATCH").map((c) => [c.url, c.body]), [
    ["http://gitea.test/api/v1/repos/me/hidden", { private: true }],
    ["http://gitea.test/api/v1/repos/me/opened", { private: false }],
  ])
})

Deno.test("mirrorNew: a failed visibility change is reported as a failure", async () => {
  const { fn } = fakeFetch([[repo("hidden", true)]], { hidden: mirror(false) }, {
    "PATCH http://gitea.test/api/v1/repos/me/hidden": 403,
  })
  assertEquals(await mirrorNew(config, fn), { ...empty, failed: ["hidden (visibility 403)"] })
})

Deno.test("mirrorNew: a GitHub listing error throws instead of mirroring nothing", async () => {
  const { fn } = fakeFetch([], {}, {
    "GET https://api.github.com/user/repos?affiliation=owner&per_page=100&page=1": 401,
  })
  await assertRejects(() => mirrorNew(config, fn), Error, "GitHub 401")
})

Deno.test("mirrorNew: a rejected Gitea token throws before listing GitHub", async () => {
  const { fn, calls } = fakeFetch([[repo("new")]], {}, {
    "GET http://gitea.test/api/v1/user": 401,
  })
  await assertRejects(() => mirrorNew(config, fn), Error, "Gitea 401 reading the token's user")
  assertEquals(calls.map((c) => c.url), ["http://gitea.test/api/v1/user"])
})

Deno.test("mirrorNew: a failed request's error message never reaches the result", async () => {
  const { fn } = fakeFetch([[repo("leaky")]], {})
  const leaky: typeof fetch = (input, init) =>
    init?.method === "POST"
      ? Promise.reject(new TypeError(`refused ${String(init.body)}`))
      : fn(input, init)
  const result = await mirrorNew(config, leaky)
  assertEquals(result, { ...empty, failed: ["leaky (migrate request failed)"] })
})

Deno.test("logPass: names every skipped and failed repository", () => {
  const out: string[] = []
  const err: string[] = []
  logPass(
    { created: ["new"], updated: ["hidden"], skipped: ["own"], failed: ["odd (lookup 500)"] },
    (line) => out.push(line),
    (line) => err.push(line),
  )
  assertEquals(out, ["created 1 mirrors: new", "changed visibility of 1: hidden"])
  assertEquals(err, [
    "skipped 1, a Gitea repository of that name is not a mirror: own",
    "failed 1: odd (lookup 500)",
  ])
})
