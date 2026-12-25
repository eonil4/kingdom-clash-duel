import { describe, expect, it, vi } from "vitest";
import path from "path";
const { createWorkerMock } = vi.hoisted(() => ({ createWorkerMock: vi.fn() }));
vi.mock("tesseract.js", () => ({ createWorker: createWorkerMock }));
import { createOcrStrategy, defaultWorkerOptions } from "../../scripts/pipeline/ocr-strategy.mjs";
import { WORKSPACE_ROOT } from "../../scripts/enemy-records.mjs";

function fakeWorker() {
  return {
    setParameters: vi.fn(async () => {}),
    terminate: vi.fn(async () => {}),
  };
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  const worker = fakeWorker();
  const workerRus = fakeWorker();
  const workerPower = fakeWorker();
  const workers: Record<string, ReturnType<typeof fakeWorker>> = {
    "eng+rus": worker,
    rus: workerRus,
    eng: workerPower,
  };
  const deps = {
    createWorker: vi.fn(async (lang: string) => workers[lang]),
    ocrName: vi.fn(async () => "Горький"),
    refineName: vi.fn(async (_folder: string, _file: string, name: string) => name),
    ocrPower: vi.fn(async () => 576),
    parsePowerFromFilename: vi.fn(() => 8104472),
    parseHint: vi.fn(() => undefined),
    ...overrides,
  };
  return { worker, workerRus, workerPower, deps };
}

const folderAbs = path.join(WORKSPACE_ROOT, "data", "clan_clash", "2026-11-06");
const filePath = path.join(folderAbs, "Screenshot_x.png");
const basename = "Screenshot_x.png";

describe("createOcrStrategy", () => {
  it("uses the default worker factory with and without offline options", async () => {
    const workers = [fakeWorker(), fakeWorker(), fakeWorker()];
    createWorkerMock.mockReset().mockImplementation(async () => workers.shift());
    const workerOptions = { langPath: "offline-models", gzip: false, cachePath: "cache" };
    const offline = createOcrStrategy({
      deps: { workerOptions } as never,
    });

    await offline.prepare();
    expect(createWorkerMock).toHaveBeenNthCalledWith(1, "eng+rus", undefined, workerOptions);
    expect(createWorkerMock).toHaveBeenNthCalledWith(2, "rus", undefined, workerOptions);
    expect(createWorkerMock).toHaveBeenNthCalledWith(3, "eng", undefined, workerOptions);
    await offline.dispose();

    const onlineWorkers = [fakeWorker(), fakeWorker(), fakeWorker()];
    createWorkerMock.mockReset().mockImplementation(async () => onlineWorkers.shift());
    const online = createOcrStrategy({
      deps: { workerOptions: false } as never,
    });

    await online.prepare();
    expect(createWorkerMock).toHaveBeenNthCalledWith(1, "eng+rus");
    expect(createWorkerMock).toHaveBeenNthCalledWith(2, "rus");
    expect(createWorkerMock).toHaveBeenNthCalledWith(3, "eng");
    await online.dispose();
  });

  it("uses the bundled traineddata so OCR works offline", () => {
    const options = defaultWorkerOptions();
    expect(options).toMatchObject({ gzip: false });
    expect(options?.langPath).toBe(WORKSPACE_ROOT);
    expect(options?.cachePath).toContain("kc-tesseract");
    expect(defaultWorkerOptions(path.join(WORKSPACE_ROOT, "does-not-exist"))).toBeUndefined();
  });

  it("passes the debug directory to both arena name passes when enabled", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({ debugCrops: true, deps });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(deps.ocrName.mock.calls[0][3].debugDir).toContain(".ocr-debug");
    expect(deps.refineName.mock.calls[0][5].debugDir).toContain(".ocr-debug");
  });

  it("creates all three workers in prepare and terminates them in dispose", async () => {
    const { worker, workerRus, workerPower, deps } = makeDeps();
    const strategy = createOcrStrategy({ deps });

    await strategy.prepare();
    expect(deps.createWorker).toHaveBeenCalledWith("eng+rus");
    expect(deps.createWorker).toHaveBeenCalledWith("rus");
    expect(deps.createWorker).toHaveBeenCalledWith("eng");
    expect(worker.setParameters).toHaveBeenCalledWith({ preserve_interword_spaces: "1" });
    expect(workerRus.setParameters).toHaveBeenCalledWith({ preserve_interword_spaces: "1" });

    await strategy.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    expect(workerRus.terminate).toHaveBeenCalledTimes(1);
    expect(workerPower.terminate).toHaveBeenCalledTimes(1);
  });

  it("disposes the first worker when the second cannot be created", async () => {
    const first = fakeWorker();
    let calls = 0;
    const deps = {
      ...makeDeps().deps,
      createWorker: vi.fn(async () => {
        calls += 1;
        if (calls === 2) throw new Error("no rus model");
        return first;
      }),
    };

    const strategy = createOcrStrategy({ deps });
    await expect(strategy.prepare()).rejects.toThrow("no rus model");
    expect(first.terminate).toHaveBeenCalledTimes(1);
  });

  it("disposes earlier workers when the power worker cannot be created", async () => {
    const first = fakeWorker();
    const second = fakeWorker();
    let calls = 0;
    const deps = {
      ...makeDeps().deps,
      createWorker: vi.fn(async () => {
        calls += 1;
        if (calls === 3) throw new Error("no eng model");
        return calls === 1 ? first : second;
      }),
    };

    const strategy = createOcrStrategy({ deps });
    await expect(strategy.prepare()).rejects.toThrow("no eng model");
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(second.terminate).toHaveBeenCalledTimes(1);
  });

  it("disposes workers after setup errors and ignores teardown errors", async () => {
    const first = fakeWorker();
    first.setParameters.mockRejectedValueOnce(new Error("parameter setup failed"));
    first.terminate.mockRejectedValueOnce(new Error("worker teardown failed"));
    const second = { setParameters: vi.fn(async () => {}) };
    let calls = 0;
    const deps = {
      ...makeDeps().deps,
      createWorker: vi.fn(async () => (calls++ === 0 ? first : second)),
    };
    const strategy = createOcrStrategy({ deps });

    await expect(strategy.prepare()).rejects.toThrow("parameter setup failed");
    expect(first.terminate).toHaveBeenCalledOnce();
    await expect(strategy.dispose()).resolves.toBeUndefined();
  });

  it("runs power OCR on its own worker concurrently with the name pass", async () => {
    let nameStarted!: () => void;
    const nameStartedPromise = new Promise<void>((resolve) => {
      nameStarted = resolve;
    });
    let powerStarted!: () => void;
    const powerStartedPromise = new Promise<void>((resolve) => {
      powerStarted = resolve;
    });
    const within = (promise: Promise<void>, ms: number) =>
      Promise.race([
        promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
      ]);

    let powerWorker: unknown;
    const { worker, workerRus, workerPower, deps } = makeDeps({
      ocrPower: vi.fn(async (_file: string, w: unknown) => {
        powerWorker = w;
        powerStarted();
        expect(await within(nameStartedPromise, 1000)).toBe(true);
        return 576;
      }),
      ocrName: vi.fn(async () => {
        nameStarted();
        expect(await within(powerStartedPromise, 1000)).toBe(true);
        return "Горький";
      }),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(outcome.record.power).toBe(8104472);
    expect(powerWorker).toBe(workerPower);
    expect(powerWorker).not.toBe(worker);
    expect(powerWorker).not.toBe(workerRus);
  });

  it("skips recorded and already-canonical sources unless forced", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({ deps });

    expect(
      await strategy.shouldSkip({ filePath, basename, folderAbs, entries: { [basename]: {} } }),
    ).toContain("Skipping OCR for recorded image");
    expect(
      await strategy.shouldSkip({
        filePath,
        basename: "001_234_567-Name.webp",
        folderAbs,
        entries: {},
      }),
    ).toContain("Skipping OCR for canonical .webp file");
    expect(await strategy.shouldSkip({ filePath, basename, folderAbs, entries: {} })).toBeUndefined();

    const forced = createOcrStrategy({ force: true, deps });
    expect(
      await forced.shouldSkip({ filePath, basename, folderAbs, entries: { [basename]: {} } }),
    ).toBeUndefined();
  });

  it("prefers filename power and warns on mismatch", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });
    expect(outcome).toMatchObject({
      record: {
        name: "Горький",
        nameLatin: "Gorkiy",
        power: 8104472,
        language: null,
        canonical: "008_104_472-Gorkiy.webp",
      },
    });
    expect(outcome.warn).toContain("Using filename power 8104472 (OCR said 576)");
    expect(outcome.log).toContain("OK:");
  });

  it("falls back to OCR power when the filename has none", async () => {
    const { deps } = makeDeps({ parsePowerFromFilename: vi.fn(() => undefined) });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });
    expect(outcome.record.power).toBe(576);
    expect(outcome.warn).toBeUndefined();
  });

  it("does not warn when filename power agrees with OCR or OCR has no reading", async () => {
    const agreed = createOcrStrategy({
      deps: makeDeps({ ocrPower: vi.fn(async () => 8104472) }).deps,
    });
    await agreed.prepare();
    const matching = await agreed.extract({ filePath, basename, folderAbs, entries: {} });
    expect(matching.record.power).toBe(8104472);
    expect(matching.warn).toBeUndefined();

    const noReading = createOcrStrategy({
      deps: makeDeps({ ocrPower: vi.fn(async () => undefined) }).deps,
    });
    await noReading.prepare();
    const filenameOnly = await noReading.extract({ filePath, basename, folderAbs, entries: {} });
    expect(filenameOnly.record.power).toBe(8104472);
    expect(filenameOnly.warn).toBeUndefined();
  });

  it("returns a skip (not a failure) when name and power are missing", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => undefined),
      ocrPower: vi.fn(async () => undefined),
      ocrName: vi.fn(async () => ""),
      refineName: vi.fn(async () => ""),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });
    expect(outcome).toMatchObject({ skip: true });
    expect(outcome.reason).toContain("OCR incomplete");
  });

  it("skips a valid name when neither filename nor OCR provides power", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => undefined),
      ocrPower: vi.fn(async () => undefined),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });
    expect(outcome).toMatchObject({ skip: true });
    expect(outcome.reason).toContain('name="Горький"');
  });

  it("treats an undefined OCR name as empty when no filename hint exists", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => 1),
      ocrName: vi.fn(async () => undefined as unknown as string),
      refineName: vi.fn(async () => undefined as unknown as string),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(outcome).toMatchObject({ skip: true });
    expect(outcome.reason).toContain('name="undefined"');
  });

  it("passes configured enemy ROIs and the reference size to the OCR calls", async () => {
    const { deps } = makeDeps();
    const config = {
      roiReference: { width: 900, height: 1600 },
      userPrompt: {
        image: {
          enemy: {
            name: { roi: { x: 486, y: 118, width: 290, height: 36 } },
            power: { roi: { x: 666, y: 234, width: 162, height: 24 } },
          },
        },
      },
    };
    const strategy = createOcrStrategy({ config, deps });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(deps.ocrPower).toHaveBeenCalledWith(filePath, expect.anything(), {
      powerRoi: { x: 666, y: 234, width: 162, height: 24 },
      reference: { width: 900, height: 1600 },
    });
    expect(deps.ocrName).toHaveBeenCalledWith(
      filePath,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        nameRoi: { x: 486, y: 118, width: 290, height: 36 },
        reference: { width: 900, height: 1600 },
        nameBoxStyle: "arena",
      }),
    );
  });

  it("uses the fractional fallbacks when config has no enemy ROIs", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({ config: {}, deps });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    const nameOptions = deps.ocrName.mock.calls[0][3];
    expect(nameOptions.nameRoi).toBeUndefined();
    expect(nameOptions.reference).toBeUndefined();
  });

  it("uses clan ROIs and skips arena refinement for targetKey clan", async () => {
    const { deps } = makeDeps();
    const config = {
      roiReference: { width: 900, height: 1600 },
      userPrompt: {
        image: {
          clan: {
            name: { roi: { x: 498, y: 57, width: 400, height: 48 } },
            power: { roi: { x: 360, y: 122, width: 180, height: 36 } },
          },
        },
      },
    };
    const strategy = createOcrStrategy({ targetKey: "clan", config, deps });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(deps.ocrPower).toHaveBeenCalledWith(filePath, expect.anything(), {
      powerRoi: { x: 360, y: 122, width: 180, height: 36 },
      reference: { width: 900, height: 1600 },
    });
    expect(deps.ocrName).toHaveBeenCalledWith(
      filePath,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        nameRoi: { x: 498, y: 57, width: 400, height: 48 },
        reference: { width: 900, height: 1600 },
        nameBoxStyle: "tight",
      }),
    );
    expect(deps.refineName).not.toHaveBeenCalled();
  });

  it("passes configured clan name corrections to the name pass", async () => {
    const { deps } = makeDeps();
    const config = {
      ocr: { clanNameCorrections: { ZzZ: "HuN", "  ": "x", AulN: "  " } },
    };
    const strategy = createOcrStrategy({ targetKey: "clan", config, deps });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(deps.ocrName).toHaveBeenCalledWith(
      filePath,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ clanNameCorrections: { ZzZ: "HuN" } }),
    );
  });

  it("ignores an invalid clan name corrections table", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({
      targetKey: "clan",
      config: { ocr: { clanNameCorrections: ["AulN"] } },
      deps,
    });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    const nameOptions = deps.ocrName.mock.calls[0][3];
    expect(nameOptions).not.toHaveProperty("clanNameCorrections");
  });

  it("omits invalid crop ROIs and empty clan-name correction tables", async () => {
    const { deps } = makeDeps();
    const strategy = createOcrStrategy({
      config: {
        userPrompt: {
          image: {
            enemy: {
              name: { roi: { x: "not-a-number", y: 1, width: 20, height: 20 } },
              power: { roi: { x: 1, y: 2, width: 0, height: 20 } },
            },
          },
        },
        ocr: { clanNameCorrections: {} },
      },
      deps,
    });
    await strategy.prepare();

    await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(deps.ocrName.mock.calls[0][3].nameRoi).toBeUndefined();
    expect(deps.ocrPower.mock.calls[0][2].powerRoi).toBeUndefined();
    expect(deps.ocrName.mock.calls[0][3]).not.toHaveProperty("clanNameCorrections");
  });

  it("rejects unknown target keys", () => {
    expect(() => createOcrStrategy({ targetKey: "boss" as never })).toThrow("Unknown OCR target");
  });

  it("uses percent-encoded filename hints for the Latin label", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => 1),
      ocrName: vi.fn(async () => ""),
      refineName: vi.fn(async () => ""),
      parseHint: vi.fn(() => String.raw`Babka\MAG`),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({
      filePath,
      basename: "000_000_001-Babka%5CMAG.png",
      folderAbs,
      entries: {},
    });
    expect(outcome.record.nameLatin).toBe(String.raw`Babka\MAG`);
    expect(outcome.record.canonical).toBe("000_000_001-Babka%5CMAG.webp");
  });

  it("keeps a Cyrillic display name while applying translated hint artifacts", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => 1),
      parseHint: vi.fn(() => "Babka"),
      toLatin: vi.fn((name: string) => ({
        alphabet: "mixed",
        latinRaw: `Latin-${name}`,
        nameLatinToken: `Latin-${name}`,
        nameEnglish: `English-${name}`,
        nameEnglishToken: `English-${name}`,
      })),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(outcome.record).toMatchObject({
      name: "Горький",
      nameLatin: "Latin-Babka",
      nameEnglish: "English-Babka",
    });
  });

  it("preserves an available English translation in the record and log", async () => {
    const { deps } = makeDeps({
      parsePowerFromFilename: vi.fn(() => 1),
      ocrName: vi.fn(async () => "Babka"),
      toLatin: vi.fn((name: string) => ({
        alphabet: "latin",
        latinRaw: name,
        nameLatinToken: name,
        nameEnglish: "Grandma",
        nameEnglishToken: "Grandma",
      })),
    });
    const strategy = createOcrStrategy({ deps });
    await strategy.prepare();

    const outcome = await strategy.extract({ filePath, basename, folderAbs, entries: {} });

    expect(outcome.record.nameEnglish).toBe("Grandma");
    expect(outcome.log).toContain('nameEnglish: "Grandma"');
  });
});
