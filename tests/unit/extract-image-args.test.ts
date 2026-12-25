import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  parseArgs,
  runIfMain,
  runExtractImage,
  runExtractImageCli,
} from "../../scripts/extract_image.mjs";
import { UsageError } from "../../scripts/cli.mjs";

sharp.cache(false);

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-extract-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("extract_image parseArgs", () => {
  it("parses input/output and integer coordinates", () => {
    expect(parseArgs(["in.png", "out.png", "10", "20", "30", "40"])).toEqual({
      input: "in.png",
      output: "out.png",
      left: 10,
      top: 20,
      width: 30,
      height: 40,
    });
    expect(parseArgs(["i", "o", "0", "0", "1", "1"]).left).toBe(0);
  });

  it("rejects negative or non-integer coordinates with a UsageError", () => {
    expect(() => parseArgs(["i", "o", "-1", "0", "1", "1"])).toThrow(UsageError);
    expect(() => parseArgs(["i", "o", "-1", "0", "1", "1"])).toThrow("Invalid position_x");
    expect(() => parseArgs(["i", "o", "1.5", "0", "1", "1"])).toThrow("Invalid position_x");
    expect(() => parseArgs(["i", "o", "a", "0", "1", "1"])).toThrow("Invalid position_x");
  });

  it("rejects zero width or height", () => {
    expect(() => parseArgs(["i", "o", "0", "0", "0", "1"])).toThrow(
      "width and height must be greater than 0",
    );
    expect(() => parseArgs(["i", "o", "0", "0", "1", "0"])).toThrow(
      "width and height must be greater than 0",
    );
  });

  it("requires all six arguments", () => {
    expect(() => parseArgs(["only-input"])).toThrow(UsageError);
    expect(() => parseArgs(["only-input"])).toThrow("Missing arguments");
  });
});

describe("runExtractImage", () => {
  async function samplePng(dir: string) {
    const input = path.join(dir, "in.png");
    await sharp({ create: { width: 100, height: 80, channels: 3, background: "#000" } })
      .png()
      .toFile(input);
    return input;
  }

  it("crops to the requested region and writes the output", async () => {
    const dir = await tmpDir();
    const input = await samplePng(dir);
    const output = path.join(dir, "nested", "out.png");
    const logs: string[] = [];

    const result = await runExtractImage(
      [input, output, "10", "10", "30", "20"],
      { log: (line) => logs.push(String(line)) },
    );

    expect(result.outputAbs).toBe(output);
    expect(result.meta).toMatchObject({ width: 100, height: 80 });
    expect((await sharp(output).metadata()).width).toBe(30);
    expect(logs.join("\n")).toContain("Extracted 30x20 at (10,10)");
  });

  it("uses the default logger and writes the requested output format at the image edge", async () => {
    const dir = await tmpDir();
    const input = await samplePng(dir);
    const output = path.join(dir, "edge.webp");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await runExtractImage([input, output, "99", "79", "1", "1"]);

      const meta = await sharp(output).metadata();
      expect(meta).toMatchObject({ format: "webp", width: 1, height: 1 });
      expect(log).toHaveBeenCalledTimes(3);
    } finally {
      log.mockRestore();
    }
  });

  it("runs the image CLI only when this module is the process entry point", async () => {
    const dir = await tmpDir();
    const input = await samplePng(dir);
    const output = path.join(dir, "entrypoint.webp");
    const entryPath = fileURLToPath(
      new URL("../../scripts/extract_image.mjs", import.meta.url),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      await runIfMain(
        [input, output, "0", "0", "5", "5"],
        { argv1: path.join(dir, "not-the-entrypoint.mjs") },
      );
      expect(exit).not.toHaveBeenCalled();

      await runIfMain([input, output, "0", "0", "5", "5"], { argv1: entryPath });
      expect((await sharp(output).metadata()).width).toBe(5);

      await runIfMain(["only-input"], { argv1: entryPath });
      expect(error).toHaveBeenCalledWith(
        "Missing arguments: <input> <output> <x> <y> <width> <height>",
      );
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });

  it("rejects images whose metadata has no dimensions", async () => {
    const dir = await tmpDir();
    const input = path.join(dir, "unknown-dimensions.img");
    await fs.writeFile(input, "placeholder");
    const sharpFactory = vi.fn(() => ({
      metadata: async () => ({ format: "png" }),
    }));

    await expect(
      runExtractImage(
        [input, path.join(dir, "out.png"), "0", "0", "1", "1"],
        { sharpFactory: sharpFactory as never },
      ),
    ).rejects.toThrow("Could not read image dimensions");
    expect(sharpFactory).toHaveBeenCalledTimes(1);
  });

  it("rejects missing inputs and out-of-bounds crops", async () => {
    const dir = await tmpDir();
    const input = await samplePng(dir);
    await expect(
      runExtractImage([path.join(dir, "missing.png"), path.join(dir, "o.png"), "0", "0", "1", "1"]),
    ).rejects.toThrow("Input image not found");
    await expect(
      runExtractImage([input, path.join(dir, "o.png"), "90", "0", "30", "10"]),
    ).rejects.toThrow("Crop out of bounds");
    await expect(
      runExtractImage([input, path.join(dir, "o.png"), "0", "70", "10", "20"]),
    ).rejects.toThrow("Crop out of bounds");
  });
});

describe("runExtractImageCli", () => {
  it("returns usage status and prints the required arguments", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(runExtractImageCli(["only-input"])).resolves.toEqual({ code: 1 });
      expect(error).toHaveBeenNthCalledWith(
        1,
        "Missing arguments: <input> <output> <x> <y> <width> <height>",
      );
      expect(error).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("Usage: node scripts/extract_image.mjs"),
      );
    } finally {
      error.mockRestore();
    }
  });

  it("returns successful results and reports runtime errors", async () => {
    const result = { outputAbs: "out.png" };
    const run = vi.fn(async () => result);
    await expect(runExtractImageCli(["args"], { run: run as never })).resolves.toEqual({
      code: 0,
      result,
    });
    expect(run).toHaveBeenCalledWith(["args"]);

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failures = [new Error("crop failed"), "raw failure"];
      for (const failure of failures) {
        await expect(
          runExtractImageCli([], {
            run: (async () => {
              throw failure;
            }) as never,
          }),
        ).resolves.toEqual({ code: 1 });
      }
      expect(error.mock.calls).toEqual([["crop failed"], ["raw failure"]]);
    } finally {
      error.mockRestore();
    }
  });
});

describe("extract_image CLI rejection handler", () => {
  it("logs Error and non-Error rejections from the entrypoint runner", async () => {
    const entryPath = fileURLToPath(
      new URL("../../scripts/extract_image.mjs", import.meta.url),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      for (const failure of [new Error("unexpected failure"), "raw failure"]) {
        await runIfMain([], {
          argv1: entryPath,
          run: async () => {
            throw failure;
          },
        });
      }

      expect(error.mock.calls).toEqual([["unexpected failure"], ["raw failure"]]);
      expect(exit.mock.calls).toEqual([[1], [1]]);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
