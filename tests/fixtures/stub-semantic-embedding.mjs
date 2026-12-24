import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Preload only in synthetic child processes. Resolve from the launched CLI so
// the same tests exercise a clean npm installation, not a source checkout.
const modulePath = resolve(dirname(process.argv[1]), "../dist/semantic-embedding.js");
const { WorkerEmbedder, EMBEDDING_DIMENSIONS } = await import(pathToFileURL(modulePath).href);

WorkerEmbedder.prototype.embed = async function (texts) {
  return texts.map((text) => {
    const vector = new Float32Array(EMBEDDING_DIMENSIONS);
    vector[/umbrella|downpour|rainstorm/i.test(text) ? 0 : 1] = 1;
    return vector;
  });
};
