import { assertEquals, assertThrows } from "@std/assert"
import { moves } from "./pick.ts"

const NAMES = ["a", "b", "c", "d", "e", "f"]

Deno.test("moves goes down from the top to a stack near the start", () => {
  assertEquals(moves(NAMES, ["c"]), ["Down@180ms 2"])
})

Deno.test("moves wraps up from the top to a stack near the end", () => {
  assertEquals(moves(NAMES, ["e"]), ["Up@180ms 2"])
})

Deno.test("moves starts each move from the stack picked before", () => {
  assertEquals(moves(NAMES, ["e", "c", "d"]), ["Up@180ms 2", "Up@180ms 2", "Down@180ms 1"])
})

Deno.test("moves leaves the cursor where it is when it is on the stack already", () => {
  assertEquals(moves(NAMES, ["a"]), [""])
})

Deno.test("moves refuses a stack the catalog does not have", () => {
  assertThrows(() => moves(NAMES, ["zz"]), Error, "no stack named zz")
})
