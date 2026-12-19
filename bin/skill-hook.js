// Harness hook entry point. Loads only the module the event needs, keeps skill output unchanged,
// and never lets a window problem change a report event's output or exit code.
const TOTAL_MS = 800; // leaves room under the 1 s hook limit for Node startup
const REPORT_MIN_MS = 250; // for the report after slow skill text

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

async function reportHookEvent(event) {
  const { reportHook } = await import("../src/harness-report.js");
  await reportHook(event);
}

async function promptSubmit(event) {
  hardStop = setTimeout(() => exitNow(0), TOTAL_MS);
  let output = "{}";
  try {
    const depth = Number.parseInt(process.env.AGENT_HUB_DEPTH || "0", 10) || 0;
    if (depth === 0 && process.env.AGENT_HUB_MODE !== "skills-only") {
      const [{ dirname, resolve }, { fileURLToPath }, { readSettings }, { formatPresetGuide, presetOverridesFromSettings }] = await Promise.all([
        import("node:path"),
        import("node:url"),
        import("../src/harness-hub/settings.js"),
        import("../src/pipeline/presets.js"),
      ]);
      const hubRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
      const saved = readSettings(process.env.AGENT_HUB_STATE_DIR || hubRoot);
      if (saved.preset) {
        const guide = formatPresetGuide(saved.preset, presetOverridesFromSettings(saved));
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
  await waitAtMost(report, TOTAL_MS - 100);
  await written;
  exitNow(0);
}

async function reportOnly(event) {
  hardStop = setTimeout(() => exitNow(0), TOTAL_MS);
  const written = writeOutput("{}");
  const report = reportHookEvent(event).catch(() => {});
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
    await waitAtMost(reportHookEvent(event), left - 50);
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
  } else if (hookName === "Stop" || camelName === "Stop") {
    await reportOnly(event);
  } else if (camelName === "PreInvocation") {
    await preInvocation(event);
  } else {
    await skillOnly(event);
  }
}
