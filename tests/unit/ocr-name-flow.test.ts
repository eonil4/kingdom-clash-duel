import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";
import {
  ocrEnemyName,
  refineEnemyNameWithTestFolderCrops,
  runNameCli,
} from "../../scripts/ocr/ocr-enemy-name.mjs";

sharp.cache(false);

const dirs: string[] = [];

async function sampleImage() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-flow-"));
  dirs.push(dir);
  const file = path.join(dir, "Screenshot.png");
  await sharp({ create: { width: 120, height: 240, channels: 3, background: "#222" } })
    .png()
    .toFile(file);
  return file;
}

function fakeWorker(
  responder: (
    call: number,
  ) => { text: string; confidence: number; lines?: unknown[]; words?: unknown[] },
) {
  let call = 0;
  return {
    setParameters: vi.fn(async () => {}),
    recognize: vi.fn(async () => ({ data: responder(call++) })),
  };
}

function fakeRus() {
  return {
    setParameters: vi.fn(async () => {}),
    recognize: vi.fn(async () => ({ data: { text: "", confidence: 0 } })),
  };
}

const empty = { text: "", confidence: 0 };

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("ocrEnemyName flow", () => {
  it("keeps a strong first pass and stops after four recognitions", async () => {
    const file = await sampleImage();
    const debugDir = path.join(path.dirname(file), "debug");
    const worker = fakeWorker((call) =>
      call === 0
        ? { text: "Clan|Fighter99", confidence: 90 }
        : { text: "junk", confidence: 5 },
    );
    const workerRus = fakeRus();

    const name = await ocrEnemyName(file, worker, workerRus, { debugDir, baseLabel: "first-pass" });

    expect(name).toBe("Clan|Fighter99");
    expect(worker.recognize).toHaveBeenCalledTimes(4);
    await expect(fs.access(path.join(debugDir, "first-pass.full.png"))).resolves.toBeUndefined();
    expect(worker.setParameters).toHaveBeenCalledWith(
      expect.objectContaining({ tessedit_pageseg_mode: "8" }),
    );
    expect(workerRus.recognize).not.toHaveBeenCalled();
  });

  it("uses a caller-supplied name ROI and reference dimensions", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 0 ? { text: "HuN|TOLDI", confidence: 90 } : empty,
    );
    const name = await ocrEnemyName(file, worker, fakeRus(), {
      nameRoi: { x: 120, y: 80, width: 400, height: 48 },
      reference: { width: 900, height: 1600 },
    });

    expect(name).toBe("HuN|TOLDI");
    expect(worker.recognize).toHaveBeenCalledTimes(4);
  });

  it("lets a primary-crop reading out-vote a one-off Cyrillic line", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "Ailiec", confidence: 80 };
      if (call === 1) return { text: "Ailiec", confidence: 80 };
      if (call === 4) return { text: "Ailiec", confidence: 80 };
      if (call === 5) return { text: "сот аЖёст", confidence: 80 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Ailiec");
  });

  it("keeps a name ending in a short tag instead of falling back", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "медведь29 ZR", confidence: 80 };
      if (call === 8) return { text: "medvedk29 ZR v", confidence: 90 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("медведь29 ZR");
  });

  it("replaces an all-caps Cyrillic winner with a word-like primary reading", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "Dron", confidence: 80 };
      if (call === 4) return { text: "ВАТ СО", confidence: 80 };
      if (call === 5) return { text: "ВАТ СО", confidence: 80 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Dron");
  });

  it("replaces a junk-shaped text winner with a clean primary reading", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "Myxa", confidence: 80 };
      if (call === 4) return { text: "Myx г а", confidence: 80 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Myxa");
  });

  it("chooses the shortest clean primary candidate over a junk-shaped text winner", async () => {
    const file = await sampleImage();
    const junk = { text: String.raw`5ата\К`, confidence: 80 };
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "LongerName", confidence: 80 };
      if (call === 1) return { text: "Alpha", confidence: 80 };
      if (call >= 4 && call <= 7) return junk;
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Alpha");
  });

  it("falls back to a clean Latin candidate when the base pool is all OCR junk", async () => {
    const file = await sampleImage();
    const junk = { text: String.raw`5ата\К`, confidence: 80 };
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "Mazza", confidence: 80 };
      if (call >= 5 && call <= 7) return junk;
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Mazza");
  });

  it("uses a repeated all-caps Latin read only when it clearly beats Cyrillic", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call < 8 ? { text: "OVERLORD", confidence: 80 } : empty,
    );
    const russianReadings = ["Мясник", "", "", ""];
    let russianCall = 0;
    const workerRus = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({
        data: { text: russianReadings[russianCall++] ?? "", confidence: 80 },
      })),
    };

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("OVERLORD");
  });

  it("keeps a junk winner when no primary crop provides a clean replacement", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "AB", confidence: 80 };
      if (call >= 4 && call <= 7) {
        return { text: String.raw`5ата\К`, confidence: 80 };
      }
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe(String.raw`5ата\К`);
    expect(worker.recognize).toHaveBeenCalledTimes(9);
  });

  it("runs the full-image fallback for a high-scoring all-noise phrase", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call >= 4 && call <= 7 ? { text: "BCDF GHJK", confidence: 80 } : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("BCDF GHJK");
    expect(worker.recognize).toHaveBeenCalledTimes(9);
  });

  it("retains a text phrase when all candidate tiers reject it", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call >= 4 && call <= 7 ? { text: "123 Foo", confidence: 80 } : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("123 Foo");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
  });

  it("falls back when a single Cyrillic token has too few letters to score", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 4 ? { text: "АБ", confidence: 80 } : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("АБ");
    expect(worker.recognize).toHaveBeenCalledTimes(9);
  });

  it("uses stable ties between equally scored Cyrillic candidates", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4 || call === 6) return { text: "Аба", confidence: 80 };
      if (call === 5 || call === 7) return { text: "Бба", confidence: 80 };
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Аба");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
  });

  it("rejects primary reads that fail Latin, length, or scoring constraints", async () => {
    const file = await sampleImage();
    const primary = ["Мясник", "DRON", "Myxа", "Ab"];
    const junk = { text: String.raw`5ата\К`, confidence: 80 };
    const worker = fakeWorker((call) => {
      if (call < primary.length) return { text: primary[call], confidence: 80 };
      if (call >= 4 && call <= 7) return junk;
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe(String.raw`5ата\К`);
    expect(worker.recognize).toHaveBeenCalledTimes(9);
  });

  it("rejects a lowercase primary read whose phrase score is below threshold", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "abc", confidence: 80 };
      if (call >= 4 && call <= 7) return { text: "АБВГД", confidence: 80 };
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("АБВГД");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
  });

  it("rejects a low-scoring lowercase text candidate from the Latin tier", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call >= 4 && call <= 7 ? { text: "abc", confidence: 80 } : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("abc");
    expect(worker.recognize).toHaveBeenCalledTimes(9);
  });

  it("uses phrase score to break ties between equally long clean primary reads", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 0) return { text: "Alpha", confidence: 80 };
      if (call === 1) return { text: "Bravo", confidence: 80 };
      if (call >= 4 && call <= 7) return { text: String.raw`5ата\К`, confidence: 80 };
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Alpha");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
  });

  it("uses fractional crops when the supplied name ROI is invalid", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 0
        ? { text: "Clan|Fighter99", confidence: 90 }
        : empty,
    );

    await expect(
      ocrEnemyName(file, worker, fakeRus(), {
        nameRoi: { x: 10, y: 10, width: 0, height: 40 },
      }),
    ).resolves.toBe("Clan|Fighter99");
    expect(worker.recognize).toHaveBeenCalledTimes(4);
  });

  it("uses deterministic tie-breaks for equally scored Latin name candidates", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "Alpha", confidence: 80 };
      if (call === 5) return { text: "Bravo", confidence: 80 };
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Alpha");
  });

  it("prefers Latin when equally scored Latin and Cyrillic candidates tie", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "Aba", confidence: 80 };
      if (call === 5) return { text: "Аба", confidence: 80 };
      if (call === 6) return { text: "Aba", confidence: 80 };
      if (call === 7) return { text: "Аба", confidence: 80 };
      return empty;
    });
    const russianReadings = ["Aba", "Аба", "Aba", "Аба"];
    let russianCall = 0;
    const workerRus = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({
        data: { text: russianReadings[russianCall++] ?? "", confidence: 80 },
      })),
    };

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("Aba");
  });

  it("uses word count to break equally scored candidate ties", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: String.raw`AB\C`, confidence: 80 };
      if (call >= 5 && call <= 7) return { text: "ABC [D]", confidence: 80 };
      return empty;
    });
    const russianReadings = ["ABC [D]", "", "", ""];
    let russianCall = 0;
    const workerRus = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({
        data: { text: russianReadings[russianCall++] ?? "", confidence: 80 },
      })),
    };

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("ABC[D]");
  });

  it("prefers the higher-scoring phrase after equal OCR votes", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "Alpha", confidence: 80 };
      if (call === 5) return { text: "LongerName", confidence: 80 };
      return empty;
    });

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("LongerName");
  });

  it("prefers a repeatedly-read Latin name over Cyrillic lookalikes", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call >= 4 && call <= 6) return { text: "Mazza", confidence: 80 };
      if (call === 7) return { text: "Махха", confidence: 80 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Mazza");
  });

  it("keeps a Cyrillic name when an all-caps Latin lookalike ties", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call >= 4 && call <= 5) return { text: "MCKAHAEP ZR", confidence: 80 };
      if (call >= 6 && call <= 7) return { text: "ИСКАНДЕР", confidence: 80 };
      return empty;
    });
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("ИСКАНДЕР");
  });

  it("keeps a multi-word candidate instead of falling back to the full image", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) => {
      if (call === 4) return { text: "я Горький", confidence: 80 };
      if (call === 8) return { text: "GARBAGE NAME", confidence: 90 };
      return empty;
    });
    const workerRus = fakeRus();

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("Горький");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
  });

  it("strips a clipped label fragment from an arena candidate", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 4 ? { text: "hd Myasnik", confidence: 80 } : empty,
    );
    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Myasnik");
  });

  it("uses text-area candidates when the first pass is weak", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 4 ? { text: "Alfa|Beta", confidence: 80 } : empty,
    );
    const workerRus = fakeRus();

    const name = await ocrEnemyName(file, worker, workerRus);

    expect(name).toBe("Alfa|Beta");
    expect(worker.recognize).toHaveBeenCalledTimes(8);
    expect(worker.setParameters).toHaveBeenCalledWith(
      expect.objectContaining({ tessedit_pageseg_mode: "7" }),
    );
  });

  it("falls back to the full-image phrase when every candidate is weak", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 8
        ? { text: "VS\n000 123\nHuN MAG", confidence: 80 }
        : empty,
    );
    const workerRus = fakeRus();

    const name = await ocrEnemyName(file, worker, workerRus);

    expect(name).toBe("HuN MAG");
    expect(worker.recognize).toHaveBeenCalledTimes(9);
    expect(worker.setParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({ tessedit_pageseg_mode: "11" }),
    );
  });

  it("keeps the best crop when the full-image output has no usable names", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 0
        ? { text: "AB", confidence: 20 }
        : call === 8
          ? {
              text: "VS\n123",
              confidence: 10,
              lines: [
                { text: "Outside Name", bbox: { x0: 100, y0: 20 }, confidence: 99 },
                { text: "Low Confidence", bbox: { x0: 1300, y0: 20 }, confidence: 19 },
              ],
              words: [
                { text: "123", bbox: { x0: 1300, y0: 20 }, confidence: 90 },
                { text: "A", bbox: { x0: 1300, y0: 20 }, confidence: 90 },
                { text: "Outside", bbox: { x0: 100, y0: 20 }, confidence: 90 },
                { text: "Low", bbox: { x0: 1300, y0: 20 }, confidence: 29 },
                { text: "Too Low", bbox: { x0: 1300, y0: 500 }, confidence: 90 },
              ],
            }
          : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("AB");
  });

  it("prefers a top-right line over single-word lines", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 8
        ? {
            text: "Alpha\nBeta",
            confidence: 5,
          lines: [
            { text: "Other Name", bbox: { x0: 1200, y0: 35 }, confidence: 80 },
            { text: "HuN MAG", bbox: { x0: 1300, y0: 20 }, confidence: 90 },
          ],
          }
        : empty,
    );
    const workerRus = fakeRus();

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("HuN MAG");
  });

  it("uses confidence to break ties between top-right OCR lines", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 8
        ? {
            text: "Alpha",
            confidence: 5,
            lines: [
              { text: "Low Alpha", bbox: { x0: 1300, y0: 20 }, confidence: 40 },
              { text: "High Bravo", bbox: { x0: 1300, y0: 20 }, confidence: 90 },
              { text: "No bounds", confidence: 99 },
              {
                text: "No confidence",
                bbox: { x0: 1300, y0: 20 },
                confidence: "99",
              },
            ],
            words: "not an array",
          }
        : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("High Bravo");
  });

  it("falls back to a top-right word when no line matches", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 8
        ? {
            text: "Alpha",
            confidence: 5,
            words: [
              { text: "Other", bbox: { x0: 1200, y0: 60 }, confidence: 80 },
              { text: "Kilo", bbox: { x0: 1300, y0: 50 }, confidence: 80 },
            ],
          }
        : empty,
    );
    const workerRus = fakeRus();

    expect(await ocrEnemyName(file, worker, workerRus)).toBe("Kilo");
  });

  it("sorts top-right words by vertical position and confidence", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call === 8
        ? {
            text: "Alpha",
            confidence: 5,
            lines: [],
            words: [
              { text: "Missing box", confidence: 90 },
              { text: "Missing x", bbox: { y0: 50 }, confidence: 90 },
              { text: "Missing y", bbox: { x0: 1300 }, confidence: 90 },
              {
                text: "Missing confidence",
                bbox: { x0: 1300, y0: 50 },
                confidence: "90",
              },
              { text: "Wrong", bbox: { x0: 1300, y0: 50 }, confidence: 90 },
              { text: "Other", bbox: { x0: 1300, y0: 40 }, confidence: 35 },
              { text: "Kilo", bbox: { x0: 1300, y0: 40 }, confidence: 90 },
            ],
          }
        : empty,
    );

    expect(await ocrEnemyName(file, worker, fakeRus())).toBe("Kilo");
  });

  it("runs the Latin repair pass for tight boxes and corrects the leading tag", async () => {
    const file = await sampleImage();
    const worker = fakeWorker((call) =>
      call >= 8 ? { text: "AulN | TOLDI", confidence: 90 } : empty,
    );
    const workerRus = fakeRus();

    const name = await ocrEnemyName(file, worker, workerRus, {
      nameBoxStyle: "tight",
    });

    expect(name).toBe("HuN|TOLDI");
    expect(worker.recognize).toHaveBeenCalledTimes(12);
    expect(worker.setParameters).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tessedit_pageseg_mode: "7",
        tessedit_char_whitelist: expect.not.stringMatching(/[А-Яа-я]/),
      }),
    );
  });
});

describe("runNameCli", () => {
  it("creates both workers, runs the OCR and terminates them", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-name-cli-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");

    const workers: { lang: string; worker: { setParameters: any; terminate: any } }[] = [];
    const makeWorker = vi.fn(async (lang: string) => {
      const worker = { setParameters: vi.fn(async () => {}), terminate: vi.fn(async () => {}) };
      workers.push({ lang, worker });
      return worker;
    });
    const logs: string[] = [];
    const run = vi.fn(async () => "HuN|TOLDI");

    const code = await runNameCli([file], {
      makeWorker,
      run,
      log: (line) => logs.push(String(line)),
      error: () => {},
    });

    expect(code).toBe(0);
    expect(makeWorker).toHaveBeenCalledWith("eng+rus");
    expect(makeWorker).toHaveBeenCalledWith("rus");
    expect(logs).toEqual(["HuN|TOLDI"]);
    for (const { worker } of workers) {
      expect(worker.setParameters).toHaveBeenCalledWith({ preserve_interword_spaces: "1" });
      expect(worker.terminate).toHaveBeenCalled();
    }
    expect(await runNameCli([], { log: () => {}, error: () => {} })).toBe(1);
    expect(
      await runNameCli([path.join(dir, "missing.png")], { log: () => {}, error: () => {} }),
    ).toBe(1);
  });

  it("terminates both workers when the OCR callback rejects", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-name-cli-error-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "x");
    const workers: { terminate: ReturnType<typeof vi.fn> }[] = [];
    const makeWorker = vi.fn(async () => {
      const worker = { setParameters: vi.fn(async () => {}), terminate: vi.fn(async () => {}) };
      workers.push(worker);
      return worker;
    });

    await expect(
      runNameCli([file], {
        makeWorker,
        run: async () => {
          throw new Error("OCR failed");
        },
        log: () => {},
        error: () => {},
      }),
    ).rejects.toThrow("OCR failed");
    expect(workers).toHaveLength(2);
    expect(workers.every(({ terminate }) => terminate.mock.calls.length === 1)).toBe(true);
  });
});

describe("refineEnemyNameWithTestFolderCrops", () => {
  async function testFolder(files: Record<string, number | "tiny">) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-refine-"));
    dirs.push(root);
    const dir = path.join(root, "test");
    await fs.mkdir(dir, { recursive: true });
    for (const [name, spec] of Object.entries(files)) {
      const target = path.join(dir, name);
      if (spec === "tiny") {
        await sharp({ create: { width: 60, height: 120, channels: 3, background: "#444" } })
          .png()
          .toFile(target);
      } else {
        await fs.writeFile(target, Buffer.alloc(spec));
      }
    }
    return dir;
  }

  it("merges name OCR from small reference crops in test folders", async () => {
    const dir = await testFolder({
      "Screenshot_full.png": "tiny",
      "ref.png": "tiny",
      "001_000_000.png": "tiny",
      "big.png": 130_000,
    });
    await fs.mkdir(path.join(dir, "nested"));
    await fs.writeFile(path.join(dir, "notes.txt"), "not an image");
    const worker = fakeWorker(() => ({ text: String.raw`HuN\TOLDI`, confidence: 90 }));

    const name = await refineEnemyNameWithTestFolderCrops(
      dir,
      path.join(dir, "Screenshot_full.png"),
      "x",
      worker,
      fakeRus(),
    );

    expect(name).toBe(String.raw`HuN\TOLDI`);
  });

  it("keeps the preliminary name outside test folders or without usable crops", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-refine-"));
    dirs.push(outside);
    const worker = fakeWorker(() => ({ text: "HuN | TOLDI", confidence: 90 }));
    expect(
      await refineEnemyNameWithTestFolderCrops(
        outside,
        path.join(outside, "a.png"),
        " Prelim ",
        worker,
        fakeRus(),
      ),
    ).toBe("Prelim");

    const onlyPrimary = await testFolder({ "Screenshot_full.png": "tiny", "test.png": "tiny" });
    expect(
      await refineEnemyNameWithTestFolderCrops(
        onlyPrimary,
        path.join(onlyPrimary, "Screenshot_full.png"),
        "Prelim",
        worker,
        fakeRus(),
      ),
    ).toBe("Prelim");
  });

  it("skips primary screenshot filenames as name-reference crops", async () => {
    const dir = await testFolder({
      "source.png": "tiny",
      "test.png": "tiny",
      "Screenshot_ref.png": "tiny",
    });

    await expect(
      refineEnemyNameWithTestFolderCrops(
        dir,
        path.join(dir, "source.png"),
        "Prelim",
        fakeWorker(() => ({ text: "HuN|TOLDI", confidence: 90 })),
        fakeRus(),
      ),
    ).resolves.toBe("Prelim");
  });

  it("does not OCR the full screenshot again when it is also listed as a crop", async () => {
    const dir = await testFolder({ "source.png": "tiny", "reference.PNG": "tiny" });
    const worker = fakeWorker(() => ({ text: String.raw`HuN\TOLDI`, confidence: 90 }));

    await expect(
      refineEnemyNameWithTestFolderCrops(
        dir,
        path.join(dir, "source.png"),
        "Prelim",
        worker,
        fakeRus(),
      ),
    ).resolves.toBe(String.raw`HuN\TOLDI`);
    expect(worker.recognize).toHaveBeenCalledTimes(4);
  });

  it("keeps a better preliminary name when reference OCR scores lower", async () => {
    const dir = await testFolder({ "Screenshot_full.png": "tiny", "ref.png": "tiny" });
    const worker = fakeWorker(() => ({ text: "Other Name", confidence: 80 }));

    await expect(
      refineEnemyNameWithTestFolderCrops(
        dir,
        path.join(dir, "Screenshot_full.png"),
        "HuN | TOLDI",
        worker,
        fakeRus(),
      ),
    ).resolves.toBe("HuN|TOLDI");
    expect(worker.recognize).toHaveBeenCalled();
  });

  it("skips non-image entries and continues when a reference disappears during stat", async () => {
    const dir = await testFolder({ "Screenshot_full.png": "tiny", "ref.png": "tiny" });
    await fs.mkdir(path.join(dir, "nested.png"));
    await fs.writeFile(path.join(dir, "notes.txt"), "not an image");
    const stat = vi.spyOn(fs, "stat").mockRejectedValueOnce(new Error("file disappeared"));

    try {
      await expect(
        refineEnemyNameWithTestFolderCrops(
          dir,
          path.join(dir, "Screenshot_full.png"),
          "Prelim",
          fakeWorker(() => ({ text: "HuN|TOLDI", confidence: 90 })),
          fakeRus(),
        ),
      ).resolves.toBe("Prelim");
    } finally {
      stat.mockRestore();
    }
  });
});
