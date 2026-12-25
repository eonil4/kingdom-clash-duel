import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";
import {
  cleanupPower,
  ocrEnemyPower,
  runEnemyPowerCli,
} from "../../scripts/ocr/ocr-enemy-power.mjs";

sharp.cache(false);

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("cleanupPower", () => {
  it("joins grouped digit runs", () => {
    expect(cleanupPower("8 104 472")).toBe(8104472);
    expect(cleanupPower("8_104_472")).toBe(8104472);
    expect(cleanupPower("1 234 56 789")).toBe(56789);
    expect(cleanupPower("56 789 1 234")).toBe(56789);
  });

  it("takes the longest numeric chunk when ungrouped", () => {
    expect(cleanupPower("LV abc 8104472")).toBe(8104472);
    expect(cleanupPower("x12y345z")).toBe(345);
  });

  it("strips surrounding noise as a last resort", () => {
    expect(cleanupPower("~8104472~")).toBe(8104472);
  });

  it("returns undefined when there are no digits", () => {
    expect(cleanupPower("")).toBeUndefined();
    expect(cleanupPower("no digits")).toBeUndefined();
    expect(cleanupPower(undefined as unknown as string)).toBeUndefined();
  });
});

describe("ocrEnemyPower", () => {
  it("crops, recognizes and parses with a configured ROI", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-power-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({ create: { width: 120, height: 240, channels: 3, background: "#111" } })
      .png()
      .toFile(file);
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "8 104 472" } })),
    };

    const power = await ocrEnemyPower(file, worker, {
      powerRoi: { x: 10, y: 10, width: 80, height: 40 },
      reference: { width: 900, height: 1600 },
    });

    expect(power).toBe(8104472);
    expect(worker.setParameters).toHaveBeenCalledWith(
      expect.objectContaining({ tessedit_pageseg_mode: "6" }),
    );
  });

  it("runs the CLI with an injected worker and reports usage errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-power-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({ create: { width: 120, height: 240, channels: 3, background: "#111" } })
      .png()
      .toFile(file);
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "8 104 472" } })),
      terminate: vi.fn(async () => {}),
    };
    const logs: string[] = [];

    const code = await runEnemyPowerCli([file], {
      makeWorker: async () => worker,
      log: (line) => logs.push(String(line)),
      error: () => {},
    });

    expect(code).toBe(0);
    expect(logs).toEqual(["8104472"]);
    expect(worker.terminate).toHaveBeenCalled();
    expect(await runEnemyPowerCli([], { log: () => {}, error: () => {} })).toBe(1);
    expect(
      await runEnemyPowerCli([path.join(dir, "missing.png")], {
        log: () => {},
        error: () => {},
      }),
    ).toBe(1);
  });

  it("falls back to the fractional box without a configured ROI", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-power-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({ create: { width: 120, height: 240, channels: 3, background: "#111" } })
      .png()
      .toFile(file);
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "" } })),
    };

    expect(await ocrEnemyPower(file, worker)).toBeUndefined();
  });

  it("falls back when a configured ROI is invalid", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-power-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({ create: { width: 120, height: 240, channels: 3, background: "#111" } })
      .png()
      .toFile(file);
    const worker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "12 345" } })),
    };

    await expect(
      ocrEnemyPower(file, worker, {
        powerRoi: { x: 10, y: 10, width: 0, height: 40 },
      }),
    ).resolves.toBe(12345);
  });

  it("prints an empty result and terminates the worker after recognition errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-power-"));
    dirs.push(dir);
    const file = path.join(dir, "shot.png");
    await sharp({ create: { width: 120, height: 240, channels: 3, background: "#111" } })
      .png()
      .toFile(file);

    const logs: string[] = [];
    const emptyWorker = {
      setParameters: vi.fn(async () => {}),
      recognize: vi.fn(async () => ({ data: { text: "" } })),
      terminate: vi.fn(async () => {}),
    };
    await expect(
      runEnemyPowerCli([file], {
        makeWorker: async () => emptyWorker,
        log: (line) => logs.push(String(line)),
        error: () => {},
      }),
    ).resolves.toBe(0);
    expect(logs).toEqual([""]);

    const failingWorker = {
      setParameters: vi.fn(async () => {
        throw new Error("worker setup failed");
      }),
      recognize: vi.fn(),
      terminate: vi.fn(async () => {}),
    };
    await expect(
      runEnemyPowerCli([file], {
        makeWorker: async () => failingWorker,
        log: () => {},
        error: () => {},
      }),
    ).rejects.toThrow("worker setup failed");
    expect(failingWorker.terminate).toHaveBeenCalledOnce();
  });
});
