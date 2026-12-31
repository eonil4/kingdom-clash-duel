/**
 * Damage stages in the order used by the game's HealthService.Damage (3.4.1).
 * Defense takes no part in it.
 */

/**
 * @typedef {{
 *   source: any,
 *   target: any,
 *   amount: number,
 *   isDefault?: boolean,
 *   isAoe?: boolean,
 *   isReflect?: boolean,
 * }} Damage
 */

const NO_MODIFIERS = {
  miss: 0,
  evasion: 0,
  aoeEvasion: 0,
  damageMultiplier: 1,
  defaultDamageMultiplier: 1,
  reflectDamageMultiplier: 1,
  damageSum: 0,
  reflect: 0,
};

/** @param {any} unit */
const modifiersOf = (unit) => ({ ...NO_MODIFIERS, ...unit.modifiers });

/**
 * @param {Damage} damage
 */
function baseAmount({ source, amount, isDefault }) {
  if (!isDefault) return amount;
  if (source.flags.has("noDamage")) return 0;
  return source.flags.has("oneShot") ? Number.MAX_SAFE_INTEGER : amount;
}

/**
 * @param {Damage} damage
 * @param {() => number} rng
 */
function isAvoided({ source, target, isDefault, isAoe }, rng) {
  if (!isDefault) return false;
  const { evasion, aoeEvasion } = modifiersOf(target);
  const chances = [modifiersOf(source).miss, evasion, isAoe ? aoeEvasion : 0];
  return chances.some((chance) => chance > 0 && rng() < chance);
}

/**
 * @param {Damage} damage
 * @param {number} amount
 */
function modify({ target, isDefault, isReflect }, amount) {
  const m = modifiersOf(target);
  const scaled =
    amount *
    m.damageMultiplier *
    (isDefault ? m.defaultDamageMultiplier : 1) *
    (isReflect ? m.reflectDamageMultiplier : 1);
  return Math.max(0, scaled + m.damageSum);
}

/**
 * Apply one hit. Returns the HP actually removed.
 * @param {Damage} damage
 * @param {{ rng: () => number, onDamaged?: (unit: any, source: any) => void }} context
 * @returns {number}
 */
export function applyDamage(damage, context) {
  const { source, target } = damage;
  if (!target.alive || target.flags.has("invulnerable")) return 0;
  if (isAvoided(damage, context.rng)) return 0;

  const amount = modify(damage, baseAmount(damage));
  const { reflect } = modifiersOf(target);
  if (damage.isDefault && reflect > 0) {
    applyDamage(
      { source: target, target: source, amount: Math.min(amount, target.hp) * reflect, isReflect: true },
      context,
    );
  }

  const applied = Math.min(target.hp, amount);
  target.hp -= applied;
  target.damageTaken += applied;
  source.damageDealt += applied;
  if (target.hp <= 0) {
    target.alive = false;
    source.kills += 1;
  }
  context.onDamaged?.(target, source);
  return applied;
}
