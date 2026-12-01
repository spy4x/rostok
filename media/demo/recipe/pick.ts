/**
 * Finds the demo's stacks in the wizard's stack picker by name: prints one vhs command per stack
 * that moves the picker's cursor from the previous stack (or the top of the list) to it, taking
 * the shorter way round, since the list wraps. record.sh puts the lines into tapes/05-pick.tape.
 *
 * ```bash
 * deno run pick.ts traefik omni-tools
 * ```
 *
 * The order is the repo's own catalog, which matches the published CLI the demo installs once
 * the release is out; record.sh still checks the ticked stacks after the take.
 *
 * @module
 */
import { loadCatalog } from "../../../cli/catalog.ts"

/** How fast the cursor moves, as vhs's per-key delay. */
const STEP = "180ms"

/**
 * The vhs command that moves the cursor to each of `picks` in turn, starting at the top of
 * `names`, the picker's list in its order. An empty line where the cursor is there already.
 */
export function moves(names: string[], picks: string[]): string[] {
  let at = 0
  return picks.map((pick) => {
    const to = names.indexOf(pick)
    if (to < 0) throw new Error(`the catalog has no stack named ${pick}`)
    const down = (to - at + names.length) % names.length
    const up = names.length - down
    at = to
    if (down === 0) return ""
    return down <= up ? `Down@${STEP} ${down}` : `Up@${STEP} ${up}`
  })
}

if (import.meta.main) {
  const names = loadCatalog().map((entry) => entry.name)
  console.log(moves(names, Deno.args).join("\n"))
}
