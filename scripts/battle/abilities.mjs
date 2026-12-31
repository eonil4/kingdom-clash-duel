/**
 * Special abilities, one strategy per game config table.
 * Tables without a strategy are reported by `unmodelledAbilities` instead of being guessed.
 *
 * Strategy hooks:
 * - `cast(unit, row, battle)`: returns true when the ability fired; the caster is then busy for `row.aspd`.
 * - `onDamaged(unit, row, battle)`: runs after the unit took damage, including the killing blow.
 */

/**
 * @typedef {{
 *   timeSec: number,
 *   enemiesWithin: (unit: any, radius: number) => any[],
 *   alliesWithin: (unit: any, radius: number) => any[],
 *   gapTo: (unit: any, target: any) => number,
 *   hit: (source: any, target: any, amount: number, options?: object) => void,
 *   kill: (unit: any) => void,
 * }} Battle
 */

/** @param {any} unit @param {any} row @param {Battle} battle */
function blast(unit, radius, attack, battle) {
  for (const enemy of battle.enemiesWithin(unit, radius)) {
    battle.hit(unit, enemy, attack, { isAoe: true });
  }
}

/** Once per life; `unit.spentAbilities` is created by the engine. */
function once(unit, row, effect) {
  if (unit.spentAbilities.has(row.key)) return;
  unit.spentAbilities.add(row.key);
  effect();
}

const suicideBlast = (unit, row, battle) =>
  once(unit, row, () => blast(unit, row.aoeRadius, row.attack, battle));

const STRATEGIES = {
  "abilityAoeDamage.json": {
    cast(unit, row, battle) {
      if (battle.enemiesWithin(unit, row.aoeRadius).length === 0) return false;
      blast(unit, row.aoeRadius, row.attack, battle);
      return true;
    },
  },
  "abilityAoeHeal.json": {
    cast(unit, row, battle) {
      const wounded = battle.alliesWithin(unit, row.aoeRadius).filter((ally) => ally.hp < ally.maxHp);
      for (const ally of wounded) {
        const healed = Math.min(ally.maxHp - ally.hp, row.healAmount);
        ally.hp += healed;
        unit.healingDone += healed;
      }
      return wounded.length > 0;
    },
  },
  "abilityAoeDamageSuicide.json": {
    cast(unit, row, battle) {
      if (!unit.target || battle.gapTo(unit, unit.target) > row.attackRange) return false;
      battle.kill(unit);
      suicideBlast(unit, row, battle);
      return true;
    },
    onDamaged(unit, row, battle) {
      if (!unit.alive) suicideBlast(unit, row, battle);
    },
  },
  "abilityFireGolem.json": {
    onDamaged(unit, row, battle) {
      if (!unit.alive) {
        blast(unit, row.deathAoeRadius, row.deathAoeAttack, battle);
      } else if (unit.hp < unit.maxHp * row.fireGolemHealthThresholdCoefficient) {
        once(unit, row, () => {
          unit.aspd *= row.attackSpeedMultiplier;
          unit.moveSpeed *= row.moveSpeedMultiplier;
        });
      }
    },
  },
};

/** @param {any} row */
const strategyOf = (row) =>
  /** @type {any} */ (STRATEGIES)[/** @type {keyof typeof STRATEGIES} */ (row._sourceTable)];

/**
 * TriggerNumber abilities fire after N default attacks, the others on their cooldown.
 * @param {any} unit
 * @param {any} row
 * @param {number} timeSec
 */
function isReady(unit, row, timeSec) {
  const last = unit.abilityUse.get(row.key);
  if (row.triggerNumber > 0) return unit.attackCount >= (last?.attackCount ?? 0) + row.triggerNumber;
  return timeSec >= (last?.timeSec ?? 0) + (row.cooldown ?? 0);
}

/**
 * Cast the first ready ability. Returns the caster's busy time, or null when nothing was cast.
 * @param {any} unit
 * @param {Battle} battle
 * @returns {number | null}
 */
export function castAbility(unit, battle) {
  for (const row of unit.abilities) {
    const strategy = strategyOf(row);
    if (!strategy?.cast || !isReady(unit, row, battle.timeSec)) continue;
    if (!strategy.cast(unit, row, battle)) continue;
    unit.abilityUse.set(row.key, { attackCount: unit.attackCount, timeSec: battle.timeSec });
    return row.aspd ?? 0;
  }
  return null;
}

/**
 * @param {any} unit
 * @param {Battle} battle
 */
export function notifyDamaged(unit, battle) {
  for (const row of unit.abilities) strategyOf(row)?.onDamaged?.(unit, row, battle);
}

/**
 * Ability keys present in the armies that the simulator ignores.
 * @param {any[]} units
 */
export function unmodelledAbilities(units) {
  const keys = units.flatMap((unit) => [
    ...(unit.abilities ?? []).filter((row) => !strategyOf(row)).map((row) => row.key),
    ...(unit.gearAbilityIds ?? []),
  ]);
  return [...new Set(keys)].sort();
}
