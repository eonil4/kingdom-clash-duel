/**
 * Extract a rectangular region from an image and save it.
 *
 * Usage:
 *   node scripts/extract_image.mjs <input> <output> <position_x> <position_y> <width> <height>
 *
 * Coordinates are pixels from the top-left of the source image.
 * Output format follows the output file extension (png, jpg, webp, …).
 */
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { UsageError, isMain } from "./cli.mjs";

function usage() {
  console.error(
    "Usage: node scripts/extract_image.mjs <input> <output> <position_x> <position_y> <width> <height>",
  );
}

/**
 * @param {string} name
 * @param {string} raw
 */
export function parseNonNegInt(name, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new UsageError(
      `Invalid ${name}: expected non-negative integer, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  if (argv.length < 6) {
    throw new UsageError("Missing arguments: <input> <output> <x> <y> <width> <height>");
  }

  const [input, output, xRaw, yRaw, wRaw, hRaw] = argv;
  const left = parseNonNegInt("position_x", xRaw);
  const top = parseNonNegInt("position_y", yRaw);
  const width = parseNonNegInt("width", wRaw);
  const height = parseNonNegInt("height", hRaw);

  if (width === 0 || height === 0) {
    throw new UsageError("width and height must be greater than 0");
  }

  return { input, output, left, top, width, height };
}

/**
 * Crop one region and write it; throws on missing input or out-of-bounds crops.
 * @param {string[]} argv
 * @param {{ log?: (...args: any[]) => void, sharpFactory?: typeof sharp }} [deps]
 */
export async function runExtractImage(
  argv,
  {
    log = (...args) => console.log(...args),
    sharpFactory = sharp,
  } = {},
) {
  const { input, output, left, top, width, height } = parseArgs(argv);

  const inputAbs = path.resolve(input);
  const outputAbs = path.resolve(output);

  try {
    await fs.access(inputAbs);
  } catch {
    throw new Error(`Input image not found: ${inputAbs}`);
  }

  const meta = await sharpFactory(inputAbs).metadata();
  if (!meta.width || !meta.height) {
    throw new Error(`Could not read image dimensions: ${inputAbs}`);
  }

  if (left + width > meta.width || top + height > meta.height) {
    throw new Error(
      `Crop out of bounds: requested (${left},${top}) ${width}x${height} ` +
        `but image is ${meta.width}x${meta.height}`,
    );
  }

  await fs.mkdir(path.dirname(outputAbs), { recursive: true });

  await sharpFactory(inputAbs)
    .extract({ left, top, width, height })
    .toFile(outputAbs);

  log(
    `Extracted ${width}x${height} at (${left},${top}) from ${meta.width}x${meta.height}`,
  );
  log(`  ${inputAbs}`);
  log(`  -> ${outputAbs}`);
  return { inputAbs, outputAbs, meta };
}

/**
 * CLI body; returns a status instead of exiting so callers can test error reporting.
 * @param {string[]} argv
 * @param {{ run?: typeof runExtractImage }} [deps]
 */
export async function runExtractImageCli(
  argv = process.argv.slice(2),
  { run = runExtractImage } = {},
) {
  try {
    const result = await run(argv);
    return { code: 0, result };
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      usage();
    } else {
      console.error(err instanceof Error ? err.message : err);
    }
    return { code: 1 };
  }
}

async function main(argv = process.argv.slice(2)) {
  const { code } = await runExtractImageCli(argv);
  if (code !== 0) process.exit(code);
}

/**
 * Run the CLI only when this module is the process entry point.
 * The injectable runner lets tests cover the top-level rejection handler.
 * @param {string[]} [argv]
 * @param {{ argv1?: string, run?: (argv: string[]) => Promise<unknown> }} [deps]
 */
export function runIfMain(
  argv = process.argv.slice(2),
  { argv1 = process.argv[1], run = main } = {},
) {
  if (isMain(import.meta.url, argv1)) {
    return run(argv).catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
  }
}

runIfMain();
