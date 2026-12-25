import { describe, expect, it, vi } from "vitest";
import path from "path";

describe("convert-text-to-latin entrypoint", () => {
  it("prints artifacts when invoked with a name", async () => {
    const previousArgv = process.argv;
    process.argv = [
      process.argv[0] ?? "node",
      path.resolve("scripts/ocr/convert-text-to-latin.mjs"),
      "Babka",
    ];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/convert-text-to-latin.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('"latinRaw"')));
      expect(exit).not.toHaveBeenCalled();
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      vi.resetModules();
    }
  });

  it("exits with a usage error when invoked without a name", async () => {
    const previousArgv = process.argv;
    process.argv = [
      process.argv[0] ?? "node",
      path.resolve("scripts/ocr/convert-text-to-latin.mjs"),
    ];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/convert-text-to-latin.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });

  it("reports output failures from the entrypoint handler", async () => {
    const previousArgv = process.argv;
    process.argv = [
      process.argv[0] ?? "node",
      path.resolve("scripts/ocr/convert-text-to-latin.mjs"),
      "Babka",
    ];
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => {
      throw new Error("stdout unavailable");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await import("../../scripts/ocr/convert-text-to-latin.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "stdout unavailable" }),
      );
    } finally {
      process.argv = previousArgv;
      exit.mockRestore();
      log.mockRestore();
      error.mockRestore();
      vi.resetModules();
    }
  });
});
