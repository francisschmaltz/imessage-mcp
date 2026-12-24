import { Worker } from "node:worker_threads";

export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
export const EMBEDDING_DIMENSIONS = 384;
export const EMBEDDING_TOKENS = 256;

export interface SemanticEmbedder {
  embed(texts: string[], interactive: boolean): Promise<Float32Array[]>;
  close(): void;
}

type Job = {
  texts: string[];
  resolve: (vectors: Float32Array[]) => void;
  reject: (error: Error) => void;
};

// Only one small background batch can occupy the model at a time. Interactive
// queries jump the queue, and neither tokenization nor inference runs on the MCP thread.
export class WorkerEmbedder implements SemanticEmbedder {
  private worker: Worker | undefined;
  private active: Job | undefined;
  private readonly interactive: Job[] = [];
  private readonly background: Job[] = [];
  private closed = false;

  constructor(private readonly modelCache: string) {}

  embed(texts: string[], interactive: boolean): Promise<Float32Array[]> {
    if (this.closed || this.interactive.length >= 16) return Promise.reject(new Error("semantic model busy"));
    return new Promise((resolve, reject) => {
      (interactive ? this.interactive : this.background).push({ texts, resolve, reject });
      this.runNext();
    });
  }

  private runNext(): void {
    if (this.active || this.closed) return;
    const job = this.interactive.shift() ?? this.background.shift();
    if (!job) return;
    this.active = job;
    try {
      if (!this.worker) {
        // ONNX Runtime reads this from the process environment when its native library loads.
        process.env.ORT_DISABLE_TELEMETRY = "1";
        const file = import.meta.url.endsWith(".ts") ? "./semantic-model-worker.ts" : "./semantic-model-worker.js";
        const worker = new Worker(new URL(file, import.meta.url), { workerData: this.modelCache, stdout: true, stderr: true });
        worker.stdout.resume();
        worker.stderr.resume();
        worker.on("message", (vectors: Float32Array[] | null) => {
          if (this.worker !== worker) return;
          const active = this.active;
          this.active = undefined;
          if (vectors) active?.resolve(vectors);
          else active?.reject(new Error("semantic inference unavailable"));
          this.runNext();
        });
        worker.on("error", () => this.reset(worker));
        worker.on("exit", () => this.reset(worker));
        worker.unref();
        this.worker = worker;
      }
      this.worker.postMessage(job.texts);
    } catch {
      this.reset(this.worker);
    }
  }

  private reset(worker: Worker | undefined): void {
    if (this.worker !== worker) return;
    this.worker = undefined;
    if (worker) void worker.terminate();
    const error = new Error("semantic model unavailable");
    this.active?.reject(error);
    this.active = undefined;
    for (const job of [...this.interactive.splice(0), ...this.background.splice(0)]) job.reject(error);
  }

  close(): void {
    this.closed = true;
    this.reset(this.worker);
  }
}
