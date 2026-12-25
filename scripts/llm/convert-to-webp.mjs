/**
 * Convert originals to canonical .webp files (moved into LLM scripts).
 *
 * Usage:
 *   node scripts/llm/convert-to-webp.mjs
 *   node scripts/llm/convert-to-webp.mjs --dry-run
 */
import fs from "fs/promises";
import path from "path";
import { writeWebpFromRasterFile } from "./enemy-image-webp.mjs";
import {
  collectEnemyEntriesFromMap,
  loadEnemyMap,
  WORKSPACE_ROOT,
} from "../enemy-records.mjs";
import { isMain } from "../cli.mjs";

export function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
  }
  return args;
}

/**
 * Convert mapped originals to canonical webp files; returns the counters.
 * @param {{
 *   dryRun?: boolean,
 *   rows?: { folderAbs: string, canonicalKey: string, originalFileName: string, entry: object }[],
 *   loadRows?: () => Promise<{ folderAbs: string, canonicalKey: string, originalFileName: string, entry: object }[]>,
 *   access?: (filePath: string) => Promise<unknown>,
 *   write?: (from: string, to: string) => Promise<unknown>,
 * }} [options]
 */
export async function runConvertToWebp({
  dryRun = false,
  rows,
  loadRows = async () => collectEnemyEntriesFromMap(await loadEnemyMap(), WORKSPACE_ROOT),
  access = (filePath) => fs.access(filePath),
  write = writeWebpFromRasterFile,
} = {}) {
  const mappedRows = rows ?? (await loadRows());

  let planned = 0;
  let skipped = 0;
  let missing = 0;

  for (const { folderAbs, canonicalKey, originalFileName, entry } of mappedRows) {
    const orig =
      (typeof originalFileName === "string" ? originalFileName.trim() : "") ||
      (typeof entry.originalFileName === "string" ? entry.originalFileName.trim() : "");
    if (!orig) {
      console.warn(`No original file node / originalFileName for ${canonicalKey}, skipping`);
      missing++;
      continue;
    }

    const fromPath = path.join(folderAbs, orig);
    const toPath = path.join(folderAbs, canonicalKey);

    try {
      await access(fromPath);
    } catch {
      console.warn(`Source missing: ${fromPath}`);
      missing++;
      continue;
    }

    try {
      await access(toPath);
      skipped++;
      continue;
    } catch {
      // create
    }

    planned++;
    if (dryRun) {
      console.log(`Would convert:\n  ${fromPath}\n  -> ${toPath}`);
      continue;
    }

    console.log(`Converting:\n  ${fromPath}\n  -> ${toPath}`);
    await write(fromPath, toPath);
  }

  return { planned, skipped, missing };
}

/**
 * Run the CLI flow with injectable conversion dependencies and output.
 * @param {string[]} [argv]
 * @param {{ log?: (...args: any[]) => void, rows?: object[], access?: (filePath: string) => Promise<unknown>, write?: (from: string, to: string) => Promise<unknown> }} [options]
 */
export async function runConvertToWebpCli(
  argv = process.argv.slice(2),
  { log = (...args) => console.log(...args), ...convertOptions } = {},
) {
  const { dryRun } = parseArgs(argv);
  const { planned, skipped, missing } = await runConvertToWebp({
    ...convertOptions,
    dryRun,
  });
  log(
    dryRun
      ? `Dry-run: ${planned} would convert, ${skipped} already exist, ${missing} skipped (missing data/files).`
      : `Done: ${planned} converted, ${skipped} already existed, ${missing} skipped.`,
  );
  return { planned, skipped, missing };
}

async function main() {
  await runConvertToWebpCli();
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

