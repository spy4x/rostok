// Creates a Gitea pull mirror for every GitHub repository the token's account owns, once an hour.
//
// Gitea keeps each mirror in sync on its own schedule; this script adds the repositories Gitea
// has no copy of yet and keeps each mirror's visibility (public or private) equal to GitHub's. It
// never deletes a repository on either side, so a repository deleted or renamed on GitHub keeps
// its old copy in Gitea.
//
// No imports: the container runs this file as it is, with no dependency to download.

/** What one pass needs: both tokens and the Gitea address the container reaches. */
export interface MirrorConfig {
  githubToken: string
  giteaUrl: string
  giteaToken: string
}

/** The fields of a GitHub repository this script reads. */
interface GithubRepo {
  name: string
  clone_url: string
  private: boolean
  description: string | null
  owner: { login: string }
}

/** The fields of a Gitea repository this script reads. */
interface GiteaRepo {
  mirror: boolean
  private: boolean
}

/** What one pass did, by repository name. */
export interface MirrorResult {
  created: string[]
  /** Mirrors whose visibility was changed to match GitHub. */
  updated: string[]
  /** GitHub repositories with a Gitea repository of the same name that is not a mirror. */
  skipped: string[]
  failed: string[]
}

const PAGE_SIZE = 100
const HOUR_MS = 60 * 60 * 1000
/** A listing, lookup or edit answers in seconds; past this the request is hung. */
const REQUEST_TIMEOUT_MS = 60 * 1000
/** Gitea clones the whole repository before it answers a migration, so a large one takes long. */
const MIGRATE_TIMEOUT_MS = 15 * 60 * 1000

/** Every repository the token's account owns, forks and archived ones included. */
async function githubRepos(token: string, fetchFn: typeof fetch): Promise<GithubRepo[]> {
  const repos: GithubRepo[] = []
  for (let page = 1;; page++) {
    const url = `https://api.github.com/user/repos?affiliation=owner&per_page=${PAGE_SIZE}` +
      `&page=${page}`
    const res = await fetchFn(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`GitHub ${res.status} listing repositories`)
    const batch = await res.json() as GithubRepo[]
    repos.push(...batch)
    if (batch.length < PAGE_SIZE) return repos
  }
}

/**
 * Creates a Gitea mirror for each owned GitHub repository that has no Gitea repository of the
 * same name under the Gitea token's user, and sets an existing mirror's visibility to GitHub's.
 * A Gitea repository of that name that is not a mirror is left alone and reported as skipped.
 * One failed or hung repository does not stop the others; a failed GitHub or Gitea user lookup
 * throws, since nothing can be compared without it. Failures carry the step and status only,
 * never a response body or an error message, which may quote a token.
 */
export async function mirrorNew(
  config: MirrorConfig,
  fetchFn: typeof fetch = fetch,
): Promise<MirrorResult> {
  const gitea = (path: string, init: RequestInit = {}, timeoutMs = REQUEST_TIMEOUT_MS) =>
    fetchFn(`${config.giteaUrl}/api/v1${path}`, {
      ...init,
      headers: { authorization: `token ${config.giteaToken}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    })

  const userRes = await gitea("/user")
  if (!userRes.ok) throw new Error(`Gitea ${userRes.status} reading the token's user`)
  const owner = (await userRes.json() as { login: string }).login

  const result: MirrorResult = { created: [], updated: [], skipped: [], failed: [] }
  for (const repo of await githubRepos(config.githubToken, fetchFn)) {
    let step = "lookup"
    try {
      const path = `/repos/${owner}/${encodeURIComponent(repo.name)}`
      const existing = await gitea(path)
      if (existing.ok) {
        const found = await existing.json() as GiteaRepo
        if (!found.mirror) {
          result.skipped.push(repo.name)
          continue
        }
        if (found.private === repo.private) continue
        step = "visibility"
        const edited = await gitea(path, {
          method: "PATCH",
          body: JSON.stringify({ private: repo.private }),
        })
        await edited.body?.cancel()
        if (edited.ok) result.updated.push(repo.name)
        else result.failed.push(`${repo.name} (visibility ${edited.status})`)
        continue
      }
      await existing.body?.cancel()
      if (existing.status !== 404) {
        result.failed.push(`${repo.name} (lookup ${existing.status})`)
        continue
      }
      step = "migrate"
      const created = await gitea("/repos/migrate", {
        method: "POST",
        body: JSON.stringify({
          clone_addr: repo.clone_url,
          repo_name: repo.name,
          repo_owner: owner,
          mirror: true,
          private: repo.private,
          description: repo.description ?? "",
          service: "git",
          auth_username: repo.owner.login,
          auth_password: config.githubToken,
        }),
      }, MIGRATE_TIMEOUT_MS)
      await created.body?.cancel()
      // The status only: an error body may quote the clone request.
      if (created.ok) result.created.push(repo.name)
      else result.failed.push(`${repo.name} (migrate ${created.status})`)
    } catch (error) {
      const why = error instanceof DOMException && error.name === "TimeoutError"
        ? "timed out"
        : "request failed"
      result.failed.push(`${repo.name} (${step} ${why})`)
    }
  }
  return result
}

/** Writes one pass's outcome: a summary line, then every skipped and failed repository by name. */
export function logPass(
  { created, updated, skipped, failed }: MirrorResult,
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
) {
  out(`created ${created.length} mirrors: ${created.join(", ") || "none"}`)
  if (updated.length) out(`changed visibility of ${updated.length}: ${updated.join(", ")}`)
  if (skipped.length) {
    err(
      `skipped ${skipped.length}, a Gitea repository of that name is not a mirror: ` +
        skipped.join(", "),
    )
  }
  if (failed.length) err(`failed ${failed.length}: ${failed.join(", ")}`)
}

/** The value of a required environment variable; throws when it is unset or empty. */
function requiredEnv(key: string): string {
  const value = Deno.env.get(key)
  if (!value) throw new Error(`${key} is not set`)
  return value
}

if (import.meta.main) {
  const config: MirrorConfig = {
    githubToken: requiredEnv("GITHUB_TOKEN"),
    giteaUrl: requiredEnv("GITEA_URL"),
    giteaToken: requiredEnv("GITEA_TOKEN"),
  }
  while (true) {
    try {
      logPass(await mirrorNew(config))
    } catch (error) {
      const cause = error instanceof Error && error.cause ? ` (${error.cause})` : ""
      console.error(`pass failed: ${error instanceof Error ? error.message : error}${cause}`)
    }
    await new Promise((resolve) => setTimeout(resolve, HOUR_MS))
  }
}
