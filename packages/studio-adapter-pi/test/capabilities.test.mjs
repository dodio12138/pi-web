// ST-006 item 6: only what was proven is claimed, and only for the version it was proven on.
import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_FEATURE_FLAGS, FEATURE_FLAGS, NO_HOST_CAPABILITIES, effectiveFeatures, parseDocument } from "../../studio-core/src/index.ts";
import { piFeatureProbes, piHostProfile } from "../src/index.ts";
import { probePiHost, requestObserver } from "../src/host.ts";

const allOn = Object.fromEntries(FEATURE_FLAGS.map((flag) => [flag, true]));

test("M0-G02: the installed SDK is the proven one, and claims no more than reading history", () => {
  const profile = probePiHost();
  assert.deepEqual([profile.sdkVersion, profile.proven], ["1.11.0", true], "a new SDK version needs the fixtures run again before it is added");
  assert.deepEqual(parseDocument("HostCapabilities", profile.capabilities), {
    history: "tree", requestObservation: "none", compaction: "observe", contextInjection: "none", toolInterception: "none", sessionResume: false, branch: true, cancellation: "none",
  });
  for (const [name, value] of Object.entries(profile.capabilities)) {
    if (value === "none" || value === false) assert.ok(profile.reasons[name], `${name} says why`);
  }
  assert.deepEqual(Object.keys(profile.disabled), ["contextApply", "strictExecution"]);
});

test("M0-G02: any other version gets the most cautious values", () => {
  for (const profile of [...["1.5.0", "1.10.0", "1.11.1", "1.11.0-beta", "2.0.0", "", "constructor", "__proto__"].map((version) => piHostProfile(version)), piHostProfile("1.11.0", 4)]) {
    assert.equal(profile.proven, false);
    assert.deepEqual(profile.capabilities, NO_HOST_CAPABILITIES);
    assert.equal(piFeatureProbes(profile).size, 0);
  }
});

test("M0-G02: a caller cannot raise a capability for the next one", () => {
  piHostProfile("1.11.0").capabilities.toolInterception = "all";
  piHostProfile("9").capabilities.sessionResume = true;
  assert.equal(piHostProfile("1.11.0").capabilities.toolInterception, "none");
  assert.equal(piHostProfile("9").capabilities.sessionResume, false);
});

test("M0-G02: contextApply and strictExecution stay off whatever is requested", () => {
  // studioCore is no matter of the host, so its probe comes from elsewhere.
  const effective = (profile) => effectiveFeatures(allOn, new Set(["studioCore", ...piFeatureProbes(profile)]));
  const features = effective(probePiHost());
  assert.deepEqual([features.contextApply, features.strictExecution], [false, false]);
  assert.equal(typeof requestObserver(features, () => {}), "function");
  assert.equal(requestObserver(effective(piHostProfile("9.9.9")), () => {}), null);
  assert.equal(requestObserver(DEFAULT_FEATURE_FLAGS, () => {}), null);
});
