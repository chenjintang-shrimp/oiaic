/**
 * Scripted faux driver module loaded inside real OS worker subprocesses for
 * proctor end-to-end tests.
 */
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

export function createDriver(options?: Record<string, unknown>): {
  model: Model<any>;
  streamFn: StreamFn;
} {
  const scenario = String(options?.scenario ?? "early_idle");
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);

  if (scenario === "early_idle") {
    // Runs one quick notepad write then stops early (triggers [值得注意]),
    // and when woken by a broadcast, writes to notepad again and waits.
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("notepad", { action: "write", content: "initial note" }, { id: "tc-init" }),
      ]),
      fauxAssistantMessage("Stopping early before time is up."),
      // Turn after broadcast wakeup:
      fauxAssistantMessage([
        fauxToolCall("notepad", { action: "append", content: " + got broadcast" }, { id: "tc-wake" }),
      ]),
      fauxAssistantMessage([fauxToolCall("wait", { seconds: 10 }, { id: "tc-hold" })]),
      fauxAssistantMessage("Done."),
    ]);
  } else if (scenario === "wait_for_broadcast") {
    // Immediately enters `wait`, wakes on broadcast/reminder, records a note, then waits again.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("wait", { seconds: 10 }, { id: "tc-w1" })]),
      fauxAssistantMessage([
        fauxToolCall("notepad", { action: "write", content: "woke from wait!" }, { id: "tc-n1" }),
      ]),
      fauxAssistantMessage([fauxToolCall("wait", { seconds: 10 }, { id: "tc-w2" })]),
      fauxAssistantMessage("Done."),
    ]);
  } else if (scenario === "raise_hand") {
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("raise_hand", { message: "Sample 2 file is missing?" }, { id: "tc-rh" }),
      ]),
      fauxAssistantMessage([fauxToolCall("wait", { seconds: 10 }, { id: "tc-rh-wait" })]),
      fauxAssistantMessage("Noted."),
    ]);
  } else if (scenario === "suspend") {
    faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("suspend", { note: "lineup.cpp submitted" }, { id: "tc-susp" }),
      ]),
      fauxAssistantMessage("Should not run after suspend."),
    ]);
  } else {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("wait", { seconds: 10 }, { id: "tc-w" })]),
      fauxAssistantMessage("Done."),
    ]);
  }

  const streamFn: StreamFn = (model, context, streamOptions) =>
    models.streamSimple(
      model as Model<string>,
      context as Context,
      streamOptions as SimpleStreamOptions | undefined,
    );

  return { model: faux.getModel(), streamFn };
}
