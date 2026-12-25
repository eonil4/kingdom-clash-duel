import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import fsSync from "fs";
import { syncBuiltinESMExports } from "module";
import os from "os";
import path from "path";
import sharp from "sharp";
import { fileURLToPath } from "url";
import {
  DEFAULT_HOST,
  createVisionTarget,
  cropRoiToPngBuffer,
  doubleRoiAroundCenter,
  isInvokedDirectly,
  loadLlmConfig,
  mimeForImagePath,
  parseExtractCliArgs,
  parseJsonFromLlm,
  parsePowerValue,
  reconcileDataJsonWithCanonicalFiles,
  resolveHost,
  resolveUserPromptImage,
  resolveVisionModel,
  runVisionExtract,
  runVisionExtractCli,
  upsertDataJsonForImage,
} from "../../scripts/llm/vision-client.mjs";
import { writeWebpFromRasterFile } from "../../scripts/llm/enemy-image-webp.mjs";

sharp.cache(false);

const dirs: string[] = [];
const savedEnv = {
  LLM_MODEL: process.env.LLM_MODEL,
  LLM_HOST: process.env.LLM_HOST,
  LM_API_TOKEN: process.env.LM_API_TOKEN,
  LLM_SKIP_CACHE_CLEAR: process.env.LLM_SKIP_CACHE_CLEAR,
};

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-vision-"));
  dirs.push(dir);
  return dir;
}

async function sampleImage() {
  const dir = await tmpDir();
  const file = path.join(dir, "shot.png");
  await sharp({ create: { width: 120, height: 240, channels: 3, background: "#333" } })
    .png()
    .toFile(file);
  return file;
}

function jsonResponse(payload: unknown, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    statusText: ok ? "OK" : "Server Error",
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response;
}

function chatMessage(content: string) {
  return { output: [{ type: "message", content }] };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("small helpers", () => {
  it("maps extensions to mime types", () => {
    expect(mimeForImagePath("a.JPG")).toBe("image/jpeg");
    expect(mimeForImagePath("a.jpeg")).toBe("image/jpeg");
    expect(mimeForImagePath("a.webp")).toBe("image/webp");
    expect(mimeForImagePath("a.gif")).toBe("image/gif");
    expect(mimeForImagePath("a.png")).toBe("image/png");
  });

  it("parses LLM JSON from prose and fences", () => {
    expect(parseJsonFromLlm('ok: {"name":"A"}')).toEqual({ name: "A" });
    expect(parseJsonFromLlm('```json\n{"power":5}\n```')).toEqual({ power: 5 });
    expect(() => parseJsonFromLlm("no json")).toThrow("did not contain a JSON object");
    expect(() => parseJsonFromLlm("partial {")).toThrow("did not contain a JSON object");
    expect(() => parseJsonFromLlm(undefined as never)).toThrow("did not contain a JSON object");
    expect(() => parseJsonFromLlm("{not valid JSON}")).toThrow();
  });

  it("parses and validates power values", () => {
    expect(parsePowerValue(12.6)).toBe(13);
    expect(parsePowerValue("1 234 567")).toBe(1234567);
    expect(() => parsePowerValue("abc")).toThrow("Invalid power");
    expect(() => parsePowerValue({ value: 12 })).toThrow("Invalid power");
    expect(() => parsePowerValue(0)).toThrow("Invalid power");
    expect(() => parsePowerValue(1_000_000_000)).toThrow("Invalid power");
    expect(() => parsePowerValue(Number.NaN)).toThrow("Invalid power");
    expect(() => parsePowerValue(Number.POSITIVE_INFINITY)).toThrow("Invalid power");
  });

  it("resolves host and prompt fallbacks", () => {
    delete process.env.LLM_HOST;
    expect(resolveHost(undefined)).toBe(DEFAULT_HOST);
    expect(resolveHost("http://host")).toBe("http://host");
    process.env.LLM_HOST = "http://env-host";
    expect(resolveHost(undefined)).toBe("http://env-host");

    expect(resolveUserPromptImage(" direct ", "fb")).toBe(" direct ");
    expect(resolveUserPromptImage({ image: " img " }, "fb")).toBe(" img ");
    expect(resolveUserPromptImage({ image: { prompt: " p " } }, "fb")).toBe(" p ");
    expect(resolveUserPromptImage({}, "fb")).toBe("fb");
    expect(resolveUserPromptImage(null, "fb")).toBe("fb");
    expect(resolveUserPromptImage([], "fb")).toBe("fb");
    expect(resolveUserPromptImage({ image: "" }, "fb")).toBe("fb");
    expect(resolveUserPromptImage({ image: { prompt: " " } }, "fb")).toBe("fb");
  });

  it("detects direct invocation and parses extract args", () => {
    expect(isInvokedDirectly(import.meta.url)).toBe(false);
    const previousArgvPath = process.argv[1];
    try {
      delete process.argv[1];
      expect(isInvokedDirectly(import.meta.url)).toBe(false);
      process.argv[1] = fileURLToPath(import.meta.url);
      expect(isInvokedDirectly(import.meta.url)).toBe(true);
    } finally {
      if (previousArgvPath === undefined) delete process.argv[1];
      else process.argv[1] = previousArgvPath;
    }
    expect(loadLlmConfig()).toBe(loadLlmConfig());

    expect(parseExtractCliArgs(["--", "x.png", "--no-clear-cache"])).toEqual({
      imagePath: "x.png",
      clearCache: false,
      useCrops: undefined,
      force: false,
    });
    expect(parseExtractCliArgs(["--clear-cache", "y.png"])).toEqual({
      imagePath: "y.png",
      clearCache: true,
      useCrops: undefined,
      force: false,
    });
    expect(parseExtractCliArgs(["z.png", "--crops", "--force"])).toEqual({
      imagePath: "z.png",
      clearCache: undefined,
      useCrops: true,
      force: true,
    });
    expect(parseExtractCliArgs(["z.png", "--full-image"]).useCrops).toBe(false);
    expect(parseExtractCliArgs(["first.png", "ignored.png"]).imagePath).toBe("first.png");
  });

  it("falls back to default config values when the LLM config cannot be loaded", async () => {
    const readFile = vi.spyOn(fsSync, "readFileSync").mockImplementation(() => {
      throw new Error("config unavailable");
    });
    syncBuiltinESMExports();
    vi.resetModules();

    try {
      const freshVisionClient = await import("../../scripts/llm/vision-client.mjs");
      expect(freshVisionClient.loadLlmConfig()).toEqual({});
      expect(freshVisionClient.DEFAULT_HOST).toBe("http://127.0.0.1:1234");
    } finally {
      readFile.mockRestore();
      syncBuiltinESMExports();
      vi.resetModules();
    }
  });
});

describe("resolveVisionModel", () => {
  const options = { modelFallback: "fallback", hints: ["qwen"] };

  it("prefers explicit and env models without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await resolveVisionModel("h", "  m1 ", options)).toBe("m1");
    process.env.LLM_MODEL = " env-model ";
    expect(await resolveVisionModel("h", undefined, options)).toBe("env-model");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefers a loaded vision model matching a hint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          models: [
            null,
            { key: "missing-load-state", capabilities: { vision: true } },
            { key: "cpu-model", capabilities: { vision: false }, loaded_instances: [{}] },
            { key: "qwen3-vl-8b", capabilities: { vision: true }, loaded_instances: [{}] },
            { key: "qwen3-vl-4b", capabilities: { vision: true }, loaded_instances: [] },
          ],
        }),
      ),
    );
    expect(await resolveVisionModel("h", undefined, options)).toBe("qwen3-vl-8b");
  });

  it("falls back to any vision model, then the configured fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          models: [{ key: "other-vision", capabilities: { vision: true }, loaded_instances: [] }],
        }),
      ),
    );
    expect(await resolveVisionModel("h", undefined, options)).toBe("other-vision");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, { ok: false, status: 503 })));
    expect(await resolveVisionModel("h", undefined, options)).toBe("fallback");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await resolveVisionModel("h", undefined, options)).toBe("fallback");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => {
          throw new Error("invalid model response");
        },
      }) as unknown as Response),
    );
    expect(await resolveVisionModel("h", undefined, options)).toBe("fallback");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw "offline";
      }),
    );
    expect(await resolveVisionModel("h", undefined, options)).toBe("fallback");
  });

  it("throws when no vision model is available", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ models: [{ key: "cpu", capabilities: { vision: false } }] }),
      ),
    );
    await expect(resolveVisionModel("h", undefined, options)).rejects.toThrow("No vision model");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          models: [
            { key: null, capabilities: { vision: true }, loaded_instances: [] },
            { key: "", capabilities: { vision: true }, loaded_instances: [] },
          ],
        }),
      ),
    );
    await expect(resolveVisionModel("h", undefined, options)).rejects.toThrow("No vision model");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({})));
    await expect(resolveVisionModel("h", undefined, options)).rejects.toThrow("No vision model");
  });
});

describe("createVisionTarget", () => {
  const descriptor = {
    targetKey: "enemy" as const,
    defaultModelFallback: "fallback",
    visionModelHints: ["qwen"],
    systemPromptFallback: "sys",
    fullPromptFallback: "full",
    nameFallback: { prompt: "name", roi: { x: 10, y: 10, width: 40, height: 20 } },
    powerFallback: { prompt: "power", roi: { x: 10, y: 50, width: 40, height: 20 } },
    normalizeFull: (data: Record<string, unknown>) => ({
      name: String(data.name ?? ""),
      power: Number(data.power ?? 0),
      ...(data.nameLatin ? { nameLatin: String(data.nameLatin) } : {}),
    }),
    normalizeName: (data: Record<string, unknown>) => ({
      name: String(data.name),
      language: data.language as string | undefined,
      nameLatin: data.nameLatin as string | undefined,
    }),
    normalizePower: (data: Record<string, unknown>) => ({ power: parsePowerValue(data.power) }),
  };

  it("extracts from a full screenshot", async () => {
    const file = await sampleImage();
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(chatMessage('{"name":"Alpha","power":123}')),
    );
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromScreenshot(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Alpha", power: 123 });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body).toMatchObject({ model: "vision", temperature: 0 });
    expect(body.input[1].data_url).toMatch(/^data:image\/png;base64,/);
  });

  it("surfaces malformed full-image JSON without crop retries", async () => {
    const file = await sampleImage();
    const fetchMock = vi.fn(async () => jsonResponse(chatMessage("not json")));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    await expect(
      target.extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).rejects.toThrow("did not contain a JSON object");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["non-string", 0],
    ["blank", "  "],
  ])("retries a %s name in full-image JSON", async (_label, name) => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatMessage(JSON.stringify({ name, power: 123 }))))
      .mockResolvedValueOnce(
        jsonResponse(chatMessage('{"name":"Recovered","nameLatin":"Recovered"}')),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createVisionTarget(descriptor).extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toMatchObject({ name: "Recovered", power: 123 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("accepts LM Studio's plain-string output payload", async () => {
    const file = await sampleImage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ output: '{"name":"Alpha","power":456}' })),
    );
    const target = createVisionTarget(descriptor);

    await expect(
      target.extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toEqual({ name: "Alpha", power: 456 });
  });

  it("adds the optional LM Studio bearer token to requests", async () => {
    const file = await sampleImage();
    process.env.LM_API_TOKEN = "test-token";
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(chatMessage('{"name":"Alpha","power":123}')),
    );
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    await target.extractFromScreenshot(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: "Bearer test-token",
    });
  });

  it("clears prediction caches before a request when requested", async () => {
    const file = await sampleImage();
    const access = vi.spyOn(fs, "access").mockResolvedValue(undefined);
    const rm = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(chatMessage('{"name":"Alpha","power":123}'))),
    );

    try {
      const target = createVisionTarget(descriptor);
      await expect(
        target.extractFromScreenshot(file, {
          host: "http://host",
          model: "vision",
          clearCacheBeforeEachCall: true,
        }),
      ).resolves.toEqual({ name: "Alpha", power: 123 });
      expect(rm).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ recursive: true, force: true }),
      );
    } finally {
      rm.mockRestore();
      access.mockRestore();
    }
  });

  it("uses the configured cache policy when the caller omits an override", async () => {
    const file = await sampleImage();
    process.env.LLM_SKIP_CACHE_CLEAR = "true";
    const rm = vi.spyOn(fs, "rm").mockResolvedValue(undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(chatMessage('{"name":"Alpha","power":123}'))),
    );

    await expect(
      createVisionTarget(descriptor).extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
      }),
    ).resolves.toEqual({ name: "Alpha", power: 123 });
    expect(rm).not.toHaveBeenCalled();
  });

  it("extracts from name and power crops", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ output: '{"name":"Бабка","language":"ru"}' }))
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"power":"1 234"}')));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromNamePowerCrops(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Бабка", power: 1234 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(target.resolveModel("h", "chosen")).resolves.toBe("chosen");
    expect(target.resolveUserPromptImage()).toBeTypeOf("string");
    expect(target.resolveCropConfig("name")).toMatchObject({ prompt: expect.any(String) });
  });

  it("honours a caller-supplied name crop ROI override", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ output: '{"name":"Alpha"}' }))
      .mockResolvedValueOnce(jsonResponse({ output: '{"power":1}' }));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    await target.extractFromNamePowerCrops(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
      nameRoi: { x: 10, y: 10, width: 180, height: 40 },
    });

    const cropSize = async (call: unknown[]) => {
      const body = JSON.parse((call[1] as RequestInit).body as string);
      const bytes = Buffer.from(String(body.input[1].data_url).split(",")[1], "base64");
      const meta = await sharp(bytes).metadata();
      return { width: meta.width, height: meta.height };
    };

    expect(await cropSize(fetchMock.mock.calls[0])).toEqual({ width: 24, height: 6 });
    const powerRoi = target.resolveCropConfig("power").roi;
    expect(await cropSize(fetchMock.mock.calls[1])).toEqual({
      width: Math.max(1, Math.round(powerRoi.width * (120 / 900))),
      height: Math.max(1, Math.round(powerRoi.height * (240 / 1600))),
    });
  });

  it("retries a full-image extraction with a doubled, centered name crop when name is unknown", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"name":"UNKNOWN","power":123}')))
      .mockResolvedValueOnce(
        jsonResponse(chatMessage('{"name":"Recovered","nameLatin":"Recovered"}')),
      );
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromScreenshot(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Recovered", power: 123, nameLatin: "Recovered" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    expect(retryBody.input[0].content).toBe(target.resolveCropConfig("name").prompt);

    const retryBytes = Buffer.from(
      String(retryBody.input[1].data_url).split(",")[1],
      "base64",
    );
    const actualMeta = await sharp(retryBytes).metadata();
    const nameRoi = target.resolveCropConfig("name").roi;
    const expectedBytes = await cropRoiToPngBuffer(file, doubleRoiAroundCenter(nameRoi));
    const expectedMeta = await sharp(expectedBytes).metadata();
    expect(actualMeta).toMatchObject({
      width: expectedMeta.width,
      height: expectedMeta.height,
    });
  });

  it("retries an unknown cropped name once using a doubled crop with the same center", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"name":"UNKNOWN"}')))
      .mockResolvedValueOnce(
        jsonResponse(chatMessage('{"name":"Recovered","nameLatin":"Recovered"}')),
      )
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"power":5678}')));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromNamePowerCrops(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Recovered", power: 5678, nameLatin: "Recovered" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const retryBody = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    const actualBytes = Buffer.from(
      String(retryBody.input[1].data_url).split(",")[1],
      "base64",
    );
    const actualMeta = await sharp(actualBytes).metadata();
    const nameRoi = target.resolveCropConfig("name").roi;
    const expectedBytes = await cropRoiToPngBuffer(file, doubleRoiAroundCenter(nameRoi));
    const expectedMeta = await sharp(expectedBytes).metadata();
    expect(actualMeta).toMatchObject({
      width: expectedMeta.width,
      height: expectedMeta.height,
    });
  });

  it("retries a cropped name when the response cannot be parsed as JSON", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ output: "not JSON" }))
      .mockResolvedValueOnce(jsonResponse({ output: '{"name":"Recovered"}' }))
      .mockResolvedValueOnce(jsonResponse({ output: '{"power":321}' }));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    await expect(
      target.extractFromNamePowerCrops(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toEqual({ name: "Recovered", power: 321 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("retries a full-image extraction with a doubled, centered power crop when power is invalid", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"name":"Alpha","power":0}')))
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"power":1234}')));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromScreenshot(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Alpha", power: 1234 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryBody = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    expect(retryBody.input[0].content).toBe(target.resolveCropConfig("power").prompt);

    const retryBytes = Buffer.from(
      String(retryBody.input[1].data_url).split(",")[1],
      "base64",
    );
    const actualMeta = await sharp(retryBytes).metadata();
    const powerRoi = target.resolveCropConfig("power").roi;
    const expectedBytes = await cropRoiToPngBuffer(file, doubleRoiAroundCenter(powerRoi));
    const expectedMeta = await sharp(expectedBytes).metadata();
    expect(actualMeta).toMatchObject({
      width: expectedMeta.width,
      height: expectedMeta.height,
    });
  });

  it("retries an invalid power crop once using a doubled crop with the same center", async () => {
    const file = await sampleImage();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"name":"Alpha"}')))
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"power":0}')))
      .mockResolvedValueOnce(jsonResponse(chatMessage('{"power":5678}')));
    vi.stubGlobal("fetch", fetchMock);
    const target = createVisionTarget(descriptor);

    const result = await target.extractFromNamePowerCrops(file, {
      host: "http://host",
      model: "vision",
      clearCacheBeforeEachCall: false,
    });

    expect(result).toEqual({ name: "Alpha", power: 5678 });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const getCropMeta = async (call: (typeof fetchMock.mock.calls)[number]) => {
      const body = JSON.parse((call[1] as RequestInit).body as string);
      const bytes = Buffer.from(String(body.input[1].data_url).split(",")[1], "base64");
      return sharp(bytes).metadata();
    };
    const initialMeta = await getCropMeta(fetchMock.mock.calls[1]);
    const retryMeta = await getCropMeta(fetchMock.mock.calls[2]);
    const powerRoi = target.resolveCropConfig("power").roi;
    const expectedRetry = await sharp(
      await cropRoiToPngBuffer(file, doubleRoiAroundCenter(powerRoi)),
    ).metadata();
    expect(retryMeta.width).toBe(expectedRetry.width);
    expect(retryMeta.height).toBe(expectedRetry.height);
    expect(retryMeta.width).toBeGreaterThan(initialMeta.width);
    expect(retryMeta.height).toBeGreaterThan(initialMeta.height);
  });

  it("uses only text message parts from LM Studio output arrays", async () => {
    const file = await sampleImage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          output: [
            { type: "reasoning", content: '{"name":"Wrong","power":1}' },
            { type: "message", content: 123 },
            { type: "message", content: '{"name":"Alpha","power":5}' },
          ],
        }),
      ),
    );
    const target = createVisionTarget(descriptor);

    await expect(
      target.extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).resolves.toEqual({ name: "Alpha", power: 5 });
  });

  it("surfaces HTTP and transport errors", async () => {
    const file = await sampleImage();
    const target = createVisionTarget(descriptor);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "boom" }, { ok: false, status: 500 })),
    );
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("LM Studio HTTP 500");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 418,
        statusText: "Teapot",
        text: async () => {
          throw new Error("body unavailable");
        },
      }) as unknown as Response),
    );
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("LM Studio HTTP 418 for model \"vision\": Teapot");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }),
    );
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("timed out");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ output: "" })));
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("empty message");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ output: 123 })));
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("empty message");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(
      target.extractFromScreenshot(file, { model: "vision", clearCacheBeforeEachCall: false }),
    ).rejects.toThrow("Cannot reach LM Studio");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw "socket closed";
      }),
    );
    await expect(
      target.extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        clearCacheBeforeEachCall: false,
      }),
    ).rejects.toThrow("Cannot reach LM Studio at http://host/api/v1/chat. socket closed");
  });

  it("aborts on the timeout callback and clears the timer", async () => {
    const file = await sampleImage();
    const abort = new Error("signal aborted");
    abort.name = "AbortError";
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect((init.signal as AbortSignal).aborted).toBe(true);
      throw abort;
    });
    const setTimer = vi.fn((callback: () => void) => {
      callback();
      return 1;
    });
    const clearTimer = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("setTimeout", setTimer);
    vi.stubGlobal("clearTimeout", clearTimer);

    await expect(
      createVisionTarget(descriptor).extractFromScreenshot(file, {
        host: "http://host",
        model: "vision",
        timeoutMs: 500,
        clearCacheBeforeEachCall: false,
      }),
    ).rejects.toThrow("timed out after 0.5s");

    expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 500);
    expect(clearTimer).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("ROI cropping", () => {
  it("doubles ROI dimensions around the same center", () => {
    const roi = { x: 100, y: 80, width: 40, height: 20 };
    const expanded = doubleRoiAroundCenter(roi);

    expect(expanded).toEqual({ x: 80, y: 70, width: 80, height: 40 });
    expect(expanded.x + expanded.width / 2).toBe(roi.x + roi.width / 2);
    expect(expanded.y + expanded.height / 2).toBe(roi.y + roi.height / 2);
  });

  it("crops a scaled ROI to PNG and rejects invalid ROIs", async () => {
    const file = await sampleImage();
    const buffer = await cropRoiToPngBuffer(file, { x: 10, y: 10, width: 80, height: 40 });
    const meta = await sharp(buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBeGreaterThan(0);
    await expect(
      cropRoiToPngBuffer(file, { x: 0, y: 0, width: 0, height: 0 }),
    ).rejects.toThrow("Invalid ROI");
  });

  it("rejects images whose metadata has no dimensions", async () => {
    const file = await sampleImage();
    const metadata = vi
      .spyOn(Object.getPrototypeOf(sharp(file)), "metadata")
      .mockResolvedValueOnce({} as never);

    await expect(
      cropRoiToPngBuffer(file, { x: 10, y: 10, width: 20, height: 20 }),
    ).rejects.toThrow("Could not read image dimensions");
    metadata.mockRestore();
  });

  it("clamps a scaled ROI that extends past the image edges", async () => {
    const file = await sampleImage();
    const buffer = await cropRoiToPngBuffer(file, {
      x: 890,
      y: 1590,
      width: 100,
      height: 100,
    });
    const meta = await sharp(buffer).metadata();
    expect(meta.width).toBeGreaterThan(0);
    expect(meta.width).toBeLessThan(20);
    expect(meta.height).toBeGreaterThan(0);
    expect(meta.height).toBeLessThan(20);
  });

  it("clamps negative ROI origins to the top-left image edge", async () => {
    const file = await sampleImage();
    const buffer = await cropRoiToPngBuffer(file, {
      x: -100,
      y: -100,
      width: 100,
      height: 100,
    });

    await expect(sharp(buffer).metadata()).resolves.toMatchObject({
      width: 13,
      height: 15,
    });
  });
});

describe("canonical WebP output", () => {
  it("passes available source density to Sharp when writing WebP metadata", async () => {
    const source = await sampleImage();
    const denseSource = path.join(path.dirname(source), "dense.png");
    const output = path.join(path.dirname(source), "dense.webp");
    await sharp(source).withMetadata({ density: 144 }).png().toFile(denseSource);
    const withMetadata = vi.spyOn(Object.getPrototypeOf(sharp(denseSource)), "withMetadata");

    try {
      await writeWebpFromRasterFile(denseSource, output);

      expect(await sharp(denseSource).metadata()).toMatchObject({ density: 144 });
      expect(withMetadata).toHaveBeenCalledWith({ density: 144 });
      expect(await sharp(output).metadata()).toMatchObject({ format: "webp" });
    } finally {
      withMetadata.mockRestore();
    }
  });

  it.each(["EBUSY", "EPERM"])("retries a transient %s write failure", async (code) => {
    const source = await sampleImage();
    const output = path.join(path.dirname(source), `${code}.webp`);
    const toFile = vi.spyOn(Object.getPrototypeOf(sharp(source)), "toFile");
    toFile.mockRejectedValueOnce(Object.assign(new Error("file is busy"), { code }));

    try {
      await writeWebpFromRasterFile(source, output);
      expect(toFile).toHaveBeenCalledTimes(2);
      expect(await sharp(output).metadata()).toMatchObject({ format: "webp" });
    } finally {
      toFile.mockRestore();
    }
  });

  it.each([new Error("disk full"), Object.assign(new Error("invalid target"), { code: "EINVAL" })])(
    "does not retry a non-transient write failure",
    async (error) => {
      const source = await sampleImage();
      const output = path.join(path.dirname(source), "failed.webp");
      const toFile = vi
        .spyOn(Object.getPrototypeOf(sharp(source)), "toFile")
        .mockRejectedValueOnce(error);

      try {
        await expect(writeWebpFromRasterFile(source, output)).rejects.toThrow(error.message);
        expect(toFile).toHaveBeenCalledOnce();
      } finally {
        toFile.mockRestore();
      }
    },
  );

  it("stops after the configured retry limit for a persistent lock", async () => {
    const source = await sampleImage();
    const output = path.join(path.dirname(source), "locked.webp");
    const toFile = vi
      .spyOn(Object.getPrototypeOf(sharp(source)), "toFile")
      .mockImplementation(() =>
        Promise.reject(Object.assign(new Error("file remains busy"), { code: "EBUSY" })),
      );
    vi.stubGlobal("setTimeout", (callback: () => void) => {
      callback();
      return 0;
    });

    try {
      await expect(writeWebpFromRasterFile(source, output)).rejects.toThrow("file remains busy");
      expect(toFile).toHaveBeenCalledTimes(10);
    } finally {
      toFile.mockRestore();
    }
  });
});

describe("runVisionExtract", () => {
  function fakeTarget(defaultUseCrops = false) {
    const calls: unknown[] = [];
    return {
      calls,
      defaultUseCrops,
      async resolveModel(_host: string, model?: string) {
        return model ?? "resolved-model";
      },
      async extractFromScreenshot(file: string, options: unknown) {
        calls.push({ mode: "full", file, options });
        return { name: "Alpha", nameLatin: "Alpha", power: 123 };
      },
      async extractFromNamePowerCrops(file: string, options: unknown) {
        calls.push({ mode: "crops", file, options });
        return { name: "Alpha", nameLatin: "Alpha", power: 123 };
      },
    };
  }

  it("extracts, writes data.json and appends the folder log", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    const target = fakeTarget();
    const logs: string[] = [];
    const warns: string[] = [];

    const outcome = await runVisionExtract({
      argv: [file],
      target: target as never,
      logPerFolder: true,
      host: "http://h",
      model: "m",
      env: {},
      config: {},
      reconcile: async () => {},
      log: (line: unknown) => logs.push(String(line)),
      warn: (...args: unknown[]) => warns.push(args.join(" ")),
    });

    expect(outcome.result).toMatchObject({ power: 123 });
    expect(outcome.dataPath).toBe(path.join(dir, "data.json"));
    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["shot.png"]).toMatchObject({
      name: "Alpha",
      canonical: "000_000_123-Alpha.webp",
    });
    expect(await fs.readFile(path.join(dir, "log.txt"), "utf8")).toContain(
      "shot.png processed",
    );
    expect(logs.join("\n")).toContain("Model: m");
    expect(warns).toEqual([]);
  });

  it("uses the target's configured crop default and allows --full-image override", async () => {
    const cropFile = await sampleImage();
    const cropTarget = fakeTarget(true);
    await runVisionExtract({
      argv: [cropFile],
      target: cropTarget as never,
      env: {},
      config: {},
      reconcile: async () => {},
      log: () => {},
      warn: () => {},
    });
    expect(cropTarget.calls).toMatchObject([{ mode: "crops", file: cropFile }]);

    const fullFile = await sampleImage();
    const fullTarget = fakeTarget(true);
    await runVisionExtract({
      argv: [fullFile, "--full-image"],
      target: fullTarget as never,
      env: {},
      config: {},
      reconcile: async () => {},
      log: () => {},
      warn: () => {},
    });
    expect(fullTarget.calls).toMatchObject([{ mode: "full", file: fullFile }]);
  });

  it("defaults to full-image extraction when a target has no crop preference", async () => {
    const file = await sampleImage();
    const target = { ...fakeTarget() };
    Reflect.deleteProperty(target, "defaultUseCrops");

    await runVisionExtract({
      argv: [file],
      target: target as never,
      env: {},
      config: {},
      reconcile: async () => {},
      log: () => {},
      warn: () => {},
    });

    expect(target.calls).toMatchObject([{ mode: "full", file }]);
  });

  it("skips already-recorded images and reports usage", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({ "shot.png": { name: "X", power: 1 } }),
    );
    const target = fakeTarget();

    const skipped = await runVisionExtract({
      argv: [file],
      target: target as never,
      env: {},
      config: {},
      reconcile: async () => {},
      log: () => {},
    });

    expect(skipped).toMatchObject({ skipped: true });
    expect(target.calls).toHaveLength(0);
    expect(
      await runVisionExtract({ argv: [], target: target as never, env: {}, config: {} }),
    ).toEqual({ usage: true });
  });

  it("continues extraction when reconciliation and cached JSON parsing fail", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    await fs.writeFile(path.join(dir, "data.json"), "not JSON");
    const target = fakeTarget();

    const outcome = await runVisionExtract({
      argv: [file],
      target: target as never,
      env: {},
      config: {},
      reconcile: async () => {
        throw new Error("reconciliation unavailable");
      },
      upsert: async () => path.join(dir, "data.json"),
      log: () => {},
      warn: () => {},
    });

    expect(outcome.result).toMatchObject({ name: "Alpha", power: 123 });
    expect(target.calls).toHaveLength(1);
  });

  it("uses crop extraction and reprocesses a saved entry when --force is set", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({ "shot.png": { name: "Wrong", power: 179 } }),
    );
    const target = fakeTarget();

    const outcome = await runVisionExtract({
      argv: [file, "--crops", "--force"],
      target: target as never,
      env: {},
      config: {},
      reconcile: async () => {},
      log: () => {},
    });

    expect(outcome.result).toMatchObject({ name: "Alpha", power: 123 });
    expect(target.calls).toMatchObject([{ mode: "crops", file }]);
    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["shot.png"].power).toBe(123);
  });

  it("still returns the result when writing data.json fails", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    const outcome = await runVisionExtract({
      argv: [file],
      target: fakeTarget() as never,
      env: {},
      config: {},
      reconcile: async () => {},
      upsert: async () => {
        throw new Error("disk full");
      },
      log: () => {},
    });

    expect(outcome.result).toBeTruthy();
    expect(warning).toHaveBeenCalledWith("[Data] failed to write data.json:", "disk full");

    const stringFailureFile = path.join(dir, "string-failure.png");
    await fs.writeFile(stringFailureFile, "x");
    await runVisionExtract({
      argv: [stringFailureFile],
      target: fakeTarget() as never,
      env: {},
      config: {},
      reconcile: async () => {},
      upsert: async () => {
        throw "disk full";
      },
      writeWebp: async () => {},
      log: () => {},
    });
    expect(warning).toHaveBeenCalledWith("[Data] failed to write data.json:", "disk full");
  });

  it("creates a canonical WebP once and leaves an existing one untouched", async () => {
    const file = await sampleImage();
    const dir = path.dirname(file);
    const canonicalPath = path.join(dir, "000_000_123-Alpha.webp");
    const run = (imagePath: string) =>
      runVisionExtract({
        argv: [imagePath],
        target: fakeTarget() as never,
        env: {},
        config: {},
        reconcile: async () => {},
        log: () => {},
        warn: () => {},
      });

    await run(file);
    expect(await sharp(canonicalPath).metadata()).toMatchObject({ format: "webp" });
    const originalWebp = await fs.readFile(canonicalPath);

    const secondFile = path.join(dir, "second.png");
    await fs.copyFile(file, secondFile);
    await run(secondFile);
    expect(await fs.readFile(canonicalPath)).toEqual(originalWebp);
  });

  it("uses the source name and keeps extraction results when canonical conversion fails", async () => {
    const dir = await tmpDir();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const failure of [new Error("webp failed"), "webp failed"]) {
      const file = path.join(dir, `shot-${String(failure instanceof Error)}.png`);
      await fs.writeFile(file, "source");
      const writeWebp = vi.fn(async () => {
        throw failure;
      });
      const target = {
        defaultUseCrops: false,
        resolveModel: async () => "vision",
        extractFromScreenshot: async () => ({ name: "Alpha", power: 123 }),
        extractFromNamePowerCrops: async () => ({ name: "Alpha", power: 123 }),
      };

      const outcome = await runVisionExtract({
        argv: [file],
        target: target as never,
        env: {},
        config: {},
        reconcile: async () => {},
        upsert: async () => path.join(dir, "data.json"),
        writeWebp,
        log: () => {},
      });

      expect(outcome.result).toEqual({ name: "Alpha", power: 123 });
      expect(writeWebp).toHaveBeenCalledWith(file, path.join(dir, "000_000_123-Alpha.webp"));
    }

    expect(warning).toHaveBeenCalledWith(
      "[Convert] failed to write canonical webp: webp failed",
    );
    expect(warning).toHaveBeenCalledTimes(2);
  });

  it("ignores per-folder log write failures after extraction", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    const append = vi.spyOn(fs, "appendFile").mockRejectedValue(new Error("log disk full"));

    try {
      const outcome = await runVisionExtract({
        argv: [file],
        target: fakeTarget() as never,
        logPerFolder: true,
        env: {},
        config: {},
        reconcile: async () => {},
        upsert: async () => path.join(dir, "data.json"),
        log: () => {},
        warn: () => {},
      });
      expect(outcome.result).toMatchObject({ name: "Alpha", power: 123 });
    } finally {
      append.mockRestore();
    }
  });

  it("prints CLI usage and exits when no image path is supplied", async () => {
    const originalArgv = process.argv;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [process.execPath, "llm-enemy-extract.mjs"];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process exited");
    });

    try {
      await expect(
        runVisionExtractCli({
          scriptName: "llm-enemy-extract.mjs",
          target: fakeTarget() as never,
        }),
      ).rejects.toThrow("process exited");
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith(
        "Usage: node scripts/llm/llm-enemy-extract.mjs <image.png> [--crops|--full-image] [--force] [--clear-cache|--no-clear-cache]",
      );
    } finally {
      process.argv = originalArgv;
      exit.mockRestore();
      error.mockRestore();
    }
  });

  it("returns a result when the shared CLI runs an image", async () => {
    const file = await sampleImage();
    const target = fakeTarget();
    const originalArgv = process.argv;
    process.argv = [process.execPath, "llm-enemy-extract.mjs", file, "--no-clear-cache"];
    try {
      const outcome = await runVisionExtractCli({
        scriptName: "llm-enemy-extract.mjs",
        target: target as never,
        logPerFolder: true,
      });
      expect(outcome.result).toMatchObject({ name: "Alpha", power: 123 });
      expect(outcome.dataPath).toBe(path.join(path.dirname(file), "data.json"));
      expect(target.calls).toHaveLength(1);
    } finally {
      process.argv = originalArgv;
    }
  });
});

describe("data.json persistence", () => {
  it("upserts entries per source image", async () => {
    const dir = await tmpDir();
    const first = path.join(dir, "a.png");
    const second = path.join(dir, "b.png");
    await upsertDataJsonForImage(
      first,
      { name: "A", nameLatin: "A", power: 5, language: null },
      12.4,
      "000_000_005-A.webp",
    );
    await upsertDataJsonForImage(
      second,
      { name: "B", nameLatin: "B", power: 6 },
      undefined,
      null,
    );
    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(Object.keys(entries).sort()).toEqual(["a.png", "b.png"]);
    expect(entries["a.png"]).toMatchObject({
      name: "A",
      power: 5,
      processingMs: 12,
      canonical: "000_000_005-A.webp",
    });
    expect(entries["b.png"].processingMs).toBeNull();
  });

  it("replaces malformed data.json when upserting a new entry", async () => {
    const dir = await tmpDir();
    const imagePath = path.join(dir, "new.png");
    await fs.writeFile(imagePath, "");
    await fs.writeFile(path.join(dir, "data.json"), "not JSON");

    await upsertDataJsonForImage(imagePath, { name: "New", power: 9 }, undefined, null);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries).toMatchObject({
      "new.png": { name: "New", power: 9, processingMs: null, canonical: null },
    });
  });

  it("re-keys stale entries whose canonical files exist", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "000_000_005-Name.webp"), "");
    await fs.writeFile(path.join(dir, "000_000_007-Other-2.webp"), "");
    await fs.writeFile(path.join(dir, "kept.png"), "");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "old.png": { name: "Name", nameLatin: "Name", power: 5 },
        "stale.jpg": { name: "Other", nameLatin: "Other", power: 7 },
        "kept.png": { name: "Kept", nameLatin: "Kept", power: 8 },
      }),
    );

    await reconcileDataJsonWithCanonicalFiles(dir);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(Object.keys(entries).sort()).toEqual([
      "000_000_005-Name.webp",
      "000_000_007-Other-2.webp",
      "kept.png",
    ]);
    expect(entries["000_000_005-Name.webp"]).toMatchObject({ name: "Name", power: 5 });
  });

  it("keeps an existing canonical record when a stale key resolves to it", async () => {
    const dir = await tmpDir();
    const canonicalName = "000_000_005-Name.webp";
    await fs.writeFile(path.join(dir, canonicalName), "");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "old.png": { name: "Name", nameLatin: "Name", power: 5 },
        [canonicalName]: { name: "Preferred", nameLatin: "Preferred", power: 7 },
      }),
    );

    await reconcileDataJsonWithCanonicalFiles(dir);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries).not.toHaveProperty("old.png");
    expect(entries[canonicalName]).toMatchObject({ name: "Preferred", power: 7 });
  });

  it("archives an accessible stale source when it disappears from the folder listing", async () => {
    const dir = await tmpDir();
    const oldSource = path.join(dir, "Screenshot_old.png");
    await fs.writeFile(oldSource, "original");
    await fs.writeFile(path.join(dir, "000_000_005-Name.webp"), "canonical");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "Screenshot_old.png": { name: "Name", nameLatin: "Name", power: 5 },
      }),
    );
    const readdir = vi
      .spyOn(fs, "readdir")
      .mockResolvedValue(["000_000_005-Name.webp"] as never);

    try {
      await reconcileDataJsonWithCanonicalFiles(dir);
    } finally {
      readdir.mockRestore();
    }

    await expect(fs.access(oldSource)).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, "_orphaned", "Screenshot_old.png"), "utf8")).toBe(
      "original",
    );
    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["000_000_005-Name.webp"]).toMatchObject({ name: "Name", power: 5 });
  });

  it("warns when access to a stale source is denied", async () => {
    const dir = await tmpDir();
    const oldSource = path.join(dir, "Screenshot_old.png");
    const canonicalName = "000_000_005-Name.webp";
    await fs.writeFile(oldSource, "original");
    await fs.writeFile(path.join(dir, canonicalName), "canonical");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "Screenshot_old.png": { name: "Name", nameLatin: "Name", power: 5 },
      }),
    );
    const originalAccess = fs.access.bind(fs);
    const access = vi.spyOn(fs, "access").mockImplementation(async (filePath, mode) => {
      if (String(filePath) === oldSource) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      await originalAccess(filePath, mode);
    });
    const readdir = vi.spyOn(fs, "readdir").mockResolvedValue([canonicalName] as never);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await reconcileDataJsonWithCanonicalFiles(dir);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("could not move stale original"),
      );
    } finally {
      access.mockRestore();
      readdir.mockRestore();
      warning.mockRestore();
    }

    await expect(fs.access(oldSource)).resolves.toBeUndefined();
    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries).toHaveProperty(canonicalName);
    expect(entries).not.toHaveProperty("Screenshot_old.png");
  });

  it("reports non-Error failures when checking stale sources", async () => {
    const dir = await tmpDir();
    const oldSource = path.join(dir, "Screenshot_old.png");
    const canonicalName = "000_000_005-Name.webp";
    await fs.writeFile(oldSource, "original");
    await fs.writeFile(path.join(dir, canonicalName), "canonical");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "Screenshot_old.png": { name: "Name", nameLatin: "Name", power: 5 },
      }),
    );
    const originalAccess = fs.access.bind(fs);
    const access = vi.spyOn(fs, "access").mockImplementation(async (filePath, mode) => {
      if (String(filePath) === oldSource) throw "permission denied";
      await originalAccess(filePath, mode);
    });
    const readdir = vi.spyOn(fs, "readdir").mockResolvedValue([canonicalName] as never);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await reconcileDataJsonWithCanonicalFiles(dir);
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining("could not move stale original Screenshot_old.png: permission denied"),
      );
    } finally {
      access.mockRestore();
      readdir.mockRestore();
      warning.mockRestore();
    }
  });

  it("ignores missing or malformed data.json", async () => {
    const dir = await tmpDir();
    await reconcileDataJsonWithCanonicalFiles(dir);
    await fs.writeFile(path.join(dir, "data.json"), "not json");
    await reconcileDataJsonWithCanonicalFiles(dir);
  });

  it("uses UNKNOWN and zero defaults and re-keys a missing stale source", async () => {
    const dir = await tmpDir();
    const canonicalName = "000_000_000-UNKNOWN.png";
    await fs.writeFile(path.join(dir, canonicalName), "canonical");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({
        "missing-source.png": { name: "", nameLatin: "", power: 0 },
      }),
    );

    await reconcileDataJsonWithCanonicalFiles(dir);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries).not.toHaveProperty("missing-source.png");
    expect(entries[canonicalName]).toMatchObject({ name: "", power: 0 });
  });

  it("leaves data unchanged when the folder listing fails or no canonical image exists", async () => {
    const dir = await tmpDir();
    const original = { name: "Alpha", nameLatin: "Alpha", power: 123 };
    await fs.writeFile(path.join(dir, "data.json"), JSON.stringify({ "old.png": original }));
    const readdir = vi.spyOn(fs, "readdir").mockRejectedValue(new Error("folder unavailable"));

    try {
      await reconcileDataJsonWithCanonicalFiles(dir);
    } finally {
      readdir.mockRestore();
    }

    await expect(fs.readFile(path.join(dir, "data.json"), "utf8")).resolves.toBe(
      JSON.stringify({ "old.png": original }),
    );
  });
});
