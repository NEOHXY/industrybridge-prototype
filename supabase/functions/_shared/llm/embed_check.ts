// Do two embedding models share one vector space? Compares fresh vectors with the stored ones of the same texts.
// Used by llm-ping {"embed_check":true} before a model may fill in for another one on the same column.
export function cosine(a: number[], b: number[]): number {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return x && y ? d / Math.sqrt(x * y) : 0;
}

export interface EmbedCheck { n: number; same_min: number; same_mean: number; other_mean: number; top1: number; compatible: boolean }

/** `fresh[i]` and `stored[i]` belong to the same text. `top1`: how often a fresh vector finds its own text first. */
export function compareVectors(fresh: number[][], stored: number[][]): EmbedCheck {
  const same: number[] = [], other: number[] = [];
  let hits = 0;
  fresh.forEach((v, i) => {
    const c = stored.map((s) => cosine(v, s));
    same.push(c[i]);
    c.forEach((x, j) => { if (j !== i) other.push(x); });
    if (c.every((x, j) => j === i || x < c[i])) hits++;
  });
  const mean = (l: number[]) => l.length ? l.reduce((a, b) => a + b, 0) / l.length : 0;
  const r = (x: number) => Math.round(x * 1e4) / 1e4, n = fresh.length;
  const same_min = n ? Math.min(...same) : 0;
  return { n, same_min: r(same_min), same_mean: r(mean(same)), other_mean: r(mean(other)), top1: n ? r(hits / n) : 0,
    compatible: n >= 2 && fresh.length === stored.length && same_min >= 0.98 };
}
