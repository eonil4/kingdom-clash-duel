import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  isRetryableFsError,
  writeJsonAtomic,
} from "../../scripts/atomic-json.mjs";

const dirs: string[] = [];

async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-atomic-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("rename retries", () => {
  it("retries EBUSY and EPERM but not other errors", async () => {
    const dir = await tmpDir();
    const target = path.join(dir, "x.json");
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const rename = vi
      .fn()
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(Object.assign(new Error("perm"), { code: "EPERM" }))
      .mockResolvedValueOnce(undefined);
    const delay = vi.fn(async () => {});

    await writeJsonAtomic(target, { a: 1 }, { rename, delay });
    expect(rename).toHaveBeenCalledTimes(3);
    expect(delay).toHaveBeenCalledTimes(2);

    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(
      writeJsonAtomic(path.join(dir, "y.json"), { a: 1 }, {
        rename: vi.fn().mockRejectedValue(denied),
        delay,
      }),
    ).rejects.toThrow("denied");
    expect(isRetryableFsError(busy)).toBe(true);
    expect(isRetryableFsError(denied)).toBe(false);
    expect(isRetryableFsError(null)).toBe(false);
    expect(isRetryableFsError({ code: "EPERM" })).toBe(true);
    expect(isRetryableFsError({})).toBe(false);
    expect(isRetryableFsError("EBUSY")).toBe(false);
    await expect(fs.access(path.join(dir, "y.json"))).rejects.toThrow();
  });

  it("uses the default backoff when a locked destination becomes writable", async () => {
    const dir = await tmpDir();
    const target = path.join(dir, "retried.json");
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const rename = vi
      .fn()
      .mockRejectedValueOnce(busy)
      .mockImplementation((from, to) => fs.rename(from, to));

    await writeJsonAtomic(target, { recovered: true }, { rename });

    expect(rename).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(target, "utf8"))).toEqual({ recovered: true });
  });

  it("cleans up the temp file after the final retryable rename failure", async () => {
    const dir = await tmpDir();
    const target = path.join(dir, "still-locked.json");
    const busy = Object.assign(new Error("still busy"), { code: "EBUSY" });
    const rename = vi.fn().mockRejectedValue(busy);
    const delay = vi.fn(async () => {});

    await expect(writeJsonAtomic(target, { a: 1 }, { rename, delay })).rejects.toThrow(
      "still busy",
    );

    expect(rename).toHaveBeenCalledTimes(10);
    expect(delay).toHaveBeenCalledTimes(9);
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await expect(fs.access(target)).rejects.toThrow();
  });

  it("ignores a temp file that disappeared during failed-rename cleanup", async () => {
    const dir = await tmpDir();
    const target = path.join(dir, "already-cleaned.json");
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const rename = vi.fn(async (from: string) => {
      await fs.unlink(from);
      throw denied;
    });

    await expect(
      writeJsonAtomic(target, { a: 1 }, { rename }),
    ).rejects.toThrow("denied");

    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("writeJsonAtomic", () => {
  it("writes 2-space JSON with a trailing newline and no temp leftovers", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "nested", "data.json");
    await writeJsonAtomic(file, { a: 1, b: [2] });

    expect(await fs.readFile(file, "utf8")).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}\n');
    const leftovers = (await fs.readdir(path.dirname(file))).filter((n) => n.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("replaces an existing file atomically", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "data.json");
    await writeJsonAtomic(file, { v: 1 });
    await writeJsonAtomic(file, { v: 2 });
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ v: 2 });
  });

  it("supports a compact custom indentation setting", async () => {
    const dir = await tmpDir();
    const file = path.join(dir, "compact.json");

    await writeJsonAtomic(file, { a: 1, b: 2 }, { indent: 0 });

    expect(await fs.readFile(file, "utf8")).toBe('{"a":1,"b":2}\n');
  });
});
