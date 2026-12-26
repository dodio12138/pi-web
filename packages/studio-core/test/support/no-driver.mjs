// Says that it drives a workflow, and does not: the tests drive it themselves.
import { writeSync } from "node:fs";

writeSync(3, `${JSON.stringify({ status: "driving" })}\n`);
