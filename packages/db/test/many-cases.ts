import type { PlanManifest } from "@rehearsal/contracts";
import { fingerprint } from "@rehearsal/core";
import { happyPathBundle } from "@rehearsal/testkit";

/** The happy-path plan's first case, `n` times over with its own records: `n` independent lanes. */
export function manyCases(n: number): PlanManifest {
  const { manifest } = happyPathBundle();
  const one = JSON.stringify({
    observations: manifest.observations.filter((o) => o.id.endsWith("_001")),
    queryObservations: manifest.queryObservations.filter((q) => q.id.endsWith("_001")),
    actions: manifest.actions.filter((a) => a.caseId === "case_001"),
  });
  const cases = Array.from({ length: n }, (_, i) => {
    const text = one.replaceAll("_001", `_${101 + i}`).replaceAll("5531", String(6001 + i));
    const c = JSON.parse(text) as Pick<
      PlanManifest,
      "observations" | "queryObservations" | "actions"
    >;
    for (const o of c.observations) o.fingerprint = fingerprint(o.projection);
    for (const q of c.queryObservations) {
      q.fingerprint = fingerprint({ matchingIds: q.matchingIds, projections: q.projections });
    }
    return c;
  });
  return {
    ...manifest,
    observations: cases.flatMap((c) => c.observations),
    queryObservations: cases.flatMap((c) => c.queryObservations),
    actions: cases.flatMap((c) => c.actions),
  };
}
