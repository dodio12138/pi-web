// What M2-ADR-0031 says about a plan, written once more over names and texts, to check the real one against.

/**
 * `files`: path → text, with `+x` at its end for an executable one, or "/" for an
 * empty directory. `receipts`: path → `{ binding, content, isOwned, mount }`.
 * `locked`: the bindings of the last lock. `bindings`: name → `{ isTemplate, mount, tree }`.
 * Gives what happens to each path, and the state after it.
 */
export function modelOf({ files, receipts, locked, bindings }) {
  const claims = [];
  for (const [binding, { isTemplate, mount, tree }] of Object.entries(bindings)) {
    const mine = Object.entries(receipts).filter(([, receipt]) => receipt.isOwned && receipt.binding === binding);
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
  const compare = (path, base, wanted) => {
    const there = files[path];
    if (directories.has(path) || parentsOf(path).some((parent) => files[parent] !== undefined && files[parent] !== "/")) outcome[path] = "conflict";
    else if (there === undefined) { if (wanted !== null) outcome[path] = "create"; }
    else if (there === wanted) { if (base === null) outcome[path] = "takeOver"; }
    else if (there === base) outcome[path] = wanted === null ? "remove" : "replace";
    else outcome[path] = "conflict";
    if (["create", "replace"].includes(outcome[path])) next[path] = wanted;
    if (outcome[path] === "create") for (const parent of parentsOf(path)) directories.add(parent);
    if (outcome[path] !== "remove") return;
    delete next[path];
    const { mount } = receipts[path];
    for (const parent of parentsOf(path)) if (parent === mount || parent.startsWith(`${mount}/`)) mayGo.add(parent);
  };
  for (const { path, receipt, isLater } of claims) if (!isLater) compare(path, receipt.isOwned || !receipts[path] || receipts[path].isOwned ? null : receipts[path].content, receipt.content);
  for (const [path, receipt] of Object.entries(receipts)) if (!receipt.isOwned && !claims.some((claim) => claim.path === path)) compare(path, receipt.content, null);
  const isEmpty = (directory) => ![...directories, ...Object.keys(next)].some((path) => path.startsWith(`${directory}/`));
  for (const directory of [...mayGo].sort((one, two) => two.length - one.length)) if (isEmpty(directory)) directories.delete(directory);
  for (const directory of directories) if (isEmpty(directory)) next[directory] = "/";
  return { outcome, files: next, receipts: Object.fromEntries(claims.map(({ path, receipt }) => [path, receipt])), locked: new Set(Object.keys(bindings)) };
}
