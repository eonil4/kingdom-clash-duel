import { describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  handleMainError,
  main,
  parseArgs,
  runBattle,
  runBattleCli,
  runBattleMain,
} from "../../scripts/battle/run-battle.mjs";
import { isMain, UsageError } from "../../scripts/cli.mjs";

describe("run-battle parseArgs", () => {
  it("reads the three positional paths", () => {
    expect(parseArgs(["attacker.json", "defender.json", "out.json"])).toMatchObject({
      attacker: "attacker.json",
      defender: "defender.json",
      output: "out.json",
    });
  });

  it("parses --seed and --config-dir in any order", () => {
    expect(
      parseArgs(["a.json", "b.json", "c.json", "--seed", "7", "--config-dir", "cfg"]),
    ).toMatchObject({ seed: 7, configDir: "cfg" });
    expect(parseArgs(["--seed", "3", "a.json", "b.json", "c.json"]).seed).toBe(3);
    expect(parseArgs(["a.json", "--config-dir=cfg2", "b.json", "c.json"]).configDir).toBe(
      "cfg2",
    );
  });

  it("ignores unknown flags", () => {
    expect(parseArgs(["--verbose", "a", "b", "c"]).attacker).toBe("a");
  });

  it("throws a UsageError when positionals are missing", () => {
    expect(() => parseArgs(["only.json"])).toThrow(UsageError);
    expect(() => parseArgs(["only.json"])).toThrow("Expected <attacker.json>");
    expect(new UsageError("bad input")).toMatchObject({ name: "UsageError" });
  });

  it("parses empty option values and tolerates missing option values", () => {
    expect(parseArgs(["a.json", "b.json", "c.json", "--seed="]).seed).toBe(0);
    expect(parseArgs(["a.json", "b.json", "c.json", "--seed"]).seed).toBeNaN();
    expect(parseArgs(["a.json", "b.json", "c.json", "--config-dir"]).configDir).toBeUndefined();
    expect(parseArgs(["a.json", "b.json", "c.json", "--config-dir="]).configDir).toBe("");
  });

  it("identifies a module entry point only when both paths match", () => {
    const cliUrl = new URL("../../scripts/cli.mjs", import.meta.url).href;
    const cliPath = fileURLToPath(new URL("../../scripts/cli.mjs", import.meta.url));

    expect(isMain(cliUrl, cliPath)).toBe(true);
    expect(isMain("", cliPath)).toBe(false);
    expect(isMain(cliUrl, undefined)).toBe(false);
    expect(isMain(cliUrl, path.join(path.dirname(cliPath), "other.mjs"))).toBe(false);
  });

  it("prints usage and exits for --help", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    try {
      expect(() => parseArgs(["--help"])).toThrow("exit");
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: node scripts/battle/run-battle.mjs"),
      );
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });

  it("formats a battle result through the injectable CLI runner", async () => {
    const result = {
      outcome: "attacker",
      outcomeReason: "hero defeated",
      durationSec: 12.5,
      attacker: { armyPower: 100, damageDealt: 20 },
      defender: { armyPower: 90, damageDealt: 15 },
      clash: { pointsEstimate: 30 },
    };
    const logs: string[] = [];
    const run = async () => ({ result, outputPath: "battle-result.json" });

    await expect(
      runBattleCli(["a.json", "b.json", "out.json"], {
        run: run as never,
        log: (...args: unknown[]) => logs.push(args.join(" ")),
      }),
    ).resolves.toEqual({ result, outputPath: "battle-result.json" });
    expect(logs[0]).toContain("attacker (hero defeated) in 12.5s");
    expect(logs[0]).toContain("atkPower=100 defPower=90");
    expect(logs[1]).toBe("Wrote battle-result.json");
  });

  it("reports usage errors through the command boundary", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(runBattleMain([])).resolves.toEqual({ code: 1 });
      expect(error).toHaveBeenNthCalledWith(
        1,
        "Expected <attacker.json> <defender.json> <battleResult.json>.",
      );
      expect(error).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("Usage: node scripts/battle/run-battle.mjs"),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("reports unexpected command errors without printing usage", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        runBattleMain(["a.json", "b.json", "out.json"], {
          run: async () => {
            throw new Error("config unavailable");
          },
        }),
      ).resolves.toEqual({ code: 1 });
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith("config unavailable");
    } finally {
      error.mockRestore();
    }
  });

  it("reports non-Error failures without printing usage", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        runBattleMain(["a.json", "b.json", "out.json"], {
          run: async () => {
            throw "config unavailable";
          },
        }),
      ).resolves.toEqual({ code: 1 });
      expect(error).toHaveBeenCalledOnce();
      expect(error).toHaveBeenCalledWith("config unavailable");
    } finally {
      error.mockRestore();
    }
  });

  it("returns successful command results from the main boundary", async () => {
    const result = {
      outcome: "Victory",
      outcomeReason: "enemy_wiped",
      durationSec: 1,
      attacker: { armyPower: 1, damageDealt: 2 },
      defender: { armyPower: 3, damageDealt: 4 },
      clash: { pointsEstimate: 5 },
    };
    const logs: string[] = [];

    await expect(
      runBattleMain(["a.json", "b.json", "out.json"], {
        run: async () => ({ result, outputPath: "out.json" }),
        log: (...args: unknown[]) => logs.push(args.join(" ")),
      }),
    ).resolves.toEqual({
      code: 0,
      result: { result, outputPath: "out.json" },
    });
    expect(logs).toHaveLength(2);
  });

  it("falls back from attacker seed to defender seed and then to 42", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "kc-battle-seed-"));
    try {
      const configDir = path.join(root, "config");
      const armiesDir = path.join(root, "armies");
      await Promise.all([
        fs.mkdir(configDir, { recursive: true }),
        fs.mkdir(armiesDir, { recursive: true }),
      ]);
      const tables: Record<string, unknown> = {
        "troops.json": { T1: {} },
        "troopsLevel.json": {
          T1_1: {
            power: 1,
            count: 1,
            health: 1,
            attack: 1,
            defense: 0,
            moveSpeed: 1,
            attackRange: 1,
            aspd: 1,
            attackCooldown: 0,
          },
        },
        "troopsAbility.json": {},
        "troopsSquadCellPattern.json": {},
        "hero.json": {},
        "heroLevel.json": {},
        "heroAbility.json": {},
        "gear.json": {},
        "gearLevel.json": {},
        "clanConstants.json": {},
      };
      await Promise.all(
        Object.entries(tables).map(([name, value]) =>
          fs.writeFile(path.join(configDir, name), JSON.stringify(value), "utf8"),
        ),
      );

      const slots = [{ kind: "troop", troopId: "T1", level: 1 }];
      const cases = [
        { defenderSeed: 17, expectedSeed: 17 },
        { defenderSeed: undefined, expectedSeed: 42 },
      ];
      for (const [index, { defenderSeed, expectedSeed }] of cases.entries()) {
        const attackerPath = path.join(armiesDir, `attacker-${index}.json`);
        const defenderPath = path.join(armiesDir, `defender-${index}.json`);
        await fs.writeFile(attackerPath, JSON.stringify({ slots, maxDurationSec: 0 }));
        await fs.writeFile(
          defenderPath,
          JSON.stringify({ slots, seed: defenderSeed, maxDurationSec: 0 }),
        );

        const { result } = await runBattle({
          attacker: attackerPath,
          defender: defenderPath,
          output: path.join(armiesDir, `result-${index}.json`),
          configDir,
        });
        expect(result.seed).toBe(expectedSeed);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("uses the main entry boundary for success and injected error handling", async () => {
    const result = {
      outcome: "Victory",
      outcomeReason: "enemy_wiped",
      durationSec: 1,
      attacker: { armyPower: 1, damageDealt: 2 },
      defender: { armyPower: 3, damageDealt: 4 },
      clash: { pointsEstimate: 5 },
    };
    const exit = vi.fn();

    await expect(
      main(["a.json", "b.json", "out.json"], {
        run: async () => ({ result, outputPath: "out.json" }),
        log: () => {},
        exit,
      }),
    ).resolves.toBeUndefined();
    expect(exit).not.toHaveBeenCalled();

    const errors: unknown[][] = [];
    handleMainError(new Error("entry failure"), {
      logError: (...args: unknown[]) => errors.push(args),
      exit,
    });
    handleMainError("raw entry failure", {
      logError: (...args: unknown[]) => errors.push(args),
      exit,
    });
    expect(errors).toEqual([["entry failure"], ["raw entry failure"]]);
    expect(exit).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenNthCalledWith(1, 1);
    expect(exit).toHaveBeenNthCalledWith(2, 1);
  });

  it("runs the entrypoint branch when the module is the process script", async () => {
    const entryUrl = new URL("../../scripts/battle/run-battle.mjs", import.meta.url);
    const previousArgv = process.argv;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.argv = [process.execPath, fileURLToPath(entryUrl), "only.json"];

    try {
      await import(`${entryUrl.href}?entry-test=${Date.now()}`);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(errors).toHaveBeenCalledWith(
        "Expected <attacker.json> <defender.json> <battleResult.json>.",
      );

      exit.mockClear();
      errors.mockClear();
      errors.mockImplementationOnce(() => {
        throw new Error("error logger failed");
      });
      process.argv = [process.execPath, fileURLToPath(entryUrl), "only.json"];
      await import(`${entryUrl.href}?entry-error-test=${Date.now()}`);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(errors).toHaveBeenCalledWith("error logger failed");
    } finally {
      process.argv = previousArgv;
      errors.mockRestore();
      exit.mockRestore();
    }
  });
});
