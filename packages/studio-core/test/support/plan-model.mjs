// What M2-ADR-0031 and 0032 say about a plan, written once more over names and texts, to check the real one against.

/**
 * `files`: path → text, with `+x` at its end for an executable one, or "/" for an
 * empty directory. `receipts`: path → `{ binding, content, isOwned, mount }`.
 * `locked`: the bindings of the last lock. `bindings`: name → `{ isTemplate, mount, tree }`.
 * `choices`: path, or directory with a "/" → what a person says about it.
 * Gives what happens to each path, the state after it, what was `decided`, and
 * the files that were `givenUp`; `isWrong` for choices that do not fit.
 */
export function modelOf({ files, receipts, locked, bindings, choices = {} }) {
  const claims = [];
  for (const [binding, { isTemplate, mount, tree }] of Object.entries(bindings)) {
    const mine = Object.entries(receipts).filter(([, receipt]) => isTemplate && receipt.isOwned && receipt.binding === binding);
    const isLater = isTemplate && (mine.length > 0 || locked.has(binding));
    if (mine.length > 0) claims.push(...mine.map(([path, receipt]) => ({ path, receipt, isLater })));
    else for (const [name, content] of Object.entries(tree)) claims.push({ path: mount ? `${mount}/${name}` : name, receipt: { binding, content, isOwned: isTemplate, mount }, isLater });
  }
  const isInvalid = claims.some((one) => claims.some((two) => one !== two && (one.path === two.path || two.path.startsWith(`${one.path}/`))));
  if (isInvalid) return { isInvalid };
  const parentsOf = (path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"));
  const next = Object.fromEntries(Object.entries(files).filter(([, content]) => content !== "/"));
  const directories = new Set(Object.entries(files).flatMap(([path, content]) => [...parentsOf(path), ...(content === "/" ? [path] : [])]));
  const mayGo = new Set();
  const outcome = {};
  const [decided, givenUp, besides, keptNow] = [{}, {}, {}, new Set()];
  let isWrong = false;
  const giveUp = (path, wanted) => {
    decided[path] = "replace";
    if (files[path] !== undefined && files[path] !== wanted) givenUp[path] = files[path];
    if (files[path] !== wanted) next[path] = wanted;
    return files[path] === undefined ? "create" : files[path] === wanted ? "takeOver" : wanted === null ? "remove" : "replace";
  };
  /** An ordinary file that is not Studio's, by the longest choice that covers it. */
  const choose = (path, wanted) => {
    const covering = Object.keys(choices).filter((given) => given === path || (given.endsWith("/") && path.startsWith(given))).sort((one, two) => two.length - one.length);
    const choice = choices[covering[0]];
    if (!choice) return "conflict";
    if (choice === "replace") return giveUp(path, wanted);
    decided[path] = choice;
    if (choice === "beside" && wanted === null) isWrong = true;
    else if (choice === "beside") besides[path] = wanted;
    if (wanted !== null) keptNow.add(path);
    return undefined;
  };
  const compare = (path, base, wanted, isKept = false) => {
    const there = files[path];
    if (directories.has(path) || parentsOf(path).some((parent) => files[parent] !== undefined && files[parent] !== "/")) outcome[path] = "conflict";
    else if (isKept) outcome[path] = giveUp(path, wanted);
    else if (there === undefined) { if (wanted !== null) outcome[path] = "create"; }
    else if (there === wanted) { if (base === null) outcome[path] = "takeOver"; }
    else if (there === base) outcome[path] = wanted === null ? "remove" : "replace";
    else outcome[path] = choose(path, wanted);
    if (outcome[path] === undefined) delete outcome[path];
    if (["create", "replace"].includes(outcome[path])) next[path] = wanted;
    if (outcome[path] === "create") for (const parent of parentsOf(path)) directories.add(parent);
    if (outcome[path] !== "remove") return;
    delete next[path];
    const { mount } = receipts[path];
    for (const parent of parentsOf(path)) if (parent === mount || parent.startsWith(`${mount}/`)) mayGo.add(parent);
  };
  // A file of an asset that was kept is a person's, whatever becomes of it, until its own path is chosen to be replaced.
  const isKept = ({ path, receipt }) => !receipt.isOwned && receipts[path]?.isOwned && receipts[path].binding === receipt.binding;
  for (const claim of claims) if (isKept(claim) && choices[claim.path] !== "replace") Object.assign(claim, { isLater: true, receipt: receipts[claim.path] });
  for (const { path, receipt, isLater } of claims) if (!isLater) compare(path, receipt.isOwned || !receipts[path] || receipts[path].isOwned ? null : receipts[path].content, receipt.content, isKept({ path, receipt }));
  for (const [path, receipt] of Object.entries(receipts)) if (!receipt.isOwned && !claims.some((claim) => claim.path === path)) compare(path, receipt.content, null);
  for (const [path, wanted] of Object.entries(besides)) {
    const beside = path.replace(/(\.[^./]+)?$/, ".studio-new$1");
    const isTaken = claims.some((claim) => claim.path === beside) || (receipts[beside] && !receipts[beside].isOwned) || directories.has(beside);
    if (isTaken || (files[beside] !== undefined && files[beside] !== wanted)) outcome[beside] = "conflict";
    else if (files[beside] === undefined) { outcome[beside] = "create"; next[beside] = wanted; }
  }
  const settled = [...Object.keys(decided), ...Object.keys(outcome).filter((path) => outcome[path] === "conflict")];
  if (isWrong || Object.keys(choices).some((given) => !settled.some((path) => path === given || (given.endsWith("/") && path.startsWith(given))))) return { isWrong: true };
  const isEmpty = (directory) => ![...directories, ...Object.keys(next)].some((path) => path.startsWith(`${directory}/`));
  for (const directory of [...mayGo].sort((one, two) => two.length - one.length)) if (isEmpty(directory)) directories.delete(directory);
  for (const directory of directories) if (isEmpty(directory)) next[directory] = "/";
  return {
    outcome, decided, givenUp, files: next, receipts: Object.fromEntries(claims.map(({ path, receipt }) => [path, keptNow.has(path) ? { ...receipt, isOwned: true } : receipt])), locked: new Set(Object.keys(bindings)),
  };
}
