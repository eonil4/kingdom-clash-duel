/**
 * Clan Clash headless battle simulator (APK config tables).
 *
 * Usage:
 *   node scripts/battle/run-battle.mjs <attacker.json> <defender.json> <battleResult.json> [--seed N]
 *
 * Reads army JSON files, resolves units from APK `_configs_extracted/common`,
 * simulates auto combat (max 300s), writes BattleResult JSON.
 */
import fs from "fs/promises";
import path from "path";
import { loadApkBattleConfig } from "./load-apk-config.mjs";
import { resolveArmy } from "./army-resolver.mjs";
import { simulateCombat, summarizeSide, DEFENSE_FACTOR, TICK_DT_SEC } from "./combat-engine.mjs";
import { estimateClashScore } from "./clash-score.mjs";
import { UsageError, isMain } from "../cli.mjs";

function usage() {
  console.error(
    "Usage: node scripts/battle/run-battle.mjs <attacker.json> <defender.json> <battleResult.json> [--seed N] [--config-dir DIR]",
  );
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {{ attacker?: string, defender?: string, output?: string, seed?: number, configDir?: string }} */
  const args = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--seed") args.seed = Number(argv[++i]);
    else if (a.startsWith("--seed=")) args.seed = Number(a.slice("--seed=".length));
    else if (a === "--config-dir") args.configDir = argv[++i];
    else if (a.startsWith("--config-dir=")) args.configDir = a.slice("--config-dir=".length);
    else if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    } else if (!a.startsWith("-")) positionals.push(a);
  }
  if (positionals.length < 3) {
    throw new UsageError("Expected <attacker.json> <defender.json> <battleResult.json>.");
  }
  args.attacker = positionals[0];
  args.defender = positionals[1];
  args.output = positionals[2];
  return args;
}

/**
 * @param {string} filePath
 */
export async function readArmy(filePath) {
  const abs = path.resolve(filePath);
  const raw = await fs.readFile(abs, "utf8");
  return { abs, data: JSON.parse(raw) };
}

/**
 * @param {object[]} units
 * @param {"attacker"|"defender"} side
 */
function topDamageDealers(units, side, limit = 5) {
  return units
    .filter((u) => u.side === side)
    .slice()
    .sort((a, b) => b.damageDealt - a.damageDealt)
    .slice(0, limit)
    .map((u) => ({
      side: u.side,
      templateId: u.templateId,
      levelId: u.levelId,
      name: u.name,
      kind: u.kind,
      damageDealt: u.damageDealt,
      kills: u.kills,
      hpRemaining: u.hp,
      maxHp: u.maxHp,
      alive: u.alive,
    }));
}

/**
 * @param {object[]} units
 * @param {"attacker"|"defender"} side
 */
function unitSummaries(units, side) {
  return units
    .filter((u) => u.side === side)
    .map((u) => ({
      instanceId: u.instanceId,
      templateId: u.templateId,
      levelId: u.levelId,
      name: u.name,
      kind: u.kind,
      damageDealt: u.damageDealt,
      damageTaken: u.damageTaken,
      kills: u.kills,
      hp: u.hp,
      maxHp: u.maxHp,
      alive: u.alive,
    }));
}

/**
 * Run one simulated clash and write the battle report JSON.
 * @param {ReturnType<typeof parseArgs>} args
 */
export async function runBattle(args) {
  const config = await loadApkBattleConfig({ configDir: args.configDir });

  const attackerFile = await readArmy(/** @type {string} */ (args.attacker));
  const defenderFile = await readArmy(/** @type {string} */ (args.defender));

  const attackerArmy = resolveArmy(config, attackerFile.data, "attacker");
  const defenderArmy = resolveArmy(config, defenderFile.data, "defender");

  const seed = Number.isFinite(args.seed)
    ? /** @type {number} */ (args.seed)
    : Number(attackerFile.data.seed ?? defenderFile.data.seed ?? 42);

  const maxDurationSec = Number(
    attackerFile.data.maxDurationSec ?? defenderFile.data.maxDurationSec ?? 300,
  );

  const sim = simulateCombat({
    attackerUnits: attackerArmy.units,
    defenderUnits: defenderArmy.units,
    seed,
    maxDurationSec,
  });

  const atkSum = summarizeSide(sim.units, "attacker");
  const defSum = summarizeSide(sim.units, "defender");

  const clash = estimateClashScore({
    attackerPower: attackerArmy.armyPower,
    defenderPower: defenderArmy.armyPower,
    unitsDefeated: atkSum.unitsKilled,
    outcome: sim.outcome.outcome,
    clanConstants: config.clanConstants,
  });

  const result = {
    mode: "clan_clash",
    generatedAt: new Date().toISOString(),
    seed,
    configDir: config.configDir,
    inputs: {
      attackerPath: attackerFile.abs,
      defenderPath: defenderFile.abs,
    },
    outcome: sim.outcome.outcome,
    outcomeReason: sim.outcome.outcomeReason,
    durationSec: Number(sim.durationSec.toFixed(2)),
    timedOut: sim.timedOut,
    maxDurationSec,
    attacker: {
      playerId: attackerArmy.playerId,
      displayName: attackerArmy.displayName,
      armyPower: attackerArmy.armyPower,
      totalPowerHint: attackerArmy.totalPowerHint,
      cards: attackerArmy.cards,
      ...atkSum,
    },
    defender: {
      playerId: defenderArmy.playerId,
      displayName: defenderArmy.displayName,
      armyPower: defenderArmy.armyPower,
      totalPowerHint: defenderArmy.totalPowerHint,
      cards: defenderArmy.cards,
      ...defSum,
    },
    report: {
      title: "Battle Report",
      heroDamage: {
        attacker: atkSum.heroDamage,
        defender: defSum.heroDamage,
      },
      troopDamage: {
        attacker: atkSum.troopDamage,
        defender: defSum.troopDamage,
      },
      topDamageDealers: [
        ...topDamageDealers(sim.units, "attacker"),
        ...topDamageDealers(sim.units, "defender"),
      ].sort((a, b) => b.damageDealt - a.damageDealt),
      unitSummaries: {
        attacker: unitSummaries(sim.units, "attacker"),
        defender: unitSummaries(sim.units, "defender"),
      },
      notes: [
        "Damage formula is a placeholder (max(1, attack - 0.5*defense)) until IL2CPP/network RE confirms.",
        "Clan Clash points formula is a placeholder; see clash.pointsFormula.",
        "Hero collection ownership bonuses are NOT applied (Arena/Boss only per EN 2118).",
      ],
    },
    clash,
    engine: {
      defenseFactor: DEFENSE_FACTOR,
      tickDtSec: TICK_DT_SEC,
      configSource: config.configDir,
    },
  };

  const outAbs = path.resolve(/** @type {string} */ (args.output));
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  await fs.writeFile(outAbs, `${JSON.stringify(result, null, 2)}\n`, "utf8");

  return { result, outputPath: outAbs };
}

/**
 * @param {string[]} [argv]
 * @param {{ run?: typeof runBattle, log?: (...args: any[]) => void }} [deps]
 */
export async function runBattleCli(
  argv = process.argv.slice(2),
  { run = runBattle, log = (...args) => console.log(...args) } = {},
) {
  const args = parseArgs(argv);
  const { result, outputPath } = await run(args);

  log(
    `${result.outcome} (${result.outcomeReason}) in ${result.durationSec}s` +
      ` | atkPower=${result.attacker.armyPower} defPower=${result.defender.armyPower}` +
      ` | dmg ${result.attacker.damageDealt}/${result.defender.damageDealt}` +
      ` | points~${result.clash.pointsEstimate}`,
  );
  log(`Wrote ${outputPath}`);
  return { result, outputPath };
}

/**
 * CLI error boundary; returns a status instead of exiting so reporting can be tested.
 * @param {string[]} [argv]
 * @param {{ run?: typeof runBattle, log?: (...args: any[]) => void }} [deps]
 */
export async function runBattleMain(argv = process.argv.slice(2), deps = {}) {
  try {
    const result = await runBattleCli(argv, deps);
    return { code: 0, result };
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      usage();
    } else {
      console.error(err instanceof Error ? err.message : err);
    }
    return { code: 1 };
  }
}

/**
 * @param {string[]} [argv]
 * @param {{
 *   run?: typeof runBattle,
 *   log?: (...args: any[]) => void,
 *   exit?: (code: number) => void,
 * }} [deps]
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { code } = await runBattleMain(argv, deps);
  if (code !== 0) (deps.exit ?? ((status) => process.exit(status)))(code);
}

/**
 * @param {unknown} err
 * @param {{ logError?: (...args: any[]) => void, exit?: (code: number) => void }} [deps]
 */
export function handleMainError(
  err,
  { logError = (...args) => console.error(...args), exit = (code) => process.exit(code) } = {},
) {
  logError(err instanceof Error ? err.message : err);
  exit(1);
}

if (isMain(import.meta.url)) {
  main().catch((err) => handleMainError(err));
}
