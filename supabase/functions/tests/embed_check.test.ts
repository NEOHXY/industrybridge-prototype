import { assert, assertEquals } from "jsr:@std/assert@1";
import { compareVectors, cosine } from "../_shared/llm/embed_check.ts";

Deno.test("embed check: the same space, whatever the vector length", () => {
  const stored = [[1, 0, 0], [0, 1, 0], [0.6, 0.8, 0]];
  const r = compareVectors(stored.map((v) => v.map((x) => x * 3)), stored);
  assertEquals([r.n, r.same_min, r.top1, r.compatible], [3, 1, 1, true]);
});
Deno.test("embed check: another space is refused", () => {
  const r = compareVectors([[0, 0, 1], [1, 0, 0]], [[1, 0, 0], [0, 1, 0]]);
  assertEquals([r.top1, r.compatible], [0, false]);
  assert(!compareVectors([], []).compatible, "nothing compared is not a yes");
  assertEquals(cosine([0, 0], [1, 1]), 0);
});
