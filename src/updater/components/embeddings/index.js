import fs from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { files, modelDir, readModelFile, revision, verifyModelFile } from "../../../embedding-model.js";
import { checkPath, atomic } from "../../transaction.js";
import { installWingetPackage, runProcess } from "../../clients.js";

const VCRUNTIME_DLLS = [
  "msvcp140.dll",
  "msvcp140_1.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
];

export function missingVcRuntimeDlls(system32, exists = fs.existsSync) {
  return VCRUNTIME_DLLS.filter(name => !exists(join(system32, name)));
}

export function vcRedistFor(arch = process.arch) {
  const value = arch === "arm64" ? "arm64" : "x64";
  return {
    arch: value,
    winget: "Microsoft.VCRedist.2015+." + value,
    url: "https://aka.ms/vc14/vc_redist." + value + ".exe",
  };
}

function system32Folder(ctx) {
  if (ctx.system32) return ctx.system32;
  const env = ctx.env ?? process.env;
  const rootFolder = env.SystemRoot || env.SYSTEMROOT || env.windir || env.WINDIR || "C:\\Windows";
  return join(rootFolder, "System32");
}

export function planVcRuntime(ctx) {
  const platform = ctx.platform ?? process.platform;
  if (platform !== "win32") return false;
  const folder = system32Folder(ctx);
  if (missingVcRuntimeDlls(folder).length === 0) return false;
  const redist = vcRedistFor(ctx.arch ?? process.arch);
  ctx.task(
    "embeddings",
    "Install Microsoft Visual C++ Redistributable (winget " + redist.winget + ")",
    async () => {
      const outcome = await installWingetPackage(redist.winget, ctx);
      if (!outcome.ok) {
        ctx.report(
          "embeddings",
          "Microsoft Visual C++ Redistributable could not be installed automatically. Download it from " +
            redist.url + " and retry meaning search.",
          "warning",
        );
      }
    },
  );
  return true;
}

export async function verifyMeaningSearch(ctx = {}) {
  const node = ctx.nodeCommand || process.execPath;
  const modulePath = join(ctx.root ?? process.cwd(), "src", "local-embeddings.js");
  const moduleUrl = pathToFileURL(modulePath).href;
  const code =
    "import(" + JSON.stringify(moduleUrl) + ").then(async (m) => {" +
    " const vectors = await m.embedTexts(['meaning search check']);" +
    " if (!Array.isArray(vectors) || vectors.length !== 1) throw new Error('Invalid result');" +
    " await m.releaseEmbeddings();" +
    " process.exit(0);" +
    "}).catch((error) => { console.error(String(error?.message || error)); process.exit(1); });";
  const runner = ctx.runner ?? runProcess;
  let result;
  try {
    result = await runner(node, ["--input-type=module", "--eval", code], {
      cwd: ctx.root,
      windowsHide: true,
      timeout: 120000,
    });
  } catch {
    return { ok: false, reason: "spawn" };
  }
  if (!result || result.status !== 0) return { ok: false, reason: "load" };
  return { ok: true };
}

export async function plan(ctx) {
  const requested = ctx.embeddings || ctx.component === "embeddings";
  if (!requested && !fs.existsSync(modelDir) && !ctx.previous.model) {
    ctx.report("embeddings", "Optional model not installed");
    return;
  }
  ctx.state.model = revision;
  let addedModelTask = false;
  for (const [name, after] of Object.entries(files)) {
    const path = join(modelDir, name);
    checkPath(path);
    if (
      await readModelFile(name).then(
        () => true,
        () => false,
      )
    )
      continue;
    addedModelTask = true;
    ctx.task("embeddings", "Download and verify " + name, async (tx) => {
      const remote = name.endsWith(".onnx") ? "onnx/" + name : name;
      const response = await fetch(
        "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/" + revision + "/" + remote,
        { signal: AbortSignal.timeout(120000) },
      );
      if (!response.ok) throw new Error("Model download failed: " + response.status);
      const bytes = verifyModelFile(name, Buffer.from(await response.arrayBuffer()));
      const backup = fs.existsSync(path) ? path + "." + tx.id + ".bak" : null;
      if (backup) fs.copyFileSync(path, backup, fs.constants.COPYFILE_EXCL);
      tx.record({ kind: "model", path, backup, after });
      atomic(path, bytes);
      await readModelFile(name);
    });
  }
  if (!addedModelTask) ctx.report("embeddings", "MiniLM checksums verified");
  const platform = ctx.platform ?? process.platform;
  if (platform === "win32") planVcRuntime(ctx);
  if (!ctx.preview && (requested || addedModelTask)) {
    ctx.task("embeddings", "Verify meaning search", async () => {
      const outcome = await verifyMeaningSearch(ctx);
      if (outcome.ok) {
        ctx.report("embeddings", "Meaning search verified");
      } else if (platform === "win32") {
        const redist = vcRedistFor(ctx.arch ?? process.arch);
        ctx.report(
          "embeddings",
          "Meaning search could not be verified. Install the Microsoft Visual C++ Redistributable from " +
            redist.url + " and run Install again.",
          "warning",
        );
      } else {
        ctx.report("embeddings", "Meaning search could not be verified. Check the local model files and retry.", "warning");
      }
    });
  }
}
