import { afterEach, describe, expect, it } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { loadApkBattleConfig } from "../../scripts/battle/load-apk-config.mjs";

const dirs: string[] = [];

async function makeConfigDir(tables: Record<string, unknown>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-apk-branches-"));
  dirs.push(dir);

  await Promise.all(
    Object.entries(tables).map(([name, table]) =>
      fs.writeFile(path.join(dir, name), JSON.stringify(table), "utf8"),
    ),
  );
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("loadApkBattleConfig edge cases", () => {
  it("skips non-ability, excluded, invalid, and non-combat tables", async () => {
    const dir = await makeConfigDir({
      "troops.json": {},
      "troopsLevel.json": {},
      "troopsAbility.json": { nullRow: null, noLevel: {} },
      "troopsSquadCellPattern.json": {},
      "hero.json": {},
      "heroLevel.json": {},
      "heroAbility.json": { nullRow: null, noLevel: {} },
      "gear.json": {},
      "gearLevel.json": {},
      "clanConstants.json": {},
      "abilityInfo.json": { ignored: { key: "ignored-info" } },
      "abilityDamageLevelupNested.json": { ignored: { key: "ignored-nested" } },
      "abilityExtraNested.json": null,
      "abilityNotObject.json": "not-a-table",
      "abilityMelee.json": {
        nullRow: null,
        primitiveRow: 4,
        missingKey: { key: 4 },
        emptyKey: { key: "" },
        original: { key: "duplicate", note: "original" },
        noCombatChange: { key: "duplicate", note: "still-original" },
        typeUpdate: { key: "typed", note: "original" },
        typeUpdateCombat: { key: "typed", attackType: "Ranged" },
        attackUpdate: { key: "duplicate", attack: 23 },
      },
    });

    const config = await loadApkBattleConfig({ configDir: dir });

    expect(config.abilityByKey.has("ignored-info")).toBe(false);
    expect(config.abilityByKey.has("ignored-nested")).toBe(false);
    expect(config.abilityByKey.get("duplicate")).toMatchObject({
      attack: 23,
      _sourceTable: "abilityMelee.json",
    });
    expect(config.abilityByKey.get("typed")).toMatchObject({ attackType: "Ranged" });
    expect(config.abilityByKey.size).toBe(2);
    expect(config.troopAbilityByLevel.size).toBe(0);
    expect(config.heroAbilityByLevel.size).toBe(0);
  });

  it("uses the default config path when no override is provided", async () => {
    await expect(loadApkBattleConfig()).rejects.toThrow();
  });
});
