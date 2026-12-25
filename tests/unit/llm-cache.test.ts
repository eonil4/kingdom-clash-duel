import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import { syncBuiltinESMExports } from "module";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  clearLmPredictionCache,
  expandEnvPath,
  resolvePredictionCachePaths,
  shouldClearPredictionCacheBeforeEachCall,
  shouldClearPredictionCacheBeforeRun,
} from "../../scripts/llm/clear-lm-prediction-cache.mjs";

const dirs: string[] = [];

const envKeys = ["KC_TEST_PATH", "USERPROFILE", "HOME", "LLM_SKIP_CACHE_CLEAR"];
const saved = new Map(envKeys.map((key) => [key, process.env[key]]));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  for (const key of envKeys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("expandEnvPath", () => {
  it("expands %VAR%, ${VAR} and $VAR forms", () => {
    process.env.KC_TEST_PATH = "C:/tmp/kc";
    expect(expandEnvPath("%KC_TEST_PATH%/packs")).toBe("C:/tmp/kc/packs");
    expect(expandEnvPath("${KC_TEST_PATH}/packs")).toBe("C:/tmp/kc/packs");
    expect(expandEnvPath("$KC_TEST_PATH/packs")).toBe("C:/tmp/kc/packs");
  });

  it("falls back to the home directory for USERPROFILE", () => {
    delete process.env.USERPROFILE;
    expect(expandEnvPath("%USERPROFILE%/.lmstudio")).toBe(`${os.homedir()}/.lmstudio`);
  });

  it("falls back to the home directory for HOME", () => {
    delete process.env.HOME;
    expect(expandEnvPath("$HOME/.cache")).toBe(`${os.homedir()}/.cache`);
  });

  it("expands unknown variables to an empty string", () => {
    delete process.env.KC_TEST_PATH;
    expect(expandEnvPath("%KC_TEST_PATH%/packs")).toBe("/packs");
  });
});

describe("resolvePredictionCachePaths", () => {
  it("uses and normalises configured paths", () => {
    process.env.KC_TEST_PATH = "C:/tmp/kc";
    expect(resolvePredictionCachePaths({ predictionCachePaths: ["%KC_TEST_PATH%/packs"] })).toEqual([
      path.normalize("C:/tmp/kc/packs"),
    ]);
  });

  it("drops paths that expand to nothing", () => {
    delete process.env.KC_TEST_PATH;
    expect(resolvePredictionCachePaths({ predictionCachePaths: ["%KC_TEST_PATH%"] })).toEqual([]);
  });

  it("uses the built-in paths when the configured list is empty", () => {
    delete process.env.USERPROFILE;
    delete process.env.HOME;
    expect(resolvePredictionCachePaths({ predictionCachePaths: [] })).toEqual([
      path.normalize(`${os.homedir()}/.lmstudio/.internal/api-prediction-history/packs`),
      path.normalize(`${os.homedir()}/.cache/lm-studio/.internal/api-prediction-history/packs`),
    ]);
  });

  it("falls back to default paths when the config file cannot be read", () => {
    process.env.USERPROFILE = "C:/test-home";
    const readFile = vi.spyOn(fsSync, "readFileSync").mockImplementation(() => {
      throw new Error("config unavailable");
    });
    syncBuiltinESMExports();

    try {
      expect(resolvePredictionCachePaths(null)).toEqual([
        path.normalize("C:/test-home/.lmstudio/.internal/api-prediction-history/packs"),
        path.normalize("C:/test-home/.cache/lm-studio/.internal/api-prediction-history/packs"),
      ]);
    } finally {
      readFile.mockRestore();
      syncBuiltinESMExports();
    }
  });
});

describe("clearLmPredictionCache", () => {
  it("removes existing cache paths and reports missing ones", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-cache-"));
    dirs.push(dir);
    const packs = path.join(dir, "packs");
    await fs.mkdir(packs);
    await fs.writeFile(path.join(packs, "entry.bin"), "x");
    const missing = path.join(dir, "missing");

    const result = await clearLmPredictionCache({ paths: [packs, missing], label: "test cache" });

    expect(result.cleared).toEqual([packs]);
    expect(result.missing).toEqual([missing]);
    expect(result.failed).toEqual([]);
    await expect(fs.access(packs)).rejects.toThrow();
  });

  it("reports failed removals and continues clearing later paths", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "kc-cache-"));
    dirs.push(root);
    const blocked = path.join(root, "blocked");
    const removable = path.join(root, "removable");
    await fs.mkdir(blocked);
    await fs.mkdir(removable);

    const originalRm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (String(target) === blocked) {
        throw { toString: () => "permission denied" };
      }
      await originalRm(target, options);
    });

    const result = await clearLmPredictionCache({
      paths: [blocked, removable],
      label: "partial cache",
    });

    expect(result).toEqual({
      cleared: [removable],
      missing: [],
      failed: [{ path: blocked, error: "permission denied" }],
    });
    await expect(fs.access(blocked)).resolves.toBeUndefined();
    await expect(fs.access(removable)).rejects.toThrow();
  });

  it("uses safe empty expansions and the default label when no paths are supplied", async () => {
    delete process.env.KC_TEST_PATH;

    await expect(
      clearLmPredictionCache({
        config: { predictionCachePaths: ["%KC_TEST_PATH%"] },
      }),
    ).resolves.toEqual({ cleared: [], missing: [], failed: [] });
  });

  it("reports Error messages and leaves the no-clears path quiet", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "kc-cache-"));
    dirs.push(root);
    const blocked = path.join(root, "blocked");
    await fs.mkdir(blocked);
    const originalRm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (String(target) === blocked) throw new Error("locked");
      await originalRm(target, options);
    });

    await expect(clearLmPredictionCache({ paths: [blocked] })).resolves.toEqual({
      cleared: [],
      missing: [],
      failed: [{ path: blocked, error: "locked" }],
    });

    const missing = path.join(root, "missing");
    await expect(clearLmPredictionCache({ paths: [missing] })).resolves.toEqual({
      cleared: [],
      missing: [missing],
      failed: [],
    });
  });
});

describe("cache-clearing flags", () => {
  it("honours config, CLI overrides and the skip env var", () => {
    delete process.env.LLM_SKIP_CACHE_CLEAR;
    const config = {
      clearPredictionCacheBeforeEachCall: true,
      clearPredictionCacheBeforeRun: true,
    };

    expect(shouldClearPredictionCacheBeforeEachCall({ config })).toBe(true);
    expect(shouldClearPredictionCacheBeforeEachCall({ config, cliOverride: false })).toBe(false);
    expect(shouldClearPredictionCacheBeforeEachCall({ cliOverride: true })).toBe(true);
    expect(shouldClearPredictionCacheBeforeRun({ config })).toBe(true);

    process.env.LLM_SKIP_CACHE_CLEAR = "1";
    expect(shouldClearPredictionCacheBeforeEachCall({ config })).toBe(false);
    expect(shouldClearPredictionCacheBeforeRun({ config })).toBe(false);
    expect(shouldClearPredictionCacheBeforeEachCall({ config, cliOverride: true })).toBe(true);
    expect(shouldClearPredictionCacheBeforeRun({ config, cliOverride: false })).toBe(false);
    expect(shouldClearPredictionCacheBeforeRun({ config, cliOverride: true })).toBe(true);

    process.env.LLM_SKIP_CACHE_CLEAR = "true";
    expect(shouldClearPredictionCacheBeforeEachCall({ config })).toBe(false);
    expect(shouldClearPredictionCacheBeforeRun({ config })).toBe(false);
  });
});

describe("clear-cache CLI entrypoint", () => {
  it("handles Error and non-Error failures without touching the real cache", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "kc-cache-cli-"));
    dirs.push(root);
    const firstCache = path.join(
      root,
      ".lmstudio",
      ".internal",
      "api-prediction-history",
      "packs",
    );
    await fs.mkdir(firstCache, { recursive: true });

    const entry = fileURLToPath(
      new URL("../../scripts/llm/clear-lm-prediction-cache.mjs", import.meta.url),
    );
    const originalArgv = process.argv;
    const originalProfile = process.env.USERPROFILE;
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      process.env.USERPROFILE = root;
      for (const failure of [new Error("logger failed"), "logger failed"]) {
        vi.resetModules();
        process.argv = [process.execPath, entry];
        const reported: unknown[] = [];
        vi.doMock("../../scripts/log.mjs", () => ({
          log: {
            info: () => {
              throw failure;
            },
            warn: vi.fn(),
            error: (message: unknown) => reported.push(message),
          },
        }));

        try {
          await import("../../scripts/llm/clear-lm-prediction-cache.mjs");
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
          expect(reported).toEqual(["logger failed"]);
          exit.mockClear();
        } finally {
          vi.doUnmock("../../scripts/log.mjs");
        }

        await fs.mkdir(firstCache, { recursive: true });
      }

      vi.resetModules();
      process.argv = [process.execPath];
      await import("../../scripts/llm/clear-lm-prediction-cache.mjs");
    } finally {
      process.argv = originalArgv;
      if (originalProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalProfile;
      exit.mockRestore();
      vi.doUnmock("../../scripts/log.mjs");
    }
  });
});
