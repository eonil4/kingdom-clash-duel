import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  formatDim,
  parseArgs,
  parseDimension,
  parseExtensions,
  parseScalePercent,
  parseSortDir,
  renderMatrixSection,
  runIfMain,
  resolveFolderPaths,
  runMatrixCli,
  runMatrixGenerator,
  splitVsParts,
} from "../../scripts/generate-wiki-matrix.mjs";
import { WORKSPACE_ROOT } from "../../scripts/enemy-records.mjs";

sharp.cache(false);

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-matrix-"));
  dirs.push(dir);
  return dir;
}

async function tinyImage(file: string) {
  await sharp({ create: { width: 20, height: 10, channels: 3, background: "#000" } })
    .png()
    .toFile(file);
}

async function sampleFolder() {
  const dir = await tmpDir();
  await tinyImage(path.join(dir, "Alfa#Beta.png"));
  await tinyImage(path.join(dir, "Alfa#Gamma.webp"));
  await tinyImage(path.join(dir, "Alfa#Beta.jpg"));
  await fs.writeFile(path.join(dir, "nosep.png"), "");
  await fs.writeFile(path.join(dir, "notes.txt"), "");
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("matrix option parsers", () => {
  it("parses sort directions", () => {
    expect(parseSortDir("")).toBe("desc");
    expect(parseSortDir("asc")).toBe("asc");
    expect(parseSortDir("ascending")).toBe("asc");
    expect(parseSortDir("descending")).toBe("desc");
    expect(parseArgs(["folder", "--rows"]).rows).toBe("desc");
    expect(() => parseSortDir("sideways")).toThrow("Invalid sort direction");
  });

  it("parses scales and dimensions", () => {
    expect(parseScalePercent(undefined)).toBeUndefined();
    expect(parseScalePercent(null as unknown as string)).toBeUndefined();
    expect(parseScalePercent("")).toBeUndefined();
    expect(parseScalePercent("50%")).toBe(50);
    expect(parseScalePercent("0.5")).toBe(50);
    expect(parseScalePercent("0.5%")).toBe(0.5);
    expect(() => parseScalePercent("0")).toThrow("Invalid scale");
    expect(() => parseScalePercent("not-a-number")).toThrow("Invalid scale");
    expect(parseDimension(undefined, "width")).toBeUndefined();
    expect(parseDimension(null as unknown as string, "width")).toBeUndefined();
    expect(parseDimension("", "width")).toBeUndefined();
    expect(parseDimension("300px", "width")).toEqual({ value: 300, isPercent: false });
    expect(parseDimension("10.5px", "width")).toEqual({ value: 11, isPercent: false });
    expect(parseDimension("50%", "height")).toEqual({ value: 50, isPercent: true });
    expect(() => parseDimension("-5", "width")).toThrow("Invalid width");
    expect(formatDim({ value: 300, isPercent: false })).toBe("300px");
    expect(formatDim({ value: 50, isPercent: true })).toBe("50%");
    expect(formatDim(undefined)).toBe("");
  });

  it("parses extension lists", () => {
    expect(parseExtensions("")).toEqual([".jpg", ".png", ".webp"]);
    expect(parseExtensions("   ")).toEqual([".jpg", ".png", ".webp"]);
    expect(parseExtensions("png")).toEqual([".png"]);
    expect(parseExtensions(".PNG")).toEqual([".png"]);
    expect(parseExtensions("(.jpg|png)")).toEqual([".jpg", ".png"]);
    expect(parseExtensions(".(jpg|png)")).toEqual([".jpg", ".png"]);
    expect(parseExtensions("jpg,png")).toEqual([".jpg", ".png"]);
  });

  it("parses separator, sort, width/height, view and row-scroll options", () => {
    const args = parseArgs([
      "folder",
      "--separator",
      "_vs_",
      "--rows",
      "asc",
      "--columns=asc",
      "--width",
      "50%",
      "--height",
      "300px",
      "--max-height",
      "none",
      "--view",
      "clan",
      "--compact",
      "--no-slider",
    ]);

    expect(args).toMatchObject({
      folder: "folder",
      separator: "_vs_",
      rows: "asc",
      cols: "asc",
      width: { value: 50, isPercent: true },
      height: { value: 300, isPercent: false },
      maxHeight: "none",
      view: "clan",
      compact: true,
      slider: false,
    });
  });

  it("parses aliases, equals forms, and help", () => {
    expect(
      parseArgs([
        "folder",
        "--separator=",
        "--rows=asc",
        "--cols",
        "asc",
        "--view=enemies",
      ]),
    ).toMatchObject({
      separator: "#",
      rows: "asc",
      cols: "asc",
      view: "enemies",
    });

    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    });
    try {
      expect(() => parseArgs(["--help"])).toThrow("exit");
      expect(error).toHaveBeenCalled();
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      error.mockRestore();
      exit.mockRestore();
    }
    expect(parseArgs(["folder", "--cols=desc"]).cols).toBe("desc");
    expect(parseArgs(["folder", "--columns", "asc"]).cols).toBe("asc");
  });

  it("uses documented fallbacks when option values are missing or empty", () => {
    expect(parseArgs(["folder", "--view"]).view).toBe("both");
    expect(parseArgs(["folder", "--view="]).view).toBe("both");
    expect(parseArgs(["folder", "--separator"]).separator).toBe("#");
    expect(parseArgs(["folder", "--max-height"]).maxHeight).toBe("90vh");
    expect(parseArgs(["folder", "--max-height="]).maxHeight).toBe("90vh");
  });

  it("parses the remaining CLI aliases and ignores the option terminator", () => {
    expect(
      parseArgs([
        "--",
        "folder",
        "--percentage",
        "25",
        "-w=40.5",
        "-h=50%",
        "--rowScroll",
        "--zoom",
        "--no-compact",
        "--frame=false",
        "--maxHeight=0",
      ]),
    ).toMatchObject({
      folder: "folder",
      scale: 25,
      width: { value: 41, isPercent: false },
      height: { value: 50, isPercent: true },
      rowScroll: true,
      slider: true,
      compact: false,
      frame: false,
      maxHeight: "0",
    });
  });

  it("splits exactly two non-empty sides around the configured separator", () => {
    expect(splitVsParts("Clan#Enemy", "#")).toEqual({
      clan: "Clan",
      enemy: "Enemy",
      left: "Clan",
      right: "Enemy",
    });
    expect(splitVsParts("#Enemy", "#")).toBeUndefined();
    expect(splitVsParts("Clan#", "#")).toBeUndefined();
    expect(splitVsParts("Clan#Enemy#Extra", "#")).toBeUndefined();
    expect(splitVsParts("Clan_vs_Enemy", "_vs_")?.enemy).toBe("Enemy");
  });

  it("rejects folders outside the workspace", () => {
    expect(resolveFolderPaths("data").rel).toBe("data");
    expect(() => resolveFolderPaths(WORKSPACE_ROOT)).toThrow("inside the workspace root");
    expect(() => resolveFolderPaths(os.tmpdir())).toThrow("inside the workspace root");
  });
});

describe("runMatrixGenerator", () => {
  it("renders linked H3 row titles and table fragments without a document wrapper", async () => {
    const dir = await sampleFolder();
    const result = await runMatrixGenerator(parseArgs([dir]));

    expect(result.empty).toBeUndefined();
    expect(result.sections).toEqual(["Enemies", "Clan"]);
    expect(result.enemies).toBe(2);
    expect(result.clans).toBe(1);
    expect(result.totalDuels).toBe(3);
    expect(result.skipped).toBe(1);
    expect(result.initialPercent).toBe(100);

    const html = await fs.readFile(result.outputPath, "utf8");
    expect(html).not.toMatch(/<!doctype html>|<html\b|<body\b/i);
    expect(html).not.toContain("<h2>");
    expect(html).not.toContain("zoom-toolbar");
    expect(html).toContain('<h3 id="row-alfa"><a href="#row-alfa">Alfa</a></h3>');
    expect(html).toContain("data-orig-w");
    expect(html).toContain("Alfa%23Beta");
  });

  it("sorts row and column labels numerically in ascending order", async () => {
    const dir = await tmpDir();
    await tinyImage(path.join(dir, "Clan10#Enemy10.png"));
    await tinyImage(path.join(dir, "Clan2#Enemy2.png"));
    await tinyImage(path.join(dir, "Clan10#Enemy2.png"));

    const result = await runMatrixGenerator(
      parseArgs([dir, "png", "--rows", "asc", "--cols", "asc"]),
    );
    const enemy2 = result.html.indexOf('<h3 id="row-enemy2">');
    const enemy10 = result.html.indexOf('<h3 id="row-enemy10">');
    const clan2 = result.html.indexOf("<sub><b>Clan2</b>");
    const clan10 = result.html.indexOf("<sub><b>Clan10</b>");

    expect(enemy2).toBeGreaterThanOrEqual(0);
    expect(enemy2).toBeLessThan(enemy10);
    expect(clan2).toBeGreaterThanOrEqual(0);
    expect(clan2).toBeLessThan(clan10);
  });

  it("prefers WebP over PNG and JPG for duplicate duels", async () => {
    const dir = await tmpDir();
    await tinyImage(path.join(dir, "Clan#Enemy.jpg"));
    await tinyImage(path.join(dir, "Clan#Enemy.png"));
    await tinyImage(path.join(dir, "Clan#Enemy.webp"));

    const result = await runMatrixGenerator(
      parseArgs([dir, "jpg", "png", "webp", "--view", "enemy"]),
    );

    expect(result.totalDuels).toBe(3);
    expect(result.html).toContain("Clan%23Enemy.webp");
    expect(result.html).not.toContain("Clan%23Enemy.png");
    expect(result.html).not.toContain("Clan%23Enemy.jpg");
  });

  it("uses JPEG priority over unsupported image extensions", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "Clan#Enemy.jpeg"), "not an image");
    await fs.writeFile(path.join(dir, "Clan#Enemy.gif"), "not an image");
    await fs.writeFile(path.join(dir, "Clan#Enemy.jpg"), "not an image");

    const result = await runMatrixGenerator(
      parseArgs([dir, "jpeg", "jpg", "gif", "--view", "enemy"]),
    );

    expect(result.totalDuels).toBe(3);
    const selectedJpeg = ["Clan%23Enemy.jpeg", "Clan%23Enemy.jpg"].filter((file) =>
      result.html.includes(file),
    );
    expect(selectedJpeg).toHaveLength(1);
    expect(result.html).not.toContain("Clan%23Enemy.gif");
  });

  it("decodes reserved filename escapes in labels and alt text, not image URLs", async () => {
    const dir = await tmpDir();
    const filename = "Khranitel%27_SF#Boss%7C1.png";
    await tinyImage(path.join(dir, filename));
    const result = await runMatrixGenerator(
      parseArgs([dir, "png", "--view", "enemy", "--scale", "50"]),
    );

    expect(result.html).toContain('<h3 id="row-boss-1"><a href="#row-boss-1">Boss|1</a></h3>');
    expect(result.html).toContain("<sub><b>Khranitel'_SF</b></sub>");
    expect(result.html).toContain('alt="Khranitel\'_SF#Boss|1"');
    expect(result.html).toContain("Khranitel%2527_SF%23Boss%257C1.png");
  });

  it("renders a single table with and without the frame", async () => {
    const dir = await sampleFolder();
    const framed = await runMatrixGenerator(parseArgs([dir, "--single-table", "--no-slider"]));
    expect(framed.html).not.toContain("zoom-toolbar");
    expect(framed.html).toContain('scope="row"');
    expect(framed.html).toContain("max-height: 90vh;");

    const unframed = await runMatrixGenerator(
      parseArgs([dir, "--single-table", "--no-slider", "--no-frame"]),
    );
    expect(unframed.html).not.toContain("max-height: 90vh;");
  });

  it("covers compact rows, max-height and a clan-only view", async () => {
    const dir = await sampleFolder();
    const compact = await runMatrixGenerator(
      parseArgs([dir, "--compact", "--view", "clan"]),
    );
    expect(compact.sections).toEqual(["Clan"]);
    expect(compact.html).toContain('<h3 id="row-alfa"><a href="#row-alfa">Alfa</a></h3>');
    expect(compact.html).not.toContain("<h2>");
    expect(compact.html).not.toContain("row-gamma");

    const sized = await runMatrixGenerator(
      parseArgs([dir, "--single-table", "--max-height", "300px"]),
    );
    expect(sized.html).toContain("max-height: 300px;");

    const zeroHeight = await runMatrixGenerator(
      parseArgs([dir, "--single-table", "--max-height", "0"]),
    );
    expect(zeroHeight.html).not.toContain("max-height:");
  });

  it("derives the initial display size from width, height and scale without a zoom toolbar", async () => {
    const dir = await sampleFolder();
    const byWidth = await runMatrixGenerator(parseArgs([dir, "--width", "10px"]));
    expect(byWidth.initialPercent).toBe(50);
    expect(byWidth.html).toContain('width="10"');
    const byHeight = await runMatrixGenerator(parseArgs([dir, "--height", "5px"]));
    expect(byHeight.initialPercent).toBe(50);
    const byScale = await runMatrixGenerator(parseArgs([dir, "--scale", "40%"]));
    expect(byScale.initialPercent).toBe(40);
    expect(byWidth.html).not.toContain("Reset (50%)");
    expect(byWidth.html).not.toContain("zoom-toolbar");
  });

  it("resolves proportional dimensions expressed as percentages", async () => {
    const dir = await tmpDir();
    await tinyImage(path.join(dir, "Clan#Enemy.png"));

    const widthOnly = await runMatrixGenerator(
      parseArgs([dir, "png", "--view", "enemy", "--width", "50%"]),
    );
    expect(widthOnly.html).toMatch(/<img[^>]*\swidth="10"[^>]*>/);
    expect(widthOnly.html).not.toMatch(/<img[^>]*\sheight="/);

    const heightOnly = await runMatrixGenerator(
      parseArgs([dir, "png", "--view", "enemy", "--height", "50%"]),
    );
    expect(heightOnly.html).toMatch(/<img[^>]*\swidth="10"\sheight="5"/);

    const both = await runMatrixGenerator(
      parseArgs([dir, "png", "--view", "enemy", "--width", "50%", "--height", "25%"]),
    );
    expect(both.html).toMatch(/<img[^>]*\swidth="10"\sheight="3"/);
  });

  it("covers explicit dimensions, extension filters and enemy-only views", async () => {
    const dir = await sampleFolder();
    const sized = await runMatrixGenerator(
      parseArgs([dir, "--width", "300", "--height", "600", "--view", "enemy"]),
    );
    expect(sized.sections).toEqual(["Enemies"]);
    expect(sized.html).toContain('width="300" height="600"');

    const pngOnly = await runMatrixGenerator(parseArgs([dir, "png"]));
    expect(pngOnly.totalDuels).toBe(1);

    const noFrame = await runMatrixGenerator(
      parseArgs([dir, "--single-table", "--no-frame", "--max-height", "none"]),
    );
    expect(noFrame.html).not.toContain("max-height:");
  });

  it("reports an empty result when no file matches the separator", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "noduel.png"), "");
    const result = await runMatrixGenerator(parseArgs([dir]));
    expect(result).toEqual({ empty: true, targetFolder: dir });
  });

  it("uses fallback image dimensions for unreadable duel files and skips extra separators", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "Clan#Enemy.png"), "not an image");
    await fs.writeFile(path.join(dir, "Clan#Enemy#Extra.png"), "not a duel name");

    const result = await runMatrixGenerator(
      parseArgs([dir, "png", "--view", "enemy", "--scale", "50"]),
    );

    expect(result.enemies).toBe(1);
    expect(result.clans).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.html).toContain("width=\"473\"");
    expect(result.html).toContain('width="50%"');
    expect(result.html).toContain("Clan");
  });

  it("ignores metadata without positive width and height", async () => {
    for (const dimensions of [
      { width: 0, height: 10 },
      { width: 10, height: 0 },
    ]) {
      const dir = await tmpDir();
      await fs.writeFile(path.join(dir, "Clan#Enemy.png"), "placeholder");
      const sharpFactory = vi.fn(() => ({
        metadata: async () => dimensions,
      }));

      const result = await runMatrixGenerator(
        parseArgs([dir, "png", "--view", "enemy"]),
        { sharpFactory: sharpFactory as never },
      );

      expect(result.html).toContain('data-orig-w="473"');
      expect(sharpFactory).toHaveBeenCalledOnce();
    }
  });

  it("renders empty cells for sparse duel matrices in row-scroll and single-table modes", async () => {
    const dir = await tmpDir();
    await tinyImage(path.join(dir, "ClanA#Enemy1.png"));
    await tinyImage(path.join(dir, "ClanB#Enemy2.png"));

    const rowScroll = await runMatrixGenerator(parseArgs([dir, "png"]));
    expect(rowScroll.html.match(/<td[^>]*><\/td>/g)).toHaveLength(4);

    const singleTable = await runMatrixGenerator(
      parseArgs([dir, "png", "--single-table", "--no-frame"]),
    );
    expect(singleTable.html.match(/<td[^>]*><\/td>/g)).toHaveLength(4);
  });

  it("renders missing metadata and sparse rows with fallback dimensions", () => {
    const matrixMap = new Map([
      ["Measured row", new Map([["Target", "Unmeasured.png"]])],
    ]);
    const common = {
      title: "sparse section",
      rows: ["Measured row", "Missing map row"],
      cols: ["Target"],
      matrixMap,
      baseUrl: "",
      metaMap: new Map(),
      fallbackColW: 0,
      origFallbackColW: 0,
    };

    const rowScroll = renderMatrixSection({
      ...common,
      args: parseArgs(["folder", "--width", "50%", "--height", "25%"]),
    });
    expect(rowScroll).toContain('<img src="/Unmeasured.png" alt="Unmeasured" />');
    expect(rowScroll).toContain('data-orig-w="0"');
    expect(rowScroll).not.toContain('width="0"');

    const singleTable = renderMatrixSection({
      ...common,
      args: parseArgs(["folder", "--single-table", "--width", "50%", "--height", "25%"]),
    });
    expect(singleTable).toContain('<img src="/Unmeasured.png" alt="Unmeasured" />');
    expect(singleTable).toContain('data-orig-w="0"');

    const fixedDimensions = renderMatrixSection({
      ...common,
      args: parseArgs(["folder", "--single-table", "--width", "8px", "--height", "4px"]),
    });
    expect(fixedDimensions).toContain('width="8" height="4"');
  });

  it("skips compact rows with no matching columns", () => {
    const html = renderMatrixSection({
      title: "empty section",
      rows: ["No images"],
      cols: ["Enemy"],
      matrixMap: new Map(),
      baseUrl: "",
      metaMap: new Map(),
      args: parseArgs(["folder", "--compact"]),
      fallbackColW: 473,
      origFallbackColW: 473,
    });

    expect(html).toBe("");
  });
});

describe("runMatrixCli", () => {
  it("prints a summary for generated matrices", async () => {
    const dir = await sampleFolder();
    const logs: string[] = [];
    const { code, result } = await runMatrixCli([dir], {
      log: (line) => logs.push(String(line)),
    });
    expect(code).toBe(0);
    expect(result?.sections).toEqual(["Enemies", "Clan"]);
    expect(logs.join("\n")).toContain("Successfully generated");
    expect(logs.join("\n")).toContain("Mode: row-scroll");

    const sizedLogs: string[] = [];
    await runMatrixCli([dir, "--width", "20px", "--height", "30px"], {
      log: (line) => sizedLogs.push(String(line)),
    });
    expect(sizedLogs.join("\n")).toContain("width=20px, height=30px");

    const widthOnlyLogs: string[] = [];
    await runMatrixCli([dir, "--width", "20px"], {
      log: (line) => widthOnlyLogs.push(String(line)),
    });
    expect(widthOnlyLogs.join("\n")).toContain("Scale / Size: width=20px");

    const heightOnlyLogs: string[] = [];
    await runMatrixCli([dir, "--height", "30px"], {
      log: (line) => heightOnlyLogs.push(String(line)),
    });
    expect(heightOnlyLogs.join("\n")).toContain("Scale / Size: height=30px");

    const scaledLogs: string[] = [];
    await runMatrixCli([dir, "--scale", "40"], {
      log: (line) => scaledLogs.push(String(line)),
    });
    expect(scaledLogs.join("\n")).toContain("Scale / Size: 40%");

    const singleTableLogs: string[] = [];
    await runMatrixCli([dir, "--single-table"], {
      log: (line) => singleTableLogs.push(String(line)),
    });
    expect(singleTableLogs.join("\n")).toContain("Mode: single-table");

    const cleanDir = await tmpDir();
    await tinyImage(path.join(cleanDir, "Clan#Enemy.png"));
    const cleanLogs: string[] = [];
    await runMatrixCli([cleanDir, "png"], {
      log: (line) => cleanLogs.push(String(line)),
    });
    expect(cleanLogs.join("\n")).not.toContain("Skipped files");
  });

  it("runs the CLI entry point and reports rejected matrix generation", async () => {
    const dir = await sampleFolder();
    const entryPath = fileURLToPath(
      new URL("../../scripts/generate-wiki-matrix.mjs", import.meta.url),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      await runIfMain([dir], { argv1: path.join(dir, "not-the-entrypoint.mjs") });
      expect(exit).not.toHaveBeenCalled();

      await runIfMain([dir], { argv1: entryPath });
      expect(exit).toHaveBeenCalledWith(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Successfully generated"));

      await runIfMain([dir, "--rows", "sideways"], { argv1: entryPath });
      await runIfMain([], {
        argv1: entryPath,
        run: async () => {
          throw "raw matrix failure";
        },
      });

      expect(error.mock.calls).toEqual([
        ["An error occurred: Invalid sort direction: \"sideways\" (use asc|desc)"],
        ["An error occurred: raw matrix failure"],
      ]);
      expect(exit.mock.calls).toEqual([[0], [1], [1]]);
    } finally {
      error.mockRestore();
      log.mockRestore();
      exit.mockRestore();
    }
  });

  it("returns code 1 without a folder and 0 for empty folders", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runMatrixCli([])).toEqual({ code: 1 });
    expect(error).toHaveBeenCalled();

    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "noduel.png"), "");
    const logs: string[] = [];
    const empty = await runMatrixCli([dir], { log: (line) => logs.push(String(line)) });
    expect(empty.code).toBe(0);
    expect(logs[0]).toContain("No duel images");
  });
});
