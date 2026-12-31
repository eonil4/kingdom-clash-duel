import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";

const dirs: string[] = [];

async function sampleImage() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-entrypoint-"));
  dirs.push(dir);
  const file = path.join(dir, "shot.png");
  await sharp({ create: { width: 120, height: 240, channels: 3, background: "#222" } })
    .png()
    .toFile(file);
  return file;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("OCR CLI entrypoints", () => {
  it("reports missing name-image arguments when run as the entry point", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-name.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-name.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it("runs the direct-entrypoint guard when isMain identifies the module", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-name.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    vi.doMock("../../scripts/cli.mjs", () => ({ isMain: () => true }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-name.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Usage: node scripts/ocr-enemy-name.mjs"),
      );
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/cli.mjs");
      vi.resetModules();
    }
  });

  it("reports missing power-image arguments when run as the entry point", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-power.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-power.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it("returns an empty name when screenshot metadata is incomplete", async () => {
    const metadata = vi.fn(async () => ({ width: 120 }));
    const sharpMock = vi.fn(() => ({ metadata }));
    vi.doMock("sharp", () => ({ default: sharpMock }));
    const worker = {
      setParameters: vi.fn(),
      recognize: vi.fn(),
    };

    try {
      const { ocrEnemyName: run } = await import(
        "../../scripts/ocr/ocr-enemy-name.mjs"
      );
      await expect(run("unused.png", worker, worker)).resolves.toBe("");
      expect(metadata).toHaveBeenCalledOnce();
      expect(worker.recognize).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("sharp");
      vi.resetModules();
    }
  });

  it("returns no power when screenshot metadata is incomplete", async () => {
    const metadata = vi.fn(async () => ({ height: 240 }));
    const sharpMock = vi.fn(() => ({ metadata }));
    vi.doMock("sharp", () => ({ default: sharpMock }));
    const worker = {
      setParameters: vi.fn(),
      recognize: vi.fn(),
    };

    try {
      const { ocrEnemyPower: run } = await import(
        "../../scripts/ocr/ocr-enemy-power.mjs"
      );
      await expect(run("unused.png", worker)).resolves.toBeUndefined();
      expect(metadata).toHaveBeenCalledOnce();
      expect(worker.setParameters).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("sharp");
      vi.resetModules();
    }
  });

  it("returns an empty name when screenshot width is missing", async () => {
    const metadata = vi.fn(async () => ({ height: 240 }));
    const sharpMock = vi.fn(() => ({ metadata }));
    vi.doMock("sharp", () => ({ default: sharpMock }));
    const worker = {
      setParameters: vi.fn(),
      recognize: vi.fn(),
    };

    try {
      const { ocrEnemyName: run } = await import(
        "../../scripts/ocr/ocr-enemy-name.mjs"
      );
      await expect(run("unused.png", worker, worker)).resolves.toBe("");
      expect(metadata).toHaveBeenCalledOnce();
      expect(worker.recognize).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("sharp");
      vi.resetModules();
    }
  });

  it("runs name OCR through the default CLI worker factory", async () => {
    const file = await sampleImage();
    const previousArgv = process.argv;
    process.argv = [process.argv[0] ?? "node", path.resolve("scripts/ocr/ocr-enemy-name.mjs"), file];
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "Clan|Fighter99", confidence: 90 } })),
      terminate: vi.fn(async () => {}),
    };
    const createWorker = vi.fn(async () => worker);
    vi.doMock("tesseract.js", () => ({ createWorker }));
    vi.doMock("../../scripts/cli.mjs", () => ({ isMain: () => true }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-name.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Clan|Fighter99"));
      expect(exit).not.toHaveBeenCalled();
      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(worker.recognize).toHaveBeenCalledTimes(4);
      expect(worker.terminate).toHaveBeenCalledTimes(2);
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      vi.doUnmock("tesseract.js");
      vi.doUnmock("../../scripts/cli.mjs");
      vi.resetModules();
    }
  });

  it("reports name worker startup failures from the CLI entrypoint", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-entrypoint-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "accessible");
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-name.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, file];
    const createWorker = vi.fn(async () => {
      throw new Error("name worker startup failed");
    });
    vi.doMock("tesseract.js", () => ({ createWorker }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-name.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "name worker startup failed" }),
      );
      expect(createWorker).toHaveBeenCalledOnce();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("tesseract.js");
      vi.resetModules();
    }
  });

  it("runs power OCR through the default CLI worker factory", async () => {
    const file = await sampleImage();
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-power.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, file];
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "8 104 472" } })),
      terminate: vi.fn(async () => {}),
    };
    const createWorker = vi.fn(async () => worker);
    vi.doMock("tesseract.js", () => ({ createWorker }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-power.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("8104472"));
      expect(exit).not.toHaveBeenCalled();
      expect(createWorker).toHaveBeenCalledOnce();
      expect(worker.terminate).toHaveBeenCalledOnce();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      vi.doUnmock("tesseract.js");
      vi.resetModules();
    }
  });

  it("reports power worker startup failures from the CLI entrypoint", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-entrypoint-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await fs.writeFile(file, "accessible");
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy-power.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, file];
    const createWorker = vi.fn(async () => {
      throw new Error("power worker startup failed");
    });
    vi.doMock("tesseract.js", () => ({ createWorker }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy-power.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "power worker startup failed" }),
      );
      expect(createWorker).toHaveBeenCalledOnce();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("tesseract.js");
      vi.resetModules();
    }
  });

  it("runs the arena scan CLI with no configured folders", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    const loadConfiguredFolders = vi.fn(async () => []);
    const runExtraction = vi.fn(async () => ({ writtenDataFiles: new Set<string>() }));
    const loadLlmConfig = vi.fn(() => ({ marker: "arena" }));
    const createOcrStrategy = vi.fn(() => ({ id: "fake-ocr" }));
    vi.doMock("../../scripts/enemy-records.mjs", () => ({
      WORKSPACE_ROOT: process.cwd(),
      loadConfiguredFolders,
      toMapKey: (filePath: string) => filePath,
    }));
    vi.doMock("../../scripts/pipeline/run-extraction.mjs", () => ({ runExtraction }));
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({ loadLlmConfig }));
    vi.doMock("../../scripts/pipeline/ocr-strategy.mjs", () => ({ createOcrStrategy }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Images: 0"));
      expect(loadConfiguredFolders).toHaveBeenCalledOnce();
      expect(createOcrStrategy).toHaveBeenCalledWith({
        force: false,
        debugCrops: false,
        config: { marker: "arena" },
      });
      expect(runExtraction.mock.calls[0][0].folders).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/enemy-records.mjs");
      vi.doUnmock("../../scripts/pipeline/run-extraction.mjs");
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.doUnmock("../../scripts/pipeline/ocr-strategy.mjs");
      vi.resetModules();
    }
  });

  it("runs the clan scan CLI when its workspace has no clan data", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-clan.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    const runExtraction = vi.fn(async () => ({ writtenDataFiles: new Set<string>() }));
    const loadLlmConfig = vi.fn(() => ({ marker: "clan" }));
    const createOcrStrategy = vi.fn(() => ({ id: "fake-clan-ocr" }));
    vi.doMock("../../scripts/enemy-records.mjs", () => ({
      WORKSPACE_ROOT: path.join(os.tmpdir(), "kc-empty-clan-workspace"),
    }));
    vi.doMock("../../scripts/pipeline/run-extraction.mjs", () => ({ runExtraction }));
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({ loadLlmConfig }));
    vi.doMock("../../scripts/pipeline/ocr-strategy.mjs", () => ({ createOcrStrategy }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-clan.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Images: 0"));
      expect(log).toHaveBeenCalledWith("Clan folders: (none)");
      expect(createOcrStrategy).toHaveBeenCalledWith({
        force: false,
        debugCrops: false,
        targetKey: "clan",
        config: { marker: "clan" },
      });
      expect(runExtraction.mock.calls[0][0].folders).toEqual([]);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/enemy-records.mjs");
      vi.doUnmock("../../scripts/pipeline/run-extraction.mjs");
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.doUnmock("../../scripts/pipeline/ocr-strategy.mjs");
      vi.resetModules();
    }
  });

  it("reports arena scan setup failures from its CLI entrypoint", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-enemy.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({
      loadLlmConfig: () => {
        throw new Error("arena config unavailable");
      },
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-enemy.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "arena config unavailable" }),
      );
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });

  it("reports clan scan setup failures from its CLI entrypoint", async () => {
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/ocr-clan.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath];
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({
      loadLlmConfig: () => {
        throw new Error("clan config unavailable");
      },
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/ocr-clan.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "clan config unavailable" }),
      );
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });
});
