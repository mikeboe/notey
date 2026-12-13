import assert from "node:assert/strict";
import { test } from "node:test";
import { ARM, INTEL, UNIVERSAL, planRecorderBuild } from "./build-recorder.mjs";

const REAL_ARGS = ["build", "-p", "notey-recorder", "--profile", "release-recorder", "--target", ARM, "--locked"];
const names = (plan) => plan.outputs.map((o) => `${o.name}:${o.from}`);

test("linux and windows skip without outputs", () => {
  for (const platform of ["linux", "win32"]) {
    const plan = planRecorderBuild({ platform, arch: "x64", target: "x86_64-unknown-linux-gnu" });
    assert.equal(plan.build, null);
    assert.deepEqual(plan.outputs, []);
  }
});

test("darwin arm64 builds the real sidecar with release-recorder", () => {
  const plan = planRecorderBuild({ platform: "darwin", arch: "arm64", host: ARM });
  assert.deepEqual(plan.build, { triple: ARM, args: REAL_ARGS });
  assert.deepEqual(names(plan), [`notey-recorder-${ARM}:build`]);
});

test("darwin x64 (Intel or Rosetta Node) writes a stub", () => {
  for (const host of [INTEL, undefined]) {
    const plan = planRecorderBuild({ platform: "darwin", arch: "x64", host });
    assert.equal(plan.build, null);
    assert.deepEqual(names(plan), [`notey-recorder-${INTEL}:stub`]);
  }
});

test("explicit x86_64 target on an arm64 host writes a stub", () => {
  const plan = planRecorderBuild({ platform: "darwin", arch: "arm64", target: INTEL, host: ARM });
  assert.equal(plan.build, null);
  assert.deepEqual(names(plan), [`notey-recorder-${INTEL}:stub`]);
});

test("explicit aarch64 target wins over an x64 Node", () => {
  const plan = planRecorderBuild({ platform: "darwin", arch: "x64", target: ARM });
  assert.deepEqual(plan.build?.args, REAL_ARGS);
});

test("universal builds arm64, reuses it as universal and stubs x86_64", () => {
  const plan = planRecorderBuild({ platform: "darwin", arch: "arm64", target: UNIVERSAL });
  assert.deepEqual(plan.build?.args, REAL_ARGS);
  assert.deepEqual(names(plan), [
    `notey-recorder-${ARM}:build`,
    `notey-recorder-${UNIVERSAL}:build`,
    `notey-recorder-${INTEL}:stub`,
  ]);
});
