import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import legacyPlugin, { setupVoice } from "./index.js";

function legacySettings() {
  try {
    const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    const kv = JSON.parse(fs.readFileSync(path.join(state, "opencode", "kv.json"), "utf8"));
    return Object.fromEntries(Object.entries(kv).filter(([key]) => key.startsWith("voice.")));
  } catch {
    return {};
  }
}

// Translate the shared dialog callbacks to V2's promise-based dialogs.
export function createApi(context) {
  const [settings, update] = context.storage.store("settings", { initial: legacySettings() });
  const dialog = context.ui.dialog;
  let size = "medium";
  let revision = 0;
  let disposed = false;
  const report = (error) => context.ui.toast.show({ title: "Voice", message: String(error), variant: "error" });

  function present(result, callback) {
    const current = revision;
    void result.then((value) => {
      if (!disposed && current === revision) return callback?.(value);
    }).catch(report);
  }

  return {
    kv: {
      get: (key, fallback) => settings[key] ?? fallback,
      set: (key, value) => update((draft) => { draft[key] = value; }),
    },
    ui: {
      toast: (options) => { if (!disposed) context.ui.toast.show(options); },
      dialog: {
        setSize(value) { size = value; },
        replace(render) {
          if (disposed) return;
          revision++;
          render();
          dialog.set({ size });
        },
        clear() {
          if (disposed) return;
          revision++;
          dialog.clear();
        },
      },
      DialogAlert({ onConfirm, ...options }) {
        present(dialog.alert(options), onConfirm);
      },
      DialogSelect({ onSelect, footer, options, ...input }) {
        present(dialog.select({
          ...input,
          options: options.map(({ value, title, description, details, category, disabled }) => ({
            value, title, description: description || details?.join(" · "), category, disabled, footer,
          })),
        }), (value) => {
          if (value !== undefined) return onSelect({ value });
        });
      },
      DialogPrompt({ onConfirm, onCancel, ...options }) {
        present(dialog.prompt(options), (value) => value === undefined ? onCancel?.() : onConfirm(value));
      },
    },
    client: {
      tui: {
        appendPrompt({ text }) {
          // V2 no longer exposes client.tui. Use the focused prompt editor and
          // its normal content-change handler, leaving existing draft text intact.
          const input = context.renderer.currentFocusedRenderable;
          const route = context.ui.router.current();
          const canSubmit = context.keymap.commands().some((command) => command.id === "prompt.submit");
          if (disposed || !["home", "session"].includes(route.type) ||
              context.keymap.mode.current() !== "base" || !canSubmit ||
              !input?.focused || input.isDestroyed || typeof input.insertText !== "function" ||
              typeof input.gotoBufferEnd !== "function") {
            throw new Error("Focus the OpenCode prompt before inserting the transcription.");
          }
          input.gotoBufferEnd();
          input.insertText(text);
          context.renderer.requestRender();
        },
        submitPrompt() {
          if (!disposed) context.keymap.dispatch("prompt.submit");
        },
      },
    },
    dispose() {
      disposed = true;
      revision++;
    },
  };
}

// Plugin.define is an identity helper in V2. Exporting its definition shape
// directly also lets V1 load this entrypoint without importing the V2 SDK.
export default {
  id: legacyPlugin.id,
  tui: legacyPlugin.tui,
  setup(context) {
    return setupVoice(createApi(context), context.options || {}, context);
  },
};
