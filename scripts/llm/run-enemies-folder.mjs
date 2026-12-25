#!/usr/bin/env node
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function runNode(args, options = {}) {
  const { cwd = process.cwd(), env = process.env, logFd } = options;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["inherit", "pipe", "pipe"] });
    child.stdout?.on("data", (c) => {
      process.stdout.write(c);
      if (typeof logFd === "number") fs.writeSync(logFd, c);
    });
    child.stderr?.on("data", (c) => {
      process.stderr.write(c);
      if (typeof logFd === "number") fs.writeSync(logFd, c);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = argv.find((value) => !value.startsWith("-"));
  const force = argv.includes("--force");
  const cacheFlag = argv.find((value) => value === "--clear-cache" || value === "--no-clear-cache");
  if (!arg) {
    console.error("Usage: node scripts/llm/run-enemies-folder.mjs <folder-path> [--force] [--clear-cache|--no-clear-cache]");
    process.exit(1);
  }
  const folder = path.isAbsolute(arg) ? arg : path.resolve(process.cwd(), arg);
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
    console.error("Not a directory:", folder);
    process.exit(1);
  }

  const logPath = path.join(folder, "log.txt");
  const logFd = fs.openSync(logPath, "a");
  try {
    const files = fs.readdirSync(folder).filter((n) => /\.(png|jpe?g)$/i.test(n)).sort();
    if (files.length === 0) {
      console.log("No images found in", folder);
      return;
    }

    console.log(`Processing ${files.length} images in ${folder}`);
    for (const f of files) {
      const img = path.join(folder, f);
      console.log(`\n[LLM-enemy] ${f}`);
      const extractArgs = [path.join(__dirname, "llm-enemy-extract.mjs"), img, "--crops"];
      if (force) extractArgs.push("--force");
      if (cacheFlag) extractArgs.push(cacheFlag);
      await runNode(extractArgs, { env: process.env, logFd });
    }

    // Regenerate index.html for the folder (webp)
    console.log("\n[Wiki] regenerating index.html for enemies folder");
    await runNode([path.join(__dirname, "..", "generate-wiki-table.mjs"), folder, "webp"], { env: process.env, logFd });
    console.log("Done");
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {}
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

