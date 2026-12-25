import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";

const dirs: string[] = [];

async function emptyLabelsFile() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-wrapper-"));
  dirs.push(dir);
  const labelsPath = path.join(dir, "labels.json");
  await fs.writeFile(labelsPath, JSON.stringify({ images: [] }));
  return labelsPath;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("OCR eval strategy defaults", () => {
  it("builds the arena strategy using the loaded config", async () => {
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi.fn(),
    };
    const createOcrStrategy = vi.fn(() => strategy);
    const loadLlmConfig = vi.fn(() => ({ marker: "arena-config" }));
    vi.doMock("../../scripts/pipeline/ocr-strategy.mjs", () => ({ createOcrStrategy }));
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({ loadLlmConfig }));

    try {
      const { runArenaOcrEval } = await import("../../scripts/ocr/eval-arena-ocr.mjs");
      const result = await runArenaOcrEval([], {
        loadLabels: async () => ({ images: [] }),
        log: () => {},
      });

      expect(result.summary).toBeUndefined();
      expect(loadLlmConfig).toHaveBeenCalledOnce();
      expect(createOcrStrategy).toHaveBeenCalledWith({ config: { marker: "arena-config" } });
      expect(strategy.prepare).toHaveBeenCalledOnce();
      expect(strategy.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("../../scripts/pipeline/ocr-strategy.mjs");
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });

  it("builds the clan strategy with the clan target and loaded config", async () => {
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi.fn(),
    };
    const createOcrStrategy = vi.fn(() => strategy);
    const loadLlmConfig = vi.fn(() => ({ marker: "clan-config" }));
    vi.doMock("../../scripts/pipeline/ocr-strategy.mjs", () => ({ createOcrStrategy }));
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({ loadLlmConfig }));

    try {
      const { runClanOcrEval } = await import("../../scripts/ocr/eval-clan-ocr.mjs");
      const result = await runClanOcrEval([], {
        loadLabels: async () => ({ images: [] }),
        log: () => {},
      });

      expect(result.summary).toBeUndefined();
      expect(loadLlmConfig).toHaveBeenCalledOnce();
      expect(createOcrStrategy).toHaveBeenCalledWith({
        targetKey: "clan",
        config: { marker: "clan-config" },
      });
      expect(strategy.prepare).toHaveBeenCalledOnce();
      expect(strategy.dispose).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("../../scripts/pipeline/ocr-strategy.mjs");
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });

  it("reports missing arena labels through the CLI error handler", async () => {
    const previousArgv = process.argv;
    const missingLabels = path.join(os.tmpdir(), "kc-missing-arena-ocr-labels.json");
    const scriptPath = path.resolve("scripts/ocr/eval-arena-ocr.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, "--labels", missingLabels];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/eval-arena-ocr.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("kc-missing-arena-ocr-labels"));
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it("reports missing clan labels through the CLI error handler", async () => {
    const previousArgv = process.argv;
    const missingLabels = path.join(os.tmpdir(), "kc-missing-clan-ocr-labels.json");
    const scriptPath = path.resolve("scripts/ocr/eval-clan-ocr.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, "--labels", missingLabels];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/eval-clan-ocr.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("kc-missing-clan-ocr-labels"));
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it("reports non-Error failures from the arena CLI entrypoint", async () => {
    const labelsPath = await emptyLabelsFile();
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/eval-arena-ocr.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, "--labels", labelsPath];
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({
      loadLlmConfig: () => {
        throw "arena config unavailable";
      },
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/eval-arena-ocr.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith("arena config unavailable");
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });

  it("reports non-Error failures from the clan CLI entrypoint", async () => {
    const labelsPath = await emptyLabelsFile();
    const previousArgv = process.argv;
    const scriptPath = path.resolve("scripts/ocr/eval-clan-ocr.mjs");
    process.argv = [process.argv[0] ?? "node", scriptPath, "--labels", labelsPath];
    vi.doMock("../../scripts/llm/vision-client.mjs", () => ({
      loadLlmConfig: () => {
        throw "clan config unavailable";
      },
    }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/eval-clan-ocr.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith("clan config unavailable");
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.doUnmock("../../scripts/llm/vision-client.mjs");
      vi.resetModules();
    }
  });
});
