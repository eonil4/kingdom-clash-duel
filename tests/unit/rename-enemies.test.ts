import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import sharp from "sharp";
import { fileURLToPath } from "url";
import {
  applyRenamePlans,
  buildTargetBasename,
  collectImageFilesInFolderOnly,
  collectRenamePlansFromDisk,
  collectRenamePlansFromMap,
  findCanonicalKey,
  getMappingForRename,
  getNestedFolderNode,
  getNestedMapping,
  parseArgs,
  refreshFileMapWithOcr,
  runRenameEnemies,
  toMapKey,
  unlinkWithRetry,
} from "../../scripts/llm/rename-enemies.mjs";
import { WORKSPACE_ROOT } from "../../scripts/enemy-records.mjs";

sharp.cache(false);

const dirs: string[] = [];
const savedSkipOcr = process.env.RENAME_SKIP_OCR;

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-rename-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.resetModules();
  if (savedSkipOcr === undefined) delete process.env.RENAME_SKIP_OCR;
  else process.env.RENAME_SKIP_OCR = savedSkipOcr;
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("rename-enemies parseArgs", () => {
  it("parses --only and --skip-ocr", () => {
    expect(parseArgs(["--only", "x.png", "--skip-ocr"])).toEqual({
      only: "x.png",
      skipOcr: true,
    });
    expect(parseArgs(["--", "--only", "after-separator.png"])).toEqual({
      only: "after-separator.png",
      skipOcr: false,
    });
    expect(parseArgs(["--unknown"])).toEqual({ only: undefined, skipOcr: false });
  });

  it("honours RENAME_SKIP_OCR=1", () => {
    process.env.RENAME_SKIP_OCR = "1";
    expect(parseArgs([]).skipOcr).toBe(true);
    process.env.RENAME_SKIP_OCR = "0";
    expect(parseArgs([]).skipOcr).toBe(false);
  });
});

describe("buildTargetBasename", () => {
  it("uses the Latin token and appends a different English token", () => {
    expect(buildTargetBasename({ power: 5, name: "Имя", nameLatin: "Imya" })).toBe(
      "000_000_005-Imya.webp",
    );
    expect(
      buildTargetBasename({ power: 5, nameLatin: "Imya", nameEnglish: "Name" }),
    ).toBe("000_000_005-Imya-Name.webp");
    expect(
      buildTargetBasename({ power: 5, nameLatin: "Imya", nameEnglish: "Imya" }),
    ).toBe("000_000_005-Imya.webp");
  });

  it("falls back to the raw name and escapes reserved characters", () => {
    expect(buildTargetBasename({ power: 5, name: "a b" })).toBe("000_000_005-a_b.webp");
    expect(buildTargetBasename({ power: 5, nameLatin: String.raw`Babka\MAG` })).toBe(
      "000_000_005-Babka%5CMAG.webp",
    );
    expect(buildTargetBasename({ power: 5 })).toBe("000_000_005-.webp");
    expect(buildTargetBasename(null as never)).toMatch(/\.webp$/);
  });
});

describe("map navigation helpers", () => {
  const tree = {
    data: {
      clan_clash: {
        "2026-01-02": {
          "000_000_005-N.webp": { power: 5, name: "N" },
        },
      },
    },
  };

  it("reads nested entries by posix key", () => {
    expect(getNestedMapping(tree, "data/clan_clash/2026-01-02/000_000_005-N.webp")).toMatchObject({
      power: 5,
      name: "N",
    });
    expect(getNestedMapping(tree, "data/clan_clash/2026-01-02")).toMatchObject({
      "000_000_005-N.webp": { power: 5 },
    });
    expect(getNestedMapping(tree, "data/missing")).toBeUndefined();
    expect(
      getNestedMapping(tree, "data/clan_clash/2026-01-02/000_000_005-N.webp/extra"),
    ).toBeUndefined();
    expect(getNestedMapping([], "data")).toBeUndefined();
    expect(getNestedMapping({ data: [] }, "data/clan_clash")).toBeUndefined();
    expect(getNestedMapping({ data: [] }, "data")).toBeUndefined();
  });

  it("reads folder nodes", () => {
    expect(getNestedFolderNode(tree, "data/clan_clash/2026-01-02")).toMatchObject({
      "000_000_005-N.webp": { power: 5 },
    });
    expect(getNestedFolderNode(tree, "data/none")).toBeUndefined();
    expect(getNestedFolderNode([], "data")).toBeUndefined();
  });

  it("builds workspace-relative map keys", () => {
    expect(toMapKey(path.join(WORKSPACE_ROOT, "data", "clan_clash", "x.png"))).toBe(
      "data/clan_clash/x.png",
    );
  });
});

describe("plan and apply helpers", () => {
  async function workspaceTmpDir() {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-rename-"));
    dirs.push(dir);
    return dir;
  }

  it("collects plans from map rows and honours --only", async () => {
    const dir = await workspaceTmpDir();
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    await fs.writeFile(path.join(dir, "old.png"), "");
    const entry = { power: 5, name: "Name", nameLatin: "Name", originalFileName: "old.png" };
    const map = { [rel]: { "000_000_005-Name.webp": entry } };

    expect(await collectRenamePlansFromMap(map, undefined)).toEqual([
      {
        filePath: path.join(dir, "old.png"),
        newPath: path.join(dir, "000_000_005-Name.webp"),
        mode: "convert",
      },
    ]);
    expect(await collectRenamePlansFromMap(map, "does-not-match")).toEqual([]);
    expect(await collectRenamePlansFromMap(map, "000_000_005-Name.webp")).toHaveLength(1);

    const alreadyCanonical = path.join(dir, "000_000_005-Name.webp");
    await fs.writeFile(alreadyCanonical, "");
    expect(
      await collectRenamePlansFromMap(
        {
          [rel]: {
            "000_000_005-Name.webp": {
              power: 5,
              name: "Name",
              originalFileName: "000_000_005-Name.webp",
            },
          },
        },
        undefined,
      ),
    ).toEqual([]);

    expect(
      await collectRenamePlansFromMap(
        {
          [rel]: {
            "000_000_005-Name.webp": {
              power: 5,
              name: "Name",
              originalFileName: "./000_000_005-Name.webp",
            },
          },
        },
        undefined,
      ),
    ).toEqual([]);

    expect(
      await collectRenamePlansFromMap(
        { [rel]: { "000_000_007-WithoutSource.webp": { power: 7, name: "N" } } },
        undefined,
      ),
    ).toEqual([]);
  });

  it("falls back to entry originalFileName when the collected row omits it", async () => {
    const dir = await workspaceTmpDir();
    const source = path.join(dir, "entry-source.png");
    await fs.writeFile(source, "");
    const collectRows = vi.fn(() => [
      {
        folderAbs: dir,
        originalFileName: undefined,
        canonicalKey: "000_000_005-Name.webp",
        entry: { originalFileName: "entry-source.png" },
      },
    ]);

    await expect(
      collectRenamePlansFromMap({}, undefined, WORKSPACE_ROOT, collectRows as never),
    ).resolves.toEqual([
      {
        filePath: source,
        newPath: path.join(dir, "000_000_005-Name.webp"),
        mode: "convert",
      },
    ]);
  });

  it("finds mappings by direct key, original name and single-file pairing", async () => {
    const dir = await workspaceTmpDir();
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const entry = { power: 5, name: "Name", nameLatin: "Name" };
    const filePath = path.join(dir, "Screenshot_1.png");
    await fs.writeFile(filePath, "");

    expect(await getMappingForRename({ [rel]: { "Screenshot_1.png": entry } }, filePath)).toBe(
      entry,
    );

    const byOriginal = {
      [rel]: { "000_000_005-Name.webp": { ...entry, originalFileName: "Screenshot_1.png" } },
    };
    expect(await getMappingForRename(byOriginal, filePath)).toMatchObject({ power: 5 });

    const bySourceFile = {
      [rel]: { "000_000_005-Name.webp": { ...entry, sourceFile: "Screenshot_1.png" } },
    };
    expect(await getMappingForRename(bySourceFile, filePath)).toMatchObject({ power: 5 });

    const mismatchDir = await workspaceTmpDir();
    const mismatchRel = path.relative(WORKSPACE_ROOT, mismatchDir).split(path.sep).join("/");
    const mismatchFile = path.join(mismatchDir, "unmapped.png");
    await fs.writeFile(mismatchFile, "");
    await fs.writeFile(path.join(mismatchDir, "another.png"), "");
    const mismatchedSources = {
      [mismatchRel]: {
        "000_000_005-Name.webp": {
          ...entry,
          originalFileName: "different.png",
          sourceFile: "different.png",
        },
        metadata: "not a mapping",
        empty: null,
      },
    };
    expect(await getMappingForRename(mismatchedSources, mismatchFile)).toBeUndefined();

    const pairing = {
      [rel]: {
        "000_000_005-Name.webp": entry,
        metadata: "not a file mapping",
      },
    };
    expect(await getMappingForRename(pairing, filePath)).toBe(entry);
    await fs.writeFile(path.join(dir, "Screenshot_2.png"), "");
    expect(await getMappingForRename(pairing, filePath)).toBeUndefined();

    const nested = {
      [rel]: {
        "Screenshot_1.png": {
          metadata: {},
          "000_000_005-Name.webp": entry,
        },
      },
    };
    expect(await getMappingForRename(nested, filePath)).toBe(entry);
    expect(
      await getMappingForRename({}, path.join(WORKSPACE_ROOT, "root-level.png")),
    ).toBeUndefined();

    const nestedDir = await workspaceTmpDir();
    const nestedRel = path.relative(WORKSPACE_ROOT, nestedDir).split(path.sep).join("/");
    const loneSource = path.join(nestedDir, "lone.png");
    await fs.writeFile(loneSource, "");
    const nestedIndex = {
      [nestedRel]: {
        "source-group": {
          metadata: {},
          "000_000_005-Name.webp": entry,
        },
      },
    };
    expect(await getMappingForRename(nestedIndex, loneSource)).toBe(entry);

    const absentDir = path.join(nestedDir, "absent");
    const absentParts = path.relative(WORKSPACE_ROOT, absentDir).split(path.sep);
    const absentMap: Record<string, unknown> = {};
    let cursor: Record<string, unknown> = absentMap;
    for (const part of absentParts) {
      const next: Record<string, unknown> = {};
      cursor[part] = next;
      cursor = next;
    }
    expect(await getMappingForRename(absentMap, path.join(absentDir, "missing.png"))).toBeUndefined();

    const readFailure = vi.spyOn(fs, "readdir").mockRejectedValue(new Error("unreadable folder"));
    try {
      expect(
        await getMappingForRename(
          { [nestedRel]: {} },
          path.join(nestedDir, "unmapped.png"),
        ),
      ).toBeUndefined();
    } finally {
      readFailure.mockRestore();
    }
  });

  it("plans WebP renames and skips map rows with missing source files", async () => {
    const dir = await workspaceTmpDir();
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const source = path.join(dir, "source.webp");
    await fs.writeFile(source, "");
    const entry = {
      power: 5,
      name: "Name",
      nameLatin: "Name",
      originalFileName: "source.webp",
    };
    expect(
      await collectRenamePlansFromMap(
        { [rel]: { "000_000_005-Name.webp": entry } },
        undefined,
      ),
    ).toEqual([
      {
        filePath: source,
        newPath: path.join(dir, "000_000_005-Name.webp"),
        mode: "rename",
      },
    ]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      collectRenamePlansFromMap(
        {
          [rel]: {
            "000_000_006-Missing.webp": {
              power: 6,
              name: "Missing",
              originalFileName: "not-on-disk.png",
            },
          },
        },
        undefined,
      ),
    ).resolves.toEqual([]);
    expect(warn.mock.calls[0][0]).toContain("Map entry missing source file");
    warn.mockRestore();
  });

  it("applies rename, convert and target-exists plans", async () => {
    const dir = await tmpDir();
    const renameFrom = path.join(dir, "a.png");
    const renameTo = path.join(dir, "b.png");
    await fs.writeFile(renameFrom, "");
    await applyRenamePlans([{ filePath: renameFrom, newPath: renameTo, mode: "rename" }]);
    await expect(fs.access(renameFrom)).rejects.toThrow();
    await expect(fs.access(renameTo)).resolves.toBeUndefined();

    const png = path.join(dir, "src.png");
    await sharp({ create: { width: 8, height: 4, channels: 3, background: "#000" } })
      .png()
      .toFile(png);
    const webp = path.join(dir, "src.webp");
    await applyRenamePlans([{ filePath: png, newPath: webp, mode: "convert" }]);
    expect((await fs.stat(webp)).size).toBeGreaterThan(0);
    await expect(fs.access(png)).rejects.toThrow();

    const leftover = path.join(dir, "left.png");
    await fs.writeFile(leftover, "");
    const target = path.join(dir, "left.webp");
    await fs.writeFile(target, "existing");
    await applyRenamePlans([{ filePath: leftover, newPath: target, mode: "convert" }]);
    expect(await fs.readFile(target, "utf8")).toBe("existing");
    await expect(fs.access(leftover)).rejects.toThrow();

    await applyRenamePlans([
      { filePath: path.join(dir, "already-removed.png"), newPath: target, mode: "convert" },
    ]);
  });
});

describe("disk planning and OCR refresh", () => {
  async function workspaceTmpDir() {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-rename-"));
    dirs.push(dir);
    return dir;
  }

  function relOf(dir: string) {
    return path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
  }

  it("plans disk files via originalFileName/canonical pairs", async () => {
    const dir = await workspaceTmpDir();
    const rel = relOf(dir);
    const source = path.join(dir, "Screenshot_1.png");
    await fs.writeFile(source, "");
    const map = {
      [rel]: {
        "000_000_005-Name.webp": {
          power: 5,
          name: "Name",
          nameLatin: "Name",
          originalFileName: "Screenshot_1.png",
        },
      },
    };

    expect(await collectRenamePlansFromDisk(map, [source], undefined, new Set())).toEqual([
      {
        filePath: source,
        newPath: path.join(dir, "000_000_005-Name.webp"),
        mode: "convert",
      },
    ]);
  });

  it("falls back to a generated canonical basename when no folder key is indexed", async () => {
    const dir = await workspaceTmpDir();
    const source = path.join(dir, "unindexed.png");
    await fs.writeFile(source, "");
    const mapping = { power: 5, name: "Fallback" };
    const getMapping = vi.fn(async () => mapping);

    await expect(
      collectRenamePlansFromDisk({}, [source], undefined, new Set(), getMapping as never),
    ).resolves.toEqual([
      {
        filePath: source,
        newPath: path.join(dir, buildTargetBasename(mapping)),
        mode: "convert",
      },
    ]);
  });

  it("skips used, filtered and unmapped files", async () => {
    const dir = await workspaceTmpDir();
    const used = path.join(dir, "used.png");
    await fs.writeFile(used, "");
    expect(
      await collectRenamePlansFromDisk({}, [used], undefined, new Set([path.resolve(used)])),
    ).toEqual([]);

    const other = path.join(dir, "other.png");
    await fs.writeFile(other, "");
    expect(await collectRenamePlansFromDisk({}, [other], "wanted.png", new Set())).toEqual([]);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await collectRenamePlansFromDisk({}, [other], undefined, new Set())).toEqual([]);
    expect(String(warn.mock.calls[0][0])).toContain("No mapping for file");
  });

  it("keeps correct names and renames webp sources", async () => {
    const dir = await workspaceTmpDir();
    const rel = relOf(dir);
    expect(
      await collectRenamePlansFromDisk(
        { [rel]: { "000_000_005-Name.webp": { power: 5, name: "Name" } } },
        [path.join(dir, "000_000_005-Name.webp")],
        undefined,
        new Set(),
      ),
    ).toEqual([]);

    const webp = path.join(dir, "Screenshot_1.webp");
    await fs.writeFile(webp, "");
    const plans = await collectRenamePlansFromDisk(
      {
        [rel]: {
          "000_000_005-Name.webp": {
            power: 5,
            name: "Name",
            originalFileName: "Screenshot_1.webp",
          },
        },
      },
      [webp],
      undefined,
      new Set(),
    );
    expect(plans).toEqual([
      { filePath: webp, newPath: path.join(dir, "000_000_005-Name.webp"), mode: "rename" },
    ]);
  });

  it("finds direct and nested canonical keys", () => {
    const entry = { power: 1, name: "N" };
    const nestedEntry = { power: 2, name: "Nested" };
    const folderNode = {
      "000_000_001-N.webp": entry,
      nestedFolder: { "002.webp": nestedEntry },
    };
    expect(findCanonicalKey(folderNode, entry)).toBe("000_000_001-N.webp");
    expect(findCanonicalKey(folderNode, nestedEntry)).toBe("002.webp");
    expect(findCanonicalKey(folderNode, folderNode.nestedFolder)).toBeNull();
    expect(findCanonicalKey({}, entry)).toBeNull();
    expect(findCanonicalKey(null as never, entry)).toBeNull();
    expect(findCanonicalKey([], entry)).toBeNull();
  });

  it("wraps the OCR refresh child process", async () => {
    const { EventEmitter } = await import("events");
    const child = new EventEmitter();
    const spawnFn = vi.fn(() => child);
    const running = refreshFileMapWithOcr({ only: "x.png" }, spawnFn as never);
    child.emit("exit", 0);
    await expect(running).resolves.toBeUndefined();
    expect(spawnFn).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(["--only", "x.png"]),
      expect.anything(),
    );

    const failingChild = new EventEmitter();
    const failing = refreshFileMapWithOcr({}, (() => failingChild) as never);
    failingChild.emit("exit", 2);
    await expect(failing).rejects.toThrow("exit code 2");

    const unknownExitChild = new EventEmitter();
    const unknownExit = refreshFileMapWithOcr({}, (() => unknownExitChild) as never);
    unknownExitChild.emit("exit", null);
    await expect(unknownExit).rejects.toThrow("exit code unknown");

    const spawnErrorChild = new EventEmitter();
    const spawnError = refreshFileMapWithOcr({}, (() => spawnErrorChild) as never);
    spawnErrorChild.emit("error", new Error("spawn failed"));
    await expect(spawnError).rejects.toThrow("spawn failed");
  });
});

describe("runRenameEnemies", () => {
  it("skips OCR, scans folders and applies sorted plans", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-rename-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const source = path.join(dir, "Screenshot_1.png");
    const webpSource = path.join(dir, "Screenshot_2.webp");
    await fs.writeFile(source, "");
    await fs.writeFile(webpSource, "");
    const map = {
      [rel]: {
        "000_000_006-Other.webp": {
          power: 6,
          name: "Other",
          nameLatin: "Other",
          originalFileName: "Screenshot_2.webp",
        },
        "000_000_005-Name.webp": {
          power: 5,
          name: "Name",
          nameLatin: "Name",
          originalFileName: "Screenshot_1.png",
        },
      },
    };
    const logs: string[] = [];
    const apply = vi.fn(async () => {});

    const result = await runRenameEnemies(["--skip-ocr"], {
      loadMap: async () => map,
      loadFolders: async () => [{ absPath: dir, relPath: rel }],
      collect: async () => [source, webpSource],
      apply,
      log: (line: unknown) => logs.push(String(line)),
    });

    expect(result.renamePlans).toHaveLength(2);
    expect(
      result.renamePlans.map((plan: { mode: "rename" | "convert" }) => plan.mode),
    ).toEqual(["convert", "rename"]);
    expect(apply).toHaveBeenCalledWith(result.renamePlans);
    expect(logs.join("\n")).toContain("Skipping OCR");
    expect(logs.join("\n")).toContain("Applying 2");
  });

  it("refreshes the map when OCR is not skipped", async () => {
    const refresh = vi.fn(async () => {});
    const logs: string[] = [];
    await runRenameEnemies([], {
      loadMap: async () => ({}),
      loadFolders: async () => [],
      collect: async () => [],
      refresh,
      apply: async () => {},
      log: (line: unknown) => logs.push(String(line)),
    });
    expect(refresh).toHaveBeenCalledWith({ only: undefined });
    expect(logs[0]).toContain("Refreshing");
    expect(logs.join("\n")).toContain("Configured folders: (none)");
  });

  it("orders mixed conversions and renames deterministically", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-rename-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const sources = ["first.png", "middle.webp", "last.png"].map((name) =>
      path.join(dir, name),
    );
    for (const source of sources) await fs.writeFile(source, "");

    const map = {
      [rel]: {
        "000_000_005-First.webp": {
          power: 5,
          name: "First",
          originalFileName: "first.png",
        },
        "000_000_006-Middle.webp": {
          power: 6,
          name: "Middle",
          originalFileName: "middle.webp",
        },
        "000_000_007-Last.webp": {
          power: 7,
          name: "Last",
          originalFileName: "last.png",
        },
      },
    };

    const { renamePlans } = await runRenameEnemies(["--skip-ocr"], {
      loadMap: async () => map,
      loadFolders: async () => [{ absPath: dir, relPath: rel }],
      collect: async () => sources,
      apply: async () => {},
      log: () => {},
    });

    expect(renamePlans.map((plan: { mode: "rename" | "convert" }) => plan.mode)).toEqual([
      "convert",
      "convert",
      "rename",
    ]);
  });
});

describe("file helpers", () => {
  it("collects image files only, without recursing", async () => {
    const dir = await tmpDir();
    await fs.writeFile(path.join(dir, "a.png"), "");
    await fs.writeFile(path.join(dir, "b.WEBP"), "");
    for (const extension of [".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".gif"]) {
      await fs.writeFile(path.join(dir, `supported${extension}`), "");
    }
    await fs.writeFile(path.join(dir, "c.txt"), "");
    await fs.mkdir(path.join(dir, "sub"));
    await fs.writeFile(path.join(dir, "sub", "d.png"), "");

    const files = await collectImageFilesInFolderOnly(dir);
    expect(files.map((f: string) => path.basename(f)).sort()).toEqual([
      "a.png",
      "b.WEBP",
      "supported.bmp",
      "supported.gif",
      "supported.jpeg",
      "supported.jpg",
      "supported.tif",
      "supported.tiff",
    ]);
  });

  it("unlinks an existing file and rejects a missing one", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "gone.txt");
    await fs.writeFile(file, "");
    await unlinkWithRetry(file);
    await expect(fs.access(file)).rejects.toThrow();
    await expect(unlinkWithRetry(file, { attempts: 1 })).rejects.toThrow();
    await expect(unlinkWithRetry(file, { attempts: 0 })).rejects.toBeUndefined();

    const denied = vi.spyOn(fs, "unlink").mockRejectedValue(new Error("plain unlink failure"));
    try {
      await expect(unlinkWithRetry(file, { attempts: 2 })).rejects.toThrow("plain unlink failure");
      expect(denied).toHaveBeenCalledOnce();
    } finally {
      denied.mockRestore();
    }
  });

  it("retries EPERM failures before unlinking", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "retry-permission.txt");
    await fs.writeFile(file, "");
    const unlink = vi.spyOn(fs, "unlink").mockRejectedValueOnce(
      Object.assign(new Error("permission busy"), { code: "EPERM" }),
    );

    try {
      await unlinkWithRetry(file, { attempts: 2, baseMs: 0 });
      expect(unlink).toHaveBeenCalledTimes(2);
    } finally {
      unlink.mockRestore();
    }

    const lockedFile = path.join(dir, "single-attempt.txt");
    await fs.writeFile(lockedFile, "");
    const locked = vi.spyOn(fs, "unlink").mockRejectedValue(
      Object.assign(new Error("still locked"), { code: "EPERM" }),
    );
    try {
      await expect(unlinkWithRetry(lockedFile, { attempts: 1, baseMs: 0 })).rejects.toThrow(
        "still locked",
      );
      expect(locked).toHaveBeenCalledOnce();
    } finally {
      locked.mockRestore();
    }
  });

  it("retries transient busy-file errors and stops after the configured attempts", async () => {
    const dir = await tmpDir();
    const retryFile = path.join(dir, "retry.txt");
    await fs.writeFile(retryFile, "");
    const retrySpy = vi.spyOn(fs, "unlink").mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "EBUSY" }),
    );
    await unlinkWithRetry(retryFile, { attempts: 2, baseMs: 0 });
    expect(retrySpy).toHaveBeenCalledTimes(2);
    retrySpy.mockRestore();

    const busySpy = vi.spyOn(fs, "unlink").mockRejectedValue(
      Object.assign(new Error("busy"), { code: "EBUSY" }),
    );
    await expect(
      unlinkWithRetry(retryFile, { attempts: 2, baseMs: 0 }),
    ).rejects.toThrow("busy");
    expect(busySpy).toHaveBeenCalledTimes(2);
    busySpy.mockRestore();
  });
});

describe("rename-enemies CLI entrypoint", () => {
  it("runs safely with empty mappings and handles a rejected map load", async () => {
    const entry = fileURLToPath(new URL("../../scripts/llm/rename-enemies.mjs", import.meta.url));
    const originalArgv = process.argv;
    const logs: string[] = [];
    const errors: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push(args.join(" "));
    });
    const error = vi.spyOn(console, "error").mockImplementation((value) => {
      errors.push(value);
    });
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    try {
      process.argv = [process.execPath, entry, "--skip-ocr"];
      vi.doMock("../../scripts/enemy-records.mjs", () => ({
        collectEnemyEntriesFromMap: () => [],
        formatPowerForFilename: (power: number) => String(power),
        isFileEntryNode: () => false,
        loadConfiguredFoldersFromRoot: async () => [],
        loadEnemyMap: async () => ({}),
        WORKSPACE_ROOT: process.cwd(),
      }));
      await import("../../scripts/llm/rename-enemies.mjs");
      await vi.waitFor(() => expect(logs).toContain("Done."));
      expect(exit).not.toHaveBeenCalled();
      vi.doUnmock("../../scripts/enemy-records.mjs");

      vi.resetModules();
      process.argv = [process.execPath, entry, "--skip-ocr"];
      vi.doMock("../../scripts/enemy-records.mjs", () => ({
        collectEnemyEntriesFromMap: () => [],
        formatPowerForFilename: (power: number) => String(power),
        isFileEntryNode: () => false,
        loadConfiguredFoldersFromRoot: async () => [],
        loadEnemyMap: async () => {
          throw "map unavailable";
        },
        WORKSPACE_ROOT: process.cwd(),
      }));
      await import("../../scripts/llm/rename-enemies.mjs");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(errors).toContain("map unavailable");
    } finally {
      process.argv = originalArgv;
      vi.doUnmock("../../scripts/enemy-records.mjs");
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
