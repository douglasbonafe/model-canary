import { describe, expect, it } from "vitest";
import {
  fisherExactLess,
  holmAdjust,
  kolmogorovQ,
  ksPValue,
  ksStatistic,
  logFactorial,
  median,
  wilsonInterval,
} from "../src/stats.ts";

// Expected values below were computed independently:
//  - "by hand" values are derived in the comments;
//  - "SciPy" values come from scipy 1.18 (stats.fisher_exact(alternative="less"),
//    stats.binomtest(...).proportion_ci(method="wilson"), stats.ks_2samp, special.kolmogorov).

describe("fisherExactLess", () => {
  it("matches the lady-tasting-tea table by hand: P(X<=1) for 3/4 vs 1/4 = (1 + 16) / 70", () => {
    // Hypergeometric N=8, K=4 passes, n=4 current draws: P(0)=1/70, P(1)=16/70.
    expect(fisherExactLess(3, 4, 1, 4)).toBeCloseTo(17 / 70, 12);
  });

  it("perfect separation 10/10 vs 0/10 has p = 1 / C(20,10)", () => {
    expect(fisherExactLess(10, 10, 0, 10)).toBeCloseTo(1 / 184756, 15);
  });

  it.each([
    [28, 30, 6, 20, 3.519832904087205e-6],
    [29, 30, 11, 20, 0.0005085099832338362],
    [27, 30, 17, 20, 0.45560327738866135],
    [112, 120, 54, 80, 2.524939158611314e-6],
  ])("%i/%i vs %i/%i matches SciPy", (bp, bt, cp, ct, expected) => {
    expect(fisherExactLess(bp, bt, cp, ct)).toBeCloseTo(expected, 12);
  });

  it("is one-sided: an improvement is never significant", () => {
    expect(fisherExactLess(10, 20, 20, 20)).toBeCloseTo(1, 12);
  });

  it("rejects impossible tables", () => {
    expect(() => fisherExactLess(5, 4, 1, 4)).toThrow(RangeError);
    expect(() => fisherExactLess(1.5, 4, 1, 4)).toThrow(RangeError);
  });

  it("logFactorial is exact for small n", () => {
    expect(Math.exp(logFactorial(10))).toBeCloseTo(3628800, 4);
  });
});

describe("wilsonInterval", () => {
  it("8/10 matches SciPy", () => {
    const ci = wilsonInterval(8, 10);
    expect(ci.low).toBeCloseTo(0.4901624715366418, 10);
    expect(ci.high).toBeCloseTo(0.9433178485456248, 10);
  });

  it("0/20 has a non-degenerate upper bound (unlike the Wald interval)", () => {
    const ci = wilsonInterval(0, 20);
    expect(ci.low).toBe(0);
    expect(ci.high).toBeCloseTo(0.16112515805281935, 10);
  });
});

describe("ksStatistic", () => {
  it("matches SciPy on continuous data", () => {
    const a = [1.2, 3.4, 2.2, 5.0, 4.4, 0.3, 2.9];
    const b = [2.5, 6.1, 4.8, 7.7, 5.5, 3.9];
    expect(ksStatistic(a, b)).toBeCloseTo(0.5476190476190476, 12);
  });

  it("handles ties: at x=3, F_a=6/6 and F_b=3/8, so D=0.625", () => {
    expect(ksStatistic([1, 2, 2, 3, 3, 3], [2, 3, 3, 4, 4, 5, 5, 5])).toBeCloseTo(0.625, 12);
  });

  it("is 0 for identical samples and 1 for disjoint ones", () => {
    expect(ksStatistic([1, 2, 3], [3, 2, 1])).toBe(0);
    expect(ksStatistic([1, 2, 3], [4, 5, 6])).toBe(1);
  });
});

describe("kolmogorovQ / ksPValue", () => {
  it.each([
    [0.5, 0.9639452436648751],
    [1.0, 0.26999967167735456],
    [1.18, 0.1234538094297657],
    [1.36, 0.049485876755377876],
    [1.63, 0.009846364888486529],
    [2.0, 0.0006709252557796953],
  ])("Q(%f) matches SciPy's special.kolmogorov", (lambda, expected) => {
    expect(kolmogorovQ(lambda)).toBeCloseTo(expected, 9);
  });

  it("applies Stephens' correction: D=0.3, n=40, m=50 -> lambda=1.45721 -> p=0.0286157", () => {
    expect(ksPValue(0.3, 40, 50)).toBeCloseTo(0.02861567704530982, 9);
  });
});

describe("holmAdjust", () => {
  it("matches a hand computation", () => {
    // sorted: 0.005*4=0.02, 0.01*3=0.03, 0.03*2=0.06, 0.04*1=0.04 -> monotone max -> 0.06
    const adj = holmAdjust([0.01, 0.04, 0.03, 0.005]);
    expect(adj[0]).toBeCloseTo(0.03, 12);
    expect(adj[1]).toBeCloseTo(0.06, 12);
    expect(adj[2]).toBeCloseTo(0.06, 12);
    expect(adj[3]).toBeCloseTo(0.02, 12);
  });

  it("caps at 1", () => {
    expect(holmAdjust([0.5, 0.6])).toEqual([1, 1]);
  });
});

describe("median", () => {
  it("averages the middle pair for even-sized samples", () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([5, 1, 3])).toBe(3);
  });
});
