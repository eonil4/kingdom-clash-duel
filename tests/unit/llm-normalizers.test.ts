import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";
import {
  cropEnemyRoiToPngBuffer,
  normalizeEnemyExtraction,
  normalizeEnemyNameExtraction,
  normalizeEnemyPowerExtraction,
  parseEnemyJsonFromLlm,
  resolveEnemyCropConfig,
  resolveUserPromptImage as resolveEnemyUserPromptImage,
  resolveVisionModel as resolveEnemyVisionModel,
} from "../../scripts/llm/llm-enemy-extract.mjs";
import {
  normalizeClanExtraction,
  normalizeClanNameExtraction,
  normalizeClanPowerExtraction,
  parseJsonFromLlm,
  resolveClanCropConfig,
  resolveUserPromptImage as resolveClanUserPromptImage,
  resolveVisionModel as resolveClanVisionModel,
  extractClanDataFromNamePowerCrops,
} from "../../scripts/llm/llm-formation-extract.mjs";

sharp.cache(false);

const dirs: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("normalizeEnemyExtraction", () => {
  it("parses grouped power strings and trims optional fields", () => {
    expect(
      normalizeEnemyExtraction({
        name: "  HuN  ",
        power: "1,234,567",
        language: " Russian ",
        nameLatin: " HuN ",
        englishName: " Hun ",
        ignored: "x",
      }),
    ).toEqual({
      name: "HuN",
      power: 1234567,
      language: "Russian",
      nameLatin: "HuN",
      englishName: "Hun",
    });
  });

  it("rounds numeric power", () => {
    expect(normalizeEnemyExtraction({ name: "X", power: 12.6 })).toEqual({
      name: "X",
      power: 13,
    });
  });

  it("omits blank or non-string optional enemy fields", () => {
    expect(
      normalizeEnemyExtraction({
        name: "Alpha",
        power: 5,
        language: " ",
        nameLatin: 42,
        englishName: null,
      }),
    ).toEqual({ name: "Alpha", power: 5 });
    expect(normalizeEnemyNameExtraction({ name: "Alpha", language: "", nameLatin: 42 })).toEqual({
      name: "Alpha",
    });
  });

  it("rejects missing names and invalid power", () => {
    expect(() => normalizeEnemyExtraction({ name: "   ", power: 1 })).toThrow(
      'missing non-empty "name"',
    );
    expect(() => normalizeEnemyExtraction({ name: 42, power: 1 })).toThrow(
      'missing non-empty "name"',
    );
    expect(() => normalizeEnemyExtraction({ name: "X", power: 0 })).toThrow("Invalid power");
    expect(() => normalizeEnemyExtraction({ name: "X", power: "0" })).toThrow("Invalid power");
    expect(() => normalizeEnemyExtraction({ name: "X", power: "abc" })).toThrow("Invalid power");
    expect(() => normalizeEnemyExtraction({ name: "X", power: 1_000_000_000 })).toThrow(
      "Invalid power",
    );
  });

  it("strips non-digits from power strings (sign included)", () => {
    expect(normalizeEnemyExtraction({ name: "X", power: "-5" })).toEqual({ name: "X", power: 5 });
  });

  it("rejects non-object payloads", () => {
    for (const payload of [null, undefined, [], "x"]) {
      expect(() => normalizeEnemyExtraction(payload)).toThrow("must be an object");
    }
  });
});

describe("normalizeEnemyNameExtraction / normalizeEnemyPowerExtraction", () => {
  it("accepts a name-only JSON object", () => {
    expect(normalizeEnemyNameExtraction({ name: "HuN", language: "en" })).toEqual({
      name: "HuN",
      language: "en",
    });
    expect(
      normalizeEnemyNameExtraction({ name: "HuN", nameLatin: "Hun", language: "en" }),
    ).toEqual({ name: "HuN", nameLatin: "Hun", language: "en" });
    expect(() => normalizeEnemyNameExtraction({ name: "" })).toThrow("missing non-empty");
    expect(() => normalizeEnemyNameExtraction({ name: 42 })).toThrow("missing non-empty");
  });

  it("parses power crops", () => {
    expect(normalizeEnemyPowerExtraction({ power: "9 999" })).toEqual({ power: 9999 });
    expect(() => normalizeEnemyPowerExtraction({})).toThrow("Invalid power");
  });

  it("rejects non-object name and power crop payloads", () => {
    expect(() => normalizeEnemyNameExtraction([])).toThrow("must be an object");
    expect(() => normalizeEnemyPowerExtraction(null)).toThrow("must be an object");
  });
});

describe("parseEnemyJsonFromLlm", () => {
  it("unwraps fenced blocks and surrounding prose", () => {
    expect(parseEnemyJsonFromLlm('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseEnemyJsonFromLlm('Result: {"a":2} done')).toEqual({ a: 2 });
  });

  it("throws when no JSON object is present", () => {
    expect(() => parseEnemyJsonFromLlm("no json here")).toThrow("did not contain a JSON object");
  });
});

describe("enemy target helpers", () => {
  it("exposes prompt and crop configuration and honors an explicit model", async () => {
    expect(resolveEnemyUserPromptImage()).toBeTypeOf("string");
    expect(resolveEnemyCropConfig("name")).toMatchObject({
      prompt: expect.any(String),
      roi: expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
    });
    await expect(resolveEnemyVisionModel("http://unused", "vision-selected")).resolves.toBe(
      "vision-selected",
    );
    await expect(
      cropEnemyRoiToPngBuffer("missing-image.png", { x: 0, y: 0, width: 10, height: 10 }),
    ).rejects.toThrow();
  });
});

describe("clan normalisers", () => {
  it("defaults a missing name to UNKNOWN instead of throwing", () => {
    expect(normalizeClanExtraction({ power: 500 })).toEqual({ name: "UNKNOWN", power: 500 });
    expect(normalizeClanNameExtraction({})).toEqual({ name: "UNKNOWN" });
    expect(
      normalizeClanNameExtraction({ name: " HuN|NIX ", nameLatin: "HuN|NIX", language: "ru" }),
    ).toEqual({ name: "HuN|NIX", nameLatin: "HuN|NIX", language: "ru" });
  });

  it("still validates power", () => {
    expect(() => normalizeClanExtraction({ power: 0 })).toThrow("Invalid power");
    expect(() => normalizeClanPowerExtraction({ power: "x" })).toThrow("Invalid power");
    expect(normalizeClanPowerExtraction({ power: 5778220 })).toEqual({ power: 5778220 });
  });

  it("rejects non-object clan extraction payloads", () => {
    expect(() => normalizeClanExtraction([])).toThrow("must be an object");
    expect(() => normalizeClanNameExtraction(null)).toThrow("must be an object");
    expect(() => normalizeClanPowerExtraction("not an object")).toThrow("must be an object");
  });

  it("preserves language and Latin transliteration on full clan records", () => {
    expect(
      normalizeClanExtraction({
        name: "Хранитель СФ",
        nameLatin: "Khranitel SF",
        language: "Russian",
        power: 6817382,
      }),
    ).toEqual({
      name: "Хранитель СФ",
      nameLatin: "Khranitel SF",
      language: "Russian",
      power: 6817382,
    });
  });

  it("exposes the configured clan ROIs and honors an explicit vision model", async () => {
    expect(resolveClanUserPromptImage()).toBeTypeOf("string");
    expect(resolveClanCropConfig("name").roi).toEqual({ x: 460, y: 57, width: 400, height: 48 });
    expect(resolveClanCropConfig("power").roi).toEqual({ x: 360, y: 122, width: 180, height: 36 });
    await expect(resolveClanVisionModel("http://unused", "vision-selected")).resolves.toBe(
      "vision-selected",
    );
  });

  it("uses the fallback name ROI when header detection fails", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-clan-fallback-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({
      create: { width: 120, height: 240, channels: 3, background: "#333" },
    })
      .png()
      .toFile(file);

    const metadata = vi.spyOn(Object.getPrototypeOf(sharp(file)), "metadata");
    metadata.mockRejectedValueOnce(new Error("metadata unavailable"));
    const prompts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        prompts.push(body.input[0].content);
        const output =
          prompts.length === 1
            ? '{"name":"Member","nameLatin":"Member"}'
            : '{"power":123}';
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ output: [{ type: "message", content: output }] }),
        } as Response;
      }),
    );

    await expect(
      extractClanDataFromNamePowerCrops(file, {
        host: "http://local-llm",
        model: "vision-test",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toMatchObject({ name: "Member", power: 123 });
    expect(prompts).toEqual([
      resolveClanCropConfig("name").prompt,
      resolveClanCropConfig("power").prompt,
    ]);
  });

  it("does not export an englishName field", () => {
    expect(
      normalizeClanExtraction({ name: "A", power: 1, englishName: "B" }),
    ).toEqual({ name: "A", power: 1 });
  });

  it("parses fenced JSON", () => {
    expect(parseJsonFromLlm('```json\n{"power":1}\n```')).toEqual({ power: 1 });
  });
});

describe("enemy extractor CLI entrypoint", () => {
  it("reports transport and non-Error startup failures without contacting LM Studio", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-enemy-cli-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({
      create: { width: 120, height: 240, channels: 3, background: "#333" },
    })
      .png()
      .toFile(file);

    const entry = fileURLToPath(new URL("../../scripts/llm/llm-enemy-extract.mjs", import.meta.url));
    const originalArgv = process.argv;
    const originalModel = process.env.LLM_MODEL;
    const originalSkip = process.env.LLM_SKIP_CACHE_CLEAR;
    const errors: unknown[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((value) => {
      errors.push(value);
    });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      process.env.LLM_MODEL = "test-vision";
      process.env.LLM_SKIP_CACHE_CLEAR = "1";
      process.argv = [process.execPath, entry, file];
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          throw new Error("offline");
        }),
      );
      vi.resetModules();
      await import("../../scripts/llm/llm-enemy-extract.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(errors).toContainEqual(expect.stringContaining("Cannot reach LM Studio"));

      vi.resetModules();
      exit.mockClear();
      errors.length = 0;
      process.argv = [process.execPath, entry];
      vi.doMock("../../scripts/llm/vision-client.mjs", () => ({
        createVisionTarget: () => ({
          resolveUserPromptImage: () => "prompt",
          resolveCropConfig: () => ({ prompt: "crop", roi: { x: 0, y: 0, width: 1, height: 1 } }),
          resolveModel: async () => "test-vision",
          extractFromScreenshot: async () => ({}),
          extractFromNamePowerCrops: async () => ({}),
        }),
        cropRoiToPngBuffer: () => Buffer.from(""),
        isInvokedDirectly: () => true,
        loadLlmConfig: () => ({}),
        parseJsonFromLlm: () => ({}),
        parsePowerValue: () => 1,
        runVisionExtractCli: async () => {
          throw "non-Error startup failure";
        },
      }));
      await import("../../scripts/llm/llm-enemy-extract.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(errors).toContain("non-Error startup failure");
    } finally {
      process.argv = originalArgv;
      if (originalModel === undefined) delete process.env.LLM_MODEL;
      else process.env.LLM_MODEL = originalModel;
      if (originalSkip === undefined) delete process.env.LLM_SKIP_CACHE_CLEAR;
      else process.env.LLM_SKIP_CACHE_CLEAR = originalSkip;
      error.mockRestore();
      exit.mockRestore();
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
    }
  });
});
