// Made-up models and pipeline runs for the Presets & Pipeline page of the demos.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { submitBillboardNote, submitFinalVerdict } from "../src/pipeline/billboard.js";
import { compileRun, initRun } from "../src/pipeline/run.js";

const option = (agent, title, name, model, efforts, effortDefault, fields = { model }) => ({
  agent, label: `${title} — ${name}`, efforts, ...(effortDefault ? { effortDefault } : {}), ...fields,
});
const LEVELS = ["low", "medium", "high"];
const workers = [
  option("claude", "Claude Code", "Opus", "opus", [...LEVELS, "xhigh"], "high"),
  option("claude", "Claude Code", "Sonnet", "sonnet", [...LEVELS, "xhigh"], "high"),
  option("codex", "OpenAI Codex", "GPT-6.3 Astra", "gpt-6.3-astra", [...LEVELS, "xhigh"], "medium"),
  option("deepseek", "DeepSeek Harness", "DeepSeek Flash", "deepseek-flash", ["low", "high", "max"], "high"),
  option("deepseek", "DeepSeek Harness", "DeepSeek Flash (Alibaba)", "alibaba", ["low", "medium", "high", "max"], "high", { alibaba: true }),
];

export const DEMO_MODELS = Object.freeze({
  workers,
  auditors: [
    ...workers,
    option("antigravity", "Google Antigravity", "Gemini Neon High", "gemini-neon-high", ["high"]),
    option("gemini", "Gemini API", "Gemini Helium", "gemini-helium", LEVELS),
  ],
  agents: [
    { agent: "claude", title: "Claude Code", source: "built-in", fallback: false, count: 2 },
    { agent: "codex", title: "OpenAI Codex", source: "cli", fallback: false, count: 1 },
    { agent: "deepseek", title: "DeepSeek Harness", source: "cli", fallback: false, count: 2 },
    { agent: "antigravity", title: "Google Antigravity", source: "cli", fallback: false, count: 1 },
    { agent: "gemini", title: "Gemini API", source: "api", fallback: false, count: 1 },
  ],
});

const finding = (severity) => ({
  location: "src/cart/cart.js:12", issue: "Made up for the demo", severity, evidence: "An empty cart reaches the total and shows NaN.",
});

/** Two runs in a new project below `folder`: one waits for its reviews, the other is judged. Returns the project. */
export async function makeDemoRuns(folder) {
  const project = join(folder, "work", "web-shop");
  const vaultDir = join(folder, "vault");
  mkdirSync(project, { recursive: true });
  const areas = ["src/cart", "src/payment", "src/account"];
  for (const [runId, reviews] of [["run_01", { glm: [], qwen: ["minor"], neon: ["major", "minor"], opus: ["blocking", "minor"] }], ["run_02", { glm: ["minor"], opus: [] }]]) {
    initRun(project, {
      runId,
      preset: "high",
      taskSpec: "Add a checkout page with saved cards.",
      assignments: areas.map((area, index) => ({ workerId: `worker_0${index + 1}`, paths: [area], task: "Build this part." })),
    });
    await compileRun(project, runId, { compiledBrief: "Made up for the demo.", diffText: "diff --git a/src/cart/cart.js b/src/cart/cart.js\n+// demo\n" });
    const runDir = join(project, "temporary", runId);
    for (const [slot, severities] of Object.entries(reviews)) submitBillboardNote(runDir, { slot, vaultDir: join(vaultDir, runId), findings: severities.map(finding) });
    if (Object.keys(reviews).length === 4) submitFinalVerdict(runDir, { vaultDir: join(vaultDir, runId), summary: "One real problem: an empty cart breaks the total. It gets fixed first." });
  }
  return project;
}
