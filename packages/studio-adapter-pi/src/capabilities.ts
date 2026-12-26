// What Studio may rely on with a given Pi version. Only a version whose fixtures
// passed gets more than nothing. The values are about a person's own sessions,
// of which this adapter only reads the files; what Pi itself could do is in
// docs/architecture/m0/host-capabilities.md, section 10. A session that Studio
// starts for an attempt is another matter: see runs.ts.

import { NO_HOST_CAPABILITIES, type FeatureFlag, type HostCapabilities } from "#core";
import { PI_SESSION_VERSION } from "#adapter/session/entries.ts";

export interface PiHostProfile {
  host: "pi";
  sdkVersion: string;
  /** False: nobody ran the fixtures against this version, so every value is the most cautious one. */
  proven: boolean;
  capabilities: HostCapabilities;
  /** Why each limited value is not higher. */
  reasons: Partial<Record<keyof HostCapabilities, string>>;
  /** Features that no setting can turn on, and why. */
  disabled: Partial<Record<FeatureFlag, string>>;
}

const PROVEN: Readonly<Record<string, HostCapabilities>> = Object.freeze({
  "1.11.0": Object.freeze({
    history: "tree",
    requestObservation: "none",
    compaction: "observe",
    contextInjection: "none",
    toolInterception: "none",
    sessionResume: false,
    branch: true,
    cancellation: "none",
  } as const),
});

const REASONS: PiHostProfile["reasons"] = Object.freeze({
  requestObservation: "Requests for compaction summaries pass no hook, and a later extension may still change a request.",
  compaction: "Replacing a summary writes to Pi's own session, and Pi compacts by itself when the handler fails.",
  contextInjection: "When a handler fails, Pi sends the full original history.",
  toolInterception: "The user's own commands, the terminal and sessions without extensions pass no hook.",
  sessionResume: "Resuming writes to Pi's own session before any prompt.",
  cancellation: "Pi's abort leaves detached processes running and may never return. Only the runner of an attempt is a process that Studio can end.",
});

const DISABLED: PiHostProfile["disabled"] = Object.freeze({
  contextApply: "A failing handler does not stop the request, later extensions can change it, and summary requests pass no hook.",
  strictExecution: "Not every way to run something passes a gate Studio controls.",
});

export function piHostProfile(sdkVersion: string, sessionVersion: number = PI_SESSION_VERSION): PiHostProfile {
  const proven = Object.hasOwn(PROVEN, sdkVersion) && sessionVersion === PI_SESSION_VERSION;
  return {
    host: "pi",
    sdkVersion,
    proven,
    capabilities: { ...(proven ? PROVEN[sdkVersion] : NO_HOST_CAPABILITIES) },
    reasons: proven ? { ...REASONS } : {},
    disabled: { ...DISABLED },
  };
}

/** The features this host passed its probe for, as `effectiveFeatures` takes them. */
export function piFeatureProbes({ proven }: PiHostProfile): ReadonlySet<FeatureFlag> {
  return new Set<FeatureFlag>(proven ? ["contextObserve", "contextShadow"] : []);
}
