import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { createWorker } from "tesseract.js";
import { runExtraction } from "../../scripts/pipeline/run-extraction.mjs";
import {
  buildStoredRecord,
  readFolderEntries,
} from "../../scripts/pipeline/data-json-store.mjs";
import { WORKSPACE_ROOT } from "../../scripts/enemy-records.mjs";
import { createLlmStrategy, resolveLlmMode } from "../../scripts/pipeline/llm-strategy.mjs";
import {
  createOcrStrategy,
} from "../../scripts/pipeline/ocr-strategy.mjs";

vi.mock("tesseract.js", () => ({ createWorker: vi.fn() }));
const dirs: string[] = [];
sharp.cache(false);

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-runner-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function fakeStrategy(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  let count = 0;
  return {
    id: "fake",
    logTag: "[fake]",
    calls,
    async prepare() {
      calls.push("prepare");
    },
    async dispose() {
      calls.push("dispose");
    },
    async shouldSkip({ basename }: { basename: string }) {
      if (basename === "skip.png") return `skip ${basename}`;
      return undefined;
    },
    async extract({ basename }: { basename: string }) {
      calls.push(`extract:${basename}`);
      if (basename === "boom.png") throw new Error("boom");
      count += 1;
      return {
        record: {
          name: `N${count}`,
          nameLatin: `L${count}`,
          power: 1000 + count,
          language: null,
          canonical: `00${count}.webp`,
        },
        durationMs: 5,
      };
    },
    ...overrides,
  };
}

async function seedFolder(names: string[]) {
  const dir = await tmpDir();
  const files = names.map((name) => path.join(dir, name));
  await Promise.all(files.map((file) => fs.writeFile(file, "x", "utf8")));
  return { dir, files };
}

describe("runExtraction", () => {
  it("skips, extracts, persists and disposes in order", async () => {
    const { dir, files } = await seedFolder(["a.png", "skip.png", "boom.png"]);
    const strategy = fakeStrategy();

    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
    });

    expect(stats).toMatchObject({ converted: 1, skipped: 1, failed: 1 });
    expect(stats.writtenDataFiles.size).toBe(1);
    expect(strategy.calls[0]).toBe("prepare");
    expect(strategy.calls.at(-1)).toBe("dispose");
    expect(strategy.calls).not.toContain("extract:skip.png");

    const entries = await readFolderEntries(dir);
    expect(Object.keys(entries)).toEqual(["a.png"]);
    expect(entries["a.png"]).toMatchObject({
      name: "N1",
      nameLatin: "L1",
      power: 1001,
      canonical: "001.webp",
    });
    expect(entries["a.png"]).not.toHaveProperty("processingMs");
  });

  it("adds timing fields when recordTiming is on", async () => {
    const { dir, files } = await seedFolder(["a.png"]);
    await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy: fakeStrategy(),
      recordTiming: true,
    });

    const entries = await readFolderEntries(dir);
    expect(entries["a.png"]).toHaveProperty("processingMs", 5);
    expect(typeof entries["a.png"].extractedAt).toBe("string");
  });

  it("uses measured time when the strategy omits its duration", async () => {
    const { dir, files } = await seedFolder(["a.png"]);
    const strategy = fakeStrategy({
      async extract() {
        return {
          record: {
            name: "Measured",
            nameLatin: "Measured",
            power: 10,
            language: null,
            canonical: "measured.webp",
          },
        };
      },
    });

    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
      recordTiming: true,
    });
    const entries = await readFolderEntries(dir);

    expect(stats.durations).toHaveLength(1);
    expect(Number.isFinite(stats.durations[0])).toBe(true);
    expect(entries["a.png"].processingMs).toBe(Math.round(stats.durations[0]));
  });

  it("counts strategy-requested skips without persisting a record", async () => {
    const { dir, files } = await seedFolder(["duplicate.png"]);
    const strategy = fakeStrategy({
      async extract() {
        return { skip: true, reason: "already processed" };
      },
    });

    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
    });

    expect(stats).toMatchObject({ converted: 0, skipped: 1, failed: 0 });
    expect(stats.durations).toEqual([]);
    expect(await readFolderEntries(dir)).toEqual({});
    expect(strategy.calls.at(-1)).toBe("dispose");
  });

  it("writes extracted WebP output and persists the generated map", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "a.png");
    await sharp({ create: { width: 8, height: 4, channels: 3, background: "#000" } })
      .png()
      .toFile(file);
    const strategy = fakeStrategy();
    const map = {};
    const saver = vi.fn(async () => {});

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy,
      webp: true,
      map: true,
      recordTiming: true,
      mapLoader: async () => map,
      mapSaver: saver,
    });

    expect(stats).toMatchObject({ converted: 1, convertedFromMap: 0, skipped: 0, failed: 0 });
    expect(stats.durations).toEqual([5]);
    expect(saver).toHaveBeenCalledWith(map);
    expect((await fs.stat(path.join(dir, "001.webp"))).size).toBeGreaterThan(0);
    expect(await readFolderEntries(dir)).toMatchObject({
      "a.png": { canonical: "001.webp", processingMs: 5 },
    });
  });

  it("skips conversion when the extracted record already has a WebP output", async () => {
    const { dir, files } = await seedFolder(["a.png"]);
    const existingWebp = path.join(dir, "001.webp");
    await fs.writeFile(existingWebp, "existing output");
    const strategy = fakeStrategy();

    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
      webp: true,
    });

    expect(stats).toMatchObject({ converted: 0, skipped: 1, failed: 0 });
    expect(await fs.readFile(existingWebp, "utf8")).toBe("existing output");
    expect(await readFolderEntries(dir)).toHaveProperty("a.png");
  });

  it("isolates per-file failures and still disposes", async () => {
    const { dir, files } = await seedFolder(["boom.png", "a.png"]);
    const strategy = fakeStrategy();
    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
      logError: () => {},
    });

    expect(stats.failed).toBe(1);
    expect(stats.converted).toBe(1);
    expect(strategy.calls.at(-1)).toBe("dispose");
    expect(Object.keys(await readFolderEntries(dir))).toEqual(["a.png"]);
  });

  it("does not dispose when prepare fails", async () => {
    const { dir, files } = await seedFolder(["a.png"]);
    const strategy = fakeStrategy({
      async prepare() {
        throw new Error("no workers");
      },
    });

    await expect(
      runExtraction({ folders: [{ absPath: dir, files }], strategy }),
    ).rejects.toThrow("no workers");
    expect(strategy.calls).toEqual([]);
  });

  it("returns immediately without preparing the strategy when there are no files", async () => {
    const strategy = fakeStrategy();
    const stats = await runExtraction({
      folders: [{ absPath: path.join(os.tmpdir(), "kc-empty"), files: [] }],
      strategy,
    });

    expect(stats).toMatchObject({ converted: 0, skipped: 0, failed: 0 });
    expect(strategy.calls).toEqual([]);
  });

  it("rejects strategies that do not implement the contract", async () => {
    for (const strategy of [null, 0, "invalid"]) {
      await expect(runExtraction({ folders: [], strategy } as never)).rejects.toThrow(
        "Extraction strategy must be an object.",
      );
    }

    const completeStrategy: Record<string, unknown> = {
      id: "valid",
      prepare: async () => {},
      dispose: async () => {},
      extract: async () => ({ skip: true, reason: "unused" }),
    };
    for (const method of ["prepare", "dispose", "extract"]) {
      const strategy = { ...completeStrategy };
      delete strategy[method];
      await expect(runExtraction({ folders: [], strategy } as never)).rejects.toThrow(
        `Extraction strategy is missing ${method}().`,
      );
    }

    for (const id of [undefined, 7, ""]) {
      await expect(
        runExtraction({ folders: [], strategy: { ...completeStrategy, id } } as never),
      ).rejects.toThrow("Extraction strategy must have a non-empty id.");
    }
  });
});

describe("runExtraction map path", () => {
  async function seedMappedImage(date: string, withWebp: boolean) {
    const dir = path.join(WORKSPACE_ROOT, "data", "clan_clash", date);
    dirs.push(dir);
    await fs.mkdir(dir, { recursive: true });
    const canonical = "000_000_005-Name.webp";
    if (withWebp) await fs.writeFile(path.join(dir, canonical), "x");
    const file = path.join(dir, "Screenshot_1.png");
    await fs.writeFile(file, "x");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "Screenshot_1.png": { name: "Name", nameLatin: "Name", power: 5, canonical },
      }),
      "utf8",
    );
    return { dir, file };
  }

  it("skips a source whose canonical webp already exists", async () => {
    const { dir, file } = await seedMappedImage("2099-01-04", true);
    const strategy = fakeStrategy();

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy,
      map: true,
    });

    expect(stats).toMatchObject({ converted: 0, skipped: 1, failed: 0 });
    expect(strategy.calls).toEqual(["prepare", "dispose"]);
  });

  it("counts map-only rows when the webp is missing and webp output is off", async () => {
    const { dir, file } = await seedMappedImage("2099-01-05", false);
    const strategy = fakeStrategy();

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy,
      map: true,
      webp: false,
      logProcessing: false,
    });

    expect(stats).toMatchObject({ converted: 1, skipped: 0, failed: 0 });
    expect(strategy.calls).toEqual(["prepare", "dispose"]);
  });

  it("reuses map-only rows with a fallback Latin token and an English name", async () => {
    const { dir, file } = await seedMappedImage("2099-01-08", false);
    const strategy = fakeStrategy();
    const map = {
      data: {
        clan_clash: {
          "2099-01-08": {
            "Screenshot_1.png": {
              "000_000_005-Name.webp": {
                name: "Enemy Name",
                nameLatin: " ",
                nameEnglish: " English Name ",
                power: "5",
                originalFileName: "Screenshot_1.png",
              },
            },
          },
        },
      },
    };

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy,
      map: true,
      mapLoader: async () => map,
    });

    expect(stats).toMatchObject({ converted: 1, skipped: 0, failed: 0 });
    expect(strategy.calls).toEqual(["prepare", "dispose"]);
  });

  it("counts malformed map-only rows as per-file failures", async () => {
    const { dir, file } = await seedMappedImage("2099-01-07", false);
    const strategy = fakeStrategy();
    const logError = vi.fn();
    const map = {
      data: {
        clan_clash: {
          "2099-01-07": {
            "Screenshot_1.png": {
              "000_000_005-Name.webp": {
                name: "",
                nameLatin: "",
                power: "not-a-number",
                originalFileName: "Screenshot_1.png",
              },
            },
          },
        },
      },
    };

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy,
      map: true,
      mapLoader: async () => map,
      logError,
    });

    expect(stats).toMatchObject({ converted: 0, skipped: 0, failed: 1 });
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "data.json row exists but is missing name/power." }),
      expect.objectContaining({ basename: "Screenshot_1.png" }),
    );
    expect(strategy.calls).toEqual(["prepare", "dispose"]);
  });

  it("extracts and saves the map when force bypasses map-only reuse", async () => {
    const { dir, files } = await seedFolder(["a.png"]);
    const strategy = fakeStrategy();
    const extract = strategy.extract;
    strategy.extract = async (ctx: { basename: string }) => {
      const outcome = await extract(ctx);
      return {
        ...outcome,
        record: { ...outcome.record, nameEnglish: "English" },
      };
    };
    const saver = vi.fn(async () => {});
    const map = {};

    const stats = await runExtraction({
      folders: [{ absPath: dir, files }],
      strategy,
      map: true,
      force: true,
      webp: false,
      mapLoader: async () => map,
      mapSaver: saver,
    });

    expect(stats).toMatchObject({ converted: 1, skipped: 0, failed: 0 });
    expect(strategy.calls).toContain("extract:a.png");
    expect(saver).toHaveBeenCalledWith(map);
  });

  it("converts map-only rows to webp and saves the map once", async () => {
    const dir = path.join(WORKSPACE_ROOT, "data", "clan_clash", "2099-01-06");
    dirs.push(dir);
    await fs.mkdir(dir, { recursive: true });
    const source = path.join(dir, "Screenshot_1.png");
    await sharp({ create: { width: 8, height: 4, channels: 3, background: "#000" } })
      .png()
      .toFile(source);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const canonical = "000_000_005-Name.webp";
    const map = {
      [rel]: {
        [canonical]: {
          power: 5,
          name: "Name",
          nameLatin: "Name",
          originalFileName: "Screenshot_1.png",
        },
      },
    };
    const saver = vi.fn(async () => {});
    const strategy = fakeStrategy();

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [source] }],
      strategy,
      map: true,
      webp: true,
      mapLoader: async () => map,
      mapSaver: saver,
    });

    expect(stats).toMatchObject({ converted: 0, convertedFromMap: 1, skipped: 0, failed: 0 });
    expect(saver).toHaveBeenCalledWith(map);
    expect(strategy.calls).toEqual(["prepare", "dispose"]);
    await expect(fs.access(path.join(dir, canonical))).resolves.toBeUndefined();
  });
});

describe("runExtraction logging", () => {
  it("emits strategy logs and formats non-Error per-file failures", async () => {
    const { dir, files } = await seedFolder(["good.png", "raw-failure.png"]);
    const previousLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const strategy = fakeStrategy({
      async extract({ basename }: { basename: string }) {
        if (basename === "raw-failure.png") throw "raw failure";
        return {
          record: {
            name: "Good",
            nameLatin: "Good",
            power: 12,
            language: null,
            canonical: "good.webp",
          },
          durationMs: 4,
          log: "strategy success",
          warn: "strategy warning",
        };
      },
    });

    try {
      const stats = await runExtraction({
        folders: [{ absPath: dir, files }],
        strategy,
        logProcessing: false,
      });

      expect(stats).toMatchObject({ converted: 1, failed: 1 });
      expect(output).toHaveBeenCalledWith("strategy success");
      expect(output).not.toHaveBeenCalledWith("\n[Processing] good.png");
      expect(errors).toHaveBeenCalledWith("strategy warning");
      expect(errors).toHaveBeenCalledWith("\t[Error] raw-failure.png:", "raw failure");
    } finally {
      if (previousLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLevel;
    }
  });
});

describe("data-json-store edge cases", () => {
  it("writes null processing time when timing has no numeric duration", () => {
    const record = {
      name: "Name",
      nameLatin: "Latin",
      nameEnglish: "English",
      power: 12,
      language: undefined,
      canonical: "000_000_012-Latin.webp",
    };

    expect(buildStoredRecord(record, { timing: true })).toMatchObject({
      language: null,
      processingMs: null,
      canonical: "000_000_012-Latin.webp",
    });
    expect(buildStoredRecord(record, { timing: true })).not.toHaveProperty("nameEnglish");
    expect(buildStoredRecord(record, { timing: false })).toHaveProperty("nameEnglish", "English");
    expect(buildStoredRecord({ ...record, canonical: undefined }, { timing: false }).canonical)
      .toBeNull();
  });

  it("handles non-Error filesystem failures as readable warnings", async () => {
    const previousLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "warn";
    const dir = await tmpDir();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(fs, "readFile").mockRejectedValueOnce("read denied");

    try {
      expect(await readFolderEntries(dir)).toEqual({});
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("read denied"));
    } finally {
      if (previousLevel === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previousLevel;
    }
  });
});

describe("LLM extraction strategy edge cases", () => {
  const context = {
    filePath: "C:/images/source.png",
    basename: "source.png",
    folderAbs: "C:/images",
    entries: {},
  };

  it("uses the built-in mode registry and exposes no-op lifecycle hooks", async () => {
    const strategy = createLlmStrategy();

    expect(strategy.id).toBe("llm");
    expect(strategy.logTag).toBe("[LLM crops]");
    await expect(strategy.prepare()).resolves.toBeUndefined();
    await expect(strategy.dispose()).resolves.toBeUndefined();
  });

  it("normalizes mode aliases and formats long crop durations", async () => {
    expect(resolveLlmMode(" CROP ")).toBe("crops");
    expect(resolveLlmMode("name-power")).toBe("crops");
    expect(resolveLlmMode("screenshot")).toBe("screenshot");
    expect(resolveLlmMode(" full ")).toBe("screenshot");

    const extract = vi.fn(async () => ({
      name: " ",
      nameLatin: " Latin Name ",
      power: 500,
      language: "",
    }));
    const clock = [0, 65_000];
    const strategy = createLlmStrategy({
      mode: "crops",
      attempts: 1,
      extractFns: { crops: { logTag: "[test crops]", extract } } as never,
      now: () => clock.shift() ?? 65_000,
      warnBelowPower: 444,
    });

    const outcome = await strategy.extract(context);

    expect(outcome.record).toMatchObject({
      name: "Latin Name",
      nameLatin: "Latin Name",
      power: 500,
      language: "",
    });
    expect(outcome.record).not.toHaveProperty("nameEnglish");
    expect(outcome.log).toContain("(1.1m)");
    expect(outcome.warn).toBeUndefined();
  });

  it("uses the default retry delay and derives Latin crop labels when omitted", async () => {
    const extract = vi
      .fn()
      .mockRejectedValueOnce(new Error("retry"))
      .mockResolvedValueOnce({ name: "Babka", nameLatin: "", power: 500 });
    const strategy = createLlmStrategy({
      mode: "crops",
      attempts: 2,
      retryBaseDelayMs: 0,
      extractFns: { crops: { logTag: "[test crops]", extract } } as never,
      now: () => 0,
    });

    const outcome = await strategy.extract(context);

    expect(extract).toHaveBeenCalledTimes(2);
    expect(outcome.record.name).toBe("Babka");
    expect(outcome.record.nameLatin).toBeTruthy();
  });

  it("omits blank English labels and adds English detail to low-power warnings", async () => {
    const contextExtract = vi.fn(async () => ({
      name: "Gorkiy",
      englishName: "",
      power: 12,
    }));
    const strategy = createLlmStrategy({
      mode: "screenshot",
      attempts: 1,
      extractFns: { screenshot: { logTag: "[test screenshot]", extract: contextExtract } } as never,
      now: (() => {
        let time = 0;
        return () => (time += 100);
      })(),
    });
    const outcome = await strategy.extract(context);

    expect(outcome.record).not.toHaveProperty("nameEnglish");
    expect(outcome.log).not.toContain("english=");
    expect(outcome.warn).toContain("LOW power=12");

    const englishStrategy = createLlmStrategy({
      mode: "screenshot",
      attempts: 1,
      extractFns: {
        screenshot: {
          logTag: "[test screenshot]",
          extract: async () => ({ name: "Gorkiy", englishName: "Gorky", power: 12 }),
        },
      } as never,
      now: () => 0,
    });
    expect((await englishStrategy.extract(context)).warn).toContain('english="Gorky"');
  });

  it("reports exhausted time budgets and non-Error extraction failures", async () => {
    const untouched = vi.fn(async () => ({ name: "Name", power: 1 }));
    let earlyClockCall = 0;
    const earlyBudget = createLlmStrategy({
      mode: "screenshot",
      attempts: 1,
      maxTotalMs: 60_000,
      extractFns: { screenshot: { logTag: "[test]", extract: untouched } } as never,
      now: () => (earlyClockCall++ === 0 ? 0 : 60_001),
    });
    await expect(earlyBudget.extract(context)).rejects.toThrow(
      "budget of 1.0m exhausted after 0 attempt(s)",
    );
    expect(untouched).not.toHaveBeenCalled();

    const rawFailure = vi.fn(async () => {
      throw "raw failure";
    });
    const times = [0, 0, 60_001, 60_001];
    const exhaustedAfterFailure = createLlmStrategy({
      mode: "screenshot",
      attempts: 2,
      maxTotalMs: 60_000,
      extractFns: { screenshot: { logTag: "[test]", extract: rawFailure } } as never,
      now: () => times.shift() ?? 60_001,
      delay: async () => {},
    });
    await expect(exhaustedAfterFailure.extract(context)).rejects.toThrow(
      "budget of 1.0m exhausted after 1 attempt(s): raw failure",
    );
    expect(rawFailure).toHaveBeenCalledOnce();
  });

  it("returns a stable error when configured with no attempts", async () => {
    const extract = vi.fn(async () => ({ name: "unused", power: 1 }));
    const strategy = createLlmStrategy({
      mode: "crops",
      attempts: 0,
      extractFns: { crops: { logTag: "[test]", extract } } as never,
    });

    await expect(strategy.extract(context)).rejects.toThrow("LLM extraction failed");
    expect(extract).not.toHaveBeenCalled();
  });
});

describe("OCR worker factory defaults", () => {
  it("supports default worker creation with and without bundled traineddata", async () => {
    const worker = {
      setParameters: vi.fn(async () => {}),
      terminate: vi.fn(async () => {}),
    };
    const factory = vi.mocked(createWorker);
    factory.mockReset().mockResolvedValue(worker as never);
    const existsSync = vi.spyOn(fsSync, "existsSync").mockReturnValue(false);

    const withoutBundledData = createOcrStrategy();
    await withoutBundledData.prepare();
    expect(factory).toHaveBeenNthCalledWith(1, "eng+rus");
    expect(factory).toHaveBeenNthCalledWith(2, "rus");
    expect(factory).toHaveBeenNthCalledWith(3, "eng");
    await withoutBundledData.dispose();

    factory.mockClear();
    existsSync.mockReturnValue(true);
    const withBundledData = createOcrStrategy();
    await withBundledData.prepare();
    expect(factory).toHaveBeenNthCalledWith(
      1,
      "eng+rus",
      undefined,
      expect.objectContaining({ langPath: WORKSPACE_ROOT, gzip: false }),
    );
    await withBundledData.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(6);
  });
});

describe("OCR extraction edge cases", () => {
  const context = {
    filePath: "C:/images/source.png",
    basename: "source.png",
    folderAbs: "C:/images",
    entries: {},
  };

  it("uses debug crops and keeps hinted Latin labels without an English translation", async () => {
    const ocrName = vi.fn(async () => "");
    const toLatin = vi.fn((value: string) => ({ latinRaw: value, alphabet: "Latin" }));
    const strategy = createOcrStrategy({
      debugCrops: true,
      deps: {
        ocrName,
        refineName: async (_folder: string, _file: string, name: string) => name,
        ocrPower: async () => undefined,
        toLatin,
        parseHint: () => "LatinHint",
        normalizeName: (value: string) => value,
        parsePowerFromFilename: () => 42,
      } as never,
    });

    const outcome = await strategy.extract(context);

    expect(outcome.record).toMatchObject({
      name: "LatinHint",
      nameLatin: "LatinHint",
      power: 42,
    });
    expect(outcome.record).not.toHaveProperty("nameEnglish");
    expect(outcome.log).not.toContain("nameEnglish");
    expect(ocrName).toHaveBeenCalledWith(
      context.filePath,
      undefined,
      undefined,
      expect.objectContaining({ debugDir: expect.stringContaining(".ocr-debug") }),
    );
    expect(toLatin).toHaveBeenCalledTimes(2);

    const withEnglish = createOcrStrategy({
      deps: {
        ocrName: async () => "",
        refineName: async (_folder: string, _file: string, name: string) => name,
        ocrPower: async () => undefined,
        toLatin: (value: string) => ({
          latinRaw: value,
          alphabet: "Latin",
          nameEnglish: "Hint English",
        }),
        parseHint: () => "LatinHint",
        normalizeName: (value: string) => value,
        parsePowerFromFilename: () => 42,
      } as never,
    });
    const englishOutcome = await withEnglish.extract(context);
    expect(englishOutcome.record.nameEnglish).toBe("Hint English");
    expect(englishOutcome.log).toContain('nameEnglish: "Hint English"');
  });

  it("skips missing OCR names and missing power independently", async () => {
    const baseDeps = {
      ocrName: async () => undefined,
      refineName: async (_folder: string, _file: string, name: string | undefined) => name,
      ocrPower: async () => undefined,
      toLatin: (value: string) => ({ latinRaw: value, alphabet: "Latin" }),
      parseHint: () => undefined,
      normalizeName: (value: string) => value,
      parsePowerFromFilename: () => undefined,
    };
    const noName = createOcrStrategy({ deps: baseDeps as never });
    await expect(noName.extract(context)).resolves.toMatchObject({ skip: true });

    const noPower = createOcrStrategy({
      deps: {
        ...baseDeps,
        ocrName: async () => "Readable",
        refineName: async (_folder: string, _file: string, name: string) => name,
      } as never,
    });
    await expect(noPower.extract(context)).resolves.toMatchObject({
      skip: true,
      reason: expect.stringContaining('name="Readable", power=""'),
    });
  });
});

describe("runExtraction uncovered branches", () => {
  it("supports strategies without the optional skip hook", async () => {
    const { dir, files } = await seedFolder(["plain.png"]);
    const strategy = {
      id: "without-skip",
      logTag: "[without-skip]",
      async prepare() {},
      async dispose() {},
      async extract({ basename }: { basename: string }) {
        return {
          record: {
            name: basename,
            nameLatin: basename,
            power: 5,
            language: null,
            canonical: "plain.webp",
          },
        };
      },
    };

    await expect(
      runExtraction({ folders: [{ absPath: dir, files }], strategy }),
    ).resolves.toMatchObject({ converted: 1, failed: 0 });
  });

  it("rejects map-only entries with a blank name but valid power", async () => {
    const dir = path.join(WORKSPACE_ROOT, "data", "clan_clash", "2099-01-09");
    dirs.push(dir);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, "Screenshot_1.png");
    await fs.writeFile(file, "x");
    const logError = vi.fn();
    const map = {
      data: {
        clan_clash: {
          "2099-01-09": {
            "Screenshot_1.png": {
              "000_000_005-Name.webp": {
                power: 5,
                originalFileName: "Screenshot_1.png",
              },
            },
          },
        },
      },
    };

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy: fakeStrategy(),
      map: true,
      mapLoader: async () => map,
      logError,
    });

    expect(stats).toMatchObject({ converted: 0, failed: 1 });
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "data.json row exists but is missing name/power." }),
      expect.objectContaining({ basename: "Screenshot_1.png" }),
    );
  });

  it("overwrites an existing WebP when forced without map tracking", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "a.png");
    const output = path.join(dir, "001.webp");
    await sharp({ create: { width: 8, height: 4, channels: 3, background: "#000" } })
      .png()
      .toFile(file);
    await fs.writeFile(output, "old output");

    const stats = await runExtraction({
      folders: [{ absPath: dir, files: [file] }],
      strategy: fakeStrategy(),
      webp: true,
      force: true,
    });

    expect(stats).toMatchObject({ converted: 1, convertedFromMap: 0, skipped: 0, failed: 0 });
    expect((await sharp(output).metadata()).format).toBe("webp");
  });
});
