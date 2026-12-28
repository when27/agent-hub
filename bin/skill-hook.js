// Harness hook entry point. Loads only the module the event needs, keeps skill output unchanged,
// and never lets a window problem change a report event's output or exit code.
const TOTAL_MS = 800; // leaves room under the 1 s hook limit for Node startup
const REPORT_MIN_MS = 250; // for the report after slow skill text
const REVIEW_MS = 7000; // the hook itself may take 10 s

let finished = false;
let hardStop;

function exitNow(code) {
  if (finished) return;
  finished = true;
  if (hardStop) clearTimeout(hardStop);
  process.exit(code);
}

function writeOutput(text) {
  return new Promise((resolve) => {
    try {
      process.stdout.write(text + "\n", () => resolve());
    } catch {
      resolve();
    }
  });
}

function writeError(text) {
  return new Promise((resolve) => {
    try {
      process.stderr.write(text + "\n", () => resolve());
    } catch {
      resolve();
    }
  });
}

function waitAtMost(promise, ms) {
  if (ms <= 0) return Promise.resolve();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise.catch(() => {}), timeout]).finally(() => clearTimeout(timer));
}

async function reportHookEvent(event, options) {
  const { reportHook } = await import("../src/harness-report.js");
  await reportHook(event, options);
}

async function hubStateDir() {
  if (process.env.AGENT_HUB_STATE_DIR) return process.env.AGENT_HUB_STATE_DIR;
  const [{ dirname, resolve }, { fileURLToPath }] = await Promise.all([import("node:path"), import("node:url")]);
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

async function savedSettings() {
  const { readSettings } = await import("../src/harness-hub/settings.js");
  return readSettings(await hubStateDir());
}

/** Asked before the review code is loaded, so that a hook stays as fast as before without a preset. */
async function isPresetSelected() {
  return Boolean((await savedSettings()).preset);
}

/** From this prompt on the chat's changes count as not reviewed. Only needed while a preset is selected. */
async function noteWork(event) {
  const { chatOfEvent, foldersOfEvent } = await import("../src/harness-report.js");
  const chat = chatOfEvent(event);
  if (!chat || !await isPresetSelected()) return;
  const [{ startWork }, { resetLookups }] = await Promise.all([import("../src/review/work.js"), import("../src/lookup-reminder.js")]);
  const stateDir = await hubStateDir();
  startWork(stateDir, { ...chat, folders: foldersOfEvent(event) });
  resetLookups(stateDir, chat.id);
}

/** After a search or read: now and then a line about the hub's own tools. Every failure means: nothing to say. */
async function reminderAfterTool(event) {
  try {
    const { lookupKind, noteLookup } = await import("../src/lookup-reminder.js");
    const kind = event.agent_id ? undefined : lookupKind(event); // an app's own subagent shares the chat's id
    const count = kind ? noteLookup(await hubStateDir(), event.session_id, kind) : 0;
    if (!count) return undefined;
    // The rest is only loaded when there is something to say.
    const [{ formatLookupReminder, presetOverridesFromSettings }, { chatOfEvent }, { presetGuideOptions }, saved] = await Promise.all([
      import("../src/pipeline/presets.js"), import("../src/harness-report.js"), import("../src/config.js"), savedSettings(),
    ]);
    const chat = chatOfEvent(event);
    return chat && formatLookupReminder(saved.preset, presetOverridesFromSettings(saved), { ...presetGuideOptions(chat.harness), count });
  } catch {
    return undefined;
  }
}

async function toolUsed(event) {
  hardStop = setTimeout(() => exitNow(0), TOTAL_MS);
  const additionalContext = await reminderAfterTool(event);
  await writeOutput(JSON.stringify(additionalContext ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } } : {}));
  exitNow(0);
}

async function promptSubmit(event) {
  hardStop = setTimeout(() => exitNow(0), TOTAL_MS);
  let output = "{}";
  try {
    const depth = Number.parseInt(process.env.AGENT_HUB_DEPTH || "0", 10) || 0;
    if (depth === 0 && process.env.AGENT_HUB_MODE !== "skills-only") {
      const [stateDir, { readSettings }, { formatPresetGuide, presetOverridesFromSettings }, { harnessOf, isSubagent }, { presetGuideOptions }] = await Promise.all([
        hubStateDir(),
        import("../src/harness-hub/settings.js"),
        import("../src/pipeline/presets.js"),
        import("../src/harness-report.js"),
        import("../src/config.js"),
      ]);
      const saved = readSettings(stateDir);
      if (saved.preset && !isSubagent(event)) {
        const guide = formatPresetGuide(saved.preset, presetOverridesFromSettings(saved), presetGuideOptions(harnessOf(event, process.env)));
        if (guide) {
          output = JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "UserPromptSubmit",
              additionalContext: `[agent-hub operation preset] ${guide}`,
            },
          });
        }
      }
    }
  } catch {
    output = "{}";
  }
  const written = writeOutput(output);
  const report = reportHookEvent(event).catch(() => {});
  await noteWork(event).catch(() => {}); // without the note there is only no review check
  await waitAtMost(report, TOTAL_MS - 100);
  await written;
  exitNow(0);
}

/** The review check for a stop event of any harness. Every failure means: nothing to say. */
async function reviewOf(event) {
  try {
    const { chatOfEvent, foldersOfEvent } = await import("../src/harness-report.js");
    const chat = chatOfEvent(event);
    if (!chat || !await isPresetSelected()) return undefined;
    // Antigravity also stops when the user cancels, a limit is reached or an error happens.
    if (chat.harness === "antigravity" && !["NO_TOOL_CALL", undefined].includes(event.terminationReason)) return undefined;
    const { reviewAtStop } = await import("../src/review/check.js");
    const check = reviewAtStop(chat, {
      stateDir: await hubStateDir(),
      folders: foldersOfEvent(event),
      endsAt: Date.now() + REVIEW_MS,
      transcript: chat.harness === "claude" ? event.transcript_path : undefined,
      isWaiting: event.fullyIdle === false || event.background_tasks?.length > 0,
      isContinuation: event.stop_hook_active === true || event.continuationActive === true,
    });
    let result;
    await waitAtMost(check.then((value) => { result = value; }), REVIEW_MS);
    return result;
  } catch {
    return undefined;
  }
}

async function stopped(event) {
  const { review, reason } = await reviewOf(event) ?? {};
  hardStop = setTimeout(() => exitNow(0), TOTAL_MS);
  // The same request in the words of each harness.
  const decision = event.hookEventName === "Stop" ? "continue" : "block";
  const written = writeOutput(JSON.stringify(reason ? { decision, reason } : {}));
  const report = reportHookEvent(event, { review, isContinuing: Boolean(reason) }).catch(() => {});
  await waitAtMost(report, TOTAL_MS - 100);
  await written;
  exitNow(0);
}

/** The skill text comes first and may take its time: a slow window can only cost the report. */
async function preInvocation(event) {
  const started = Date.now();
  let code = 0;
  try {
    const { hookOutput } = await import("../src/skill-hooks.js");
    await writeOutput(JSON.stringify(hookOutput(event)));
  } catch {
    code = 1;
    await writeError("agent-hub could not load shared skills. Retry get_skills via MCP.");
  }
  if (event.invocationNum === 0) {
    const left = Math.max(REPORT_MIN_MS, TOTAL_MS - (Date.now() - started));
    hardStop = setTimeout(() => exitNow(code), left);
    const report = waitAtMost(reportHookEvent(event), left - 50);
    await noteWork(event).catch(() => {}); // as above
    await report;
  }
  exitNow(code);
}

async function skillOnly(event) {
  try {
    const { hookOutput } = await import("../src/skill-hooks.js");
    console.log(JSON.stringify(hookOutput(event)));
  } catch {
    console.error("agent-hub could not load shared skills. Retry get_skills via MCP.");
    process.exitCode = 1;
  }
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
let event;
try {
  event = JSON.parse(input);
} catch {
  console.error("agent-hub could not load shared skills. Retry get_skills via MCP.");
  process.exitCode = 1;
}
if (process.exitCode !== 1) {
  const hookName = typeof event?.hook_event_name === "string" ? event.hook_event_name : "";
  const camelName = typeof event?.hookEventName === "string" ? event.hookEventName : "";
  if (hookName === "UserPromptSubmit") {
    await promptSubmit(event);
  } else if (hookName === "PostToolUse") {
    await toolUsed(event);
  } else if (hookName === "Stop" || camelName === "Stop") {
    await stopped(event);
  } else if (camelName === "PreInvocation") {
    await preInvocation(event);
  } else {
    await skillOnly(event);
  }
}
