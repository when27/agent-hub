import { readModelFile, revision } from "./embedding-model.js";

export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2@" + revision + ":q8:mean256:words-v2";
const dimensions = 384;
const maxTokens = 256;
let model;
let pending = Promise.resolve();

export function vcRedistUrl(arch = process.arch) {
  return "https://aka.ms/vc14/vc_redist." + (arch === "arm64" ? "arm64" : "x64") + ".exe";
}

export function nativeFailureMessage(moduleName, platform = process.platform, arch = process.arch) {
  if (platform === "win32") {
    return (
      "Local meaning search could not load " + moduleName + " because the Microsoft Visual C++ " +
      "Redistributable (2015-2022) is missing or damaged. Install " + vcRedistUrl(arch) +
      " and retry."
    );
  }
  return "Local meaning search could not load the native module " + moduleName + ".";
}

async function importNative(moduleName) {
  try {
    return await import(moduleName);
  } catch (error) {
    const message = String(error?.message ?? "");
    if (error?.code === "ERR_MODULE_NOT_FOUND") throw error;
    if (error?.code === "ERR_DLOPEN_FAILED" ||
        /\.node\b|vcruntime|msvcp|specified module could not be found|cannot open shared object/i.test(message)) {
      throw new Error(nativeFailureMessage(moduleName));
    }
    throw error;
  }
}

// Serialize inference and release so deactivation cannot close an in-flight session.
function enqueue(task) {
  const result = pending.then(task);
  pending = result.then(() => {}, () => {});
  return result;
}

async function loadModel() {
  const [{ Tokenizer }, ort, vocab, config, weights] = await Promise.all([
    importNative("@huggingface/tokenizers"), importNative("onnxruntime-node"),
    readModelFile("tokenizer.json"), readModelFile("tokenizer_config.json"),
    readModelFile("model_quantized.onnx"),
  ]);
  const tokenizer = new Tokenizer(JSON.parse(vocab), JSON.parse(config));
  const session = await ort.InferenceSession.create(weights, { intraOpNumThreads: 2 });
  return { tokenizer, session, Tensor: ort.Tensor };
}

// The English encoder has a short token window. Use words from the whole chunk,
// so punctuation and repeated boilerplate don't crowd out later declarations.
const syntax = new Set("const let var function async await return export default import from this new class null undefined true false throw error else for static public private string number void module require".split(" "));

function modelInput(text) {
  const words = text.slice(0, 8192)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
  if (!words.includes("\n")) return words;
  const counts = new Map();
  for (const word of words.toLowerCase().match(/[\p{L}]{3,}/gu) ?? []) {
    if (!syntax.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const keywords = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a)).slice(0, 42);
  return words.split("\n", 1)[0] + " " + keywords.join(" ") + "\n" + words.slice(0, 1500);
}

async function embedBatch({ tokenizer, session, Tensor }, texts) {
  const rows = texts.map(text => {
    const { ids } = tokenizer.encode(modelInput(text), { add_special_tokens: true });
    // Keep the final [SEP] token when truncating.
    return ids.length <= maxTokens ? ids : [...ids.slice(0, maxTokens - 1), ids.at(-1)];
  });
  const width = Math.max(...rows.map(row => row.length));
  const shape = [rows.length, width];
  const ids = new BigInt64Array(rows.length * width);
  const mask = new BigInt64Array(ids.length);
  rows.forEach((row, i) => {
    ids.set(row.map(BigInt), i * width);
    mask.fill(1n, i * width, i * width + row.length);
  });
  const { last_hidden_state: output } = await session.run({
    input_ids: new Tensor("int64", ids, shape),
    attention_mask: new Tensor("int64", mask, shape),
    token_type_ids: new Tensor("int64", new BigInt64Array(ids.length), shape),
  });
  // Masked mean pooling followed by normalization cancels the division by token count.
  return rows.map((row, i) => {
    const vector = new Float32Array(dimensions);
    for (let j = 0; j < row.length; j++) {
      const offset = (i * width + j) * dimensions;
      for (let d = 0; d < dimensions; d++) vector[d] += output.data[offset + d];
    }
    const norm = Math.hypot(...vector);
    if (!norm || !Number.isFinite(norm)) throw new Error("Invalid embedding output.");
    return vector.map(value => value / norm);
  });
}

export async function embedTexts(texts) {
  if (!Array.isArray(texts) || texts.some(text => typeof text !== "string")) {
    throw new TypeError("Expected an array of strings.");
  }
  if (!texts.length) return [];
  return enqueue(async () => {
    model ??= await loadModel();
    const vectors = [];
    for (let i = 0; i < texts.length; i += 8) {
      vectors.push(...await embedBatch(model, texts.slice(i, i + 8)));
    }
    return vectors;
  });
}

export function releaseEmbeddings() {
  return enqueue(async () => {
    const old = model;
    model = undefined;
    await old?.session.release();
  });
}
