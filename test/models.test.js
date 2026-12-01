import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { HANDY_MODELS, HANDY_MODEL_CATALOG_SHA256 } from "../lib/handy-model-catalog.js";
import { getEngineRegistryUrl } from "../lib/engines.js";

test("new ASR artifacts have pinned revisions and require the new runtime", () => {
  const newModels = HANDY_MODELS.filter((model) => model.requiresUpdatedEngine);
  const gigaam = newModels.find((model) => model.id === "gigaam-v4-e2e-rnnt-gguf");
  assert.equal(gigaam.languages, "ru, en");
  assert.equal(gigaam.filename, "gigaam-v4-e2e-rnnt-Q8_0.gguf");
  assert.equal(newModels.length, 6);
  for (const model of newModels) {
    assert.match(model.url, /\/resolve\/[a-f0-9]{40}\//);
    assert.match(model.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(createHash("sha256").update(JSON.stringify(HANDY_MODELS, null, 2)).digest("hex"), HANDY_MODEL_CATALOG_SHA256);
});

test("updated sidecar uses its own release registry without changing whisper downloads", () => {
  assert.match(getEngineRegistryUrl({}, "whisper.cpp"), /v0\.2\.0\/registry\.json$/);
  assert.match(getEngineRegistryUrl({}, "transcribe-cpp"), /engines-2026-12\/registry\.json$/);
  assert.equal(getEngineRegistryUrl({ engineRegistry: "local" }, "transcribe-cpp"), "local");
});
