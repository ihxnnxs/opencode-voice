import assert from "node:assert/strict";
import test from "node:test";
import plugin, { createApi } from "../tui.js";
import legacyPlugin from "../index.js";

function mockContext() {
  const settings = { "voice.recordingHotkey": "ctrl+r", "voice.onboardingDone": true, "voice.setupSkipped": true };
  const layers = [];
  const dispatched = [];
  const editor = {
    focused: true,
    plainText: "Existing draft ",
    gotoBufferEnd() {},
    insertText(text) { this.plainText += text; },
  };
  const context = {
    options: {},
    storage: {
      store: () => [settings, async (mutation) => mutation(settings)],
    },
    renderer: {
      currentFocusedRenderable: editor,
      requestRender() {},
    },
    ui: {
      router: { current: () => ({ type: "home" }) },
      toast: { show() {} },
      dialog: {
        set() {},
        clear() {},
        alert: async () => {},
        select: async () => undefined,
        prompt: async () => undefined,
      },
    },
    keymap: {
      layer: (factory) => layers.push(factory),
      commands: () => [{ id: "prompt.submit" }],
      mode: { current: () => "base" },
      dispatch: (id) => dispatched.push(id),
    },
  };
  return { context, layers, dispatched, settings, editor };
}

test("V2 loads setup and registers discoverable slash commands and reactive bindings", async () => {
  const { context, layers, settings, dispatched } = mockContext();
  const cleanup = await plugin.setup(context);
  try {
    assert.equal(plugin.id, legacyPlugin.id);
    assert.equal(typeof legacyPlugin.tui, "function");
    assert.equal(layers[0]().mode, "global");
    assert.deepEqual(layers[0]().commands.map((command) => command.slash.name), [
      "voice", "voice-submit", "voice-stop", "voice-settings",
    ]);
    assert.equal(layers[1]().commands[0].bind, "ctrl+r");
    settings["voice.recordingHotkey"] = "alt+r";
    assert.equal(layers[1]().commands[0].bind, "alt+r");
    layers[1]().commands[0].run();
    assert.deepEqual(dispatched, ["voice.record"]);
  } finally {
    await cleanup();
  }
});

test("V2 appends to the existing prompt and refuses insertion outside the prompt", () => {
  const { context, editor, dispatched } = mockContext();
  const api = createApi(context);
  api.client.tui.appendPrompt({ text: "transcription " });
  api.client.tui.submitPrompt();
  assert.equal(editor.plainText, "Existing draft transcription ");
  assert.deepEqual(dispatched, ["prompt.submit"]);
  context.keymap.mode.current = () => "dialog";
  assert.throws(() => api.client.tui.appendPrompt({ text: "wrong field" }), /Focus the OpenCode prompt/);
  assert.equal(editor.plainText, "Existing draft transcription ");
});

test("V2 dialogs resolve to the selected option and store settings durably", async () => {
  const { context, settings } = mockContext();
  context.ui.dialog.select = async () => "ru";
  const api = createApi(context);
  api.ui.dialog.setSize("large");
  await new Promise((resolve) => {
    api.ui.dialog.replace(() => api.ui.DialogSelect({
      title: "Language",
      options: [{ title: "Russian", value: "ru" }],
      async onSelect(option) {
        await api.kv.set("voice.language", option.value);
        resolve();
      },
    }));
  });
  assert.equal(settings["voice.language"], "ru");
});
