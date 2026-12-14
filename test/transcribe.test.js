import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VoiceRuntime } from "../lib/engine.js";
import { MODELS } from "../lib/models.js";

function fakeEngine(t, command) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-voice-transcribe-"));
  const argsFile = path.join(dir, "args.json");
  const binary = path.join(dir, command);
  fs.writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log("bonjour le monde");
`, { mode: 0o755 });
  const model = command === "opencode-voice-transcribe"
    ? MODELS.find((entry) => entry.engine === "transcribe-cpp")
    : MODELS.find((entry) => entry.engine === "whisper.cpp");
  fs.mkdirSync(path.join(dir, "models"), { recursive: true });
  fs.writeFileSync(path.join(dir, "models", model.filename), "fake model");
  const wav = path.join(dir, "in.wav");
  fs.writeFileSync(wav, Buffer.alloc(64));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const optionKey = command === "opencode-voice-transcribe" ? "transcribeCpp" : "whisperCli";
  const runtime = new VoiceRuntime({ [optionKey]: binary });
  return { runtime, model, wav, dir, argsFile };
}

function readArgs(fixture) {
  return JSON.parse(fs.readFileSync(fixture.argsFile, "utf8"));
}

function flagValue(args, flag) {
  return args[args.indexOf(flag) + 1];
}

test("sends -l auto to whisper-cli when the language is auto", async (t) => {
  const fixture = fakeEngine(t, "whisper-cli");
  const text = await fixture.runtime.transcribe(fixture.wav, fixture.model, {
    language: "auto",
    downloadDir: fixture.dir,
  });
  const args = readArgs(fixture);
  assert.equal(flagValue(args, "-l"), "auto");
  assert.equal(text, "bonjour le monde");
});

test("sends the explicit language to whisper-cli", async (t) => {
  const fixture = fakeEngine(t, "whisper-cli");
  await fixture.runtime.transcribe(fixture.wav, fixture.model, {
    language: "fr",
    downloadDir: fixture.dir,
  });
  assert.equal(flagValue(readArgs(fixture), "-l"), "fr");
});

test("sends the explicit language to the transcribe-cpp sidecar", async (t) => {
  const fixture = fakeEngine(t, "opencode-voice-transcribe");
  await fixture.runtime.transcribe(fixture.wav, fixture.model, {
    language: "fr",
    downloadDir: fixture.dir,
  });
  assert.equal(flagValue(readArgs(fixture), "--language"), "fr");
});

test("omits --language for the transcribe-cpp sidecar when the language is auto", async (t) => {
  const fixture = fakeEngine(t, "opencode-voice-transcribe");
  await fixture.runtime.transcribe(fixture.wav, fixture.model, {
    language: "auto",
    downloadDir: fixture.dir,
  });
  const args = readArgs(fixture);
  assert.equal(args.includes("--language"), false);
});