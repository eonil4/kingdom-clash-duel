import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import { syncBuiltinESMExports } from "module";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";
import {
  cropClanRoiToPngBuffer,
  detectClanNameRoi,
  extractClanDataFromNamePowerCrops,
  resolveClanCropConfig,
  resolveVisionModel,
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

type Box = { x: number; y: number; width: number; height: number };

/** Renders the centered header as dark blocks: arrow, "Player", "formation", name. */
async function headerImage(
  boxes: Box[],
  { width = 900, height = 1600 }: { width?: number; height?: number } = {},
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-formation-roi-"));
  dirs.push(dir);
  const file = path.join(dir, "shot.png");
  const scaleX = width / 900;
  const scaleY = height / 1600;
  const rects = boxes
    .map(
      (b) =>
        `<rect x="${b.x * scaleX}" y="${b.y * scaleY}" width="${b.width * scaleX}" height="${b.height * scaleY}" fill="#333"/>`,
    )
    .join("");
  const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <rect width="${width}" height="${height}" fill="#e8dcc0"/><g>${rects}</g></svg>`;
  await sharp(Buffer.from(svg)).png().toFile(file);
  return file;
}

const arrow = { x: 56, y: 57, width: 60, height: 48 };

describe("detectClanNameRoi", () => {
  it("starts the crop at the name run for short names", async () => {
    const file = await headerImage([
      arrow,
      { x: 214, y: 57, width: 109, height: 48 },
      { x: 337, y: 57, width: 169, height: 48 },
      { x: 523, y: 57, width: 163, height: 48 },
    ]);

    await expect(detectClanNameRoi(file)).resolves.toEqual({
      x: 517,
      y: 57,
      width: 377,
      height: 48,
    });
  });

  it("follows the name when the centered header shifts left", async () => {
    const file = await headerImage([
      arrow,
      { x: 131, y: 57, width: 109, height: 48 },
      { x: 254, y: 57, width: 169, height: 48 },
      { x: 440, y: 57, width: 160, height: 48 },
    ]);

    await expect(detectClanNameRoi(file)).resolves.toEqual({
      x: 434,
      y: 57,
      width: 460,
      height: 48,
    });
  });

  it("returns undefined when the formation header is absent", async () => {
    const file = await headerImage([]);
    await expect(detectClanNameRoi(file)).resolves.toBeUndefined();
  });

  it("accepts a scaled header whose name run reaches the scan boundary", async () => {
    const file = await headerImage(
      [
        arrow,
        { x: 214, y: 57, width: 109, height: 48 },
        { x: 337, y: 57, width: 169, height: 48 },
        { x: 523, y: 57, width: 357, height: 48 },
      ],
      { width: 450, height: 800 },
    );

    await expect(detectClanNameRoi(file)).resolves.toEqual({
      x: 516,
      y: 57,
      width: 378,
      height: 48,
    });
  });

  it("rejects headers with implausible run positions or widths", async () => {
    const player = { x: 214, y: 57, width: 109, height: 48 };
    const formation = { x: 337, y: 57, width: 169, height: 48 };
    const name = { x: 523, y: 57, width: 163, height: 48 };
    const invalidHeaders = [
      [{ ...arrow, x: 40 }, player, formation, name],
      [{ ...arrow, width: 100 }, player, formation, name],
      [arrow, { ...player, width: 86 }, formation, name],
      [arrow, { ...player, width: 136 }, formation, name],
      [arrow, player, { ...formation, width: 146 }, name],
      [arrow, player, { ...formation, width: 206 }, name],
      [arrow, { ...player, x: 121 }, formation, name],
    ];

    for (const boxes of invalidHeaders) {
      const file = await headerImage(boxes);
      await expect(detectClanNameRoi(file)).resolves.toBeUndefined();
    }
  });

  it("returns undefined when image dimensions are unavailable", async () => {
    const file = await headerImage([]);
    const metadata = vi
      .spyOn(Object.getPrototypeOf(sharp(file)), "metadata")
      .mockResolvedValueOnce({ width: 0, height: 1600 } as never)
      .mockResolvedValueOnce({ width: 120, height: 0 } as never);

    await expect(detectClanNameRoi(file)).resolves.toBeUndefined();
    await expect(detectClanNameRoi(file)).resolves.toBeUndefined();
    metadata.mockRestore();
  });

  it("uses image dimensions when the LLM config has no ROI reference", async () => {
    const file = await headerImage([
      arrow,
      { x: 214, y: 57, width: 109, height: 48 },
      { x: 337, y: 57, width: 169, height: 48 },
      { x: 523, y: 57, width: 163, height: 48 },
    ]);
    const originalRead = fsSync.readFileSync.bind(fsSync);
    const read = vi.spyOn(fsSync, "readFileSync").mockImplementation((filePath, options) => {
      if (path.basename(String(filePath)) === "llm.json") return JSON.stringify({}) as never;
      return originalRead(filePath as never, options as never) as never;
    });
    syncBuiltinESMExports();

    try {
      vi.resetModules();
      const freshFormation = await import("../../scripts/llm/llm-formation-extract.mjs");
      await expect(freshFormation.detectClanNameRoi(file)).resolves.toEqual({
        x: 517,
        y: 57,
        width: 377,
        height: 48,
      });
    } finally {
      read.mockRestore();
      syncBuiltinESMExports();
      vi.resetModules();
    }
  });
});

describe("formation extraction helpers", () => {
  it("uses configured clan crop ROIs and exposes shared model selection", async () => {
    const file = await headerImage([]);
    const nameCfg = resolveClanCropConfig("name");
    const powerCfg = resolveClanCropConfig("power");
    expect(nameCfg.roi).toMatchObject({ width: expect.any(Number), height: expect.any(Number) });
    expect(powerCfg.roi).toMatchObject({ width: expect.any(Number), height: expect.any(Number) });
    await expect(resolveVisionModel("http://unused", "vision-test")).resolves.toBe("vision-test");

    const cropped = await cropClanRoiToPngBuffer(file, nameCfg.roi);
    expect(await sharp(cropped).metadata()).toMatchObject({ format: "png" });
  });

  it("falls back to the configured name ROI when header auto-detection finds no text", async () => {
    const file = await headerImage([]);
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(body.input[0].content);
        const content =
          requests.length === 1
            ? '{"name":"Member","nameLatin":"Member","language":"English"}'
            : '{"power":1234567}';
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ output: [{ type: "message", content }] }),
        } as Response;
      }),
    );

    await expect(
      extractClanDataFromNamePowerCrops(file, {
        host: "http://local-llm",
        model: "vision-test",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toMatchObject({ name: "Member", nameLatin: "Member", power: 1234567 });
    expect(requests).toEqual([
      resolveClanCropConfig("name").prompt,
      resolveClanCropConfig("power").prompt,
    ]);
  });

  it("uses a caller-provided name ROI without running header detection", async () => {
    const file = await headerImage([]);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        const content =
          bodies.length === 1 ? '{"name":"Member"}' : '{"power":1234567}';
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ output: [{ type: "message", content }] }),
        } as Response;
      }),
    );

    await expect(
      extractClanDataFromNamePowerCrops(file, {
        host: "http://local-llm",
        model: "vision-test",
        clearCacheBeforeEachCall: false,
        nameRoi: { x: 80, y: 200, width: 250, height: 60 },
      }),
    ).resolves.toMatchObject({ name: "Member", power: 1234567 });

    const imageData = String((bodies[0].input as { data_url: string }[])[1].data_url);
    const cropped = Buffer.from(imageData.split(",")[1], "base64");
    await expect(sharp(cropped).metadata()).resolves.toMatchObject({
      width: 250,
      height: 60,
    });
  });
});

describe("formation extractor CLI entrypoint", () => {
  it("reports transport and non-Error startup failures without contacting LM Studio", async () => {
    const file = await headerImage([]);
    const entry = fileURLToPath(
      new URL("../../scripts/llm/llm-formation-extract.mjs", import.meta.url),
    );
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
      await import("../../scripts/llm/llm-formation-extract.mjs");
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
      await import("../../scripts/llm/llm-formation-extract.mjs");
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
