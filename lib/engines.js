import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { spawn } from "node:child_process";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { sha256, ensureDir, replaceFile } from "./download.js";
import { getCacheDir } from "./models.js";
import { getBundledEngineDir, resolveCommand } from "./engine.js";

export const DEFAULT_ENGINE_REGISTRY_URL = "https://github.com/ihxnnxs/opencode-voice/releases/download/v0.2.0/registry.json";
const TRANSCRIBE_ENGINE_REGISTRY_URL = "https://github.com/ihxnnxs/opencode-voice/releases/download/engines-2026-12/registry.json";

export const ENGINES = {
  "whisper.cpp": {
    id: "whisper.cpp",
    command: "whisper-cli",
    probeArgs: ["--help"],
    probeContains: ["--model", "--file"],
  },
  "transcribe-cpp": {
    id: "transcribe-cpp",
    command: "opencode-voice-transcribe",
    probeArgs: ["--help"],
    probeContains: ["--model", "--file"],
  },
};

const DEFAULT_ENGINE_DOWNLOAD_RETRIES = 5;
const DEFAULT_ENGINE_DOWNLOAD_TIMEOUT_MS = 120000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEngine(engineId) {
  const engine = ENGINES[engineId];
  if (!engine) throw new Error(`Unsupported engine: ${engineId}`);
  return engine;
}

function executableName(engineId, options = {}) {
  const command = getEngine(engineId).command;
  return (options.platform || process.platform) === "win32" ? `${command}.exe` : command;
}

function temporaryBinaryPath(binaryPath) {
  const extension = path.extname(binaryPath);
  if (!extension) return `${binaryPath}.tmp-${process.pid}`;
  return path.join(path.dirname(binaryPath), `${path.basename(binaryPath, extension)}.tmp-${process.pid}${extension}`);
}

function normalizePlatform(value) {
  if (value === "x64" || value === "arm64") return value;
  if (value === "amd64") return "x64";
  if (value === "aarch64") return "arm64";
  return value;
}

export function getEnginePlatformKey(options = {}) {
  return `${options.platform || process.platform}-${normalizePlatform(options.arch || process.arch)}`;
}

function withDownloadDir(options = {}, settings = {}) {
  return { ...options, downloadDir: settings.downloadDir || options.downloadDir };
}

export function getManagedEngineDir(engineId = "whisper.cpp", options = {}, settings = {}) {
  return getBundledEngineDir(getEngine(engineId).command, withDownloadDir(options, settings));
}

export function getManagedEngineBinary(engineId = "whisper.cpp", options = {}, settings = {}) {
  return path.join(getManagedEngineDir(engineId, options, settings), executableName(engineId, options));
}

export function getEngineManifestPath(engineId = "whisper.cpp", options = {}, settings = {}) {
  return path.join(getManagedEngineDir(engineId, options, settings), "manifest.json");
}

export function readEngineManifest(engineId = "whisper.cpp", options = {}, settings = {}) {
  const file = getEngineManifestPath(engineId, options, settings);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function engineSource(engine, resolved, managedBinary, options = {}) {
  if (!resolved) return "missing";
  if (path.resolve(resolved) === path.resolve(managedBinary)) return "managed";
  const optionKey = engine.id === "whisper.cpp" ? "whisperCli" : "transcribeCpp";
  const envKey = engine.id === "whisper.cpp" ? "OPENCODE_VOICE_WHISPER_CLI" : "OPENCODE_VOICE_TRANSCRIBE_CPP";
  if (options[optionKey] && path.resolve(resolved) === path.resolve(options[optionKey])) return "option";
  if (process.env[envKey] && path.resolve(resolved) === path.resolve(process.env[envKey])) return "env";
  return "system";
}

export function getEngineStatus(engineId = "whisper.cpp", options = {}, settings = {}) {
  const engine = getEngine(engineId);
  const commandOptions = withDownloadDir(options, settings);
  const managedDir = getManagedEngineDir(engineId, commandOptions);
  const managedBinary = getManagedEngineBinary(engineId, commandOptions);
  const manifest = readEngineManifest(engineId, commandOptions);
  const resolvedBinary = resolveCommand(engine.command, commandOptions);

  return {
    id: engineId,
    command: engine.command,
    platform: getEnginePlatformKey(commandOptions),
    cacheDir: getCacheDir(commandOptions),
    managedDir,
    managedBinary,
    managedInstalled: fs.existsSync(managedBinary),
    manifest,
    resolvedBinary,
    source: engineSource(engine, resolvedBinary, managedBinary, commandOptions),
  };
}

function summarizeProbeOutput(output) {
  return String(output || "").replace(/\s+/g, " ").trim().slice(0, 240);
}

function engineProbeMessage(message) {
  const text = summarizeProbeOutput(message);
  if (/\b(MSVCP140|VCOMP140|VCRUNTIME140|VCRUNTIME140_1|api-ms-win-crt)\b/i.test(text)) {
    return `${text}; Windows VC++ runtime dependency is missing`;
  }
  return text || "unknown probe failure";
}

export async function probeEngine(engineId = "whisper.cpp", binaryPath, options = {}) {
  const engine = getEngine(engineId);
  if (!binaryPath) return { ok: false, message: "missing binary" };

  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const localLib = path.join(os.homedir(), ".local", "lib");
    const env = {
      ...process.env,
      PATH: [path.dirname(binaryPath), path.join(os.homedir(), ".local", "bin"), process.env.PATH].filter(Boolean).join(path.delimiter),
      LD_LIBRARY_PATH: [localLib, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
      DYLD_LIBRARY_PATH: [localLib, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(path.delimiter),
      ...options.env,
    };
    const proc = spawn(binaryPath, engine.probeArgs, { stdio: ["ignore", "pipe", "pipe"], env });
    timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      finish({ ok: false, message: "probe timed out" });
    }, options.timeoutMs || 10000);

    proc.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });
    proc.on("error", (error) => {
      finish({ ok: false, message: engineProbeMessage(error.message) });
    });
    proc.on("exit", (code, signal) => {
      const requiresUpdate = engineId === "transcribe-cpp" && options.requireUpdatedEngine !== false;
      const ok = engine.probeContains.every((item) => output.includes(item)) &&
        (!requiresUpdate || output.includes("Supports GigaAM-v4"));
      const detail = summarizeProbeOutput(output) || `exit ${code ?? signal ?? "unknown"}`;
      finish({ ok, message: ok ? "ok" : engineProbeMessage(requiresUpdate && !output.includes("Supports GigaAM-v4")
        ? `${engine.command} needs the updated GigaAM-v4-capable runtime`
        : `unexpected ${engine.command} help output: ${detail}`) });
    });
  });
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(`Engine download timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function engineDownloadTimeoutMs(options = {}, hooks = {}) {
  return Number(options.engineDownloadTimeoutMs || options.downloadTimeoutMs || hooks.timeoutMs || DEFAULT_ENGINE_DOWNLOAD_TIMEOUT_MS);
}

function engineDownloadTimeoutError(url, timeoutMs) {
  return new Error(`Engine download stalled after ${Math.round(timeoutMs / 1000)}s: ${url}`);
}

async function readJsonUrl(url, options = {}) {
  if (url.startsWith("file://")) return JSON.parse(await fs.promises.readFile(new URL(url), "utf8"));
  if (!/^https?:\/\//.test(url)) return JSON.parse(await fs.promises.readFile(path.resolve(url), "utf8"));

  const response = await fetchWithTimeout(url, {}, Number(options.timeoutMs || 60000));
  if (!response.ok) throw new Error(`Engine registry failed: HTTP ${response.status}`);
  return response.json();
}

export function getEngineRegistryUrl(options = {}, engineId) {
  return options.engineRegistry || process.env.OPENCODE_VOICE_ENGINE_REGISTRY ||
    (engineId === "transcribe-cpp" ? TRANSCRIBE_ENGINE_REGISTRY_URL : DEFAULT_ENGINE_REGISTRY_URL);
}

export async function loadEngineRegistry(options = {}, engineId) {
  const url = getEngineRegistryUrl(options, engineId);
  const registry = await readJsonUrl(url, options);
  if (registry?.schema !== "opencode-voice.engines.v1") throw new Error("Unsupported engine registry schema");
  return { url, registry };
}

function engineDefinition(registry, engineId) {
  if (Array.isArray(registry.engines)) return registry.engines.find((engine) => engine.id === engineId);
  return registry.engines?.[engineId];
}

function selectEngineAsset(registry, engineId, platform) {
  const engine = engineDefinition(registry, engineId);
  if (!engine) throw new Error(`Engine not found in registry: ${engineId}`);
  const asset = engine.assets?.[platform];
  if (!asset) throw new Error(`No managed ${engineId} engine asset for ${platform}`);
  if (asset.kind !== "single-binary-gzip") throw new Error(`Unsupported engine asset kind: ${asset.kind}`);
  return { engine, asset };
}

async function downloadAsset(asset, compressedFile, hooks = {}, attempt = 1, attempts = 1, options = {}) {
  if (asset.url.startsWith("file://") || !/^https?:\/\//.test(asset.url)) {
    const source = asset.url.startsWith("file://") ? new URL(asset.url) : path.resolve(asset.url);
    const stat = await fs.promises.stat(source);
    let downloaded = 0;
    hooks.onProgress?.({ state: "downloading", downloaded, total: stat.size, percent: 0, attempt, attempts });
    const progress = new Transform({
      transform(chunk, _encoding, callback) {
        downloaded += chunk.length ?? chunk.byteLength ?? 0;
        hooks.onProgress?.({ state: "downloading", downloaded, total: stat.size, percent: stat.size ? (downloaded / stat.size) * 100 : 0, attempt, attempts });
        callback(null, chunk);
      },
    });
    await pipeline(fs.createReadStream(source), progress, fs.createWriteStream(compressedFile));
    return;
  }

  const timeoutMs = engineDownloadTimeoutMs(options, hooks);
  const response = await fetchWithTimeout(asset.url, {}, timeoutMs);
  if (!response.ok) throw new Error(`Engine download failed: HTTP ${response.status}`);

  const contentLength = Number(response.headers.get("content-length") || asset.size || 0);
  let downloaded = 0;
  hooks.onProgress?.({ state: "downloading", downloaded, total: contentLength, percent: 0, attempt, attempts });

  const body = response.body?.getReader ? Readable.fromWeb(response.body) : response.body;
  if (!body) throw new Error("Engine download failed: empty response body");

  const controller = new AbortController();
  let stallTimer;
  const resetStallTimer = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), timeoutMs);
  };

  const progress = new Transform({
    transform(chunk, _encoding, callback) {
      resetStallTimer();
      downloaded += chunk.length ?? chunk.byteLength ?? 0;
      hooks.onProgress?.({ state: "downloading", downloaded, total: contentLength, percent: contentLength ? (downloaded / contentLength) * 100 : 0, attempt, attempts });
      callback(null, chunk);
    },
  });

  resetStallTimer();
  try {
    await pipeline(body, progress, fs.createWriteStream(compressedFile), { signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") throw engineDownloadTimeoutError(asset.url, timeoutMs);
    throw error;
  } finally {
    clearTimeout(stallTimer);
  }
}

async function writeManifest(engineId, managedBinary, source, options = {}) {
  const engine = getEngine(engineId);
  const hash = await sha256(managedBinary);
  const stat = await fs.promises.stat(managedBinary);
  const manifest = {
    schema: "opencode-voice.engine-install.v1",
    id: engineId,
    kind: "cli",
    command: engine.command,
    platform: getEnginePlatformKey(options),
    version: source.version || "local-import",
    source,
    files: [{ path: path.basename(managedBinary), sha256: hash, size: stat.size }],
    installedAt: new Date().toISOString(),
  };

  await fs.promises.writeFile(path.join(path.dirname(managedBinary), "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export async function installManagedEngine(engineId = "whisper.cpp", options = {}, settings = {}, hooks = {}) {
  getEngine(engineId);

  const commandOptions = withDownloadDir(options, settings);
  const managedDir = getManagedEngineDir(engineId, commandOptions);
  const managedBinary = getManagedEngineBinary(engineId, commandOptions);
  if (!hooks.force && fs.existsSync(managedBinary)) {
    const probe = await probeEngine(engineId, managedBinary);
    if (probe.ok) return { manifest: readEngineManifest(engineId, commandOptions), managedBinary, skipped: true };
  }

  hooks.onProgress?.({ state: "registry", downloaded: 0, total: 0, percent: 0, attempt: 1, attempts: 1 });
  const { url: registryUrl, registry } = await loadEngineRegistry(commandOptions, engineId);
  const platform = getEnginePlatformKey(commandOptions);
  const { engine, asset } = selectEngineAsset(registry, engineId, platform);

  await ensureDir(managedDir);
  const compressedFile = path.join(managedDir, `${path.basename(asset.url || `${platform}.gz`)}.download`);
  const tmpBinary = temporaryBinaryPath(managedBinary);
  const attempts = Number(commandOptions.engineDownloadRetries || hooks.retries || DEFAULT_ENGINE_DOWNLOAD_RETRIES);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await fs.promises.unlink(compressedFile).catch(() => {});
      await fs.promises.unlink(tmpBinary).catch(() => {});
      await downloadAsset(asset, compressedFile, hooks, attempt, attempts, commandOptions);

      hooks.onProgress?.({ state: "verifying", downloaded: asset.size || 0, total: asset.size || 0, percent: 100, attempt, attempts });
      if (asset.sha256 && (await sha256(compressedFile)) !== asset.sha256) throw new Error("Engine archive SHA256 mismatch");

      hooks.onProgress?.({ state: "decompressing", downloaded: asset.size || 0, total: asset.size || 0, percent: 100, attempt, attempts });
      await pipeline(fs.createReadStream(compressedFile), createGunzip(), fs.createWriteStream(tmpBinary));
      await fs.promises.chmod(tmpBinary, Number.parseInt(asset.binary?.mode || "755", 8));

      hooks.onProgress?.({ state: "verifying-binary", downloaded: asset.binary?.size || 0, total: asset.binary?.size || 0, percent: 100, attempt, attempts });
      if (asset.binary?.sha256 && (await sha256(tmpBinary)) !== asset.binary.sha256) throw new Error("Engine binary SHA256 mismatch");

      hooks.onProgress?.({ state: "probing", downloaded: asset.binary?.size || 0, total: asset.binary?.size || 0, percent: 100, attempt, attempts });
      const probe = await probeEngine(engineId, tmpBinary);
      if (!probe.ok) throw new Error(`Engine probe failed: ${probe.message}`);

      await replaceFile(tmpBinary, managedBinary);
      await fs.promises.unlink(compressedFile).catch(() => {});
      const manifest = await writeManifest(
        engineId,
        managedBinary,
        {
          type: "registry",
          registry: registryUrl,
          url: asset.url,
          version: engine.version || registry.version || "registry",
          upstream: engine.upstream,
        },
        commandOptions,
      );
      hooks.onProgress?.({ state: "done", downloaded: asset.binary?.size || asset.size || 0, total: asset.binary?.size || asset.size || 0, percent: 100, attempt, attempts });
      return { manifest, managedBinary, skipped: false };
    } catch (error) {
      lastError = error;
      await fs.promises.unlink(tmpBinary).catch(() => {});
      if (attempt >= attempts) break;
      hooks.onRetry?.({ error, attempt, attempts, nextAttempt: attempt + 1 });
      await sleep(Math.min(1000 * attempt, 3000));
    }
  }

  throw lastError;
}

export async function importManagedEngine(engineId = "whisper.cpp", sourcePath, options = {}, settings = {}) {
  const engine = getEngine(engineId);
  if (!sourcePath) throw new Error(`Pass an ${engine.command} path to import`);

  const source = path.resolve(sourcePath.replace(/^~(?=$|\/)/, os.homedir()));
  const stat = await fs.promises.stat(source).catch(() => null);
  if (!stat?.isFile()) throw new Error(`Engine binary not found: ${source}`);

  const commandOptions = withDownloadDir(options, settings);
  const managedDir = getManagedEngineDir(engineId, commandOptions);
  const managedBinary = getManagedEngineBinary(engineId, commandOptions);
  const tmp = temporaryBinaryPath(managedBinary);
  await ensureDir(managedDir);
  await fs.promises.copyFile(source, tmp);
  await fs.promises.chmod(tmp, 0o755);

  const probe = await probeEngine(engineId, tmp, { requireUpdatedEngine: false });
  if (!probe.ok) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw new Error(`Imported binary failed probe: ${probe.message}`);
  }

  await replaceFile(tmp, managedBinary);
  const manifest = await writeManifest(engineId, managedBinary, { type: "local-file", path: source }, commandOptions);
  return { manifest, managedBinary };
}

export async function removeManagedEngine(engineId = "whisper.cpp", options = {}, settings = {}) {
  getEngine(engineId);
  const dir = getManagedEngineDir(engineId, options, settings);
  await fs.promises.rm(dir, { recursive: true, force: true });
  return dir;
}
