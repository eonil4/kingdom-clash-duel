import { describe, expect, it } from "vitest";
import {
  simulateCombat,
  summarizeSide,
} from "../../scripts/battle/combat-engine.mjs";

function unit(side: "attacker" | "defender", id: string, overrides: Record<string, unknown> = {}) {
  return {
    instanceId: id,
    side,
    templateId: "t",
    levelId: "t_1",
    name: id,
    kind: "troop",
    isHero: false,
    hp: 100,
    maxHp: 100,
    attack: 10,
    defense: 0,
    aspd: 1,
    attackCooldown: 1,
    attackRange: 1,
    minAttackDistance: 0,
    moveSpeed: 1,
    attackType: "Melee",
    slotIndex: 0,
    aoeRadius: -1,
    damageDealt: 0,
    damageTaken: 0,
    kills: 0,
    cooldownRemaining: 0,
    alive: true,
    flags: new Set<string>(),
    ...overrides,
  };
}

describe("simulateCombat", () => {
  it("is deterministic for a given seed", () => {
    const run = () => {
      const sim = simulateCombat({
        attackerUnits: [unit("attacker", "a1"), unit("attacker", "a2")],
        defenderUnits: [unit("defender", "d1"), unit("defender", "d2")],
        seed: 1234,
        maxDurationSec: 60,
      });
      return {
        outcome: sim.outcome,
        duration: sim.durationSec,
        hp: sim.units.map((u: { instanceId: string; hp: number }) => [u.instanceId, u.hp]),
      };
    };

    expect(run()).toEqual(run());
  });

  it("declares victory when the defender is wiped", () => {
    const sim = simulateCombat({
      attackerUnits: [unit("attacker", "a1", { attack: 1000, aspd: 10 })],
      defenderUnits: [unit("defender", "d1", { hp: 50, maxHp: 50 })],
      seed: 1,
      maxDurationSec: 10,
    });

    expect(sim.outcome).toEqual({ outcome: "Victory", outcomeReason: "enemy_wiped" });
    expect(sim.timedOut).toBe(false);
    const defender = sim.units.find((u: { instanceId: string }) => u.instanceId === "d1");
    expect(defender?.alive).toBe(false);
    expect(defender?.hp).toBe(0);
  });

  it("declares defeat when the attacker is wiped", () => {
    const sim = simulateCombat({
      attackerUnits: [unit("attacker", "a1", { hp: 20, maxHp: 20, attack: 1 })],
      defenderUnits: [unit("defender", "d1", { attack: 1000, aspd: 10 })],
      seed: 2,
      maxDurationSec: 10,
    });

    expect(sim.outcome).toEqual({ outcome: "Defeat", outcomeReason: "attacker_wiped" });
  });

  it("times out into a draw when nobody can attack", () => {
    const sim = simulateCombat({
      attackerUnits: [unit("attacker", "a1", { flags: new Set(["canNotAttack"]) })],
      defenderUnits: [unit("defender", "d1", { flags: new Set(["canNotAttack"]) })],
      seed: 3,
      maxDurationSec: 1,
    });

    expect(sim.timedOut).toBe(true);
    expect(sim.durationSec).toBe(1);
    expect(sim.outcome).toEqual({ outcome: "Draw", outcomeReason: "timeout_tie" });
  });

  it("applies AoE splash to another unit in the same lane", () => {
    const sim = simulateCombat({
      attackerUnits: [unit("attacker", "a1", { attack: 1000, aspd: 10, aoeRadius: 1 })],
      defenderUnits: [
        unit("defender", "d1", { hp: 50, maxHp: 50 }),
        unit("defender", "d2", { hp: 100, maxHp: 100 }),
      ],
      seed: 4,
      maxDurationSec: 10,
    });

    const defender2 = sim.units.find((u: { instanceId: string }) => u.instanceId === "d2");
    expect(defender2?.alive).toBe(false);
    const attacker = sim.units.find((u: { instanceId: string }) => u.instanceId === "a1");
    expect(attacker?.kills).toBe(2);
  });

  it("accounts damage so hp + damageDealt adds up to the initial pool", () => {
    const sim = simulateCombat({
      attackerUnits: [unit("attacker", "a1", { attack: 30, aspd: 1 })],
      defenderUnits: [unit("defender", "d1", { hp: 100, maxHp: 100, attack: 1 })],
      seed: 5,
      maxDurationSec: 5,
    });

    const defender = sim.units.find((u: { instanceId: string }) => u.instanceId === "d1");
    expect(defender.hp + defender.damageTaken).toBe(100);
    expect(defender.damageTaken).toBeGreaterThan(0);
  });

  it("uses the default seed and duration and copies non-Set flags", () => {
    const flags = ["canNotAttack"];
    const sim = simulateCombat({
      attackerUnits: [
        unit("attacker", "a1", { flags }),
        unit("attacker", "a2", { flags: undefined, aspd: 0, attackCooldown: 0 }),
      ],
      defenderUnits: [],
    });

    expect(sim).toMatchObject({
      durationSec: 0,
      timedOut: false,
      outcome: { outcome: "Victory", outcomeReason: "enemy_wiped" },
    });
    expect(sim.units[0].flags).toEqual(new Set(flags));
    expect(sim.units[0].flags).not.toBe(flags);
    expect(sim.units[1].flags).toEqual(new Set());
  });

  it("filters untargetable and invulnerable units and skips no-damage targets", () => {
    const sim = simulateCombat({
      attackerUnits: [
        unit("attacker", "a1", {
          attack: 100,
          attackCooldown: 0,
          slotIndex: 2,
        }),
      ],
      defenderUnits: [
        unit("defender", "d1", { flags: new Set(["unTargetable"]) }),
        unit("defender", "d2", { flags: new Set(["invulnerable"]) }),
        unit("defender", "d3", { flags: new Set(["noDamage"]) }),
      ],
      seed: 8,
      maxDurationSec: 2,
    });

    expect(
      sim.units.slice(1).every((defender: { hp: number }) => defender.hp === 100),
    ).toBe(true);
    expect(
      sim.units.slice(1).every((defender: { alive: boolean }) => defender.alive),
    ).toBe(true);

    const noTargets = simulateCombat({
      attackerUnits: [unit("attacker", "a2", { attackCooldown: 0 })],
      defenderUnits: [
        unit("defender", "d4", { flags: new Set(["unTargetable"]) }),
        unit("defender", "d5", { flags: new Set(["invulnerable"]) }),
      ],
      seed: 9,
      maxDurationSec: 1,
    });
    expect(
      noTargets.units.slice(1).every((defender: { hp: number }) => defender.hp === 100),
    ).toBe(true);
  });

  it("applies non-lethal splash only to same-lane survivors", () => {
    const sameLane = simulateCombat({
      attackerUnits: [
        unit("attacker", "a1", {
          attack: 10,
          attackCooldown: 0,
          aoeRadius: 1,
          slotIndex: 0,
        }),
      ],
      defenderUnits: [
        unit("defender", "d1", { hp: 50, maxHp: 50, slotIndex: 0 }),
        unit("defender", "d2", { slotIndex: 0 }),
      ],
      seed: 6,
      maxDurationSec: 1,
    });
    const splashTarget = sameLane.units.find(
      (target: { instanceId: string; damageTaken: number; alive: boolean }) =>
        target.instanceId === "d2",
    );
    expect(splashTarget?.damageTaken).toBeGreaterThan(0);
    expect(splashTarget?.alive).toBe(true);

    const otherLane = simulateCombat({
      attackerUnits: [unit("attacker", "a2", { aoeRadius: 1, slotIndex: 4 })],
      defenderUnits: [
        unit("defender", "d3", { slotIndex: 0 }),
        unit("defender", "d4", { slotIndex: 1 }),
      ],
      seed: 7,
      maxDurationSec: 1,
    });
    expect(
      otherLane.units.filter(
        (target: { side: string; damageTaken: number }) =>
          target.side === "defender" && target.damageTaken > 0,
      ),
    ).toHaveLength(1);
  });
});

describe("summarizeSide", () => {
  it("summarizes living, lost, hero, and troop damage for one side", () => {
    const hero = unit("attacker", "hero", {
      isHero: true,
      hp: 30,
      damageDealt: 12,
      damageTaken: 3,
      kills: 1,
    });
    const troop = unit("attacker", "troop", {
      hp: 0,
      alive: false,
      damageDealt: 7,
      damageTaken: 20,
      kills: 2,
    });
    const enemy = unit("defender", "enemy", { damageDealt: 100 });

    expect(summarizeSide([hero, troop, enemy], "attacker")).toEqual({
      livingUnits: 1,
      totalUnits: 2,
      hpRemaining: 30,
      damageDealt: 19,
      damageTaken: 23,
      unitsKilled: 3,
      unitsLost: 1,
      heroDamage: 12,
      troopDamage: 7,
    });
  });
});
