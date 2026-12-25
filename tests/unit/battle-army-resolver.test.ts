import { describe, expect, it } from "vitest";
import { resolveArmy } from "../../scripts/battle/army-resolver.mjs";

function makeConfig() {
  return {
    troops: {
      T1: { attackType: "Ranged" },
      T2: { squadInfoName: "Heavy" },
    },
    troopsLevel: {
      T1_1: {
        power: 0,
        count: 0,
        health: 0,
        attack: 0,
        defense: 0,
        moveSpeed: 0,
        attackRange: 0,
        minAttackDistance: 0,
        aspd: 0,
        attackCooldown: 0,
      },
      T2_2: {
        power: 20,
        count: "2",
        health: 8,
        attack: 3,
        defense: 1,
        moveSpeed: 2,
        attackRange: 5,
        minAttackDistance: 1,
        aspd: 2,
        attackCooldown: 1,
        cellPatternId: "missing-pattern",
      },
    },
    troopAbilityByLevel: new Map([
      ["T2_2", { defaultAbilityId: "partial", abilityId: "special" }],
    ]),
    troopsSquadCellPattern: {},
    hero: { H1: {}, H2: { attackType: "Ranged" } },
    heroLevel: {
      H1_1: {
        power: 30,
        health: 10,
        attack: 4,
        defense: 2,
        moveSpeed: 3,
        attackRange: 4,
        minAttackDistance: 1,
        aspd: 2,
        attackCooldown: 1,
      },
      H2_1: {
        power: 0,
        health: 0,
        attack: 0,
        defense: 0,
        moveSpeed: 0,
        attackRange: 0,
        minAttackDistance: 0,
        aspd: 0,
        attackCooldown: 0,
      },
    },
    heroAbilityByLevel: new Map(),
    abilityByKey: new Map([
      [
        "partial",
        {
          attack: 0,
          attackRange: 6,
          attackCooldown: 2,
          attackType: "Range",
          aoeRadius: 4,
          aoeAngle: 45,
        },
      ],
    ]),
    gearLevel: {
      Gnull_level1: {},
      Gability_level2: { abilityId: "gear-ability" },
    },
  };
}

describe("resolveArmy fallbacks", () => {
  it("rejects hero slots without a valid id and level", () => {
    expect(() =>
      resolveArmy(makeConfig(), { slots: [{ kind: "hero", level: 1 }] }, "attacker"),
    ).toThrow("Invalid hero slot");
  });

  it("uses safe troop defaults and partial ability stats", () => {
    const army = resolveArmy(
      makeConfig(),
      {
        slots: [
          { kind: "troop", troopId: "T2", level: "2", slotIndex: "2" },
          { kind: "troop", troopId: "T1", level: 1 },
          { kind: "hero", heroId: "H2", level: 1 },
        ],
      },
      "attacker",
    );

    expect(army).toMatchObject({
      playerId: "attacker",
      displayName: "attacker",
      totalPowerHint: undefined,
      armyPower: 20,
    });
    expect(army.cards.map((card: { kind: string }) => card.kind)).toEqual([
      "troop",
      "hero",
      "troop",
    ]);
    expect(army.cards[0]).toMatchObject({
      count: 1,
      power: 0,
      cellPatternId: null,
      patternId: null,
      defaultAbilityId: null,
      specialAbilityId: null,
    });
    expect(army.units[0]).toMatchObject({
      instanceId: "attacker-t-1",
      name: "T1",
      factionId: null,
      hp: 1,
      attack: 1,
      defense: 0,
      moveSpeed: 1,
      attackType: "Ranged",
      aoeRadius: -1,
      aoeAngle: 0,
    });
    expect(army.cards[1]).toMatchObject({
      kind: "hero",
      power: 0,
      defaultAbilityId: null,
      gearAbilityIds: [],
    });
    expect(army.units[1]).toMatchObject({
      instanceId: "attacker-h-2",
      name: "H2",
      hp: 1,
      attack: 1,
      defense: 0,
      moveSpeed: 1,
      attackType: "Ranged",
    });
    expect(army.cards[2]).toMatchObject({
      count: 2,
      cellPatternId: "missing-pattern",
      patternId: null,
      defaultAbilityId: "partial",
      specialAbilityId: "special",
    });
    expect(army.units.slice(2).map((resolved: { instanceId: string }) => resolved.instanceId)).toEqual([
      "attacker-t-3",
      "attacker-t-4",
    ]);
    expect(army.units[2]).toMatchObject({
      attack: 1,
      attackRange: 6,
      minAttackDistance: 1,
      aspd: 2,
      attackCooldown: 2,
      attackType: "Range",
      aoeRadius: 4,
      aoeAngle: 45,
    });
  });

  it("resolves hero gear and drops gear rows without an ability id", () => {
    const army = resolveArmy(
      makeConfig(),
      {
        playerId: "player",
        totalPowerHint: "30",
        slots: [
          {
            kind: "hero",
            heroId: "H1",
            level: 1,
            gear: {
              weapon: "Gnull",
              weaponLevel: 1,
              armor: "Gability",
              armorLevel: 2,
            },
          },
        ],
      },
      "defender",
    );

    expect(army).toMatchObject({
      playerId: "player",
      displayName: "player",
      totalPowerHint: undefined,
      armyPower: 30,
      cards: [
        {
          kind: "hero",
          gearAbilityIds: ["gear-ability"],
          defaultAbilityId: null,
          specialAbilityId: null,
        },
      ],
    });
    expect(army.units[0]).toMatchObject({
      instanceId: "defender-h-1",
      name: "H1",
      factionId: null,
      attack: 4,
      attackType: "Melee",
      gearAbilityIds: ["gear-ability"],
    });
  });
});
