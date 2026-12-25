import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  buildEnemySourceIndex,
  canonicalEnemyMapKey,
  collectEnemyEntriesFromMap,
  formatPowerForFilename,
  findEnemyRowBySourceRel,
  isValidStoredEntry,
  isFileEntryNode,
  loadConfiguredFolders,
  loadConfiguredFoldersFromRoot,
  loadEnemyMap,
  parsePowerFromOriginalBasename,
  saveEnemyMap,
  setNestedMapping,
  toMapKey,
  WORKSPACE_ROOT,
} from "../../scripts/enemy-records.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-records-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

const WS = path.join(os.tmpdir(), "kc-ws");
const SOURCE = path.join(WS, "data", "clan_clash", "2026-11-06", "Screenshot_x.png");
const FOLDER = path.join(WS, "data", "clan_clash", "2026-11-06");

describe("isFileEntryNode", () => {
  it("recognizes data records but not invalid containers", () => {
    expect(isFileEntryNode({ power: 5 })).toBe(true);
    expect(isFileEntryNode({ nameLatin: "Name" })).toBe(true);
    expect(isFileEntryNode({ name: "Name" })).toBe(true);
    expect(isFileEntryNode({ nameEnglish: "Name" })).toBe(true);
    expect(isFileEntryNode({})).toBe(false);
    expect(isFileEntryNode(null)).toBe(false);
    expect(isFileEntryNode([])).toBe(false);
    expect(isFileEntryNode("record")).toBe(false);
  });
});

describe("map path helpers", () => {
  it("formats power and parses only source basenames with grouped digits", () => {
    expect(formatPowerForFilename(8104472)).toBe("008_104_472");
    expect(parsePowerFromOriginalBasename("123_456_789-Hero.png")).toBe(123456789);
    expect(parsePowerFromOriginalBasename("000_000_000.webp")).toBe(0);
    expect(parsePowerFromOriginalBasename("Screenshot_Hero.png")).toBeUndefined();
    expect(toMapKey(SOURCE, WS)).toBe("data/clan_clash/2026-11-06/Screenshot_x.png");
  });

  it("sets nested values, replaces non-object path segments, and ignores empty keys", () => {
    const root: Record<string, unknown> = { data: { folder: "stale" } };
    const value = { power: 5 };

    setNestedMapping(root, "/data/folder/canonical.webp/", value);
    setNestedMapping(root, "///", { ignored: true });

    expect(root).toEqual({ data: { folder: { "canonical.webp": value } } });
  });
});

describe("canonicalEnemyMapKey", () => {
  it("pads power and nests the canonical webp under the source name", () => {
    expect(
      canonicalEnemyMapKey(SOURCE, { power: 8104472, nameLatinRaw: "Gorkiy", nameRaw: "Горький" }, WS),
    ).toBe("data/clan_clash/2026-11-06/Screenshot_x.png/008_104_472-Gorkiy.webp");
    expect(canonicalEnemyMapKey(SOURCE, { power: 123, nameLatinRaw: "Foo" }, WS)).toBe(
      "data/clan_clash/2026-11-06/Screenshot_x.png/000_000_123-Foo.webp",
    );
  });

  it("appends english and raw tokens only when they differ", () => {
    expect(
      canonicalEnemyMapKey(
        SOURCE,
        { power: 8104472, nameLatinRaw: "Gorkiy", nameEnglish: "Gorky", nameRaw: "Горький" },
        WS,
      ),
    ).toBe("data/clan_clash/2026-11-06/Screenshot_x.png/008_104_472-Gorkiy-Gorky.webp");
    expect(
      canonicalEnemyMapKey(
        SOURCE,
        { power: 123, nameLatinRaw: "Foo", nameEnglish: "Foo", nameRaw: "Foo" },
        WS,
      ),
    ).toBe("data/clan_clash/2026-11-06/Screenshot_x.png/000_000_123-Foo.webp");
  });

  it("percent-encodes reserved characters in the name token", () => {
    expect(
      canonicalEnemyMapKey(SOURCE, { power: 1, nameLatinRaw: String.raw`Babka\MAG` }, WS),
    ).toBe("data/clan_clash/2026-11-06/Screenshot_x.png/000_000_001-Babka%5CMAG.webp");
  });
});

describe("collectEnemyEntriesFromMap", () => {
  const mapRoot = {
    data: {
      clan_clash: {
        "2026-11-06": {
          "Screenshot_x.png": {
            "008_104_472-Gorkiy.webp": { name: "Горький", nameLatin: "Gorkiy", power: 8104472 },
          },
        },
      },
    },
  };

  it("resolves the real folder, source name and canonical key", () => {
    const rows = collectEnemyEntriesFromMap(mapRoot, WS);
    expect(rows).toHaveLength(1);
    expect(rows[0].folderAbs).toBe(FOLDER);
    expect(rows[0].originalFileName).toBe("Screenshot_x.png");
    expect(rows[0].canonicalKey).toBe("008_104_472-Gorkiy.webp");
    expect(rows[0].fullMapKey).toBe(
      "data/clan_clash/2026-11-06/Screenshot_x.png/008_104_472-Gorkiy.webp",
    );
  });

  it("keeps the originalFileName of webp-keyed entries", () => {
    const webpKeyed = {
      data: {
        clan_clash: {
          clan: {
            "005_778_220-HuN.webp": {
              "005_778_220-HuN.webp": {
                name: "HuN",
                power: 5778220,
                originalFileName: "005_778_220-HuN-1.png",
              },
            },
          },
        },
      },
    };
    const [row] = collectEnemyEntriesFromMap(webpKeyed, WS);
    expect(row.folderAbs).toBe(path.join(WS, "data", "clan_clash", "clan"));
    expect(row.originalFileName).toBe("005_778_220-HuN-1.png");
    expect(row.canonicalKey).toBe("005_778_220-HuN.webp");
  });

  it("ignores non-object roots and nested null nodes", () => {
    expect(collectEnemyEntriesFromMap(null as never, WS)).toEqual([]);
    expect(collectEnemyEntriesFromMap([], WS)).toEqual([]);
    expect(collectEnemyEntriesFromMap({ empty: null, array: [] }, WS)).toEqual([]);
  });
});

describe("buildEnemySourceIndex", () => {
  const mapRoot = {
    data: {
      clan_clash: {
        "2026-11-06": {
          "Screenshot_x.png": {
            "008_104_472-Gorkiy.webp": { name: "Gorkiy", power: 8104472 },
          },
        },
      },
    },
  };

  it("indexes rows by posix source path", () => {
    const index = buildEnemySourceIndex(mapRoot, WS);
    const hit = index.get("data/clan_clash/2026-11-06/Screenshot_x.png");
    expect(hit?.canonicalKey).toBe("008_104_472-Gorkiy.webp");
    expect(hit?.folderAbs).toBe(FOLDER);
    expect(index.get("data/clan_clash/2026-11-06/other.png")).toBeUndefined();
  });

  it("ignores canonical rows with no original source filename", () => {
    const mapWithoutSource = {
      "logical-folder": {
        "000_000_005-Name.webp": { name: "Name", power: 5 },
      },
    };

    expect(buildEnemySourceIndex(mapWithoutSource, WS).size).toBe(0);
    expect(findEnemyRowBySourceRel(mapWithoutSource, "logical-folder/source.png", WS)).toBeUndefined();
  });
});

describe("findEnemyRowBySourceRel", () => {
  const mapRoot = {
    data: {
      clan_clash: {
        "2026-11-06": {
          "Screenshot_x.png": { "008_104_472-Gorkiy.webp": { name: "Gorkiy", power: 8104472 } },
        },
      },
    },
  };

  it("matches by posix-relative source path", () => {
    const row = findEnemyRowBySourceRel(
      mapRoot,
      "data/clan_clash/2026-11-06/Screenshot_x.png",
      WS,
    );
    expect(row?.canonicalKey).toBe("008_104_472-Gorkiy.webp");
  });

  it("normalises backslashes and returns undefined for unknown paths", () => {
    expect(
      findEnemyRowBySourceRel(
        mapRoot,
        "data\\clan_clash\\2026-11-06\\Screenshot_x.png",
        WS,
      )?.canonicalKey,
    ).toBe("008_104_472-Gorkiy.webp");
    expect(
      findEnemyRowBySourceRel(mapRoot, "data/clan_clash/2026-11-06/other.png", WS),
    ).toBeUndefined();
  });
});

describe("isValidStoredEntry", () => {
  it("accepts records with positive power and a name", () => {
    expect(isValidStoredEntry({ name: "HuN", power: 1000 })).toBe(true);
    expect(isValidStoredEntry({ nameLatin: "HuN", power: 1000 })).toBe(true);
    expect(isValidStoredEntry({ name: "HuN", power: 1000, canonical: "a.webp" })).toBe(true);
    expect(isValidStoredEntry({ name: " HuN ", power: "1000", canonical: null })).toBe(true);
  });

  it("rejects placeholders and malformed entries", () => {
    expect(isValidStoredEntry(null)).toBe(false);
    expect(isValidStoredEntry([])).toBe(false);
    expect(isValidStoredEntry("record")).toBe(false);
    expect(isValidStoredEntry({ name: "HuN", power: 0 })).toBe(false);
    expect(isValidStoredEntry({ name: "HuN", power: -5 })).toBe(false);
    expect(isValidStoredEntry({ name: "", power: 10 })).toBe(false);
    expect(isValidStoredEntry({ power: 10 })).toBe(false);
    expect(isValidStoredEntry({ name: "HuN", power: 10, canonical: 42 })).toBe(false);
  });
});

describe("loadConfiguredFolders", () => {
  it("lists dated folders that contain images", async () => {
    const ws = await tmpDir();
    const good = path.join(ws, "data", "clan_clash", "2026-01-02");
    const earlier = path.join(ws, "data", "clan_clash", "2026-01-01");
    const empty = path.join(ws, "data", "clan_clash", "2026-01-04");
    await fs.mkdir(good, { recursive: true });
    await fs.mkdir(earlier, { recursive: true });
    await fs.mkdir(empty, { recursive: true });
    await fs.writeFile(path.join(good, "a.png"), "");
    await fs.writeFile(path.join(earlier, "b.jpg"), "");
    const notADate = path.join(ws, "data", "clan_clash", "not-a-date");
    await fs.mkdir(notADate, { recursive: true });
    await fs.writeFile(path.join(notADate, "a.png"), "");
    await fs.writeFile(path.join(ws, "data", "clan_clash", "2026-01-03"), "");

    expect(await loadConfiguredFolders(ws)).toEqual([
      { absPath: earlier, relPath: "data/clan_clash/2026-01-01" },
      { absPath: good, relPath: "data/clan_clash/2026-01-02" },
    ]);
    expect(await loadConfiguredFolders(path.join(ws, "missing"))).toEqual([]);
  });

  it("skips a dated folder that becomes unreadable after discovery", async () => {
    const ws = await tmpDir();
    const readdir = vi
      .spyOn(fs, "readdir")
      .mockResolvedValueOnce([
        { name: "2026-01-02", isDirectory: () => true },
      ] as never)
      .mockRejectedValueOnce(new Error("permission denied"));

    expect(await loadConfiguredFolders(ws)).toEqual([]);
    expect(readdir).toHaveBeenCalledTimes(2);
  });

  it("formats non-Error folder read failures", async () => {
    const ws = await tmpDir();
    const readdir = vi
      .spyOn(fs, "readdir")
      .mockResolvedValueOnce([{ name: "2026-01-02", isDirectory: () => true }] as never)
      .mockRejectedValueOnce("permission denied");

    expect(await loadConfiguredFolders(ws)).toEqual([]);
    expect(readdir).toHaveBeenCalledTimes(2);
  });
});

describe("loadConfiguredFoldersFromRoot", () => {
  it("keeps map-derived folders that exist and contain images", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-02");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "a.png"), "");
    const map = {
      nullNode: null,
      falseNode: false,
      data: {
        clan_clash: {
          "2026-01-02": { "000_000_005-Name.webp": { name: "Name", power: 5 } },
          "logical.png": { "x.webp": { name: "X", power: 1 } },
        },
      },
    };

    expect(await loadConfiguredFoldersFromRoot(map, ws)).toEqual([
      { absPath: folder, relPath: "data/clan_clash/2026-01-02" },
    ]);
  });

  it("ignores arrays, primitive nodes, and folder nodes without images", async () => {
    const ws = await tmpDir();
    const dated = path.join(ws, "data", "clan_clash", "2026-02-02");
    const emptyFolder = path.join(ws, "data", "clan_clash", "2026-02-03");
    await fs.mkdir(dated, { recursive: true });
    await fs.mkdir(emptyFolder, { recursive: true });
    await fs.writeFile(path.join(dated, "screenshot.png"), "");
    const map = {
      data: {
        clan_clash: {
          "2026-02-02": {
            "000_000_005-Name.webp": { name: "Name", power: 5 },
            ignoredPrimitive: 42,
            ignoredArray: [],
          },
          "2026-02-03": { "not-an-image.json": { value: true } },
        },
      },
    };

    expect(await loadConfiguredFoldersFromRoot(map, ws)).toEqual([
      { absPath: dated, relPath: "data/clan_clash/2026-02-02" },
    ]);
  });

  it("ignores map paths that exist as files rather than directories", async () => {
    const ws = await tmpDir();
    await fs.writeFile(path.join(ws, "not-a-folder"), "file");

    expect(
      await loadConfiguredFoldersFromRoot(
        { "not-a-folder": { child: { "000_000_005-Name.webp": { name: "Name", power: 5 } } } },
        ws,
      ),
    ).toEqual([]);
  });

  it("deduplicates folder paths reached through alternate map shapes", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-03-03");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "screenshot.png"), "");
    const folderNode = { "Screenshot.png": { name: "Name", power: 5 } };
    const map = {
      "data/clan_clash/2026-03-03": folderNode,
      data: { clan_clash: { "2026-03-03": folderNode } },
    };

    expect(await loadConfiguredFoldersFromRoot(map, ws)).toEqual([
      { absPath: folder, relPath: "data/clan_clash/2026-03-03" },
    ]);
  });
});

describe("saveEnemyMap", () => {
  it("merges rows into the folder data.json", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    await fs.writeFile(
      path.join(dir, "data.json"),
      JSON.stringify({ "old.png": { name: "Old", power: 9 } }),
    );
    const map = {
      [rel]: {
        "000_000_005-Name.webp": {
          name: "Name",
          nameLatin: "Name",
          power: 5,
          originalFileName: "old.png",
        },
      },
    };

    await saveEnemyMap(map);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["old.png"]).toMatchObject({
      name: "Name",
      power: 5,
      canonical: "000_000_005-Name.webp",
    });
  });

  it("replaces non-object existing entries", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    await fs.writeFile(path.join(dir, "data.json"), JSON.stringify({ "broken.png": "nope" }));
    const map = {
      [rel]: {
        "000_000_005-Name.webp": { name: "Name", power: 5, originalFileName: "broken.png" },
      },
    };

    await saveEnemyMap(map);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["broken.png"]).toMatchObject({ name: "Name", power: 5 });
  });

  it("creates data.json when merging into a new folder", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-new-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");

    await saveEnemyMap({
      [rel]: {
        "000_000_005-Name.webp": {
          name: "Name",
          nameLatin: "Name",
          power: 5,
          originalFileName: "new.png",
        },
      },
    });

    expect(JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"))).toEqual({
      "new.png": {
        name: "Name",
        nameLatin: "Name",
        power: 5,
        canonical: "000_000_005-Name.webp",
        language: null,
      },
    });
  });

  it("preserves prior values and applies null fallbacks to empty rows", async () => {
    const first = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-fallback-"));
    const second = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-fallback-"));
    dirs.push(first, second);
    const firstRel = path.relative(WORKSPACE_ROOT, first).split(path.sep).join("/");
    const secondRel = path.relative(WORKSPACE_ROOT, second).split(path.sep).join("/");
    await fs.writeFile(
      path.join(first, "data.json"),
      JSON.stringify({
        "source.png": {
          name: "Existing",
          nameLatin: "ExistingLatin",
          power: 9,
          canonical: "existing.webp",
          language: "en",
        },
        "source-two.png": { canonical: "preserved.webp" },
      }),
    );
    await fs.writeFile(path.join(second, "data.json"), JSON.stringify({ "source-three.png": {} }));

    const emptyEntry = { name: "", nameLatin: "", power: 0, language: null };
    await saveEnemyMap({
      [firstRel]: {
        "canonical.webp": { ...emptyEntry, originalFileName: "source.png" },
        "": { ...emptyEntry, originalFileName: "source-two.png" },
      },
      [secondRel]: {
        "": { ...emptyEntry, originalFileName: "source-three.png" },
      },
    });

    const firstEntries = JSON.parse(await fs.readFile(path.join(first, "data.json"), "utf8"));
    const secondEntries = JSON.parse(await fs.readFile(path.join(second, "data.json"), "utf8"));
    expect(firstEntries["source.png"]).toEqual({
      name: "Existing",
      nameLatin: "ExistingLatin",
      power: 9,
      canonical: "canonical.webp",
      language: "en",
    });
    expect(firstEntries["source-two.png"]).toEqual({
      name: null,
      nameLatin: null,
      power: null,
      canonical: "preserved.webp",
      language: null,
    });
    expect(secondEntries["source-three.png"]).toEqual({
      name: null,
      nameLatin: null,
      power: null,
      canonical: null,
      language: null,
    });
  });

  it("replaces an unreadable data.json and warns", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    await fs.writeFile(path.join(dir, "data.json"), "not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const map = {
      [rel]: { "000_000_005-Name.webp": { name: "Name", power: 5 } },
    };

    await saveEnemyMap(map);

    const entries = JSON.parse(await fs.readFile(path.join(dir, "data.json"), "utf8"));
    expect(entries["000_000_005-Name.webp"]).toMatchObject({ name: "Name", power: 5 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("merging into unreadable");
  });

  it("formats non-Error failures while reading existing entries", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-read-error-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(fs, "readFile").mockRejectedValueOnce("read denied");

    await saveEnemyMap({
      [rel]: { "000_000_005-Name.webp": { name: "Name", power: 5 } },
    });

    expect(warn.mock.calls.flat().join("\n")).toContain("read denied");
  });

  it("warns when the target folder cannot be written", async () => {
    const blocker = path.join(WORKSPACE_ROOT, `.tmp-er-blocker-${Date.now()}`);
    dirs.push(blocker);
    await fs.writeFile(blocker, "not a directory");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await saveEnemyMap({
      [path.basename(blocker)]: {
        "000_000_005-Name.webp": { name: "Name", power: 5 },
      },
    });

    expect(warn.mock.calls.flat().join("\n")).toContain("failed to write");
  });

  it("formats non-Error failures when writing the map", async () => {
    const dir = await fs.mkdtemp(path.join(WORKSPACE_ROOT, ".tmp-er-write-error-"));
    dirs.push(dir);
    const rel = path.relative(WORKSPACE_ROOT, dir).split(path.sep).join("/");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(fs, "mkdir").mockRejectedValueOnce("mkdir denied");

    await saveEnemyMap({
      [rel]: { "000_000_005-Name.webp": { name: "Name", power: 5 } },
    });

    expect(warn.mock.calls.flat().join("\n")).toContain("mkdir denied");
  });
});

describe("loadEnemyMap validation", () => {
  it("loads both legacy and canonical data.json records into the nested map", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-02");
    await fs.mkdir(folder, { recursive: true });
    const canonicalName = "000_000_010-StoredLatin.webp";
    await fs.writeFile(
      path.join(folder, "data.json"),
      JSON.stringify({
        "original.png": { name: "Display", nameLatin: "Latin", power: 5 },
        "stored-record.png": {
          name: "Stored",
          nameLatin: "StoredLatin",
          power: 10,
          canonical: ` ${canonicalName} `,
          originalFileName: " real-source.png ",
          language: "en",
        },
      }),
      "utf8",
    );

    const map = await loadEnemyMap(ws);
    const rows = collectEnemyEntriesFromMap(map, ws);
    const legacyRow = findEnemyRowBySourceRel(
      map,
      "data/clan_clash/2026-01-02/original.png",
      ws,
    );
    const storedRow = findEnemyRowBySourceRel(
      map,
      "data/clan_clash/2026-01-02/real-source.png",
      ws,
    );

    expect(rows).toHaveLength(2);
    expect(legacyRow?.canonicalKey).toBe(
      canonicalEnemyMapKey(path.join(folder, "original.png"), {
        power: 5,
        nameLatinRaw: "Latin",
        nameRaw: "Display",
      }, ws).split("/").at(-1),
    );
    expect(storedRow).toMatchObject({
      originalFileName: "real-source.png",
      canonicalKey: canonicalName,
      entry: { name: "Stored", nameLatin: "StoredLatin", power: 10, language: "en" },
    });
  });

  it("returns an empty map when no clan-clash data folder exists", async () => {
    expect(await loadEnemyMap(await tmpDir())).toEqual({});
  });

  it("ignores an unexpected directory-entry failure at the walk boundary", async () => {
    const ws = await tmpDir();
    const readdir = vi.spyOn(fs, "readdir").mockResolvedValueOnce([
      {
        isDirectory() {
          throw new Error("bad directory entry");
        },
      },
    ] as never);

    expect(await loadEnemyMap(ws)).toEqual({});
    expect(readdir).toHaveBeenCalledOnce();
  });

  it("ignores empty and non-record JSON files", async () => {
    const ws = await tmpDir();
    const emptyFolder = path.join(ws, "data", "clan_clash", "2026-01-03");
    const nullFolder = path.join(ws, "data", "clan_clash", "2026-01-04");
    const arrayFolder = path.join(ws, "data", "clan_clash", "2026-01-05");
    await Promise.all([
      fs.mkdir(emptyFolder, { recursive: true }),
      fs.mkdir(nullFolder, { recursive: true }),
      fs.mkdir(arrayFolder, { recursive: true }),
    ]);
    await Promise.all([
      fs.writeFile(path.join(emptyFolder, "data.json"), "", "utf8"),
      fs.writeFile(path.join(nullFolder, "data.json"), "null", "utf8"),
      fs.writeFile(path.join(arrayFolder, "data.json"), "[]", "utf8"),
    ]);

    expect(await loadEnemyMap(ws)).toEqual({});
  });

  it("uses webp source keys and name-only legacy records", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-06");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "data.json"),
      JSON.stringify({
        "000_000_005-Latin.webp": { nameLatin: "Latin", power: 5 },
        "latin-only.png": { nameLatin: "OnlyLatin", power: 7 },
        "legacy.png": {
          name: "Display",
          nameLatin: "",
          power: "6",
          canonical: null,
          originalFileName: 42,
        },
      }),
      "utf8",
    );

    const map = await loadEnemyMap(ws);
    const rows = collectEnemyEntriesFromMap(map, ws);

    expect(rows).toHaveLength(3);
    expect(findEnemyRowBySourceRel(map, "data/clan_clash/2026-01-06/000_000_005-Latin.webp", ws))
      .toMatchObject({
        canonicalKey: "000_000_005-Latin.webp",
        entry: { name: null, nameLatin: "Latin", power: 5 },
      });
    expect(findEnemyRowBySourceRel(map, "data/clan_clash/2026-01-06/latin-only.png", ws))
      .toMatchObject({
        entry: { name: null, nameLatin: "OnlyLatin", power: 7 },
      });
    expect(findEnemyRowBySourceRel(map, "data/clan_clash/2026-01-06/legacy.png", ws))
      .toMatchObject({
        originalFileName: "legacy.png",
        entry: { name: "Display", nameLatin: null, power: 6 },
      });
  });

  it("ignores an unparseable data.json and warns once", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-01");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "data.json"), "{oops", "utf8");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await loadEnemyMap(ws)).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("ignoring unparseable");
  });

  it("skips invalid entries and warns once per folder", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-01");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "data.json"),
      JSON.stringify({
        "good.png": { name: "HuN", power: 1234 },
        "zero.png": { name: "X", power: 0 },
        "nameless.png": { power: 5, name: "" },
      }),
      "utf8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const map = await loadEnemyMap(ws);
    const rows = collectEnemyEntriesFromMap(map, ws);

    expect(rows).toHaveLength(1);
    expect(rows[0].entry).toMatchObject({ name: "HuN", power: 1234 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("skipped 2 invalid entries");
  });

  it("uses the singular warning for one skipped entry", async () => {
    const ws = await tmpDir();
    const folder = path.join(ws, "data", "clan_clash", "2026-01-07");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "data.json"),
      JSON.stringify({ "invalid.png": { name: "", power: 5 } }),
      "utf8",
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await loadEnemyMap(ws);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("skipped 1 invalid entry");
  });
});
