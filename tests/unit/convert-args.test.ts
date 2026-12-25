import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import { syncBuiltinESMExports } from "module";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  formatDuration,
  parseArgs,
  resolveExtractor,
  runConvert,
  runConvertCli,
  summarizeDurations,
} from "../../scripts/llm/convert.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-convert-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  vi.resetModules();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function fakeStats(overrides: Record<string, unknown> = {}) {
  return {
    converted: 2,
    convertedFromMap: 0,
    skipped: 1,
    failed: 0,
    durations: [1000, 61_000],
    writtenDataFiles: new Set<string>(),
    ...overrides,
  };
}

describe("resolveExtractor", () => {
  it("defaults to llm and accepts ocr case-insensitively", () => {
    expect(resolveExtractor(undefined)).toBe("llm");
    expect(resolveExtractor("ocr")).toBe("ocr");
    expect(resolveExtractor("OCR")).toBe("ocr");
    expect(() => resolveExtractor("bogus")).toThrow("Unknown --extractor");
  });
});

describe("convert parseArgs", () => {
  it("returns the documented defaults", () => {
    expect(parseArgs([])).toEqual({
      folder: undefined,
      extractor: "llm",
      mode: "crops",
      modeExplicit: false,
      force: false,
      model: undefined,
      clearCache: undefined,
    });
  });

  it("takes the folder positional and all extractor forms", () => {
    expect(parseArgs(["folder", "--extractor", "ocr"])).toMatchObject({
      folder: "folder",
      extractor: "ocr",
    });
    expect(parseArgs(["--extractor=ocr", "folder"]).extractor).toBe("ocr");
    expect(parseArgs(["-E", "ocr"]).extractor).toBe("ocr");
    expect(() => parseArgs(["--extractor", "bogus"])).toThrow("Unknown --extractor");
  });

  it("resolves mode aliases and marks explicit modes", () => {
    expect(parseArgs(["--mode", "full"])).toMatchObject({
      mode: "screenshot",
      modeExplicit: true,
    });
    expect(parseArgs(["-M", "name-power"]).mode).toBe("crops");
    expect(parseArgs(["--mode=screenshot"])).toMatchObject({
      mode: "screenshot",
      modeExplicit: true,
    });
    expect(parseArgs([]).modeExplicit).toBe(false);
    expect(() => parseArgs(["--mode", "bogus"])).toThrow("Unknown --mode");
  });

  it("parses force/model/cache flags with last-wins cache toggles", () => {
    expect(parseArgs(["--force", "--model", "qwen", "--clear-cache"])).toMatchObject({
      force: true,
      model: "qwen",
      clearCache: true,
    });
    expect(parseArgs(["-m", "other"]).model).toBe("other");
    expect(parseArgs(["--clear-cache", "--no-clear-cache"]).clearCache).toBe(false);
    expect(parseArgs(["--no-clear-cache", "--clear-cache"]).clearCache).toBe(true);
  });

  it("ignores the bare -- separator and unknown flags", () => {
    expect(parseArgs(["--", "folder"]).folder).toBe("folder");
    expect(parseArgs(["--unknown", "folder"]).folder).toBe("folder");
  });
});

describe("summarizeDurations", () => {
  it("handles empty, odd and even samples", () => {
    expect(summarizeDurations([])).toBeNull();
    expect(summarizeDurations([3000])).toEqual({ min: 3000, median: 3000, max: 3000 });
    expect(summarizeDurations([3000, 1000, 2000])).toEqual({
      min: 1000,
      median: 2000,
      max: 3000,
    });
    expect(summarizeDurations([1000, 2000])).toEqual({ min: 1000, median: 1500, max: 2000 });
    expect(formatDuration(61_000)).toBe("1.0m");
    expect(formatDuration(1500)).toBe("1.5s");
  });
});

describe("runConvert", () => {
  it("reports usage without invoking the converter when the folder is omitted", async () => {
    const errors: string[] = [];
    const execute = vi.fn(async () => fakeStats());

    await expect(
      runConvertCli([], {
        execute,
        error: (message: unknown) => errors.push(String(message)),
      }),
    ).resolves.toEqual({ usage: true });

    expect(errors[0]).toContain("Usage: node scripts/llm/convert.mjs");
    expect(execute).not.toHaveBeenCalled();
  });

  it("passes parsed arguments to the injected CLI runner", async () => {
    const execute = vi.fn(async () => fakeStats());

    await expect(
      runConvertCli(["folder", "--mode", "full", "--force"], { execute }),
    ).resolves.toEqual(fakeStats());

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ folder: "folder", mode: "screenshot", force: true }),
      {},
    );
  });

  it("runs the LLM extractor with cache clearing and timing summary", async () => {
    const dir = await tmpDir();
    for (const name of ["b.png", "a.png", "note.txt"]) {
      await fs.writeFile(path.join(dir, name), "");
    }
    const run = vi.fn(async (_options: unknown) => fakeStats());
    const clearCacheFn = vi.fn(async () => {});
    const makeLlm = vi.fn(() => ({ id: "llm" }));
    const logs: string[] = [];
    const warns: string[] = [];

    const stats = await runConvert(parseArgs([dir, "--force", "--clear-cache"]), {
      run,
      clearCache: clearCacheFn,
      shouldClearBeforeEach: () => true,
      shouldClearBeforeRun: () => true,
      makeLlm,
      config: { marker: 1 },
      log: (line: unknown) => logs.push(String(line)),
      warn: (line: unknown) => warns.push(String(line)),
    });

    expect(stats.converted).toBe(2);
    expect(clearCacheFn).toHaveBeenCalledWith({ config: { marker: 1 }, label: "before run" });
    expect(makeLlm).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "crops", clearCacheBeforeEachCall: true }),
    );
    const runnerOptions = run.mock.calls[0][0] as {
      folders: { files: string[] }[];
      webp: boolean;
      map: boolean;
      recordTiming: boolean;
      force: boolean;
    };
    expect(runnerOptions.folders[0].files.map((f) => path.basename(f))).toEqual([
      "a.png",
      "b.png",
    ]);
    expect(runnerOptions).toMatchObject({
      webp: true,
      map: true,
      recordTiming: true,
      force: true,
    });
    expect(logs.some((line) => line.includes("LLM min/median/max"))).toBe(true);
    expect(warns).toEqual([]);
  });

  it("uses the OCR extractor and warns when --mode is explicit", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.png"), "");
    const run = vi.fn(async () => fakeStats({ durations: [1000] }));
    const makeOcr = vi.fn(() => ({ id: "ocr" }));
    const clearCacheFn = vi.fn(async () => {});
    const logs: string[] = [];
    const warns: string[] = [];

    await runConvert(
      { ...parseArgs(["--extractor", "ocr", "--mode", "screenshot"]), folder: dir },
      {
        run,
        clearCache: clearCacheFn,
        shouldClearBeforeEach: () => false,
        shouldClearBeforeRun: () => false,
        makeOcr,
        config: { marker: 2 },
        log: (line: unknown) => logs.push(String(line)),
        warn: (line: unknown) => warns.push(String(line)),
      },
    );

    expect(warns[0]).toContain("ignored");
    expect(makeOcr).toHaveBeenCalledWith({ force: false, config: { marker: 2 } });
    expect(clearCacheFn).not.toHaveBeenCalled();
    expect(logs.some((line) => line.includes("Done (convert / ocr)"))).toBe(true);
    expect(logs.some((line) => line.includes("OCR min/median/max"))).toBe(true);
  });

  it("resolves relative folders and reports empty folders", async () => {
    const root = await tmpDir();
    const empty = path.join(root, "sub");
    await fs.mkdir(empty);
    await fs.writeFile(path.join(empty, "note.txt"), "");
    const warns: string[] = [];

    const result = await runConvert({ ...parseArgs(["../sub"]), folder: "../sub" }, {
      root,
      run: vi.fn(),
      config: {},
      shouldClearBeforeEach: () => false,
      shouldClearBeforeRun: () => false,
      warn: (line: unknown) => warns.push(String(line)),
    });

    expect(result).toEqual({ empty: true });
    expect(warns[0]).toContain("No PNG files");
  });

  it("includes uppercase PNG files while skipping nested directories", async () => {
    const dir = await tmpDir();
    const image = path.join(dir, "CAPTURE.PNG");
    await fs.writeFile(image, "");
    await fs.mkdir(path.join(dir, "nested"));
    await fs.writeFile(path.join(dir, "nested", "ignored.png"), "");
    const run = vi.fn(async (_options: unknown) => fakeStats());

    await runConvert(parseArgs([dir]), {
      run,
      config: {},
      shouldClearBeforeEach: () => false,
      shouldClearBeforeRun: () => false,
    });

    expect(run.mock.calls[0][0]).toMatchObject({
      folders: [{ files: [image] }],
    });
  });

  it("uses the default output callbacks when none are injected", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.png"), "");
    const run = vi.fn(async () => fakeStats({ durations: [] }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    await runConvert(parseArgs([dir]), {
      run,
      config: {},
      shouldClearBeforeEach: () => false,
      shouldClearBeforeRun: () => false,
      makeLlm: () => ({ id: "llm" }),
    });

    expect(run).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalled();

    const empty = path.join(dir, "empty");
    await fs.mkdir(empty);
    await runConvert(parseArgs([empty]), {
      config: {},
      shouldClearBeforeEach: () => false,
      shouldClearBeforeRun: () => false,
    });
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("No PNG files"));
  });

  it("uses configured and fallback retry settings for malformed config values", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.png"), "");
    const originalRead = fsSync.readFileSync.bind(fsSync);
    const configs = [
      {
        llmMaxAttempts: null,
        maxAttempts: "7",
        retryBaseDelayMs: "invalid",
        llmTimeoutPerAttemptMs: "invalid",
        llmMaxTotalMs: 0,
      },
      {
        llmMaxAttempts: "invalid",
        maxAttempts: 9,
        retryBaseDelayMs: 200,
        llmTimeoutPerAttemptMs: 300,
        llmMaxTotalMs: "invalid",
      },
    ];

    for (const [index, config] of configs.entries()) {
      vi.resetModules();
      const read = vi.spyOn(fsSync, "readFileSync").mockImplementation((file, options) => {
        if (path.basename(String(file)) === "llm.json") return JSON.stringify(config) as never;
        return originalRead(file as never, options as never) as never;
      });
      syncBuiltinESMExports();

      try {
        const freshConvert = await import("../../scripts/llm/convert.mjs");
        const makeLlm = vi.fn(() => ({ id: "llm" }));

        await freshConvert.runConvert(freshConvert.parseArgs([dir]), {
          run: vi.fn(async () => fakeStats()),
          config: {},
          shouldClearBeforeEach: () => false,
          shouldClearBeforeRun: () => false,
          makeLlm,
          log: () => {},
          warn: () => {},
        });

        expect(makeLlm).toHaveBeenCalledWith(
          expect.objectContaining(
            index === 0
              ? { attempts: 7, retryBaseDelayMs: 1500, timeoutPerAttemptMs: 180_000, maxTotalMs: 0 }
              : { attempts: 3, retryBaseDelayMs: 200, timeoutPerAttemptMs: 300, maxTotalMs: 0 },
          ),
        );
      } finally {
        read.mockRestore();
        syncBuiltinESMExports();
      }
    }
  });

  it("runs the direct CLI for usage, success, and rejected conversions", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.png"), "");
    const entry = fileURLToPath(new URL("../../scripts/llm/convert.mjs", import.meta.url));
    const originalArgv = process.argv;
    const originalSkip = process.env.LLM_SKIP_CACHE_CLEAR;
    const logs: string[] = [];
    const errors: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    const error = vi.spyOn(console, "error").mockImplementation((value) => {
      errors.push(value);
    });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      process.env.LLM_SKIP_CACHE_CLEAR = "1";
      process.argv = [process.execPath, entry];
      vi.resetModules();
      await import("../../scripts/llm/convert.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      exit.mockClear();

      vi.resetModules();
      process.argv = [process.execPath, entry, dir];
      vi.doMock("../../scripts/pipeline/run-extraction.mjs", () => ({
        runExtraction: vi.fn(async () => fakeStats()),
      }));
      await import("../../scripts/llm/convert.mjs");
      await vi.waitFor(() =>
        expect(logs.some((line) => line.includes("Done (convert / crops)"))).toBe(true),
      );
      expect(exit).not.toHaveBeenCalled();
      vi.doUnmock("../../scripts/pipeline/run-extraction.mjs");

      for (const failure of [new Error("conversion failed"), "conversion failed"]) {
        vi.resetModules();
        process.argv = [process.execPath, entry, dir];
        vi.doMock("../../scripts/pipeline/run-extraction.mjs", () => ({
          runExtraction: async () => {
            throw failure;
          },
        }));

        try {
          await import("../../scripts/llm/convert.mjs");
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
          expect(errors).toContain(failure instanceof Error ? failure.message : failure);
          exit.mockClear();
        } finally {
          vi.doUnmock("../../scripts/pipeline/run-extraction.mjs");
        }
      }
    } finally {
      process.argv = originalArgv;
      if (originalSkip === undefined) delete process.env.LLM_SKIP_CACHE_CLEAR;
      else process.env.LLM_SKIP_CACHE_CLEAR = originalSkip;
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
      vi.doUnmock("../../scripts/pipeline/run-extraction.mjs");
    }
  });
});
