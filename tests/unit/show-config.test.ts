import { afterEach, describe, expect, it, vi } from "vitest";
import dotenv from "dotenv";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import {
  composeConfigSummary,
  formatSource,
  loadConfig,
  loadEnvLocal,
  runShowConfig,
} from "../../scripts/llm/show-llm-config.mjs";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("show-llm-config", () => {
  it("formats values with their source", () => {
    expect(formatSource(undefined, "env")).toEqual({ value: null, source: "env" });
    expect(formatSource("qwen", "config")).toEqual({ value: "qwen", source: "config" });
  });

  it("composes sources from .env.local first", () => {
    const out = composeConfigSummary(
      { requestTimeoutMs: 1000, predictionCachePaths: ["p"] },
      {
        LLM_HOST: "local-host",
        LLM_MODEL: "local-model",
        LM_API_TOKEN: "t0",
        LLM_SKIP_CACHE_CLEAR: "1",
      },
      { LLM_HOST: "env-host" },
    );
    expect(out.host).toEqual({ value: "local-host", source: ".env.local" });
    expect(out.model).toEqual({ value: "local-model", source: ".env.local" });
    expect(out.tokenSource).toBe(".env.local");
    expect(out.skipCacheClearFlag).toEqual({ value: "1", source: ".env.local" });
    expect(out.requestTimeoutMs).toEqual({ value: 1000, source: "config" });
  });

  it("falls back to env, config and defaults", () => {
    const fromEnv = composeConfigSummary(
      {},
      {},
      { LLM_HOST: "env-host", LLM_MODEL: "env-model", LM_API_TOKEN: "t" },
    );
    expect(fromEnv.host).toEqual({ value: "env-host", source: "env" });
    expect(fromEnv.model).toEqual({ value: "env-model", source: "env" });
    expect(fromEnv.tokenSource).toBe("env");

    const defaults = composeConfigSummary({}, {}, {});
    expect(defaults.host).toEqual({ value: "http://127.0.0.1:1234", source: "config" });
    expect(defaults.model).toEqual({ value: null, source: "config" });
    expect(defaults.tokenPresent).toBe(false);
    expect(defaults.tokenSource).toBeNull();
    expect(defaults.skipCacheClearFlag).toEqual({ value: null, source: null });
    expect(defaults.clearPredictionCacheBeforeRun).toEqual({ value: false, source: "config" });
    expect(composeConfigSummary({}, {}, { LLM_SKIP_CACHE_CLEAR: "true" }).skipCacheClearFlag).toEqual({
      value: "true",
      source: "env",
    });
  });

  it("loads .env.local when present and returns {} otherwise", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-env-"));
    const file = path.join(dir, ".env.local");
    await fs.writeFile(file, "LLM_HOST=local-host\n");
    const saved = process.env.LLM_HOST;
    try {
      expect(loadEnvLocal(file)).toMatchObject({ LLM_HOST: "local-host" });
    } finally {
      if (saved === undefined) delete process.env.LLM_HOST;
      else process.env.LLM_HOST = saved;
    }
    expect(loadEnvLocal(path.join(dir, "missing"))).toEqual({});

    const config = vi.spyOn(dotenv, "config").mockReturnValue({ parsed: undefined } as never);
    try {
      expect(loadEnvLocal("mock-env-path")).toEqual({});
    } finally {
      config.mockRestore();
    }

    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("uses defaults when config cannot be read and when optional arguments are omitted", async () => {
    const readFile = vi.spyOn(fs, "readFile").mockRejectedValueOnce(new Error("unavailable"));
    await expect(loadConfig()).resolves.toEqual({});
    readFile.mockRestore();

    const saved = {
      LLM_HOST: process.env.LLM_HOST,
      LLM_MODEL: process.env.LLM_MODEL,
      LM_API_TOKEN: process.env.LM_API_TOKEN,
      LLM_SKIP_CACHE_CLEAR: process.env.LLM_SKIP_CACHE_CLEAR,
    };
    delete process.env.LLM_HOST;
    delete process.env.LLM_MODEL;
    delete process.env.LM_API_TOKEN;
    delete process.env.LLM_SKIP_CACHE_CLEAR;
    try {
      expect(composeConfigSummary()).toMatchObject({
        host: { value: "http://127.0.0.1:1234", source: "config" },
        model: { value: null, source: "config" },
        tokenPresent: false,
        skipCacheClearFlag: { value: null, source: null },
      });

      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      runShowConfig();
      expect(log).toHaveBeenCalledTimes(5);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("prints the summary and file pointers", () => {
    const logs: string[] = [];
    const out = runShowConfig({
      config: { host: "cfg" },
      envLocal: { LLM_MODEL: "m" },
      log: (line: unknown) => logs.push(String(line)),
    });
    expect(out.model).toEqual({ value: "m", source: ".env.local" });
    expect(logs.join("\n")).toContain("Files:");
    expect(logs.join("\n")).toContain("config:");
  });

  it("loads config/llm.json including the ROI reference", async () => {
    const config = await loadConfig();
    expect(typeof config.host).toBe("string");
    expect(typeof config.defaultModel).toBe("string");
    expect(config.roiReference).toEqual({ width: 900, height: 1600 });
  });

  it("runs the direct CLI and reports both Error and non-Error failures", async () => {
    const entry = fileURLToPath(new URL("../../scripts/llm/show-llm-config.mjs", import.meta.url));
    const originalArgv = process.argv;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    process.argv = [process.execPath, entry];

    try {
      await import("../../scripts/llm/show-llm-config.mjs");
      await vi.waitFor(() => expect(log).toHaveBeenCalled());
      expect(log).toHaveBeenCalledTimes(5);

      for (const failure of [new Error("logger failed"), "logger failed"]) {
        vi.resetModules();
        process.argv = [process.execPath, entry];
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        log.mockImplementation(() => {
          throw failure;
        });
        const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

        try {
          await import("../../scripts/llm/show-llm-config.mjs");
          await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
          expect(error).toHaveBeenCalledWith(
            failure instanceof Error ? failure.message : failure,
          );
        } finally {
          exit.mockRestore();
          error.mockRestore();
        }
      }
    } finally {
      process.argv = originalArgv;
    }
  });
});
