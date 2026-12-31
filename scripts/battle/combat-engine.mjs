/**
 * Clan Clash combat engine, modelled on the decompiled 3.4.1 battle code.
 * Per tick each unit tries a special ability, then its default attack, then moves.
 * Unit separation is an approximation of the game's RVO navigation.
 * See doc/architecture/kc-battle-formulas.MD.
 */
import { castAbility, notifyDamaged } from "./abilities.mjs";
import { applyDamage } from "./damage-pipeline.mjs";
import { ARENA } from "./formation.mjs";

export const TICK_DT_SEC = 0.1;
export const DEFAULT_MAX_DURATION_SEC = 300;
/** The first cooldown of a unit is stretched by a random factor from this range. */
const FIRST_COOLDOWN_FACTOR = { min: 1, max: 1.5 };
/** Units with engagement movement resume walking only once the gap grew by this much. */
const ENGAGEMENT_SLACK = 1;
const EPSILON = 1e-9;

const UNIT_DEFAULTS = {
  x: 0,
  z: 0,
  radius: 0.5,
  swingRatio: 0.5,
  projectileSecPerMeter: 0,
  engagementMovement: false,
  pierce: null,
  abilities: [],
};

/**
 * Mulberry32 PRNG for deterministic sims.
 * @param {number} seed
 */
function createRng(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {number} seconds */
export function ceilToTick(seconds) {
  return Math.ceil(seconds / TICK_DT_SEC - EPSILON) * TICK_DT_SEC;
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
/** Distance to the target's edge, as used by every range check in the game. */
const gapTo = (unit, target) => distance(unit, target) - target.radius;
const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

/**
 * @param {any[]} units
 * @param {"attacker"|"defender"} side
 */
function living(units, side) {
  return units.filter((u) => u.side === side && u.alive);
}

/** @param {any} unit */
function toRuntimeUnit(unit) {
  return {
    ...UNIT_DEFAULTS,
    ...unit,
    flags: new Set(unit.flags ?? []),
    target: null,
    phase: "idle",
    phaseEndsAt: 0,
    attackCount: 0,
    holding: false,
    healingDone: 0,
    abilityUse: new Map(),
    spentAbilities: new Set(),
  };
}

/** One battle: owns the units, the clock and hits that are still in flight. */
class BattleSimulation {
  /** @param {any[]} units @param {number} seed */
  constructor(units, seed) {
    this.units = units;
    this.rng = createRng(seed);
    this.timeSec = 0;
    /** @type {{ at: number, land: () => void }[]} */
    this.pendingHits = [];
    this.gapTo = gapTo;
    this.damageContext = {
      rng: this.rng,
      onDamaged: (/** @type {any} */ unit) => notifyDamaged(unit, this),
    };
  }

  enemiesOf(unit) {
    return this.units.filter((u) => u.side !== unit.side && u.alive);
  }

  enemiesWithin(origin, radius) {
    return this.enemiesOf(origin).filter((enemy) => distance(origin, enemy) <= radius);
  }

  alliesWithin(origin, radius) {
    return living(this.units, origin.side).filter((ally) => distance(origin, ally) <= radius);
  }

  hit(source, target, amount, options = {}) {
    applyDamage({ source, target, amount, ...options }, this.damageContext);
  }

  kill(unit) {
    unit.hp = 0;
    unit.alive = false;
  }

  /** Nearest enemy; kept until it dies. */
  acquireTarget(unit) {
    if (unit.target?.alive) return;
    unit.target = null;
    let best = Infinity;
    for (const enemy of this.enemiesOf(unit)) {
      const d = distance(unit, enemy);
      if (d < best && !enemy.flags.has("unTargetable")) {
        best = d;
        unit.target = enemy;
      }
    }
  }

  schedule(delaySec, land) {
    if (delaySec <= 0) land();
    else this.pendingHits.push({ at: this.timeSec + delaySec, land });
  }

  landHits() {
    const due = this.pendingHits.filter((h) => h.at <= this.timeSec + EPSILON);
    this.pendingHits = this.pendingHits.filter((h) => h.at > this.timeSec + EPSILON);
    for (const { land } of due) land();
  }

  performAttack(unit) {
    const { target } = unit;
    if (!target?.alive) return;
    unit.attackCount += 1;
    if (unit.pierce) this.firePiercing(unit, target);
    else if (unit.attackType === "Range") this.fireProjectile(unit, target);
    else if (unit.aoeRadius > 0) this.strikeArea(unit, unit, target);
    else this.hit(unit, target, unit.attack, { isDefault: true });
  }

  /** Every enemy in the circle (or cone towards the target) takes the full damage. */
  strikeArea(unit, center, target) {
    const facing = Math.atan2(target.x - unit.x, target.z - unit.z);
    const halfAngle = unit.aoeAngle > 0 ? (unit.aoeAngle * Math.PI) / 360 : Math.PI;
    for (const enemy of this.enemiesOf(unit)) {
      if (distance(center, enemy) > unit.aoeRadius) continue;
      const offset = Math.atan2(enemy.x - unit.x, enemy.z - unit.z) - facing;
      if (Math.abs(Math.atan2(Math.sin(offset), Math.cos(offset))) > halfAngle + EPSILON) continue;
      this.hit(unit, enemy, unit.attack, { isDefault: true, isAoe: true });
    }
  }

  fireProjectile(unit, target) {
    const landing = { x: target.x, z: target.z };
    this.schedule(distance(unit, target) * unit.projectileSecPerMeter, () => {
      if (unit.aoeRadius > 0) this.strikeArea({ ...unit, aoeAngle: 0 }, landing, target);
      else this.hit(unit, target, unit.attack, { isDefault: true });
    });
  }

  /** The shot flies on in a straight line and hits everything on its way. */
  firePiercing(unit, target) {
    const range = Math.max(distance(unit, target), EPSILON);
    const dir = { x: (target.x - unit.x) / range, z: (target.z - unit.z) / range };
    for (const enemy of this.enemiesOf(unit)) {
      const dx = enemy.x - unit.x;
      const dz = enemy.z - unit.z;
      const along = dx * dir.x + dz * dir.z;
      const aside = Math.abs(dx * dir.z - dz * dir.x);
      if (along < 0 || along > unit.pierce.distance || aside > unit.aoeRadius) continue;
      this.schedule(along / unit.pierce.speed, () =>
        this.hit(unit, enemy, unit.attack, { isDefault: true }),
      );
    }
  }

  enterPhase(unit, phase, durationSec) {
    unit.phase = phase;
    unit.phaseEndsAt = this.timeSec + durationSec;
  }

  cooldownOf(unit) {
    if (unit.attackCount !== 1) return unit.attackCooldown;
    const { min, max } = FIRST_COOLDOWN_FACTOR;
    return unit.attackCooldown * (min + (max - min) * this.rng());
  }

  /** Advance the attack cycle: idle -> swing -> recover -> cooldown | hold -> idle. */
  updateAttack(unit) {
    const duration = ceilToTick(unit.aspd);
    const swing = Math.min(duration, ceilToTick(unit.aspd * unit.swingRatio));
    const elapsed = this.timeSec + EPSILON >= unit.phaseEndsAt;

    if (unit.phase === "swing" && elapsed) {
      this.performAttack(unit);
      this.enterPhase(unit, "recover", duration - swing);
    } else if (unit.phase === "recover" && elapsed) {
      const cooldown = this.cooldownOf(unit);
      const inPosition = !unit.target?.alive || gapTo(unit, unit.target) <= unit.minAttackDistance;
      this.enterPhase(unit, inPosition || cooldown === 0 ? "hold" : "cooldown", cooldown);
    } else if (elapsed) {
      unit.phase = "idle";
    }

    if (unit.phase === "idle" && unit.target && gapTo(unit, unit.target) < unit.attackRange) {
      this.enterPhase(unit, "swing", swing);
    }
  }

  move(unit) {
    if (!unit.target?.alive || unit.flags.has("canNotMove")) return;
    const gap = gapTo(unit, unit.target);
    const slack = unit.holding && unit.engagementMovement ? ENGAGEMENT_SLACK : 0;
    unit.holding = gap <= unit.minAttackDistance + slack;
    if (unit.holding) return;
    const step = Math.min(unit.moveSpeed * TICK_DT_SEC, gap - unit.minAttackDistance);
    const range = distance(unit, unit.target);
    unit.x += ((unit.target.x - unit.x) / range) * step;
    unit.z += ((unit.target.z - unit.z) / range) * step;
  }

  updateUnit(unit) {
    if (!unit.alive || unit.flags.has("aiDisabled")) return;
    this.acquireTarget(unit);
    if (!unit.flags.has("canNotAttack")) {
      if (unit.phase === "idle" && this.tryAbility(unit)) return;
      this.updateAttack(unit);
      if (unit.phase !== "idle" && unit.phase !== "cooldown") return;
    }
    this.move(unit);
  }

  tryAbility(unit) {
    const busySec = castAbility(unit, this);
    if (busySec === null) return false;
    this.enterPhase(unit, "casting", ceilToTick(busySec));
    return true;
  }

  /** Push overlapping units apart and keep them inside the arena. */
  separate() {
    const alive = this.units.filter((u) => u.alive);
    for (let i = 0; i < alive.length; i++) {
      const a = alive[i];
      for (let j = i + 1; j < alive.length; j++) {
        const b = alive[j];
        const reach = a.radius + b.radius;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        if (Math.abs(dx) >= reach || Math.abs(dz) >= reach) continue;
        const d = Math.hypot(dx, dz);
        if (d >= reach) continue;
        const push = (reach - d) / 2;
        const nx = d > EPSILON ? dx / d : 1;
        const nz = d > EPSILON ? dz / d : 0;
        a.x -= nx * push;
        a.z -= nz * push;
        b.x += nx * push;
        b.z += nz * push;
      }
      a.x = clamp(a.x, ARENA.width / 2);
      a.z = clamp(a.z, ARENA.depth / 2);
    }
  }

  isFinished() {
    return living(this.units, "attacker").length === 0 || living(this.units, "defender").length === 0;
  }

  /** @param {number} maxDurationSec */
  run(maxDurationSec) {
    let tick = 0;
    while (!this.isFinished() && this.timeSec < maxDurationSec - EPSILON) {
      this.landHits();
      for (const unit of this.units) this.updateUnit(unit);
      this.separate();
      tick += 1;
      this.timeSec = tick * TICK_DT_SEC;
    }
  }
}

/**
 * @param {{
 *   attackerUnits: any[],
 *   defenderUnits: any[],
 *   seed?: number,
 *   maxDurationSec?: number,
 * }} options
 */
export function simulateCombat({
  attackerUnits,
  defenderUnits,
  seed = 42,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
}) {
  const units = [...attackerUnits, ...defenderUnits].map(toRuntimeUnit);
  const battle = new BattleSimulation(units, seed);
  battle.run(maxDurationSec);
  return {
    units,
    durationSec: Math.min(battle.timeSec, maxDurationSec),
    timedOut: !battle.isFinished(),
    outcome: decideOutcome(living(units, "attacker"), living(units, "defender")),
  };
}

/**
 * NoUnits criteria: a wiped defender is checked first, and the defender wins on timeout.
 * @param {any[]} attackerLiving
 * @param {any[]} defenderLiving
 */
export function decideOutcome(attackerLiving, defenderLiving) {
  if (defenderLiving.length === 0) return { outcome: "Victory", outcomeReason: "enemy_wiped" };
  if (attackerLiving.length === 0) return { outcome: "Defeat", outcomeReason: "attacker_wiped" };
  return { outcome: "Defeat", outcomeReason: "timeout" };
}

/**
 * @param {any[]} units
 * @param {"attacker"|"defender"} side
 */
export function summarizeSide(units, side) {
  const own = units.filter((u) => u.side === side);
  const alive = own.filter((u) => u.alive);
  const sum = (list, pick) => list.reduce((total, u) => total + pick(u), 0);
  const heroDamage = sum(own.filter((u) => u.isHero), (u) => u.damageDealt);
  const damageDealt = sum(own, (u) => u.damageDealt);
  return {
    livingUnits: alive.length,
    totalUnits: own.length,
    hpRemaining: sum(alive, (u) => u.hp),
    damageDealt,
    damageTaken: sum(own, (u) => u.damageTaken),
    healingDone: sum(own, (u) => u.healingDone),
    unitsKilled: sum(own, (u) => u.kills),
    unitsLost: own.length - alive.length,
    powerLost: sum(own.filter((u) => !u.alive), (u) => u.powerShare),
    heroDamage,
    troopDamage: damageDealt - heroDamage,
  };
}
