import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { PretrainedModelOptions } from "@huggingface/transformers";
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EMBEDDING_REVISION, EMBEDDING_TOKENS } from "./semantic-embedding.js";

const MAX_TOKENIZER_BYTES = 2 * 1024 * 1024;

async function tokenizerArtifact(cache: string, name: "tokenizer.json" | "tokenizer_config.json") {
  const file = join(cache, EMBEDDING_MODEL, EMBEDDING_REVISION, name);
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const response = await fetch(`https://huggingface.co/${EMBEDDING_MODEL}/resolve/${EMBEDDING_REVISION}/${name}`, {
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok || !response.body) throw new Error("tokenizer download failed");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_TOKENIZER_BYTES) {
      await reader.cancel();
      throw new Error("tokenizer download exceeds its size limit");
    }
    chunks.push(value);
  }
  const bytes = Buffer.concat(chunks);
  const parsed = JSON.parse(bytes.toString("utf8"));
  await mkdir(dirname(file), { mode: 0o700, recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return parsed;
}

async function loadModel() {
  const { AutoModel, BertTokenizer, mean_pooling } = await import("@huggingface/transformers");
  const cache = workerData as string;
  const options: PretrainedModelOptions = {
    revision: EMBEDDING_REVISION,
    dtype: "q8",
    device: "cpu",
    cache_dir: cache,
    session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
  };
  // Transformers.js 4.3.2's tokenizer discovery probes `main` without the
  // configured cache or revision. Load the two known, pinned files directly.
  const [tokenizerJson, tokenizerConfig] = await Promise.all([
    tokenizerArtifact(cache, "tokenizer.json"), tokenizerArtifact(cache, "tokenizer_config.json"),
  ]);
  const tokenizer = new BertTokenizer(tokenizerJson, tokenizerConfig);
  const model = await AutoModel.from_pretrained(EMBEDDING_MODEL, options);
  return { tokenizer, model, mean_pooling };
}

let loading: ReturnType<typeof loadModel> | undefined;

parentPort?.on("message", async (texts: string[]) => {
  try {
    const { model, tokenizer, mean_pooling } = await (loading ??= loadModel());
    const inputs = tokenizer(texts, { padding: true, truncation: true, max_length: EMBEDDING_TOKENS });
    const result = await model(inputs);
    const output = mean_pooling(result.last_hidden_state, inputs.attention_mask).normalize(2, -1);
    if (output.dims[0] !== texts.length || output.dims[1] !== EMBEDDING_DIMENSIONS || !(output.data instanceof Float32Array)) {
      throw new Error("unexpected model output");
    }
    const vectors = texts.map((_, index) => output.data.slice(index * EMBEDDING_DIMENSIONS, (index + 1) * EMBEDDING_DIMENSIONS)) as Float32Array[];
    parentPort?.postMessage(vectors, vectors.map((vector) => vector.buffer as ArrayBuffer));
  } catch {
    loading = undefined;
    parentPort?.postMessage(null);
  }
});
