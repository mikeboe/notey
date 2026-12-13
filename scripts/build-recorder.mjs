/**
 * Builds the `notey-recorder` sidecar and places it where Tauri's
 * `bundle.externalBin` expects it (src-tauri/tauri.macos.conf.json):
 *
 *   npm run build:recorder   → src-tauri/binaries/notey-recorder-aarch64-apple-darwin
 *
 * Transcription ships only on macOS arm64. Off macOS this is a no-op that
 * exits 0. For other Apple targets (Intel, Node under Rosetta) it writes a stub
 * that exits 1, because Tauri needs an externalBin file for every macOS target
 * (SDD CON-1: Intel builds keep working with the feature absent;
 * `sidecar_path()` returns None there, so the stub never runs).
 *
 * The target follows `TAURI_ENV_TARGET_TRIPLE` (set by the Tauri CLI for
 * before* commands), then `CARGO_BUILD_TARGET`, then rustc's host triple.
 * `universal-apple-darwin` builds the real arm64 binary, stubs x86_64 and uses
 * the arm64 binary as the universal file (the x86_64 slice of Notey never
 * looks for it).
 *
 * Uses the `release-recorder` profile (panic = "unwind"), never `release`
 * (panic = "abort"): the sidecar's catch_unwind and capture-thread panic
 * handling depend on unwinding (src-tauri/Cargo.toml).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ARM = "aarch64-apple-darwin";
export const INTEL = "x86_64-apple-darwin";
export const UNIVERSAL = "universal-apple-darwin";
export const PROFILE = "release-recorder";
export const BIN = "notey-recorder";
export const STUB = "#!/bin/sh\n# Transcription needs Apple Silicon; this build has no sidecar.\nexit 1\n";

/**
 * Decides what to do; pure, so it can be tested on any platform.
 * @param {{ platform: string, arch: string, target?: string, host?: string }} input
 *   `target`: an explicit triple (Tauri or Cargo env); `host`: rustc's host triple.
 * @returns {{ build: null | { triple: string, args: string[] }, outputs: { name: string, from: "build" | "stub" }[], note: string }}
 */
export function planRecorderBuild({ platform, arch, target, host }) {
  if (platform !== "darwin") {
    return { build: null, outputs: [], note: `skipped on ${platform}; transcription ships only on macOS arm64.` };
  }
  const triple = target || host || (arch === "arm64" ? ARM : INTEL);
  const real = {
    triple: ARM,
    args: ["build", "-p", BIN, "--profile", PROFILE, "--target", ARM, "--locked"],
  };
  const out = (t, from) => ({ name: `${BIN}-${t}`, from });
  if (triple === ARM) {
    return { build: real, outputs: [out(ARM, "build")], note: `building ${BIN} for ${ARM}.` };
  }
  if (triple === UNIVERSAL) {
    return {
      build: real,
      outputs: [out(ARM, "build"), out(UNIVERSAL, "build"), out(INTEL, "stub")],
      note: `building ${BIN} for ${ARM}; ${INTEL} gets a stub (no transcription on Intel).`,
    };
  }
  if (triple.endsWith("-apple-darwin")) {
    return { build: null, outputs: [out(triple, "stub")], note: `stub for ${triple}; transcription ships only on macOS arm64.` };
  }
  return { build: null, outputs: [], note: `skipped for target ${triple}; transcription ships only on macOS arm64.` };
}

const tauriDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri");

function fail(message) {
  console.error(`build:recorder: ${message}`);
  process.exit(1);
}

function cargo(args, options = {}) {
  const result = spawnSync("cargo", args, { cwd: tauriDir, encoding: "utf8", ...options });
  if (result.error) fail(`cannot run cargo: ${result.error.message}`);
  if (result.status !== 0) fail(`cargo ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  return result;
}

function rustcHost() {
  const result = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  return result.status === 0 ? /^host: (\S+)$/m.exec(result.stdout)?.[1] : undefined;
}

function main() {
  const explicit = process.env.TAURI_ENV_TARGET_TRIPLE || process.env.CARGO_BUILD_TARGET || undefined;
  const plan = planRecorderBuild({
    platform: process.platform,
    arch: process.arch,
    target: explicit,
    host: process.platform === "darwin" && !explicit ? rustcHost() : undefined,
  });
  console.log(`build:recorder: ${plan.note}`);
  if (plan.outputs.length === 0) return;

  let built;
  if (plan.build) {
    // The feature's floor (CON-1); the app itself has none (the process tap
    // needs 14.4). Tauri sets it only for the app's own build.
    const env = { ...process.env, MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET ?? "14.4" };
    cargo(plan.build.args, { stdio: "inherit", env });
    // Honours CARGO_TARGET_DIR and any workspace target-dir setting.
    const metadata = cargo(["metadata", "--format-version", "1", "--no-deps"], { stdio: ["ignore", "pipe", "inherit"] });
    built = path.join(JSON.parse(metadata.stdout).target_directory, plan.build.triple, PROFILE, BIN);
    if (!existsSync(built)) fail(`expected ${built} after the build`);
  }

  const outDir = path.join(tauriDir, "binaries");
  mkdirSync(outDir, { recursive: true });
  for (const { name, from } of plan.outputs) {
    const out = path.join(outDir, name);
    if (from === "build") copyFileSync(built, out);
    else writeFileSync(out, STUB);
    chmodSync(out, 0o755);
    console.log(`build:recorder: ${path.relative(process.cwd(), out)}${from === "stub" ? " (stub)" : ""}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
