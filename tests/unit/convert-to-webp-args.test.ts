import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  parseArgs,
  runConvertToWebp,
  runConvertToWebpCli,
} from "../../scripts/llm/convert-to-webp.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-webp-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("convert-to-webp parseArgs", () => {
  it("defaults to a real run", () => {
    expect(parseArgs([])).toEqual({ dryRun: false });
  });

  it("accepts --dry-run and ignores unknown args", () => {
    expect(parseArgs(["--dry-run", "x", "--other"])).toEqual({ dryRun: true });
  });
});

describe("runConvertToWebp", () => {
  const row = (dir: string, originalFileName: string, canonicalKey: string, entry = {}) => ({
    folderAbs: dir,
    canonicalKey,
    originalFileName,
    entry,
  });

  it("converts mapped sources that are missing their canonical target", async () => {
    const dir = await tmpDir();
    const source = path.join(dir, "old.png");
    await fs.writeFile(source, "");
    const write = vi.fn(async () => {});

    const stats = await runConvertToWebp({
      rows: [row(dir, "old.png", "000_000_005-Name.webp")],
      write,
    });

    expect(stats).toEqual({ planned: 1, skipped: 0, missing: 0 });
    expect(write).toHaveBeenCalledWith(source, path.join(dir, "000_000_005-Name.webp"));
  });

  it("does not write in dry-run mode", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "old.png"), "");
    const write = vi.fn(async () => {});

    const stats = await runConvertToWebp({
      dryRun: true,
      rows: [row(dir, "old.png", "000_000_005-Name.webp")],
      write,
    });

    expect(stats).toEqual({ planned: 1, skipped: 0, missing: 0 });
    expect(write).not.toHaveBeenCalled();
  });

  it("counts missing metadata, missing sources and existing targets", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "src.png"), "");
    await fs.writeFile(path.join(dir, "z.webp"), "");

    const stats = await runConvertToWebp({
      rows: [
        row(dir, "", "a.webp"),
        row(dir, "missing.png", "b.webp"),
        row(dir, "src.png", "z.webp"),
        row(dir, "", "c.webp", { originalFileName: "from-entry.png" }),
        row(dir, null as unknown as string, "d.webp"),
      ],
      write: vi.fn(async () => {}),
    });

    expect(stats).toEqual({ planned: 0, skipped: 1, missing: 4 });
  });

  it("loads mapped rows when none are passed and uses the row source fallback", async () => {
    const dir = await tmpDir();
    const source = path.join(dir, "entry-source.png");
    await fs.writeFile(source, "");
    const loadRows = vi.fn(async () => [
      row(dir, "", "000_000_005-Name.webp", { originalFileName: "entry-source.png" }),
    ]);
    const write = vi.fn(async () => {});

    await expect(
      runConvertToWebp({
        dryRun: true,
        loadRows,
        access: async (filePath: string) => {
          if (filePath === source) return;
          throw new Error("not found");
        },
        write,
      }),
    ).resolves.toEqual({ planned: 1, skipped: 0, missing: 0 });

    expect(loadRows).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it("propagates conversion failures instead of reporting a successful plan", async () => {
    const dir = await tmpDir();
    const source = path.join(dir, "source.png");
    await fs.writeFile(source, "");

    await expect(
      runConvertToWebp({
        rows: [row(dir, "source.png", "000_000_005-Name.webp")],
        write: vi.fn(async () => {
          throw new Error("conversion failed");
        }),
      }),
    ).rejects.toThrow("conversion failed");
  });

  it("reports dry-run and normal CLI summaries", async () => {
    const dryRunLogs: string[] = [];
    await runConvertToWebpCli(["--dry-run"], {
      rows: [],
      log: (line: unknown) => dryRunLogs.push(String(line)),
    });
    expect(dryRunLogs).toEqual([
      "Dry-run: 0 would convert, 0 already exist, 0 skipped (missing data/files).",
    ]);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await runConvertToWebpCli([], { rows: [] });
    expect(log).toHaveBeenCalledWith("Done: 0 converted, 0 already existed, 0 skipped.");
  });

  it("runs the direct CLI and reports a failed map load", async () => {
    const entry = fileURLToPath(new URL("../../scripts/llm/convert-to-webp.mjs", import.meta.url));
    const originalArgv = process.argv;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [process.execPath, entry, "--dry-run"];

    try {
      vi.resetModules();
      vi.doMock("../../scripts/enemy-records.mjs", () => ({
        collectEnemyEntriesFromMap: () => [],
        loadEnemyMap: async () => ({}),
        WORKSPACE_ROOT: process.cwd(),
      }));
      await import("../../scripts/llm/convert-to-webp.mjs");
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith(
          "Dry-run: 0 would convert, 0 already exist, 0 skipped (missing data/files).",
        ),
      );
      vi.doUnmock("../../scripts/enemy-records.mjs");

      vi.resetModules();
      process.argv = [process.execPath, entry];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
      vi.doMock("../../scripts/enemy-records.mjs", () => ({
        collectEnemyEntriesFromMap: () => [],
        loadEnemyMap: async () => {
          throw new Error("map unavailable");
        },
        WORKSPACE_ROOT: process.cwd(),
      }));

      try {
        await import("../../scripts/llm/convert-to-webp.mjs");
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
        expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: "map unavailable" }));
      } finally {
        vi.doUnmock("../../scripts/enemy-records.mjs");
        exit.mockRestore();
        error.mockRestore();
      }
    } finally {
      process.argv = originalArgv;
      vi.doUnmock("../../scripts/enemy-records.mjs");
    }
  });
});
