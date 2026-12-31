/**
 * Battle data the game ships as Unity TextAssets: attack timings, arena layout, projectile speed.
 *
 * Usage: node scripts/battle/shared-data.mjs <bin/Data dir> <output dir>
 */
import fs from "fs/promises";
import path from "path";
import { WORKSPACE_ROOT } from "../enemy-records.mjs";
import { UsageError, isMain } from "../cli.mjs";

export const DEFAULT_SHARED_DIR = path.join(WORKSPACE_ROOT, "data", "apk", "shared_3.4.1");
export const SHARED_ASSETS = ["characterAnimations", "locations", "ballistic"];

const FIXED_ONE = 2 ** 32;
const NAME_LENGTH_OFFSET = 144;
const align4 = (value) => Math.ceil(value / 4) * 4;

/**
 * Convert the game's Q32.32 fixed-point strings to numbers, recursively.
 * @param {any} value
 * @returns {any}
 */
export function decodeFixed(value) {
  if (Array.isArray(value)) return value.map(decodeFixed);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeFixed(v)]));
  }
  return typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) / FIXED_ONE : value;
}

/**
 * Read a TextAsset (name + body) from a single-object Unity serialized file.
 * @param {Buffer} buffer
 * @returns {{ name: string, text: string } | null}
 */
export function parseTextAsset(buffer) {
  if (buffer.length < NAME_LENGTH_OFFSET + 8) return null;
  const nameLength = buffer.readUInt32LE(NAME_LENGTH_OFFSET);
  const nameStart = NAME_LENGTH_OFFSET + 4;
  const sizeAt = nameStart + align4(nameLength);
  if (nameLength === 0 || sizeAt + 4 > buffer.length) return null;
  const size = buffer.readUInt32LE(sizeAt);
  if (sizeAt + 4 + size > buffer.length) return null;
  return {
    name: buffer.toString("utf8", nameStart, nameStart + nameLength),
    text: buffer.toString("utf8", sizeAt + 4, sizeAt + 4 + size),
  };
}

/**
 * Extract the battle assets, decoded to plain numbers.
 * @param {string} assetsDir
 * @param {string} outputDir
 */
export async function extractSharedData(assetsDir, outputDir) {
  await fs.mkdir(outputDir, { recursive: true });
  const written = [];
  for (const entry of await fs.readdir(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9a-f]{32}$/.test(entry.name)) continue;
    const asset = parseTextAsset(await fs.readFile(path.join(assetsDir, entry.name)));
    if (!asset || !SHARED_ASSETS.includes(asset.name)) continue;
    const decoded = decodeFixed(JSON.parse(asset.text.replace(/^\uFEFF/, "")));
    await fs.writeFile(
      path.join(outputDir, `${asset.name}.decoded.json`),
      `${JSON.stringify(decoded, null, 2)}\n`,
      "utf8",
    );
    written.push(asset.name);
  }
  return written.sort();
}

/**
 * Load decoded shared data. A missing file yields an empty table, so the simulator
 * falls back to its documented defaults.
 * @param {string} [sharedDir]
 */
export async function loadSharedData(sharedDir = DEFAULT_SHARED_DIR) {
  const tables = await Promise.all(
    SHARED_ASSETS.map(async (name) => {
      try {
        return JSON.parse(await fs.readFile(path.join(sharedDir, `${name}.decoded.json`), "utf8"));
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === "ENOENT") return {};
        throw err;
      }
    }),
  );
  return Object.fromEntries(SHARED_ASSETS.map((name, i) => [name, tables[i]]));
}

/**
 * @param {string[]} argv
 * @param {(message: string) => void} [log]
 */
export async function runExtract(argv, log = console.log) {
  if (argv.length !== 2) {
    throw new UsageError("Usage: node scripts/battle/shared-data.mjs <bin/Data dir> <output dir>");
  }
  const written = await extractSharedData(argv[0], argv[1]);
  log(`Extracted: ${written.join(", ")}`);
  return written;
}

/* v8 ignore next 6 -- process entry point */
if (isMain(import.meta.url)) {
  runExtract(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
