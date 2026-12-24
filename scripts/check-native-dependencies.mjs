// Native files in the pinned semantic search dependencies. A new binary or
// an updated filename requires review, even if npm already trusts the package.
import { readdirSync } from "node:fs";
import path from "node:path";

const [target, option] = process.argv.slice(2);
if (!target || (option && option !== "--desktop") || process.argv.length > 4) {
  throw new Error("usage: node scripts/check-native-dependencies.mjs <node_modules> | <bundle-root> --desktop");
}

const desktop = option === "--desktop";
const arch = desktop ? "arm64" : process.arch;
const ort = "onnxruntime-node/bin/napi-v6";
const required = [
  `@img/sharp-darwin-${arch}/lib/sharp-darwin-${arch}-0.35.6.node`,
  `@img/sharp-libvips-darwin-${arch}/lib/libvips-cpp.8.18.8.dylib`,
  `sqlite-vec-darwin-${arch}/vec0.dylib`,
  `${ort}/darwin/arm64/libonnxruntime.1.30.0.dylib`,
  `${ort}/darwin/arm64/libonnxruntime.1.dylib`,
  `${ort}/darwin/arm64/onnxruntime_binding.node`,
];

// The ONNX npm tarball carries its other platforms too. Desktop staging drops
// them. The npm package reuses the lockfile-pinned dependency as published.
if (!desktop) {
  for (const cpu of ["arm64", "x64"]) {
    for (const file of ["onnxruntime_binding.node", "libonnxruntime.so.1"]) {
      required.push(`${ort}/linux/${cpu}/${file}`);
    }
    for (const file of ["onnxruntime_binding.node", "onnxruntime.dll", "DirectML.dll", "dxcompiler.dll", "dxil.dll"]) {
      required.push(`${ort}/win32/${cpu}/${file}`);
    }
  }
}

const expected = new Set(required.map((filename) => desktop ? `node_modules/${filename}` : filename));
const root = path.resolve(target);
for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!/\.(?:node|dylib|dll|so(?:\.\d+)*)$/iu.test(entry.name)) continue;
  const filename = path.relative(root, path.join(entry.parentPath, entry.name));
  if (!entry.isFile() || !expected.delete(filename)) throw new Error(`unexpected native dependency: ${filename}`);
}
if (expected.size) throw new Error(`missing native dependencies: ${[...expected].join(", ")}`);
