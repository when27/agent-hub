import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const revision = "751bff37182d3f1213fa05d7196b954e230abad9";
export const modelDir = fileURLToPath(new URL("../local/models/minilm-751bff37/", import.meta.url));
export const files = {
  "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
};

export function verifyModelFile(name, bytes) {
  if (createHash("sha256").update(bytes).digest("hex") !== files[name]) {
    throw new Error("MiniLM checksum mismatch for " + name + ". Run npm run setup:embeddings.");
  }
  return bytes;
}

export async function readModelFile(name) {
  const bytes = await readFile(modelDir + name).catch(() => {
    throw new Error("Local MiniLM files unavailable. Run npm run setup:embeddings.");
  });
  return verifyModelFile(name, bytes);
}
