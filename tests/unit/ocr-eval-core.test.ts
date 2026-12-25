import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  evaluateFixture,
  evaluateRows,
  levenshtein,
  normalizeForCompare,
  parseEvalArgs,
  reportEvaluation,
  runOcrEval,
  similarity,
} from "../../scripts/ocr/ocr-eval.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-ocr-eval-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("normalizeForCompare", () => {
  it("normalizes missing values to an empty string", () => {
    expect(normalizeForCompare(null as unknown as string)).toBe("");
    expect(normalizeForCompare(undefined as unknown as string)).toBe("");
  });

  it("normalizes case, punctuation, and repeated whitespace", () => {
    expect(normalizeForCompare("  Alpha_Name!!  Beta  ")).toBe("alpha name beta");
  });
});

describe("name similarity", () => {
  it("handles identical, empty, inserted, deleted, and replaced characters", () => {
    expect(levenshtein("", "")).toBe(0);
    expect(levenshtein("", "abc")).toBe(3);
    expect(levenshtein("abc", "")).toBe(3);
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(similarity("", "")).toBe(1);
    expect(similarity("same", "same")).toBe(1);
    expect(similarity("abc", "xyz")).toBe(0);
  });
});

describe("parseEvalArgs", () => {
  it("parses labels, limits and verbose mode while ignoring unknown flags", () => {
    expect(
      parseEvalArgs(
        ["--labels", "custom.json", "--limit", "3", "--verbose", "--other"],
        "default.json",
      ),
    ).toEqual({
      labels: "custom.json",
      limit: 3,
      verbose: true,
    });
  });
});

describe("evaluateRows", () => {
  it("returns zeroed metrics for an empty fixture", () => {
    expect(evaluateRows([], { verbose: true })).toEqual({
      samples: 0,
      nameOk: 0,
      namePct: "0",
      similarityPct: "0.0",
      powerOk: 0,
      powerPct: "0",
      failureLines: [],
      groups: [],
    });
  });

  it("labels missing OCR power as unknown in failure summaries", () => {
    const summary = evaluateRows([
      {
        item: { name: "Expected", power: 42, path: "Screenshot_1.png" },
        actual: "Different",
      },
    ]);

    expect(summary.failureLines).toHaveLength(1);
    expect(summary.failureLines[0]).toContain("power ?");
  });

  it("calculates exact matches and separates hinted from OCR-only samples", () => {
    const summary = evaluateRows(
      [
        {
          item: { name: "Alpha Name", power: 42, path: "001_234_567-Name%5CMAG.webp" },
          actual: "alpha_name",
          power: 42,
          note: "hinted sample",
        },
        {
          item: { name: "Expected", power: 99, path: "Screenshot.png" },
          actual: "Wrong",
          power: 1,
          note: "OCR sample",
        },
      ],
      { verbose: true },
    );

    expect(summary).toMatchObject({
      samples: 2,
      nameOk: 1,
      powerOk: 1,
      groups: [
        { label: "hinted", n: 1, exact: 1, similarityPct: "100.0" },
        { label: "ocr-only", n: 1, exact: 0 },
      ],
    });
    expect(summary.failureLines).toHaveLength(2);
    expect(summary.failureLines[0]).toContain("(hinted sample)");
    expect(summary.failureLines[1]).toContain("power 1");
    expect(summary.failureLines[1]).toContain("(OCR sample)");
  });

  it("omits successful rows from non-verbose failure summaries", () => {
    const summary = evaluateRows([
      {
        item: { name: "Expected", power: 42, path: "Screenshot.png" },
        actual: "Expected",
        power: 42,
      },
    ]);

    expect(summary.failureLines).toEqual([]);
    expect(summary.groups).toMatchObject([{ label: "ocr-only", exact: 1 }]);
  });
});

describe("reportEvaluation", () => {
  it("prints failure lines, metrics, and non-empty group details", () => {
    const summary = evaluateRows(
      [
        {
          item: { name: "Expected", power: 42, path: "Screenshot.png" },
          actual: "Different",
          power: 1,
        },
      ],
      { verbose: true },
    );
    const lines: string[] = [];

    reportEvaluation(summary, (line) => lines.push(String(line)));

    expect(lines).toContain("");
    expect(lines).toContain("samples: 1");
    expect(lines).toContain("name exact: 0/1 (0%)");
    expect(lines.some((line) => line.startsWith("ocr-only"))).toBe(true);
    expect(lines[0]).toContain("expected=");
  });

  it("uses the console logger when no logger is supplied", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      reportEvaluation(evaluateRows([]));
      expect(log).toHaveBeenCalledWith("samples: 0");
      expect(log).toHaveBeenCalledWith("power exact: 0/0 (0%)");
    } finally {
      log.mockRestore();
    }
  });
});

describe("evaluateFixture", () => {
  it("records non-Error failures as text and still disposes the strategy", async () => {
    const root = await tmpDir();
    const calls: string[] = [];
    const strategy = {
      prepare: vi.fn(async () => calls.push("prepare")),
      dispose: vi.fn(async () => calls.push("dispose")),
      extract: vi.fn(async () => {
        throw "OCR worker rejected";
      }),
    };

    const rows = await evaluateFixture({
      labels: {
        images: [{ path: "sample.png", name: "Opponent", power: 42 }],
      },
      strategy,
      root,
    });

    expect(rows).toEqual([
      expect.objectContaining({
        actual: "",
        power: undefined,
        note: "OCR worker rejected",
      }),
    ]);
    expect(calls).toEqual(["prepare", "dispose"]);
  });

  it("uses the display name when the strategy has no Latin name", async () => {
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi.fn(async () => ({
        record: { name: "Native Name", power: 42 },
      })),
    };

    const rows = await evaluateFixture({
      labels: {
        images: [{ path: "sample.png", name: "Native Name", power: 42 }],
      },
      strategy,
      root: await tmpDir(),
    });

    expect(rows).toEqual([
      {
        item: { path: "sample.png", name: "Native Name", power: 42 },
        actual: "Native Name",
        power: 42,
      },
    ]);
  });

  it("records skips and always disposes the strategy", async () => {
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi.fn(async () => ({ skip: true, reason: "missing crop" })),
    };

    const rows = await evaluateFixture({
      labels: {
        images: [
          { path: "first.png", name: "First", power: 1 },
          { path: "second.png", name: "Second", power: 2 },
        ],
      },
      limit: 1,
      strategy,
      root: await tmpDir(),
    });

    expect(rows).toEqual([
      expect.objectContaining({ actual: "", power: undefined, note: "missing crop" }),
    ]);
    expect(strategy.extract).toHaveBeenCalledOnce();
    expect(strategy.dispose).toHaveBeenCalledOnce();
  });

  it("uses the Latin name and records Error messages", async () => {
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi
        .fn()
        .mockResolvedValueOnce({ record: { name: "Native", nameLatin: "Latin", power: 42 } })
        .mockRejectedValueOnce(new Error("worker failed")),
    };
    const rows = await evaluateFixture({
      labels: {
        images: [
          { path: "first.png", name: "Latin", power: 42 },
          { path: "second.png", name: "Expected", power: 1 },
        ],
      },
      strategy,
      root: await tmpDir(),
    });

    expect(rows).toEqual([
      expect.objectContaining({ actual: "Latin", power: 42 }),
      expect.objectContaining({ actual: "", power: undefined, note: "worker failed" }),
    ]);
    expect(strategy.dispose).toHaveBeenCalledOnce();
  });
});

describe("runOcrEval", () => {
  it("loads JSON labels from disk and reports an empty sample set", async () => {
    const root = await tmpDir();
    const labelsPath = path.join(root, "labels.json");
    await fs.writeFile(labelsPath, JSON.stringify({ images: [] }));
    const calls: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const result = await runOcrEval(["--labels", labelsPath, "--verbose"], {
        defaultLabels: "unused.json",
        makeStrategy: () => ({
          prepare: async () => calls.push("prepare"),
          dispose: async () => calls.push("dispose"),
          extract: vi.fn(),
        }),
        root,
      });

      expect(result).toEqual({ rows: [], summary: undefined });
      expect(calls).toEqual(["prepare", "dispose"]);
      expect(log).toHaveBeenCalledWith("no samples matched (check --labels/--limit)");
    } finally {
      log.mockRestore();
    }
  });

  it("evaluates and reports non-empty injected fixtures", async () => {
    const log: string[] = [];
    const strategy = {
      prepare: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      extract: vi.fn(async () => ({
        record: { name: "Native", nameLatin: "Expected", power: 42 },
      })),
    };

    const result = await runOcrEval([], {
      defaultLabels: "unused.json",
      loadLabels: async () => ({
        images: [{ path: "Screenshot.png", name: "Expected", power: 42 }],
      }),
      makeStrategy: () => strategy,
      log: (line) => log.push(String(line)),
      root: await tmpDir(),
    });

    expect(result.summary).toMatchObject({ samples: 1, nameOk: 1, powerOk: 1 });
    expect(log).toContain("samples: 1");
    expect(log).toContain("name exact: 1/1 (100%)");
    expect(strategy.dispose).toHaveBeenCalledOnce();
  });
});
