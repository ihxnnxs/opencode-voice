import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VoiceRuntime } from "../lib/engine.js";

function fakeRecorder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-voice-recorder-"));
  const ffmpeg = path.join(dir, "ffmpeg");
  fs.writeFileSync(ffmpeg, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("-version")) {
  console.log("ffmpeg version test");
  process.exit(0);
}
if (args.includes("-list_devices")) {
  console.error('"Microphone (Realtek)" (audio)\\n"virtual-audio-capturer" (audio)');
  process.exit(1);
}
const mic = args[args.indexOf("-i") + 1];
if (mic === "audio=Broken microphone") {
  console.error("Cannot open capture device");
  process.exit(1);
}
if (args[args.indexOf("-flush_packets") + 1] !== "1") process.exit(2);
const file = args.at(-1);
setTimeout(() => fs.writeFileSync(file, Buffer.alloc(0)), 1050);
setTimeout(() => fs.writeFileSync(file, Buffer.alloc(4096, 1)), 1200);
process.stdin.on("data", (data) => {
  if (data.toString().includes("q")) process.exit(0);
});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const runtime = new VoiceRuntime({ platform: "win32", ffmpeg, downloadDir: dir });
  t.after(async () => {
    await runtime.cancel();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return runtime;
}

test("waits for the slow selected DirectShow microphone and stops it cleanly", { skip: process.platform === "win32" }, async (t) => {
  const runtime = fakeRecorder(t);
  const file = await runtime.start({ mic: "Microphone (Realtek)" });
  assert.equal(await runtime.stop(), file);
  assert.equal(fs.statSync(file).size, 4096);
  const log = fs.readFileSync(runtime.recorderLog, "utf8");
  assert.match(log, /Command: .*"audio=Microphone \(Realtek\)".*-flush_packets 1/);
  assert.match(log, /Recording ready after/);
  assert.match(log, /Recording stopped \(4096 bytes\)/);
  assert.doesNotMatch(log, /virtual-audio-capturer|audio=default/);
});

test("does not fall back when an explicitly selected microphone fails", { skip: process.platform === "win32" }, async (t) => {
  const runtime = fakeRecorder(t);
  await assert.rejects(runtime.start({ mic: "Broken microphone" }), /Cannot open capture device[\s\S]*Command:[\s\S]*Recorder log:/);
  const log = fs.readFileSync(runtime.recorderLog, "utf8");
  assert.match(log, /stderr: Cannot open capture device/);
  assert.doesNotMatch(log, /Realtek|virtual-audio-capturer|audio=default/);
  assert.equal(runtime.isRecording(), false);
});

test("default DirectShow selection tries enumerated devices without audio=default", { skip: process.platform === "win32" }, async (t) => {
  const runtime = fakeRecorder(t);
  await runtime.start({ mic: "audio=default" });
  await runtime.stop();
  const log = fs.readFileSync(runtime.recorderLog, "utf8");
  assert.match(log, /Command: .*"audio=Microphone \(Realtek\)"/);
  assert.doesNotMatch(log, /Command: .*audio=default|virtual-audio-capturer/);
});
