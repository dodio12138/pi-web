// For --import: a process that connects to another machine fails, and leaves word of it.
import { appendFileSync } from "node:fs";
import { Socket } from "node:net";

const { connect } = Socket.prototype;
Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof options === "object" ? options.host : args[1];
  if (!(typeof options === "object" && options.path) && host && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    appendFileSync(process.env.STUDIO_TEST_OUTSIDE, `${host}\n`);
    throw new Error(`test tried to reach ${host}`);
  }
  return connect.apply(this, args);
};
