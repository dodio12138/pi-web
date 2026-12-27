import type { DoctorAnswer, DoctorRequest } from "./studio-doctor";
import { type JobView, jobSlot } from "./studio-job";
import { forgetDamage } from "./studio-trouble";

// The one look at the whole Studio that goes on, or has ended (fork only, M6-ADR-0080).

export type DoctorJobView = JobView<DoctorAnswer>;
const slot = jobSlot<DoctorRequest, DoctorAnswer, DoctorJobView>("doctor", { busy: "The Studio is being looked at already.", viewOf: () => ({}) });

export const doctorJob = slot.current;
export const startDoctorJob = (request: DoctorRequest, run?: NonNullable<Parameters<typeof slot.start>[1]>["run"]): DoctorJobView => slot.start(request, {
  run,
  // All that was known of damage before is in there, or is over.
  onDone({ findings }) { if (!findings.some(({ severity }) => severity === "broken")) forgetDamage(); },
});
export const stopDoctorJob = slot.stop;
export const dismissDoctorJob = slot.dismiss;
