import { describe, expect, it } from "vitest";
import { computeDamage } from "../../scripts/battle/combat-engine.mjs";
import { estimateClashScore } from "../../scripts/battle/clash-score.mjs";

describe("computeDamage", () => {
  it("floors at 1", () => {
    expect(computeDamage(5, 100)).toBe(1);
  });

  it("applies defense factor 0.5", () => {
    expect(computeDamage(100, 40)).toBe(80);
  });

  it("coerces numeric strings before applying the minimum", () => {
    expect(computeDamage("10" as never, "20" as never)).toBe(1);
  });
});

describe("estimateClashScore", () => {
  it("applies token rate and limit", () => {
    const score = estimateClashScore({
      attackerPower: 1_000_000,
      defenderPower: 800_000,
      unitsDefeated: 20,
      outcome: "Victory",
      clanConstants: { pvpClashPointToTokenRate: 0.00037, pvpClashTokenBattleLimit: 2000 },
    });
    expect(score.pointsEstimate).toBeGreaterThan(0);
    expect(score.tokenEstimate).toBeLessThanOrEqual(2000);
    expect(score.tokenRate).toBe(0.00037);
  });

  it("uses defaults for absent or zero constants and falls back for unknown outcomes", () => {
    const defaults = estimateClashScore({
      attackerPower: -1_000_000,
      defenderPower: -1_000_000,
      unitsDefeated: 0,
      outcome: "Unknown",
      clanConstants: undefined as never,
    });
    expect(defaults.pointsEstimate).toBe(0);
    expect(defaults.tokenEstimate).toBe(0);
    expect(defaults.tokenRate).toBe(0.00037);
    expect(defaults.tokenBattleLimit).toBe(2000);
    expect(defaults.components.outcomeMult).toBe(0.35);

    const zeroConstants = estimateClashScore({
      attackerPower: 1_000_000,
      defenderPower: 0,
      unitsDefeated: 0,
      outcome: "Victory",
      clanConstants: { pvpClashPointToTokenRate: 0, pvpClashTokenBattleLimit: 0 },
    });
    expect(zeroConstants.tokenRate).toBe(0.00037);
    expect(zeroConstants.tokenBattleLimit).toBe(2000);
  });
});
