/**
 * Builds the `notey-recorder` sidecar and places it where Tauri's
 * `bundle.externalBin` expects it (src-tauri/tauri.macos.conf.json):
 *
 *   npm run build:recorder   → src-tauri/binaries/notey-recorder-aarch64-apple-darwin
 *
 * Transcription ships only on macOS arm64; anywhere else this is a no-op that
 * exits 0, so Linux and Windows builds stay unchanged. Uses the
 * `release-recorder` profile (panic = "unwind"), never `release` (panic =
 * "abort"): the sidecar's catch_unwind and capture-thread panic handling
 * depend on unwinding (src-tauri/Cargo.toml).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TRIPLE = "aarch64-apple-darwin";
const PROFILE = "release-recorder";
const BIN = "notey-recorder";

const tauriDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");

function fail(message) {
  console.error(`build:recorder: ${message}`);
  process.exit(1);
}

function run(args, options = {}) {
  const result = spawnSync("cargo", args, { cwd: tauriDir, encoding: "utf8", ...options });
  if (result.error) fail(`cannot run cargo: ${result.error.message}`);
  if (result.status !== 0) fail(`cargo ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  return result;
}

if (process.platform !== "darwin") {
  console.log(`build:recorder: skipped on ${process.platform}; transcription ships only on macOS arm64.`);
  process.exit(0);
}
if (process.arch !== "arm64") {
  fail(
    `Notey's macOS build needs an arm64 Node/toolchain (Apple Silicon); this Node is ${process.arch}` +
      " (Intel Mac or Node under Rosetta).",
  );
}

// Same floor as bundle.macOS.minimumSystemVersion (the process tap needs 14.4);
// Tauri sets it only for the app's own build.
const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET ?? "14.4" };
run(["build", "-p", BIN, "--profile", PROFILE, "--target", TRIPLE, "--locked"], { stdio: "inherit", env });

// Honours CARGO_TARGET_DIR and any workspace target-dir setting.
const metadata = run(["metadata", "--format-version", "1", "--no-deps"], { stdio: ["ignore", "pipe", "inherit"] });
const targetDir = JSON.parse(metadata.stdout).target_directory;
const built = path.join(targetDir, TRIPLE, PROFILE, BIN);
if (!existsSync(built)) fail(`expected ${built} after the build`);

const outDir = path.join(tauriDir, "binaries");
const out = path.join(outDir, `${BIN}-${TRIPLE}`);
mkdirSync(outDir, { recursive: true });
copyFileSync(built, out);
chmodSync(out, 0o755);
console.log(`build:recorder: ${path.relative(process.cwd(), out)}`);
