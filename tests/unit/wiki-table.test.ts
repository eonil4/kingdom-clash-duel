import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "node:url";
import {
  generateWikiTable,
  parseExtensions,
  resolveFolderPaths,
  runIfMain,
  runWikiTableCli,
} from "../../scripts/generate-wiki-table.mjs";
import { escapeHtml } from "../../scripts/html-document.mjs";
import { WORKSPACE_ROOT } from "../../scripts/enemy-records.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-table-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("generateWikiTable", () => {
  it("writes a table fragment with linked H3 titles for matching extensions", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "b.webp"), "");
    await fs.writeFile(path.join(dir, "a.webp"), "");
    await fs.writeFile(path.join(dir, "c.png"), "");

    const result = generateWikiTable(dir, ".webp");
    expect(result).toMatchObject({ empty: false, images: 2 });
    const html = await fs.readFile(result.outputPath, "utf8");
    expect(html.trimStart()).toMatch(/^<table>/);
    expect(html).not.toMatch(/<!doctype html>|<html\b|<body\b/i);
    expect(html).toContain('<h3 id="img-a"><a href="#img-a">a</a></h3>');
    expect(html).toContain("a.webp");
    expect(html).not.toContain("c.png");
  });

  it("decodes reserved filename escapes for labels but leaves image URLs encoded", async () => {
    const dir = await tmpDir();
    const filename = "006_817_382-Khranitel%27%7C_SF.webp";
    await fs.writeFile(path.join(dir, filename), "");

    const result = generateWikiTable(dir, ".webp");
    const html = await fs.readFile(result.outputPath, "utf8");

    expect(html).toContain(
      `<h3 id="img-006-817-382-khranitel-sf"><a href="#img-006-817-382-khranitel-sf">006_817_382-Khranitel'|_SF</a></h3>`,
    );
    expect(html).toContain('alt="006_817_382-Khranitel\'|_SF"');
    expect(html).toContain("006_817_382-Khranitel%2527%257C_SF.webp");
  });

  it("joins multiple extensions and reports empty folders", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.jpg"), "");
    await fs.writeFile(path.join(dir, "c.png"), "");
    expect(generateWikiTable(dir, "jpg,png")).toMatchObject({ empty: false, images: 2 });

    const empty = generateWikiTable(await tmpDir(), ".webp");
    expect(empty).toMatchObject({ empty: true, extensions: [".webp"] });
  });
});

describe("runWikiTableCli", () => {
  it("prints results for valid folders and reports usage/errors", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.webp"), "");
    await fs.writeFile(path.join(dir, "b.jpg"), "");
    await fs.writeFile(path.join(dir, "c.png"), "");
    const ok = runWikiTableCli([dir, "webp"]);
    expect(ok.outputPath).toContain("index.html");
    expect(log.mock.calls.some(([line]) => String(line).includes("Successfully generated"))).toBe(
      true,
    );

    const multipleExtensions = runWikiTableCli([dir, "jpg", "png"]);
    expect(multipleExtensions).toMatchObject({ empty: false, images: 2 });

    const empty = runWikiTableCli([await tmpDir(), "webp"]);
    expect(empty).toMatchObject({ empty: true });

    expect(runWikiTableCli([])).toEqual({ usage: true });

    const missing = runWikiTableCli([path.join(WORKSPACE_ROOT, "no-such-folder-xyz"), "webp"]);
    expect(missing.error).toBeTruthy();
    expect(error).toHaveBeenCalled();
  });

  it("runs main only when this module is the process entry point", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.webp"), "");
    const entryPath = fileURLToPath(
      new URL("../../scripts/generate-wiki-table.mjs", import.meta.url),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      runIfMain([dir, "webp"], path.join(dir, "not-the-entrypoint.mjs"));
      expect(exit).not.toHaveBeenCalled();

      runIfMain([dir, "webp"], entryPath);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Successfully generated"));

      runIfMain([], entryPath);
      runIfMain([path.join(WORKSPACE_ROOT, "missing-cli-folder"), "webp"], entryPath);

      expect(error).toHaveBeenCalledWith("Error: Please provide the folder path!");
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("An error occurred while processing the folder:"),
      );
      expect(exit.mock.calls).toEqual([[1], [1]]);
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });
});

describe("parseExtensions", () => {
  it("defaults to .webp for empty input", () => {
    expect(parseExtensions("")).toEqual([".webp"]);
    expect(parseExtensions("   ")).toEqual([".webp"]);
  });

  it("normalises single extensions", () => {
    expect(parseExtensions("webp")).toEqual([".webp"]);
    expect(parseExtensions(".JPG")).toEqual([".jpg"]);
  });

  it("splits comma, pipe and group forms", () => {
    expect(parseExtensions("jpg,png")).toEqual([".jpg", ".png"]);
    expect(parseExtensions("jpg,.png")).toEqual([".jpg", ".png"]);
    expect(parseExtensions("jpg|png")).toEqual([".jpg", ".png"]);
    expect(parseExtensions(".(jpg|png)")).toEqual([".jpg", ".png"]);
    expect(parseExtensions("(jpg,png)")).toEqual([".jpg", ".png"]);
  });
});

describe("escapeHtml", () => {
  it("escapes markup characters", () => {
    expect(escapeHtml('A&B <c> "d"')).toBe("A&amp;B &lt;c&gt; &quot;d&quot;");
    expect(escapeHtml("plain-name")).toBe("plain-name");
  });
});

describe("resolveFolderPaths", () => {
  it("resolves workspace-relative folders to posix paths", () => {
    const { abs, rel } = resolveFolderPaths("data");
    expect(abs).toBe(path.join(WORKSPACE_ROOT, "data"));
    expect(rel).toBe("data");
  });

  it("accepts absolute paths inside the workspace", () => {
    const target = path.join(WORKSPACE_ROOT, "data", "clan_clash");
    expect(resolveFolderPaths(target).rel).toBe("data/clan_clash");
  });

  it("rejects folders outside the workspace", () => {
    expect(() => resolveFolderPaths(path.join(os.tmpdir(), "elsewhere"))).toThrow(
      "inside the workspace root",
    );
  });
});
