// Studio's feature flags (M0-ADR-0003). This module defines and checks them; it
// reads no configuration.

import { StudioError, invalid, type Issue } from "#protocol/errors.ts";
import { pointerSegment } from "#protocol/canonical.ts";

interface FlagRule {
  requires: string | null;
  /** Locked flags cannot be configured on: opening one takes a code change and its own ADR. */
  locked: boolean;
}

const RULES = {
  studioCore: { requires: null, locked: false },
  resourceAssembly: { requires: "studioCore", locked: false },
  taskRunner: { requires: "studioCore", locked: false },
  contextObserve: { requires: "studioCore", locked: false },
  contextShadow: { requires: "contextObserve", locked: false },
  contextApply: { requires: "contextShadow", locked: true },
  strictExecution: { requires: "taskRunner", locked: true },
} as const satisfies Record<string, FlagRule>;

export type FeatureFlag = keyof typeof RULES;
export type FeatureFlags = Readonly<Record<FeatureFlag, boolean>>;
export const FEATURE_FLAGS = Object.keys(RULES) as FeatureFlag[];

const flagsFrom = (isOn: (flag: FeatureFlag) => boolean): FeatureFlags =>
  Object.freeze(Object.fromEntries(FEATURE_FLAGS.map((flag) => [flag, isOn(flag)])) as Record<FeatureFlag, boolean>);

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = flagsFrom(() => false);

/** Checks requested flags. Nothing is ignored or turned on by implication. */
export function resolveFeatureFlags(requested: unknown = {}): FeatureFlags {
  if (typeof requested !== "object" || requested === null || Array.isArray(requested)) {
    throw invalid([{ pointer: "", rule: "flag.notObject" }], "FeatureFlags");
  }
  const values = new Map(Object.entries(requested));
  const issues: Issue[] = [];
  for (const [name, value] of values) {
    const pointer = `/${pointerSegment(name)}`;
    if (!Object.hasOwn(RULES, name)) issues.push({ pointer, rule: "flag.unknown" });
    else if (typeof value !== "boolean") issues.push({ pointer, rule: "flag.notBoolean" });
  }
  if (issues.length > 0) throw invalid(issues, "FeatureFlags");

  const isOn = (flag: FeatureFlag) => values.get(flag) === true;
  const locked = FEATURE_FLAGS.find((flag) => RULES[flag].locked && isOn(flag));
  if (locked) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: `flag.${locked}` });
  for (const flag of FEATURE_FLAGS) {
    const { requires } = RULES[flag];
    if (requires && isOn(flag) && !isOn(requires)) issues.push({ pointer: `/${flag}`, rule: "flag.missingDependency" });
  }
  if (issues.length > 0) throw invalid(issues, "FeatureFlags");
  return flagsFrom(isOn);
}

/** What may actually run: the flag is on, its probe passed, and so is everything it depends on. */
export function effectiveFeatures(flags: FeatureFlags, passedProbes: ReadonlySet<FeatureFlag>): FeatureFlags {
  const isEffective = (flag: FeatureFlag): boolean => {
    const { requires, locked } = RULES[flag];
    return !locked && flags[flag] === true && passedProbes.has(flag) && (requires === null || isEffective(requires));
  };
  return flagsFrom(isEffective);
}
