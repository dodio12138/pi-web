// How a table of commands is read and explained. How a command is written stands
// in its `forms` and nowhere else: what is needed, what may be left out, which
// options there are, what each takes, the help and the list all come from there.
//
//   <text>             an argument, or the value of an option; its words name its shape
//   word               just this word
//   --name [<value>]   an option
//   [a | b]  (a | b)   one of these or none; exactly one of these
//   ...                the one before it may come again
import { parseArgs } from "node:util";

const TOKENS = /\.\.\.|[[\]()|]|(?:<[^>]+>|[^\s[\]()|<.])+/g;

/** The parts of a form: `{ option, value, isMany }`, `{ word, isMany }` or `{ choices, isOptional }`. */
export function parseForm(text) {
  const tokens = text.match(TOKENS);
  const sequence = () => {
    const parts = [];
    while (tokens.length > 0 && !["]", ")", "|"].includes(tokens[0])) {
      const token = tokens.shift();
      if (token === "...") {
        const last = parts.at(-1);
        (last.choices ? last.choices[0][0] : last).isMany = true;
      } else if (token === "[" || token === "(") {
        const choices = [sequence()];
        while (tokens.shift() === "|") choices.push(sequence());
        parts.push({ choices, isOptional: token === "[" });
      } else if (token.startsWith("--")) parts.push({ option: token.slice(2), value: tokens[0]?.startsWith("<") ? tokens.shift() : null, isMany: false });
      else parts.push({ word: token, isMany: false });
    }
    return parts;
  };
  return sequence();
}
const flat = (parts) => parts.flatMap((part) => (part.choices ? part.choices.flatMap(flat) : [part]));
export const formsOf = ({ forms }) => [forms].flat();
export const partsOf = (command) => formsOf(command).flatMap((form) => flat(parseForm(form)));
/** What has to be there in every case. */
const neededIn = (parts) => parts.flatMap((part) => (part.option ? [part.option] : []));

/** Whether this is what a form says. `shapes`: what is accepted for a `<text>`; anything is, if there is none. */
function fits(parts, operands, options, shapes) {
  const given = Object.keys(options);
  const all = flat(parts);
  if (given.some((name) => !all.some(({ option }) => option === name))) return false;
  const words = all.filter(({ word }) => word);
  const least = parts.filter(({ word }) => word).length;
  if (operands.length < least || (operands.length > words.length && !words.at(-1)?.isMany)) return false;
  const isShaped = (shape, text) => (shapes[shape] ?? (() => true))(text);
  if (!operands.every((text, index) => { const { word } = words[Math.min(index, words.length - 1)]; return word.startsWith("<") ? isShaped(word, text) : word === text; })) return false;
  const holds = (sequence) => sequence.every((part) => {
    if (part.word) return true;
    if (part.option) return Object.hasOwn(options, part.option) && [options[part.option]].flat().every((text, _, { length }) => (part.isMany || length === 1) && (part.value === null || isShaped(part.value, text)));
    const of = (choice) => given.filter((name) => flat(choice).some(({ option }) => option === name));
    const used = of(part.choices.flat());
    return used.length === 0 ? part.isOptional : part.choices.some((choice) => of(choice).length === used.length && holds(choice));
  });
  return holds(parts);
}

/** How many letters are to be changed, added, dropped or swapped with the next. */
function distance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, index) => index)];
  for (let i = 1; i <= a.length; i += 1) {
    rows.push([i]);
    for (let j = 1; j <= b.length; j += 1) {
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
    }
  }
  return rows[a.length][b.length];
}
/** The one that was probably meant, or null. `typed`: what was written, for each candidate. */
function nearest(candidates, typed) {
  const [best] = candidates.map((name) => ({ name, far: distance(typed(name), name) })).sort((a, b) => a.far - b.far || b.name.length - a.name.length);
  return best && best.far <= Math.max(1, Math.floor(best.name.length / 3)) ? best.name : null;
}

const HELP = ["--help", "-h"];
/** The first part of a longer sentence is enough for a list. */
const brief = (does) => does.split(/[;:.] /)[0];

/** `commands`: by name, each with `does`, `forms`, `says`, `writes` and `example`; `words`: what an argument or option means where its command does not say it; `shapes`: see `fits()`. */
export function commandLineOf(commands, { words, shapes }) {
  const names = Object.keys(commands);
  const groups = [...new Set(names.filter((name) => name.includes(" ")).map((name) => name.split(" ")[0]))];
  const types = { json: { type: "boolean" } };
  for (const { option, value, isMany } of names.flatMap((name) => partsOf(commands[name]))) {
    if (option) types[option] = { type: value === null ? "boolean" : "string", multiple: isMany || (types[option]?.multiple ?? false) };
  }
  const optionsOf = (name) => [...new Set([...partsOf(commands[name]).flatMap(({ option }) => option ?? []), "json"])];

  const list = (group = null) => {
    const shown = names.filter((name) => group === null || name.startsWith(`${group} `));
    const width = Math.max(...shown.map((name) => name.length));
    return [`Usage: studio ${group ?? "<command>"} …`, ...shown.map((name) => `  ${name.padEnd(width)}  ${brief(commands[name].does)}`), "", `All about one of them: studio ${group ?? "<command>"}${group === null ? "" : " <command>"} --help`].join("\n");
  };
  const writesOf = ({ writes, ...command }) => {
    const has = (option) => partsOf(command).some((part) => part.option === option);
    if (typeof writes === "string") return writes;
    return writes ? `Writes at once${has("preview") ? ", but not with --preview" : ""}.` : has("apply") ? "Writes only with --apply." : "Only reads.";
  };
  /** All there is to say about one but what it does. */
  const about = (name) => {
    const command = commands[name];
    const rows = new Map(partsOf(command).flatMap(({ option, value, word }) => (word && !word.startsWith("<") ? [] : [[option ? `--${option}${value === null ? "" : ` ${value}`}` : word, command.says?.[option ?? word] ?? words[option ?? word]]])));
    rows.set("--json", words.json);
    const width = Math.max(...[...rows.keys()].map(({ length }) => length));
    return ["Usage:", ...formsOf(command).map((form) => `  studio ${name} ${form}`), "", ...[...rows].map(([part, meaning]) => `  ${part.padEnd(width)}  ${meaning}`), "", writesOf(command), `Example: studio ${command.example}`].join("\n");
  };

  /** One of `{ help }`, `{ problem }` and `{ command, operands, options, json }`. */
  function read(args) {
    const end = args.indexOf("--");
    const isHelp = (end < 0 ? args : args.slice(0, end)).some((arg) => HELP.includes(arg));
    const { tokens, positionals } = parseArgs({ args, allowPositionals: true, strict: false, tokens: true, options: types });
    const [first = "", second = ""] = positionals;
    const name = Object.hasOwn(commands, first) ? first : Object.hasOwn(commands, `${first} ${second}`) ? `${first} ${second}` : null;
    if (name === null) {
      const group = groups.includes(first) ? first : null;
      if (isHelp && (first === "" || (group !== null && second === ""))) return { help: list(group) };
      if (first === "" || (group !== null && second === "")) return { problem: list(group) };
      const near = (among) => nearest(among, (one) => positionals.slice(0, one.split(" ").length).join(" "));
      const meant = group !== null ? near(names.filter((one) => one.startsWith(`${group} `))) : second === "" ? near([...names, ...groups]) : near(names) ?? near(groups);
      return { problem: `${list(group)}\n\nThere is no such command.${meant === null ? "" : ` The nearest is: studio ${meant}`}` };
    }
    if (isHelp) return { help: `studio ${name}: ${commands[name].does}\n\n${about(name)}` };
    const command = commands[name];
    const wrong = (why) => ({ problem: `${about(name)}\n\n${why}` });
    const known = optionsOf(name);
    const stranger = tokens.find((token) => token.kind === "option" && !known.includes(token.name));
    if (stranger) {
      const near = nearest(known, () => stranger.name);
      return wrong(`It has no option ${/^[\w-]{1,40}$/.test(stranger.name) ? stranger.rawName : "like that"}.${near === null ? "" : ` The nearest is: --${near}`}`);
    }
    let values;
    try {
      ({ values } = parseArgs({ args, allowPositionals: true, options: types }));
    } catch {
      return wrong("An option lacks its value, or has one that it does not take. One that begins with - is written like --note=-x.");
    }
    const { json = false, ...options } = values;
    const operands = positionals.slice(name.split(" ").length);
    const forms = formsOf(command).map(parseForm);
    const isWhole = ![...operands, ...Object.values(options).flat()].includes("");
    if (isWhole && forms.some((form) => fits(form, operands, options, shapes)) && (!command.check || command.check(operands, options))) return { command, operands, options, json };
    const missing = neededIn(forms[0]).filter((option) => !Object.hasOwn(options, option) && forms.every((form) => neededIn(form).includes(option)));
    return wrong(missing.length > 0 ? `Still needed: ${missing.map((option) => `--${option}`).join(", ")}` : "It is not written like this. Compare it with the lines above.");
  }
  return { read };
}
