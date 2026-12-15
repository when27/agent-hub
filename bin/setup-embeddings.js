// Explicit setup is the only network path. Runtime inference is offline.
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { files, modelDir, readModelFile, revision, verifyModelFile } from "../src/embedding-model.js";

await mkdir(modelDir, { recursive: true });
for (const name of Object.keys(files)) {
  if (await readModelFile(name).then(() => true, () => false)) continue;
  const remote = name.endsWith(".onnx") ? "onnx/" + name : name;
  const url = "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/" + revision + "/" + remote;
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error("Download failed for " + name + " (HTTP " + response.status + ")");
  const bytes = verifyModelFile(name, Buffer.from(await response.arrayBuffer()));
  const temp = modelDir + randomUUID() + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, modelDir + name);
  } finally {
    await rm(temp, { force: true });
  }
}
console.log("Local MiniLM model verified and ready.");
