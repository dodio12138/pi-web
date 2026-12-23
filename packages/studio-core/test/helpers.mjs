import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeYaml, StudioError } from "../src/index.ts";

export const fixtureText = (path) => readFileSync(new URL(`./fixtures/${path}`, import.meta.url), "utf8");
export const fixtureJson = (path) => JSON.parse(fixtureText(path));
export const fixtureYaml = (path) => decodeYaml(fixtureText(path));

export function caught(run) {
  try {
    run();
  } catch (error) {
    return error;
  }
  assert.fail("expected an error");
}

/** Asserts a stable code, and optionally one of the rules it reports. */
export function assertCode(run, code, rule) {
  const error = caught(run);
  check(error, code, rule);
  return error;
}

export async function assertCodeAsync(promise, code, rule) {
  const error = await promise.then(() => assert.fail("expected an error"), (reason) => reason);
  check(error, code, rule);
  return error;
}

function check(error, code, rule) {
  assert.ok(error instanceof StudioError, `not a StudioError: ${error?.stack ?? error}`);
  assert.equal(error.code, code, JSON.stringify(error));
  if (rule) assert.ok(error.details.issues?.some((issue) => issue.rule === rule), `${rule} not in ${JSON.stringify(error.details)}`);
}

/** The same data with every object's keys and nothing else reversed. */
export function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
}
