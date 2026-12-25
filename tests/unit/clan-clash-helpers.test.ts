import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import { syncBuiltinESMExports } from "module";
import { EventEmitter } from "events";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  collectDirsUpToDepth,
  dirExistsAndNotEmpty,
  loadDefaultModel,
  parseArgs,
  parseFullFlag,
  parseRecursiveLevel,
  processFolder,
  resolveConvertTarget,
  resolveDefaultDir,
  runClanClash,
  runClanClashCli,
  runNode,
  runWikiTable,
  runWikiTablesAfterConvert,
} from "../../scripts/llm/clan-clash.mjs";

const dirs: string[] = [];

async function tmpDir(prefix = "kc-clan-clash-") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function fakeRun(result: number | ((args: string[]) => number) = 0) {
  const calls: { args: string[]; options?: { env?: NodeJS.ProcessEnv; logFd?: number } }[] = [];
  const run = async (
    args: string[],
    options?: { env?: NodeJS.ProcessEnv; logFd?: number },
  ) => {
    calls.push({ args, options });
    return typeof result === "function" ? result(args) : result;
  };
  return { run, calls };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("discovery helpers", () => {
  it("loads the configured default model", () => {
    expect(loadDefaultModel()).toMatch(/\S/);
  });

  it("uses the fallback model when the config file cannot be read", () => {
    const readFile = vi.spyOn(fsSync, "readFileSync").mockImplementation(() => {
      throw new Error("config unavailable");
    });
    syncBuiltinESMExports();

    try {
      expect(loadDefaultModel()).toBe("qwen/qwen3-vl-8b");
    } finally {
      readFile.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("uses the fallback model when the configured model is blank", () => {
    const readFile = vi
      .spyOn(fsSync, "readFileSync")
      .mockReturnValue(JSON.stringify({ defaultModel: "  " }) as never);
    syncBuiltinESMExports();

    try {
      expect(loadDefaultModel()).toBe("qwen/qwen3-vl-8b");
    } finally {
      readFile.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("resolves the latest dated clan-clash folder", async () => {
    const root = await tmpDir();
    await fs.mkdir(path.join(root, "2026-01-01"));
    await fs.mkdir(path.join(root, "2026-01-02"));
    await fs.mkdir(path.join(root, "not-a-date"));
    expect(resolveDefaultDir(root)).toBe(path.join("data", "clan_clash", "2026-01-02"));

    const empty = await tmpDir();
    expect(resolveDefaultDir(empty)).toBeUndefined();
    expect(resolveDefaultDir(path.join(empty, "missing"))).toBeUndefined();
  });

  it("collects directories down to the recursion depth", async () => {
    const root = await tmpDir();
    await fs.mkdir(path.join(root, "a", "x"), { recursive: true });
    await fs.mkdir(path.join(root, "b"));
    await fs.mkdir(path.join(root, ".hidden"));

    expect(collectDirsUpToDepth(root, 0)).toEqual([root]);
    expect(collectDirsUpToDepth(root, 1)).toEqual([
      root,
      path.join(root, "a"),
      path.join(root, "b"),
    ]);
    expect(collectDirsUpToDepth(root, 2)).toContain(path.join(root, "a", "x"));
    expect(collectDirsUpToDepth(root, 2)).not.toContain(path.join(root, ".hidden"));

    const file = path.join(root, "not-a-directory");
    await fs.writeFile(file, "");
    expect(collectDirsUpToDepth(file, 1)).toEqual([file]);
  });

  it("detects non-empty directories", async () => {
    const root = await tmpDir();
    const empty = path.join(root, "empty");
    const full = path.join(root, "full");
    await fs.mkdir(empty);
    await fs.mkdir(full);
    await fs.writeFile(path.join(full, "a.png"), "");
    const file = path.join(root, "file.txt");
    await fs.writeFile(file, "");

    expect(dirExistsAndNotEmpty(empty)).toBe(false);
    expect(dirExistsAndNotEmpty(full)).toBe(true);
    expect(dirExistsAndNotEmpty(file)).toBe(false);
    expect(dirExistsAndNotEmpty(path.join(root, "missing"))).toBe(false);
  });
});

describe("clan-clash CLI parsing", () => {
  it("parses script, model, full, recursive, and passthrough options", () => {
    expect(
      parseArgs([
        "--script",
        "convert",
        "--model",
        "vision-model",
        "--full=false",
        "--recursive",
        "2",
        "--force",
        "data/clan_clash/2026-01-02",
      ]),
    ).toEqual({
      dir: "data/clan_clash/2026-01-02",
      script: "convert",
      model: "vision-model",
      full: false,
      recursive: 2,
      passthrough: ["--force"],
    });

    expect(parseArgs(["--full"]).full).toBe(true);
    expect(parseArgs(["--no-full"]).full).toBe(false);
    expect(parseArgs(["--script"]).script).toBe("convert2");
    expect(parseArgs(["-m", "alternate-model"]).model).toBe("alternate-model");
    expect(parseArgs(["--", "folder"]).dir).toBe("folder");
    expect(parseArgs(["--recursive", "folder"])).toMatchObject({
      recursive: 1,
      dir: "folder",
    });
    expect(parseArgs(["-r", "0"]).recursive).toBe(0);
    expect(parseArgs(["--recursive=2"]).recursive).toBe(2);
    expect(parseArgs(["--recursive", "-2", "folder"])).toMatchObject({
      recursive: 1,
      dir: "folder",
      passthrough: ["-2"],
    });
    expect(parseArgs(["--mystery", "folder"]).passthrough).toEqual(["--mystery"]);
    expect(parseArgs(["--full=yes", "--clear-cache"]).passthrough).toEqual([
      "--clear-cache",
    ]);
  });

  it("validates full and recursive values and maps scripts to extraction modes", () => {
    expect(parseFullFlag(undefined)).toBe(true);
    expect(parseFullFlag(null)).toBe(true);
    expect(parseFullFlag("")).toBe(true);
    expect(parseFullFlag("off")).toBe(false);
    expect(parseFullFlag("yes")).toBe(true);
    expect(parseFullFlag("on")).toBe(true);
    expect(parseFullFlag("0")).toBe(false);
    expect(() => parseFullFlag("sometimes")).toThrow("Invalid --full value");
    expect(parseRecursiveLevel(undefined)).toBe(0);
    expect(parseRecursiveLevel(null)).toBe(0);
    expect(parseRecursiveLevel("")).toBe(0);
    expect(() => parseRecursiveLevel("1.5")).toThrow("Invalid --recursive value");
    expect(() => parseRecursiveLevel("NaN")).toThrow("Invalid --recursive value");
    expect(() => parseRecursiveLevel("-1")).toThrow("Invalid --recursive value");
    expect(resolveConvertTarget("convert")).toMatchObject({ mode: "screenshot" });
    expect(resolveConvertTarget("convert2")).toMatchObject({ mode: "crops" });
    expect(resolveConvertTarget("convert.js")).toMatchObject({ mode: "screenshot" });
    expect(resolveConvertTarget("convert2.js")).toMatchObject({ mode: "crops" });
    expect(() => resolveConvertTarget("unknown")).toThrow("Unknown --script");
  });
});

describe("runNode", () => {
  it(
    "tees stdout and returns the exit code",
    async () => {
      const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const code = await runNode(["-e", "process.stdout.write('hello'); process.exit(0)"]);
      expect(code).toBe(0);
      expect(write.mock.calls.some(([chunk]) => String(chunk).includes("hello"))).toBe(true);
    },
    20_000,
  );

  it(
    "returns non-zero exit codes",
    async () => {
      expect(await runNode(["-e", "process.exit(3)"])).toBe(3);
    },
    20_000,
  );

  it("uses exit code 1 when the child closes without a code", async () => {
    const child = new EventEmitter();
    const spawn = vi.fn(() => child);
    const result = runNode(["unused"], { spawn: spawn as never });

    child.emit("close", null);

    await expect(result).resolves.toBe(1);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it(
    "tees stderr and appends child output to the supplied log file",
    async () => {
      const dir = await tmpDir();
      const logPath = path.join(dir, "child.log");
      const logFd = fsSync.openSync(logPath, "a");
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(
          await runNode(
            ["-e", "process.stdout.write('out'); process.stderr.write('err')"],
            { logFd },
          ),
        ).toBe(0);
      } finally {
        fsSync.closeSync(logFd);
      }
      expect(stdout.mock.calls.some(([chunk]) => String(chunk).includes("out"))).toBe(true);
      expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes("err"))).toBe(true);
      const logged = await fs.readFile(logPath, "utf8");
      expect(logged).toContain("out");
      expect(logged).toContain("err");
    },
    20_000,
  );
});

describe("wiki helpers", () => {
  it("uses the absolute folder when the wiki target is the repository root", async () => {
    const { run, calls } = fakeRun(0);

    await expect(runWikiTable(process.cwd(), ["webp"], undefined, run)).resolves.toBe(0);
    expect(calls[0].args[1]).toBe(process.cwd());
  });

  it("runs formation extraction and wiki tables for clan folders", async () => {
    const root = await tmpDir();
    const clan = path.join(root, "clan");
    const duels = path.join(root, "clan_duels");
    await fs.mkdir(clan, { recursive: true });
    await fs.mkdir(duels, { recursive: true });
    await fs.writeFile(path.join(clan, "000_000_005-Name.png"), "");
    await fs.writeFile(path.join(duels, "duel.jpg"), "");
    const { run, calls } = fakeRun(0);

    expect(await runWikiTablesAfterConvert(root, undefined, {}, run)).toBe(0);

    expect(path.basename(calls[0].args[0])).toBe("generate-wiki-table.mjs");
    expect(calls[0].args).toContain("webp");
    const formation = calls.find((c) => path.basename(c.args[0]) === "llm-formation-extract.mjs");
    expect(formation?.args[1]).toContain("000_000_005-Name.png");
    expect(formation?.options?.logFd).toBeTypeOf("number");

    const clanWiki = calls.find(
      (c) => path.basename(c.args[0]) === "generate-wiki-table.mjs" && c.args.includes("jpg"),
    );
    expect(clanWiki?.args[1]).toContain("clan");
    expect(calls.at(-1)?.args[1]).toContain("clan_duels");
    await expect(fs.access(path.join(clan, "log.txt"))).resolves.toBeUndefined();
  });

  it("skips missing clan folders and stops on a failed wiki run", async () => {
    const root = await tmpDir();
    const { run, calls } = fakeRun(0);
    expect(await runWikiTablesAfterConvert(root, undefined, {}, run)).toBe(0);
    expect(calls).toHaveLength(1);

    const failing = fakeRun(5);
    expect(await runWikiTablesAfterConvert(root, undefined, {}, failing.run)).toBe(5);
    expect(failing.calls).toHaveLength(1);
  });

  it("generates the clan wiki without launching extraction when there are no images", async () => {
    const root = await tmpDir();
    const clan = path.join(root, "clan");
    await fs.mkdir(clan);
    await fs.writeFile(path.join(clan, "README.txt"), "no screenshots");
    const { run, calls } = fakeRun(0);

    expect(await runWikiTablesAfterConvert(root, undefined, {}, run)).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls.some((call) => path.basename(call.args[0]) === "llm-formation-extract.mjs")).toBe(
      false,
    );
    expect(path.basename(calls.at(-1)!.args[0])).toBe("generate-wiki-table.mjs");
  });

  it("continues to the clan wiki when listing formation images fails", async () => {
    const root = await tmpDir();
    const clan = path.join(root, "clan");
    await fs.mkdir(clan);
    await fs.writeFile(path.join(clan, "README.txt"), "screenshots are unavailable");
    const originalReaddir = fsSync.readdirSync.bind(fsSync);
    let clanReads = 0;
    const readdir = vi.spyOn(fsSync, "readdirSync").mockImplementation((dir, options) => {
      if (path.resolve(String(dir)) === path.resolve(clan)) {
        clanReads++;
        if (clanReads === 2) throw new Error("cannot list images");
        return ["member.png"] as never;
      }
      return originalReaddir(dir, options as never) as never;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const { run, calls } = fakeRun(0);
      expect(await runWikiTablesAfterConvert(root, undefined, {}, run)).toBe(0);
      expect(clanReads).toBe(2);
      expect(calls).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("error while processing clan folder"),
      );
    } finally {
      readdir.mockRestore();
      warn.mockRestore();
    }
  });

  it("handles non-Error listing failures and closes only opened clan logs", async () => {
    const root = await tmpDir();
    const clan = path.join(root, "clan");
    await fs.mkdir(clan);
    await fs.writeFile(path.join(clan, "README.txt"), "not an image");

    const originalReaddir = fsSync.readdirSync.bind(fsSync);
    let clanReads = 0;
    const readdir = vi.spyOn(fsSync, "readdirSync").mockImplementation((dir, options) => {
      if (path.resolve(String(dir)) === path.resolve(clan)) {
        clanReads++;
        if (clanReads === 2) throw "listing denied";
      }
      return originalReaddir(dir, options as never) as never;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { run, calls } = fakeRun(0);

    try {
      expect(await runWikiTablesAfterConvert(root, undefined, {}, run)).toBe(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("error while processing clan folder: listing denied"),
      );
      expect(calls).toHaveLength(2);
    } finally {
      readdir.mockRestore();
      warn.mockRestore();
    }

    const noLog = await tmpDir();
    const noLogClan = path.join(noLog, "clan");
    await fs.mkdir(noLogClan);
    await fs.writeFile(path.join(noLogClan, "README.txt"), "not an image");
    const open = vi.spyOn(fsSync, "openSync").mockImplementation(() => {
      return undefined as never;
    });

    try {
      const noLogRun = fakeRun(0);
      expect(await runWikiTablesAfterConvert(noLog, undefined, {}, noLogRun.run)).toBe(0);
      expect(noLogRun.calls).toHaveLength(2);
    } finally {
      open.mockRestore();
    }
  });

  it("continues after a failed formation extractor and stops on failing clan/duel wikis", async () => {
    const root = await tmpDir();
    const clan = path.join(root, "clan");
    const duels = path.join(root, "clan_duels");
    await fs.mkdir(clan, { recursive: true });
    await fs.mkdir(duels, { recursive: true });
    await fs.writeFile(path.join(clan, "000_000_005-Name.png"), "");
    await fs.writeFile(path.join(duels, "duel.jpg"), "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const formationFails = fakeRun((args) =>
      path.basename(args[0]) === "llm-formation-extract.mjs" ? 1 : 0,
    );
    expect(await runWikiTablesAfterConvert(root, undefined, {}, formationFails.run)).toBe(0);
    expect(warn).toHaveBeenCalled();

    const clanWikiFails = fakeRun((args) =>
      path.basename(args[0]) === "generate-wiki-table.mjs" && args.includes("jpg") ? 3 : 0,
    );
    expect(await runWikiTablesAfterConvert(root, undefined, {}, clanWikiFails.run)).toBe(3);

    const duelsOnly = await tmpDir();
    const duelsDir = path.join(duelsOnly, "clan_duels");
    await fs.mkdir(duelsDir, { recursive: true });
    await fs.writeFile(path.join(duelsDir, "duel.jpg"), "");
    const duelsFail = fakeRun((args) =>
      String(args[1]).includes("clan_duels") && args.includes("jpg") ? 4 : 0,
    );
    expect(await runWikiTablesAfterConvert(duelsOnly, undefined, {}, duelsFail.run)).toBe(4);
  });

});

describe("processFolder and runClanClash", () => {
  function job(dirAbs: string, overrides = {}) {
    return {
      folderAbs: dirAbs,
      convertScript: "/repo/scripts/llm/convert.mjs",
      convertMode: "crops" as const,
      passthrough: ["--force"],
      full: false,
      env: {},
      logFd: undefined,
      ...overrides,
    };
  }

  it("runs only convert without --full and stops on failure", async () => {
    const root = await tmpDir();
    const ok = fakeRun(0);
    expect(await processFolder(job(root), ok.run)).toBe(0);
    expect(ok.calls).toHaveLength(1);
    expect(ok.calls[0].args).toEqual([
      "/repo/scripts/llm/convert.mjs",
      root,
      "--mode",
      "crops",
      "--force",
    ]);

    const failing = fakeRun(2);
    expect(await processFolder(job(root), failing.run)).toBe(2);
    expect(failing.calls).toHaveLength(1);
  });

  it("uses the absolute repository root when reporting the root folder", async () => {
    const root = process.cwd();
    const { run, calls } = fakeRun(0);

    expect(await processFolder(job(root), run)).toBe(0);
    expect(calls[0].args[1]).toBe(root);

    const open = vi.spyOn(fsSync, "openSync").mockReturnValue(9876 as never);
    const close = vi.spyOn(fsSync, "closeSync").mockImplementation(() => {});
    try {
      const rootRun = fakeRun(0);
      expect(await runClanClash({ dirAbs: root, model: "test-model" }, { run: rootRun.run, env: {} }))
        .toBe(0);
      expect(rootRun.calls).toHaveLength(1);
    } finally {
      open.mockRestore();
      close.mockRestore();
    }
  });

  it("runs wiki folders after a successful --full convert", async () => {
    const root = await tmpDir();
    const { run, calls } = fakeRun(0);
    expect(await processFolder(job(root, { full: true }), run)).toBe(0);
    expect(calls).toHaveLength(2);
    expect(path.basename(calls[1].args[0])).toBe("generate-wiki-table.mjs");
  });

  it("converts every folder down to the depth and returns the worst code", async () => {
    const root = await tmpDir();
    await fs.mkdir(path.join(root, "sub1"));
    const { run, calls } = fakeRun(0);
    const code = await runClanClash(
      {
        dirAbs: root,
        script: "convert",
        model: "test-model",
        recursive: 1,
        passthrough: ["--force"],
      },
      { run, env: {} },
    );

    expect(code).toBe(0);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(path.basename(call.args[0])).toBe("convert.mjs");
      expect(call.args).toContain("screenshot");
      expect(call.options?.env?.LLM_MODEL).toBe("test-model");
    }
    await expect(fs.access(path.join(root, "log.txt"))).resolves.toBeUndefined();

    const failing = fakeRun(7);
    expect(
      await runClanClash({ dirAbs: root, model: "m" }, { run: failing.run, env: {} }),
    ).toBe(7);
  });

  it("runs wiki tables after convert when --full is set", async () => {
    const root = await tmpDir();
    const { run, calls } = fakeRun(0);
    expect(await runClanClash({ dirAbs: root, full: true, model: "m" }, { run, env: {} })).toBe(0);
    expect(calls).toHaveLength(2);
    expect(path.basename(calls[1].args[0])).toBe("generate-wiki-table.mjs");
  });

  it("uses LLM_MODEL from the supplied environment", async () => {
    const root = await tmpDir();
    const { run, calls } = fakeRun(0);
    await runClanClash({ dirAbs: root }, { run, env: { LLM_MODEL: "env-model" } });
    expect(calls[0].options?.env?.LLM_MODEL).toBe("env-model");
  });

  it("resolves the default model when neither CLI nor environment supplies one", async () => {
    const root = await tmpDir();
    const { run, calls } = fakeRun(0);

    await runClanClash({ dirAbs: root }, { run, env: {} });

    expect(calls[0].options?.env?.LLM_MODEL).toMatch(/\S/);
  });
});

describe("runClanClashCli", () => {
  it("reports missing or invalid folders and runs a valid folder", async () => {
    const errors: string[] = [];
    expect(
      await runClanClashCli([], {
        resolveDefault: () => undefined,
        error: (message: unknown) => errors.push(String(message)),
      }),
    ).toBe(1);
    expect(errors[0]).toContain("Usage:");

    const root = await tmpDir();
    expect(
      await runClanClashCli([path.join(root, "missing")], {
        error: (message: unknown) => errors.push(String(message)),
      }),
    ).toBe(1);
    expect(errors[1]).toContain("Not a directory");

    const file = path.join(root, "not-a-folder.txt");
    await fs.writeFile(file, "");
    expect(
      await runClanClashCli([file], {
        error: (message: unknown) => errors.push(String(message)),
      }),
    ).toBe(1);
    expect(errors[2]).toContain("Not a directory");

    const { run, calls } = fakeRun(0);
    expect(
      await runClanClashCli([root], {
        run,
        env: { LLM_MODEL: "test-model" },
      }),
    ).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toContain("--mode");
    expect(calls[0].args).toContain("crops");
  });

  it("runs the direct entrypoint and handles Error and non-Error failures", async () => {
    const entry = fileURLToPath(new URL("../../scripts/llm/clan-clash.mjs", import.meta.url));
    const originalArgv = process.argv;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      for (const failure of [new Error("filesystem failed"), "filesystem failed"]) {
        vi.resetModules();
        process.argv = [process.execPath, entry, "ignored"];
        const exists = vi.spyOn(fsSync, "existsSync").mockImplementation(() => {
          throw failure;
        });

        try {
          await import("../../scripts/llm/clan-clash.mjs");
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
          expect(error).toHaveBeenCalledWith(
            failure instanceof Error ? failure.message : failure,
          );
        } finally {
          exists.mockRestore();
          exit.mockClear();
          error.mockClear();
        }
      }
    } finally {
      process.argv = originalArgv;
      error.mockRestore();
      exit.mockRestore();
      vi.restoreAllMocks();
    }
  });
});
