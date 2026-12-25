// Choices about files in conflict, made at random but mostly such that they fit.

/** `model` is what happens without choices. Gives path → choice; the paths are of its conflicts and of the files that were kept, now and then of a directory or of nothing. */
export function randomChoices(random, model, receipts) {
  const chance = (percent) => random.below(100) < percent;
  const choose = () => random.pick(["keep", "replace", "beside", "beside"]);
  const choices = {};
  const conflicts = Object.keys(model.outcome).filter((path) => model.outcome[path] === "conflict");
  for (const path of conflicts) {
    if (chance(60)) choices[path] = choose();
    else if (path.includes("/") && chance(40)) choices[path.slice(0, path.lastIndexOf("/") + 1)] = choose();
  }
  for (const [path, { isOwned }] of Object.entries(receipts)) if (isOwned && chance(12)) choices[path] = "replace";
  if (chance(4)) choices[random.pick(["own", "x/a", "x/", "z/none"])] ??= choose();
  return choices;
}
/** As the functions of a project take them. */
export const byChoice = (choices) => Object.fromEntries(["keep", "replace", "beside"].map((choice) => [choice, Object.keys(choices).filter((path) => choices[path] === choice)]));
