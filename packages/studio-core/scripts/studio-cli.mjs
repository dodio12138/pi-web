// The Studio command line, as far as it exists; USAGE lists it.
//
// Exit codes: 0 it is done, or the draft is valid and publishing it would work
// or change nothing, or the project resolves; 1 the draft is not valid, the
// directory does not say enough to make one, the request conflicts with what is
// there, a task is not complete, its file not valid or not to be claimed now, a
// check has failed, a result cannot be accepted or merged as it is, a workflow cannot be started or continued as it is, or it is certain that the project does not resolve like this; 2 the command line is wrong; 3 there is no
// answer, only a part of one, or no permission, and the output says why.
import { realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { RESOURCE_KINDS, StudioError, blobDigest, canonicalBytes, createId, createSourceSpan, formatResourceKey, isId, isUtcTimestamp, parseResourceKey, textBlockBytes, toStudioError, utf16RangeToBytes } from "../src/index.ts";
import {
  approveSource, catalogLibraries, changeLifecycle, createDraft, createProject, grantRead, initStudio, lookAtFiles, openDiskStore, openRelease, previewPublish, publishDraft, publishFiles, readGrants, readProjects, readSources, readStudio, rebuildRegistryIndex,
  registerProject, revokeGrant, searchRegistry, validateDraft, withdrawSource,
} from "../src/registry/index.ts";
import { addSelection, adoptProject, applyPlan, bindResource, createProjectFrom, exportProject, importProject, listProjects, locateProject, previewApply, previewExport, previewImport, publishBundle, recoverProject, tryBundle, trySelection, unbindResource } from "../src/project/index.ts";
import {
  MAX_HITS, NOTE_KINDS, NOTE_LINKS, NOTE_STATES, addNote, assignSession, backupContext, beginNewLog, deleteNote, deleteSession, listSessions, planContext, readEntryText, readGraph, readNotes, readRecorded, recordSession, removeSession, restoreContext,
  reviseNote, searchSessions, upgradeContext,
} from "../src/context/index.ts";
import {
  COMMAND_POLICY, MAX_RETRIES, acceptResult, answerApproval, backupTasks, beginNewTaskLog, cancelTask, checkResult, claimTask, collectResult, createTask, deleteTask, draftTaskSet, giveUpAttempt, judgeCriterion, listApprovals, listAttempts, listTasks, lookAtTaskSet, marksOf, openTaskSet, orderTasks, previewMerge, previewRun, publishTaskSet, readApproval, readAttempt, readChanges, readReview, readRun, readTask, readTaskFile, reconcileAttempts, releaseTask, removeAttemptTree, restoreTasks, reviseTask, startRun,
  cancelWorkflow, continueWorkflow, listWorkflows, pauseWorkflow, projectPlace, readWorkflow, readWorkflowFile, sendBack, shownText, startWorkflow, stopAttempt, takeBackApproval, takeUpResult, taskFileOf, textOf, upgradeTasks, waitsForPerson, withResultFiles, wordsOf,
} from "../src/execution/index.ts";
import { describeExplanation, processSolver } from "../src/resolver/index.ts";
import { backupStudio, findBackups, identityByBackup, lookAtBackup, restoreLost, restoreStudio, withDatabaseOf } from "../src/backup/index.ts";
import { HIDDEN, commandLine, examineStudio, shellWord } from "../src/doctor/index.ts";
// The package itself knows no host. Here the two are put together.
import { piHostProfile, piSessions } from "../../studio-adapter-pi/src/index.ts";
import { solverPath } from "./solver-path.mjs";

const USAGE = `Usage:
  studio init --name <name> --path <dir>
  studio backup --to <dir> --studio <root>
      copies the whole Studio into a new folder in this one, on any disk, while everything goes on; what was written is read back and compared
      not in it: the projects' own files, Pi's sessions, the work trees of attempts
  studio restore <backup> [--studio <root>] [--to <new dir>] [--partly] [--apply]
      shows what a backup holds and what of it is damaged, and with --apply makes a Studio of it in a new folder; the one that you use now stays as it is
      <backup>: its folder, or the one that it is in
      --studio: the Studio that you use now: what was deleted, revoked or withdrawn in it since stays so. --partly: of a damaged backup, all that is whole
  studio restore <backup> --lost --studio <root> [--digest <digest>] [--apply]
      puts back only what this Studio has lost since: files of releases, and records that are gone or damaged. What was written since stays
      --digest: needed for any backup but the last one as it was made: that you have seen what it would add. The preview prints it
  studio doctor --studio <root> [--verify]
      says whether the whole Studio is sound, what is not, and what to do about it. It only reads, also while everything goes on
      --verify: reads every byte of all releases, too, instead of only looking whether all of it is there
  studio project create --root <dir> --name <name> --studio <root> [--template <library>/<resource>]
      --template: binds this template from the beginning; its files come when the first plan is applied
  studio project register --root <dir> --studio <root>
      for a directory that has the project.yaml of this Studio's project already, such as a clone
  studio project register --root <dir> --adopt --studio <root> [--apply]
      for a project of another Studio: shows the one line of project.yaml that would change, and with --apply changes it and registers the project
  studio project list --studio <root>
  studio project grant <project> --reads <project> [--expires <time>] --studio <root>
      lets the first read the private libraries of the second; <time> is UTC, like 2030-01-31T00:00:00Z
  studio project revoke <grant> --studio <root>
  studio project bind <project> <library>/<resource> --studio <root> [--range <range>] [--pin | --no-pin] [--feature <name>]... [--mount <path>] [--apply]
      shows the binding for project.yaml, and writes it with --apply; for a resource that is bound already, only what is given changes
      <range>: without it, ^ and the best release there is; --mount: the directory in the project for an asset, which needs one, or a template
  studio project select <project> <library>/<resource>... --studio <root> [--into <library>/<resource>=<path>]... [--feature <library>/<resource>=<name>]... [--digest <digest> --apply]
      shows what several resources would come to in the project together: their versions, what comes along and for whom, and what does not go together
      with --apply it binds all of them, in one change of project.yaml, if that is still as it was shown; --into: the directory for an asset, which needs one, or a template
  studio project unbind <project> <library>/<resource> --studio <root> [--apply]
  studio project recover <project> --studio <root>
      takes back a change of its files that was interrupted, or finishes it
  studio project export <project> --to <new dir> --studio <root> [--include <library>/<resource>]... [--preview]
      writes the releases of its lock that may be passed on, for another Studio; the project's own files travel by Git
      --include: a release whose license leaves that open goes in on your word; never one whose license forbids it
  studio project import <dir> --studio <root> [--preview]
      checks everything in an export and adds its releases to this Studio
  studio resolve <project> --preview --studio <root> [--mode <mode>] [--target <library>/<resource>]... [--keep <path>]... [--replace <path>]... [--beside <path>]...
      shows which releases the project would use, and every file that would change
      <mode>: install, which keeps what is locked, update, which needs --target, update-all, or frozen, which takes the lock as it is
      for a file in conflict, or with a / at the end of <path> for all below that directory:
      --keep: it stays, and is yours from now on; --beside: the same, and the new one is written next to it as <name>.studio-new<.ext>
      --replace: the new one takes its place, and yours goes to .studio/replaced/; also gives a file back to Studio that was kept before
  studio apply <project> --digest <digest> --studio <root> [the other options of the preview]
      does what the preview with the same options showed, if that is still the same; the preview prints the whole command
  studio resource keep <path>... --project <id> --studio <root> [--at <dir>] [--attempt <id>] [--new | --target <library>/<resource>] [what it says] [--version <version>] [--also <path>]... [--leave-out <path>]... [--keep-folder | --drop-folder] [--digest <digest> --apply]
      shows what these files and folders of the project would be in your own library, shared by all your projects, and publishes just that with --apply; nothing is written into the project
      --attempt: the files of the result of it that you accepted, instead of those in the folder
      without --new or --target it is a new version of what came from the same place before; --also: what Git ignores comes along all the same
      a template begins with these files in a new project: those of a folder that was named by itself directly, and others in the folder they are in now; --keep-folder or --drop-folder says otherwise
      what it says: [--kind skill|knowledge|asset|template] [--entry <path>] [--name <text>] [--slug <slug>] [--description <text>] [--license <text>]
  studio resource bundle <library>/<resource>... --project <id> --studio <root> [--at <dir>] [--target <library>/<resource>] [--name <text>] [--description <text>] [--version <version>] [--feature <library>/<resource>=<name>]... [--digest <digest> --apply]
      shows these resources as one, a bundle in your own library, in versions that go together, and publishes just that with --apply; a project that binds it gets all of them
      --target: a new version of this bundle, made of exactly these; --feature: what this one brings is a part, too
  studio resource create <dir> --library <id> [--kind <kind>] [--entry <path>] [--name <text>] [--slug <slug>] [--description <text>]
      writes the directory's resource.yaml from what is there, and says which of the options it needs
  studio resource validate <dir>
  studio resource publish <dir> --studio <root> --source <id>
  studio resource publish <dir> --preview --studio <root> [--source <id>]
  studio resource lifecycle <library>/<resource>@<version> <state> --studio <root> --source <id> [--reason <text>]
      <state>: published, deprecated, yanked, archived, or revoked, which is final and needs --irreversible
  studio source approve <library> --allow publish,lifecycle --studio <root> [--source <id>] [--project <id> | --shared]
      <library>: its ID, or new for a new library, whose ID is printed
      --project: the library is private to this project; otherwise all projects share it. --shared: says so for a library that has releases already
  studio source list --studio <root>
  studio source withdraw <id> --studio <root>
  studio registry rebuild [--verify] --studio <root>
  studio registry search [<text>] --studio <root> [--kind <kind>] [--library <id>] [--project <id>] [--all]
      <kind>: ${RESOURCE_KINDS.join(", ")}
      --all: also releases that are yanked, archived or revoked
  studio registry show <library>/<resource>@<version> --studio <root> [--project <id>]
      --project: what this project sees, instead of everything
  studio session assign <session file> --project <id> --studio <root> [--restart] [--apply]
      shows what putting this Pi session into the project would do, and does it with --apply; also for a file that was moved, and to move a session to another project
      --restart: the file does not go on from what was recorded; begins a new record, and closes the old one as it is
  studio session remove <session> --studio <root> [--apply]
      takes it out of its project, which then reads nothing of it; the record stays
  studio session delete <session> --studio <root> [--apply]
      deletes the record for good, also one that is still in a project; the session file stays where it is
  studio session list --studio <root> [--project <id>]
  studio session record <session> --studio <root> [--apply]
      shows how much is new in the file, and records it with --apply; the text itself stays in the file
  studio session show <session> --studio <root> [--project <id>] [--branch <id>]
      its branches and events; --branch: only what this branch sees
  studio session text <session> <entry> --studio <root> [--project <id>]
      the text of a recorded entry, from the session file; <entry>: the ID that show prints
  studio session graph <session> --branch <id> --studio <root> [--project <id>]
      what this branch sees, as nodes: messages, headings, list items, paragraphs and tool calls, and what belongs to what; nothing is guessed and nothing stored
  studio session plan <session> --branch <id> --budget <tokens> --studio <root> [--fixed <tokens>] [--reserve <tokens>] [--margin <tokens>] [--at <entry>] [--lock <node or note>]... [--exclude <node or note>]... [--project <id>]
      what Studio would put into the next request, what it would leave out and why, and how that differs from what Pi sends; nothing is sent or changed
      --budget: all that the model takes; --fixed: instructions and tools; --reserve: kept for the answer; without these two, what the file says or a quarter of the budget each
      --at: as if the branch ended after this entry; --lock: has to be in; --exclude: must not be in, nor a summary made from it
  studio session note <session> --node <node> --studio <root> [what it says] [--project <id>] [--apply]
  studio session note <session> --entry <entry> --quote <text> --studio <root> [what it says] [--project <id>] [--apply]
      shows a note of yours on a node that graph prints, or on words that occur once in the entry, and writes it with --apply
  studio session note <note> --studio <root> [what it says] [--project <id>] [--apply]
      changes only what is given; what the note said before stays readable
      what it says: [--text <text>] [--kind <kind>] [--state <state>] [--follow-up | --no-follow-up] [--supersedes <note>]... [--derived-from <note>]... [--contradicts <note>]...
      <kind>: ${NOTE_KINDS.join(", ")}, or none; <state>: ${NOTE_STATES.join(", ")}
      --supersedes counts once the note is confirmed; <note> may be none, to take back what was given before
  studio session notes <session> --studio <root> [--project <id>] [--branch <id>]
  studio session delete-note <note> --studio <root> [--apply]
      deletes the note for good, with all it ever said
  studio session search <text> --studio <root> [--project <id>] [--session <session>] [--branch <id>] [--limit <number>] [--cursor <cursor>]
      finds what was said, and your notes; all words must occur in one text, and symbols count as typed
      --limit: at most this many hits, up to ${MAX_HITS}; --cursor: goes on where the search before stopped
  studio session backup --to <new file> --studio <root>
      writes the records of all sessions to a file outside .studio/; the session files are not in it
  studio session restore <backup> --replaced <new file> --studio <root> [--apply]
      <backup>: one of the sessions alone, or a backup of the whole Studio, of which only this is taken
      shows what putting the backup in the place of the records would do, and does it with --apply; what was deleted or taken out since stays so
      --replaced: where the records go that are there now
  studio session upgrade --to <dir> --studio <root> [--apply]
      for records of an older build: writes a backup into the directory, and brings them to this version
  studio session new-log --studio <root> [--apply]
      only when .studio/local/sessions is lost, which says what was taken out and deleted: begins it anew
  studio task create --from <file> --project <id> --studio <root> [--apply]
      shows the task that the file describes, with every command that it names, and writes it down as a draft with --apply; see the README of studio-core for the file
  studio task revise <task> --from <file> --revision <number> --studio <root> [--project <id>] [--apply]
      the file says all of the next revision, not only what is new; get the one there is with: studio task show <task> --yaml
      --revision: the one that you have seen; if there is another one by now, nothing is changed
  studio task ready <task> --revision <number> --studio <root> [--project <id>] [--apply]
      releases a draft, or a failed task that may take more now: its commands run later without another question. Nothing runs yet. It is blocked while it waits for other tasks
  studio task cancel <task> --revision <number> --studio <root> [--project <id>] [--apply]
      gives it up for good; it stays readable
  studio task delete <task> --revision <number> --studio <root> [--apply]
      deletes the task for good, with all it ever said
  studio task show <task> --studio <root> [--project <id>] [--yaml]
      --yaml: as a file for revise
  studio task list --studio <root> [--project <id>]
  studio task order --project <id> --studio <root>
      what could be started now, and what waits for what
  studio task claim --project <id> --studio <root> [--commit <commit>] [--unmerged] [--apply]
  studio task claim <task> --revision <number> --studio <root> [--project <id>] [--commit <commit>] [--unmerged] [--apply]
      shows what an attempt at the first task that is ready, or at this one, would start from and which of your files it would not have; with --apply it gets a Git work tree and a branch of its own. To let an Agent work in it: studio task run
      <commit>: without it, the result with which you wanted to go on when you sent it back, or else the one that is checked out in the project
      --unmerged: also when that does not have accepted work that the task depends on
  studio task run <attempt> --model <provider>/<model> --studio <root> [--project <id>] [--apply]
      shows everything that Pi would be told, its limits and what it may do; with --apply a Pi session begins to work in the attempt's work tree, and goes on when this command ends. That costs money with a paid model
      <model>: as Pi names it; none is taken when you name none. Pi uses its own credentials for it
  studio task stop <attempt> --studio <root> [--project <id>] [--apply]
      stops the run of an attempt, wherever it was started, and looks whether it has stopped
  studio task show-run <attempt> --studio <root> [--project <id>]
      what Pi was told, what happened, which commands it ran, and where its session is
  studio task approvals --studio <root> [--project <id>]
      which commands wait for your yes or no, and why you are asked
  studio task approval <operation> --studio <root> [--project <id>]
      one command in full: every character of it, where it runs, and what became of it
  studio task answer <operation> --digest <digest> (--yes | --yes-for-run | --no) --studio <root> [--note <text>] [--project <id>] [--apply]
      shows the command again, and with --apply answers. The first answer counts. It runs with all your rights
      --yes: once; --yes-for-run: also when Pi wants to run exactly the same again in this run; --note: a sentence for Pi
  studio task take-back <operation> --studio <root> [--project <id>] [--apply]
      takes back a --yes-for-run. What has begun goes on; to end that: studio task stop
  studio task collect <attempt> --studio <root> [--project <id>] [--apply]
      after an attempt has ended: makes a commit of what stands in its work tree, which you can look at, check and accept. Your branch and files stay as they are
  studio task changes <attempt> --studio <root> [--project <id>] [--file <path>]
      what that changes, what you should look at first before all others; --file: all of this one
  studio task review <attempt> --studio <root> [--project <id>] [--criterion <name>]
      how far each criterion of the task has passed for it, and what is in the way of accepting it; --criterion: every receipt of this one, with what was printed
  studio task check <attempt> --digest <digest> --studio <root> [--project <id>] [--criterion <name>]... [--apply]
      shows which checks of the task Studio would run on the result, and with --apply runs them with all your rights, and waits for them
      without --criterion, all that have not passed yet
  studio task judge <attempt> --digest <digest> --criterion <name> (--passed | --failed) --studio <root> [--note <text>] [--project <id>] [--apply]
      says how a criterion stands that only you can judge
  studio task accept <attempt> --revision <number> --digest <digest> --studio <root> [--project <id>] [--apply]
      only when every criterion has passed for this very result, and it changes nothing that the task does not allow. Merges nothing
  studio task send-back <attempt> --revision <number> --note <text> --studio <root> [--digest <digest>] [--go-on] [--project <id>] [--apply]
      gives the task back for another attempt, which is told what you write in the note
      --go-on: the next attempt begins from this result; without it, from your own commit. --digest: needed when there is a result
  studio task take-up <attempt> --revision <number> --digest <digest> --studio <root> [--project <id>] [--apply]
      puts the result of the last attempt up for review again, for the task as it says now, instead of another attempt
  studio task merge-preview <attempt> --studio <root> [--project <id>]
      what merging its result into what you have checked out would give, and the Git command for it. Studio merges nothing itself
  studio task attempts --studio <root> [--project <id>]
      what is at work, what became of the others, and where their work trees are
  studio task attempt <attempt> --studio <root> [--project <id>]
      one of them, with all that it started from and what was not recorded
  studio task give-up <attempt> --studio <root> [--project <id>] [--processes-gone] [--apply]
      ends an attempt and gives its task back; its work tree stays
      --processes-gone: you have looked, and nothing that it started is still running. If that is wrong, two may write at the same time
  studio task reconcile --studio <root> [--apply]
      after a crash, a restart or an older backup: says how every attempt stands, does what was left undone, and says what only you can decide. It starts nothing and stops nothing
  studio task remove-tree <attempt> --studio <root> [--discard] [--apply]
      removes the work tree of an attempt that has ended; its branch stays if it has commits of its own
      --discard: also with work in it that is nowhere else
  studio task backup --to <new file> --studio <root>
  studio task restore <backup> --replaced <new file> --studio <root> [--apply]
  studio task upgrade --to <dir> --studio <root> [--apply]
      all tasks of the Studio, as for the sessions, also from a backup of the whole Studio
  studio task new-log --studio <root> [--apply]
      only when .studio/local/tasks is lost, which says what was deleted: begins it anew
  studio workflow start --model <provider>/<model> --project <id> --studio <root> [--task <task>]... [--from <file> --task <name>=<task>...] [--retries <number>] [--digest <digest> --apply]
      shows what would be done by itself with your released tasks, one after the other: Pi works on each, Studio makes a result and runs the checks, and then it waits for you. With --apply it begins, and goes on when you close this window
      --task: only these, instead of all that are released. --from: the steps and their order as a file, see the README of studio-core; then --task says which task each of its names is
      --retries: how many more attempts there may be at each task after a fault of the model or its server, at most ${MAX_RETRIES}; without it none. --digest: of what you were shown
  studio workflow list --studio <root> [--project <id>]
      where every workflow stands, and what waits for you
  studio workflow show <workflow> --studio <root> [--project <id>]
      each step, and what has to happen for it to go on
  studio workflow continue <workflow> --studio <root> [--project <id>] [--again <task>]... [--apply]
      lets it go on after you have done your part, after a pause, or after a crash
      --again: one more attempt at this task, for example after you sent its work back. That costs money with a paid model
  studio workflow pause <workflow> --studio <root> [--project <id>] [--apply]
      nothing new begins. What runs goes on
  studio workflow cancel <workflow> --studio <root> [--project <id>] [--apply]
      ends it, stops what it has at work, and looks whether that has stopped. Results and tasks stay
  studio workflow keep <task>... --project <id> --studio <root> [--new | --target <library>/<resource>] [--name <text>] [--description <text>] [--version <version>] [--partly] [--digest <digest> --apply]
      shows these tasks and their order as a workflow in your own library, and publishes just that with --apply: what each one says, and nothing of its attempts, results or project
      without --new or --target it is a new version of the workflow that all of them were made from; --partly: also when one waits for a task that is not among them, which is left out
  studio workflow use <library>/<resource>@<version> --project <id> --studio <root> [--apply]
      shows the tasks that a workflow holds, and makes drafts of them in this project with --apply. Nothing is released or begun by that, and later versions do not change them
project bind, select, unbind, recover and export, resolve and apply also take --at <dir>:
      another directory with this project's files, such as a Git worktree, instead of the registered one; nothing remembers it
Every command takes --json.`;

/** Draft paths may hold characters that move the cursor or reorder text; in JSON the same escape means the same character. */
const visible = (text) => text.replace(HIDDEN, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Names a path on one line, whatever it contains. */
const oneLine = (path) => path.replaceAll("\n", "\\n");
function findingLine({ path, rule, pointer, line, column }) {
  const place = [oneLine(path) || "(draft)", ...(line ? [line, column ?? 1] : [])].join(":");
  return `  ${place}${pointer ? ` ${oneLine(pointer)}` : ""}  ${rule}`;
}
const section = (title, findings) => (findings.length > 0 ? [`${title}:`, ...findings.map(findingLine)] : []);

const fileLines = ({ entries }) => [
  `Files (${entries.length}):`,
  ...entries.map((entry) => (entry.type === "directory" ? `  ${oneLine(entry.path)}/` : `  ${oneLine(entry.path)}  ${entry.sizeBytes} bytes${entry.executable ? ", executable" : ""}`)),
];

function reportLines(report) {
  const found = [...section("Problems", report.problems), ...section("Warnings", report.warnings), ...section("Not in the package", report.exclusions)];
  if (!report.ok) return ["The draft is not valid.", ...found];
  const { manifest, revisionDigest, tree } = report.draft;
  const { identity, kind, version, treeDigest } = manifest;
  return [
    "The draft is valid.",
    `  ${kind} ${identity.slug} ${version}`, `  resource ${identity.libraryId}/${identity.resourceId}`, `  revision ${revisionDigest}`, `  tree     ${treeDigest}`,
    ...fileLines(tree),
    ...found,
  ];
}

const stateNote = (lifecycle) => (lifecycle === "published" ? "" : ` It is ${lifecycle}.`);
const OUTCOMES = {
  new: () => "Publishing would add this version.",
  identical: ({ record, lifecycle }) => `This version is already published with the same content (${record.releaseId}). Publishing would change nothing.${stateNote(lifecycle)}`,
  conflict: ({ reason, record }) => (reason === "kind"
    ? `Conflict: this resource is already published as another kind (${record.version}, ${record.releaseId}).`
    : `Conflict: this version is already published with other content (${record.revisionDigest}).`),
};

const errorText = ({ code, message, details }) => `${code}: ${[message, ...(details.issues ?? []).map(({ pointer, rule }) => oneLine(`${pointer} ${rule}`.trim()))].join("\n  ")}`;

const NEEDED = {
  kind: "--kind <kind>  There is no SKILL.md, template.yaml, bundle.yaml or workflow.yaml, or more than one. An asset needs --entry, too, and so does knowledge without an index.md.",
  entry: "--entry <path>  The file it starts from, or the folder of an asset.",
  slug: "--slug <slug>  Neither the name nor the directory's name has letters a to z or digits to make one of.",
  description: "--description <text>  What it is for. Search finds it by this.",
};
async function create(directory, { library, ...given }) {
  const { created, manifest, missing, problems } = await createDraft({ directory, libraryId: library, ...given });
  const notUsed = section("Fields of SKILL.md were not used, because of", problems);
  if (!created) return { code: 1, json: { created, missing, problems }, lines: ["Nothing was written. The directory does not say everything. Add:", ...missing.map((option) => `  ${NEEDED[option]}`), ...notUsed] };
  const made = (code, more, lines) => ({
    code, json: { created, manifest, problems, ...more }, lines: ["Made resource.yaml.", ...notUsed, ...lines, "Look at the version, license, permissions and dependencies in resource.yaml yourself."],
  });
  try {
    const report = await validateDraft(directory);
    return made(report.ok ? 0 : 1, { report }, reportLines(report));
  } catch (error) {
    // The error alone would hide that the file is there now.
    const known = toStudioError(error).toPublic();
    return made(3, { error: known }, [errorText(known)]);
  }
}

const invalidDraft = (report) => ({ code: 1, json: { report }, lines: reportLines(report) });

async function publish(directory, { studio, source }) {
  let result;
  try {
    result = await publishDraft({ draft: directory, studioRoot: studio, sourceId: source, store: openDiskStore(studio) });
  } catch (error) {
    // The error of a draft that is not valid names rules; the report names the files, too.
    const report = ["INVALID_SCHEMA", "UNSUPPORTED_VERSION", "UNSUPPORTED_CAPABILITY"].includes(error?.code) ? await validateDraft(directory) : null;
    if (report && !report.ok) return invalidDraft(report);
    throw error;
  }
  const { status, record, lifecycle, draft, exclusions, warnings } = result;
  const report = { ok: true, draft, exclusions, warnings, problems: [] };
  const line = status === "published" ? `Published as ${record.releaseId}.` : `This version was already published with the same content (${record.releaseId}). Nothing changed.${stateNote(lifecycle)}`;
  return { code: 0, json: { report, status, record, lifecycle }, lines: [...reportLines(report), line] };
}

const KEEP_WORDS = ["kind", "entry", "name", "slug", "description", "license", "version"];
const KEEP_NEEDED = { ...NEEDED, kind: "--kind <kind>  There is no SKILL.md, so say what it is: knowledge, asset or template." };
const AGAINST_LAST = { added: "new", changed: "changed" };
/** Files of a project in the person's own library (M5-ADR-0070): shown first, and then exactly that. */
async function keep(paths, { studio, project: projectId, at, attempt, new: isNew = false, target: [target] = [], also = [], "leave-out": without = [], digest, apply, "keep-folder": keepFolder, "drop-folder": dropFolder, ...given }) {
  const { projectId: found, root } = await placeOf(studio, projectId, at);
  const store = openDiskStore(studio);
  const work = async (place) => {
    const from = { ...place, projectId: found, paths, also };
    const { username: user } = userInfo();
    const look = await lookAtFiles({ studioRoot: studio, store, from, own: { paths: [homedir(), root], user }, ...(isNew ? { resource: null } : target ? { resource: parseKey(target) } : {}) });
    const within = keepFolder ? look.base : dropFolder ? "" : look.within;
    const isTemplate = (given.kind ?? look.words.kind) === "template";
    const isOut = (path) => without.some((one) => path === one || path.startsWith(`${one}/`));
    const [entries, problems, remarks] = [look.entries, look.problems, look.remarks].map((list) => list.filter(({ path }) => !isOut(path)));
    const words = { ...look.words, ...(given.kind === "template" ? { entry: "template.yaml" } : {}), ...given, ...(look.words.licenseFile && isOut(look.words.licenseFile) ? { licenseFile: null } : {}) };
    const missing = ["kind", "entry", "slug", "description"].filter((name) => !words[name]);
    const seen = blobDigest(canonicalBytes({ entries, words, basis: look.basis, ...(isTemplate ? { within } : {}) }));
    const { last } = look;
    const { permissionsRequested, dependencies } = look.carried;
    const json = { base: look.base, ...(isTemplate ? { within } : {}), words, missing, problems, remarks, leftOut: look.leftOut, entries, changes: look.changes, gone: look.gone, last, commit: look.commit, uncommitted: look.uncommitted, carried: look.carried, digest: seen };
    const lines = [
      `${words.kind ?? "(no kind)"} ${words.slug || "(no slug)"} ${words.version}  ${oneLine(words.name)}${last ? `, after ${last.words.version}` : ", a new resource"}`,
      ...(words.description ? [`  ${summary(words.description)}`] : []), licenseLine({ status: words.license || words.licenseFile ? "declared" : "unknown", ...(words.license ? { expression: words.license } : {}), ...(words.licenseFile ? { file: words.licenseFile } : {}) }),
      `From ${look.base || "the project itself"}, ${look.commit === null ? "not in Git" : look.uncommitted.some((path) => !isOut(path)) ? "not all committed" : `commit ${look.commit}`}`,
      ...listed(isTemplate ? `Files, in a project ${within ? `in ${within}` : "at its root"}` : "Files", entries.map(({ type, path, sizeBytes }) => (type === "directory" ? `${path}/` : `${path}  ${sizeBytes} bytes${look.changes[path] ? `, ${AGAINST_LAST[look.changes[path]]}` : ""}`))),
      ...(look.gone.length > 0 ? listed(`Not in it any more, but in ${last.words.version}`, look.gone) : []),
      ...section("Keeps it from being published", problems), ...section("Look at these yourself", remarks), ...section("Not in it", look.leftOut),
      ...(permissionsRequested.length > 0 ? listed("Permissions it asks for", permissionsRequested) : []),
      ...(dependencies.length > 0 ? listed("Dependencies", dependencies.map(({ target: key, range }) => `${formatResourceKey(key)} ${range}`)) : []),
    ];
    if (missing.length > 0) return { code: 1, json, lines: [...lines, "Not everything is said yet. Add:", ...missing.map((name) => `  ${KEEP_NEEDED[name]}`)] };
    const ownFiles = isTemplate && within === "" ? entries.filter(({ path }) => look.projectFiles.includes(path)).map(({ path }) => path) : [];
    if (ownFiles.length > 0) return { code: 1, json, lines: [...lines, "These say how this very project is put together, and no template has them. Add:", ...ownFiles.map((path) => `  --leave-out ${path}`)] };
    if (problems.length > 0) return { code: 1, json, lines: [...lines, "Change these files, or leave them out: --leave-out <path>"] };
    if (!apply) return { code: 0, json, lines: [...lines, "Preview only: nothing was written. A version that is published stays, and cannot be changed. To publish it, add:", `  --digest ${seen} --apply`] };
    if (digest !== seen) throw new StudioError("PLAN_STALE", { changed: ["files"] }, { message: "This is not what the preview with that digest has shown. Look at it again." });
    const { status, record } = await publishFiles({
      studioRoot: studio, store, from, target: { libraryId: look.target.libraryId, resourceId: look.target.resourceId ?? createId("resource") }, isNew: last === null, words, entries, basis: look.basis, within,
    });
    const name = `${formatResourceKey(record)}@${record.version}`;
    return { code: 0, json: { ...json, status, record }, lines: [...lines, status === "published" ? `Published as ${name}.` : `Nothing is new since ${name}, so nothing was published.`] };
  };
  if (attempt) return withResultFiles({ studioRoot: studio, projectId: found, attemptId: attempt, folder: basename(root), paths }, work);
  return work(await projectPlace(root, ""));
}
/** The folder of a project, or another one with the same project in it. */
async function placeOf(studioRoot, projectId, at) {
  const project = (await readProjects(studioRoot)).find((one) => one.projectId === projectId);
  if (!project) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "This project is not registered in this Studio." });
  const root = await realpath(at ?? project.root).catch((cause) => { throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "The project's folder is not there.", cause }); });
  const located = await locateProject({ studioRoot, directory: root });
  if (located.projectId !== projectId || !["ready", "elsewhere"].includes(located.state)) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "This folder does not hold that project." });
  return { projectId, root };
}

const sourceLine = ({ sourceId, libraryId, projectId, status, allow }) => `${sourceId}  ${libraryId}  ${status === "approved" ? allow.join(",") : status}${projectId ? `  private to ${projectId}` : ""}`;
const sourceResult = ({ status, source }) => ({ code: 0, json: { status, source }, lines: [sourceLine(source), ...(status === "unchanged" ? ["Nothing changed."] : [])] });

const count = (number, noun, several = `${noun}s`) => `${number} ${number === 1 ? noun : several}`;
/** What could not be read, by the release it belongs to, as far as that is known. */
function problemLine({ libraryId, resourceId, version, object, error }) {
  const place = libraryId ? `${[libraryId, resourceId].filter(Boolean).join("/")}${version ? `@${version}` : ""}` : "(any library)";
  return `  ${place}  ${object ? `${object.kind} ${object.digest}  ` : ""}${error.code}: ${error.message}`;
}
const problemSection = (title, problems) => (problems.length > 0 ? [title, ...problems.map(problemLine)] : []);
/** The beginning of a longer text, on one line. */
function summary(text, length = 160) {
  const characters = [...text.replace(/\s+/gu, " ").trim()];
  return characters.length > length ? `${characters.slice(0, length).join("")}…` : characters.join("");
}
const foundLines = ({ libraryId, resourceId, slug, name, description, kind, version, lifecycle, otherVersions }) => [
  `${slug} ${version}${lifecycle === "published" ? "" : ` (${lifecycle})`}  ${kind}  ${oneLine(name)}`,
  ...(summary(description) ? [`  ${summary(description)}`] : []),
  `  ${libraryId}/${resourceId}${otherVersions > 0 ? `  and ${count(otherVersions, "other version")}` : ""}`,
];

const projectLine = ({ projectId, root }) => `${projectId}  ${oneLine(root)}`;
const projectResult = ({ status, manifest, project, previousRoot }) => ({
  code: 0, json: { status, manifest, project, previousRoot },
  lines: [projectLine(project), ...(status === "unchanged" ? ["Nothing changed."] : previousRoot === null ? [] : [`It was at ${oneLine(previousRoot)} before.`])],
});
const GRANT_STATES = { inForce: "in force", withdrawn: "withdrawn", lapsed: "no longer in force" };
const grantLine = ({ grantId, readerId, ownerId, expiresAt, status }) => `${grantId}  ${readerId} reads ${ownerId}${expiresAt ? ` until ${expiresAt}` : ""}  ${GRANT_STATES[status]}`;
const grantResult = ({ status, grant }, more = []) => ({ code: 0, json: { status, grant }, lines: [grantLine(grant), ...(status === "unchanged" ? ["Nothing changed."] : []), ...more] });

function licenseLine({ status, expression, file, redistribution }) {
  const terms = [expression, ...(file ? [`see ${file}`] : [])].filter(Boolean).join(", ");
  const about = status === "unknown" ? "unknown, so nobody has said what may be done with it" : terms || "declared, but without its terms";
  return `License: ${oneLine(about)}${redistribution ? ` (redistribution ${redistribution})` : ""}`;
}

/** What becomes of a release in an export. */
function exportLine({ record: { libraryId, resourceId, version }, slug, lifecycle, license, redistribution, includedBy }) {
  const name = `  ${slug} ${version}${lifecycle === "published" ? "" : ` (${lifecycle})`}  ${licenseLine(license)}`;
  if (includedBy) return `${name}${includedBy === "person" ? "; goes in on your word" : ""}`;
  return redistribution === "restricted" ? name : `${name}; nobody has said that it may be passed on. If it may: --include ${libraryId}/${resourceId}`;
}
const LEFT_OUT = { restricted: "its license forbids passing it on", unclear: "nobody has said that it may be passed on" };
const leftOutLines = (leftOut) => leftOut.map(({ libraryId, resourceId, slug, version, reason }) => `  ${slug} ${version}  ${libraryId}/${resourceId}  ${LEFT_OUT[reason]}`);
function exportLines({ content: { releases, leftOut, objects }, decisions }) {
  const group = (title, items) => (items.length > 0 ? [`${title}:`, ...items.map(exportLine).map(oneLine)] : []);
  const strangers = decisions.filter(({ includedBy, namesProject }) => includedBy && namesProject);
  return [
    ...group("Goes in", decisions.filter(({ includedBy }) => includedBy)),
    ...group("Stays out", decisions.filter(({ includedBy }) => !includedBy)),
    ...(strangers.length > 0 ? listed("Name another project as their origin, which cannot be taken out", strangers.map(({ slug, record: { version }, namesProject }) => `${slug} ${version}  ${namesProject}`)) : []),
    leftOut.length > 0 ? `INCOMPLETE: ${count(leftOut.length, "release")} of the lock ${leftOut.length === 1 ? "is" : "are"} missing. The project cannot be restored from this export alone.` : `Complete: ${releases.length === 1 ? "the one release" : `all ${count(releases.length, "release")}`} of the lock.`,
    `${count(objects.length, "object")}, ${objects.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0)} bytes. The project's own files and its lock are not in it: they travel by Git.`,
  ];
}
async function exportTo(projectId, { studio, at, to, include = [], preview }) {
  const options = { studioRoot: studio, store: openDiskStore(studio), projectId, at, include: include.map(parseKey), target: to };
  const { resolution: { result, slugs, problems }, plan } = await (preview ? previewExport : exportProject)(options);
  const last = preview ? ["Preview only: nothing was written."] : [];
  if (!plan) return { code: PROVEN.includes(result.error.code) ? 1 : 3, json: { result, slugs, problems }, lines: ["The lock cannot be used as it stands, so nothing was exported.", ...failedLines(result, problems, slugs)] };
  return { code: 0, json: { isWritten: !preview, ...plan }, lines: [...exportLines(plan), ...last, ...(preview ? [] : ["Exported."])] };
}

function importLine({ record: { version }, slug, lifecycle, license, includedBy, outcome, lifecycleHere, error }) {
  const state = lifecycle === "published" ? "" : ` (${lifecycle})`;
  const here = outcome === "conflict" ? `conflict: ${error.message}` : outcome === "new" ? "new" : `here already${lifecycleHere === lifecycle ? "" : `, and ${lifecycleHere} here, which does not change`}`;
  return `  ${slug} ${version}${state}  ${licenseLine(license)}${includedBy === "person" ? ", passed on by the word of whoever exported it" : ""}  ${here}`;
}
function importLines({ releases, leftOut, isComplete, approvals, alsoPublishedHere }) {
  return [
    ...(releases.length > 0 ? ["In the export:", ...releases.map(importLine).map(oneLine)] : ["There is no release in the export."]),
    ...(approvals.length > 0 ? listed("Sources approved for these releases, without the right to publish here", approvals.map(({ sourceId, libraryId, projectId }) => `${sourceId}  ${libraryId}  ${projectId ? `private to ${projectId}` : "shared by all projects"}`)) : []),
    ...(alsoPublishedHere.length > 0 ? listed("Libraries that this Studio publishes to itself, and that get releases from elsewhere", alsoPublishedHere) : []),
    ...(isComplete ? [] : [`INCOMPLETE: ${count(leftOut.length, "release")} of the lock ${leftOut.length === 1 ? "is" : "are"} not in the export:`, ...leftOutLines(leftOut)]),
  ];
}
async function importFrom(directory, { studio, preview }) {
  const options = { studioRoot: studio, store: openDiskStore(studio), directory };
  const result = await (preview ? previewImport : importProject)(options);
  const { projectId, releases, status } = result;
  const next = ["To open the project here:", "  studio project register --root <dir> --adopt --studio <root>", `  studio resolve ${projectId} --preview --mode frozen --studio <root>`];
  return {
    code: releases.some(({ outcome }) => outcome === "conflict") ? 1 : 0, json: result,
    lines: [...importLines(result), ...(preview ? ["Preview only: nothing was written."] : [status === "imported" ? "Imported." : "Nothing changed.", ...next])],
  };
}

function adoptionResult({ error, ...adoption }) {
  const { status, from, to, projectId, previousRoot, registration } = adoption;
  const line = from === to ? ["project.yaml names this Studio already."] : ["project.yaml:", `  - studioId: ${from}`, `  + studioId: ${to}`];
  const taken = previousRoot !== null && status !== "unchanged" ? [`${projectId} is registered here already, at ${oneLine(previousRoot)}. ${registration ? "Now this directory is that project" : "With --apply this directory becomes that project"}, with all that it may read.`] : [];
  const last = status === "refused" ? [errorText(error), "Change it by hand, and then register the project."] : registration ? [projectLine(registration.project), ...(status === "unchanged" ? ["Nothing changed."] : ["Registered."])] : ["Preview only: nothing was written. Add --apply to do it."];
  return { code: status === "refused" ? 1 : 0, json: { ...adoption, ...(error ? { error } : {}) }, lines: [...line, ...taken, ...last] };
}

const listed = (title, items) => (items.length > 0 ? [`${title}:`, ...items.map((item) => `  ${oneLine(item)}`)] : [`${title}: none`]);
function releaseLines({ record, lifecycle, source, manifest, tree }) {
  const { identity: { libraryId, resourceId, slug }, kind, version, metadata: { name, description }, license, permissionsRequested, dependencies } = manifest;
  return [
    ...foundLines({ libraryId, resourceId, slug, name, description, kind, version, lifecycle, otherVersions: 0 }),
    `  revision ${record.revisionDigest}`,
    `Source: ${source.sourceId}, ${source.projectId ? `private to ${source.projectId}` : "shared"}, ${source.status}`,
    licenseLine(license),
    ...listed("Permissions it asks for", permissionsRequested),
    ...listed("Dependencies", dependencies.map(({ target, range, type, feature }) => `${type} ${target.libraryId}/${target.resourceId} ${range}${feature ? `, only with ${feature}` : ""}`)),
    ...fileLines(tree),
  ];
}

/** Names a resource, given as `library/resource`: by its slug alone, unless the project cannot read it or two have the same slug. */
const namer = (slugs) => (key) => {
  const slug = slugs[key];
  return slug === undefined ? key : Object.values(slugs).filter((other) => other === slug).length > 1 ? `${slug} (${key})` : slug;
};

const mountText = ({ mode, path }) => (path === undefined ? mode : `${mode} at ${path}`);
const BINDING_FIELDS = { range: ({ range }) => range, features: ({ features }) => features.join(", ") || "none", update: ({ updateMode }) => updateMode, mount: ({ mount }) => mountText(mount) };
function bindingLines({ previous, binding }) {
  if (!previous && !binding) return ["The project has no binding for this resource."];
  if (!binding) return [`Takes out ${previous.bindingId}, ${oneLine(previous.range)}.`];
  return Object.entries(BINDING_FIELDS).map(([name, textOf]) => {
    const [before, now] = [previous && textOf(previous), textOf(binding)];
    return `  ${name.padEnd(10)}${oneLine(before === null || before === now ? now : `${before} → ${now}`)}`;
  });
}
function bindingResult(title, change) {
  const { status, isWritten, error, yaml } = change;
  const last = status === "refused" ? [errorText(error), "All bindings, to be put there by hand:", "", yaml.trimEnd()]
    : [status === "unchanged" ? "Nothing changed." : isWritten ? "project.yaml is written." : "Preview only: nothing was written. Add --apply to write project.yaml."];
  return { code: status === "refused" ? 1 : 0, json: change, lines: [title, ...bindingLines(change), ...last] };
}

const changeLine = (nameOf) => ({ resource, change, from, to, direct }) =>
  `  ${change.padEnd(12)}${nameOf(formatResourceKey(resource))} ${[from, to].filter(Boolean).join(" → ")}${change === "removed" ? "" : direct ? "  (direct)" : "  (as a dependency)"}`;
/** Everything about a chosen release that a person should see before it is used. */
function chosenLine(nameOf, { lifecycle, manifest: { identity, version, license, permissionsRequested } }) {
  const points = [...(license.status === "unknown" ? ["unknown license"] : []), ...(permissionsRequested.length > 0 ? [`asks for ${permissionsRequested.join(", ")}`] : [])];
  return `${nameOf(formatResourceKey(identity))} ${version}${lifecycle === "published" ? "" : ` (${lifecycle})`}${points.length > 0 ? `  ${points.join("; ")}` : ""}`;
}
const DIAGNOSTICS = {
  lockedReleaseReplaced: (name, { version, detail }) => `${name} ${version} was locked but cannot be used any more (${detail}), so another release was chosen.`,
  pinReleased: (name, { bindingId, version }) => `${bindingId} was pinned to ${name} ${version}, but asks for something else now, so it was chosen again.`,
  // The list of chosen releases shows it.
  releaseNotCurrent: () => null,
  featureNotProvided: (name, { version, detail }) => `${name} ${version} has no feature ${detail}, which the project switches on.`,
  optionalWithoutFeature: (name, { version }) => `${name} ${version} has an optional dependency that no feature switches on, so it is never installed.`,
  sourceIncomplete: (_, { detail }) => `${detail} could not be read completely. All that is locked is there.`,
};

/** Why a lock cannot be used as it stands, by the verifier's rule; any other is shown as it is. */
const LOCK_PROBLEMS = {
  "release.revoked": () => "was revoked",
  "release.permissionNotAllowed": (detail) => `asks for ${detail}, which the policy does not allow`,
  "release.environment": (detail) => `needs another ${detail} than project.yaml says`,
  "lock.releaseNotInCatalog": () => "is not in the catalog any more",
  "lock.releaseNotRead": () => "could not be read",
  "lock.otherRevision": () => "has other content in the catalog than was locked",
  "lock.manifestChanged": () => "project.yaml asks for something else now than when the lock was made. --mode install brings it up to date.",
};
const lockProblemLine = (nameOf) => ({ rule, resource, version, detail }) =>
  `  ${resource ? `${nameOf(formatResourceKey(resource))} ${version} ` : ""}${LOCK_PROBLEMS[rule]?.(detail) ?? [rule, detail].filter(Boolean).join(" ")}`;

/** Failures of these codes are certain, if it was not the solver that failed. After any other the question is still open. */
const PROVEN = ["UNSATISFIABLE", "PERMISSION_DENIED", "UNSUPPORTED_CAPABILITY", "PLAN_INVALID", "PLAN_STALE", "IDENTITY_CONFLICT"];
const NO_SOLVER = "Build the solver with `cargo build --locked --release` in packages/studio-solver, or name it with STUDIO_SOLVER_PATH. --mode frozen works without it.";

/** Why Studio leaves a file alone. */
const CONFLICTS = {
  "file.exists": "is there already with other content, and Studio did not put it there",
  "file.changed": "was changed since Studio put it there",
  "file.directory": "is a directory",
  "file.notOrdinary": "is a link or no ordinary file, or lies behind one",
  "file.unreadable": "cannot be read",
  "file.changing": "changed while it was read",
  "path.collision": "has the name of another file but for its case or spelling",
  "path.fileDirectoryConflict": "needs a directory where there is a file",
  "path.duplicate": "is the place of another file of the project's resources",
  "path.tooLong": "would be too long a path",
  "file.kept": "was kept as yours",
};
/** Those that a choice settles. */
const CHOOSABLE = ["file.exists", "file.changed"];
const conflictLine = ({ path, rule, choice }) => `  ${oneLine(path)}  ${CONFLICTS[rule] ?? rule}${choice ? `; --${choice} does not help here, so move it away or choose otherwise` : ""}`;
const CHOICES = ["keep", "replace", "beside"];
const HOW_TO_CHOOSE = "For a file you can say --keep <path>, --replace <path> or --beside <path>, or move it away, and preview again.";
/** What a choice leads to. */
const LEADS_TO = {
  keep: ({ isWanted }) => (isWanted ? "it stays, and is yours from now on" : "it stays, and Studio forgets it"),
  beside: ({ beside }) => `it stays, and is yours from now on; the new one is ${beside}`,
  replace: ({ path, isWanted }, { operations, takenOver }) => {
    const isLost = operations.some((operation) => operation.path === path && operation.old);
    const now = takenOver.includes(path) ? "it is as wanted already, and is Studio's from now on" : isWanted ? "Studio's takes its place" : "it goes";
    return `${now}${isLost ? ", and yours is kept in .studio/replaced/" : ""}`;
  },
};
const decisionLine = (plan) => (decision) => `  ${oneLine(decision.path)}  ${CONFLICTS[decision.rule] ?? decision.rule}. --${decision.choice}: ${oneLine(LEADS_TO[decision.choice](decision, plan))}`;
/** Each file by its name, or when there are many each directory with their number. */
function fileGroups(items) {
  const line = (kind, path) => `  ${kind ? kind.padEnd(9) : ""}${oneLine(path)}`;
  if (items.length <= 20) return items.map(({ kind, path }) => line(kind, path));
  const groups = new Map();
  for (const { kind, path } of items) {
    const group = line(kind, path.slice(0, path.lastIndexOf("/") + 1) || "./");
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  return [...groups].map(([group, number]) => `${group}  ${count(number, "file")}`);
}
const PLAN_NOTES = {
  templateNotReapplied: (name, { version }) => `${name} is ${version} now. The files that an earlier release of it gave belong to the project, so none of them changes.`,
  templateFileMissing: (_, { path }) => `${path} came from a template and is not here. It belongs to the project, so it is not made again.`,
  keptFileOutdated: (name, { version, path }) => `${path} is yours since you kept it. In ${name} ${version} it is another one than it was then. To take that one, choose --replace for this path.`,
  keptFileMissing: (_, { path }) => `${path} is not here. It is yours since you kept it, so it is not made again. To have it from Studio, choose --replace for this path.`,
  emptyDirectoryLeftOut: (name, { path }) => `${path} is an empty directory in ${name}. It is not made.`,
  noRecords: () => "Nothing here says which files Studio put into the project, as in a new clone. What the project no longer binds stays. To have it removed, put the binding back and apply with --mode frozen first.",
};
/** Everything that applying would do to the project's files. */
function planLines(plan, nameOf) {
  const { isCurrent, operations, takenOver, conflicts, decisions, directories, notes } = plan;
  const toMake = directories.filter(({ state }) => state !== "sound");
  const words = notes.map((note) => PLAN_NOTES[note.code](note.resource && nameOf(formatResourceKey(note.resource)), note));
  return [
    ...(operations.length > 0 ? ["Changes to files of the project:", ...fileGroups(operations)] : [isCurrent ? "The project is as its lock says." : "No file of the project changes."]),
    ...(takenOver.length > 0 ? ["There already just as wanted, so only recorded:", ...fileGroups(takenOver.map((path) => ({ path })))] : []),
    ...(toMake.length > 0 ? listed("Made for agents to read", toMake.map(({ directory, state }) => `${directory}${state === "damaged" ? "  again, because it was changed" : ""}`)) : []),
    ...(decisions.length > 0 ? ["Conflicts with a choice:", ...decisions.map(decisionLine(plan))] : []),
    ...(conflicts.length > 0 ? ["Conflicts, so nothing can be applied:", ...conflicts.map(conflictLine)] : []),
    ...(conflicts.some(({ rule, choice }) => !choice && CHOOSABLE.includes(rule)) ? [HOW_TO_CHOOSE] : []),
    ...(words.length > 0 ? listed("About these files", words) : []),
  ];
}

function resolvedLines({ changes, lockDigest, inputs, diagnostics }, releases, nameOf) {
  const same = lockDigest === inputs.baseLock ? "The lock stays as it is." : "No release changes. The lock would only be brought up to date with project.yaml.";
  const words = diagnostics.map((diagnostic) => DIAGNOSTICS[diagnostic.code](diagnostic.resource && nameOf(formatResourceKey(diagnostic.resource)), diagnostic)).filter(Boolean);
  return [
    ...(changes.length > 0 ? ["Changes to the lock:", ...changes.map(changeLine(nameOf))] : [same]),
    ...listed("The project uses", releases.map((release) => chosenLine(nameOf, release))),
    ...(words.length > 0 ? listed("Notes", words) : []),
  ];
}
function failedLines({ error, explanation, lockProblems = [], incompleteLibraries = [], solverFailure }, problems, slugs) {
  const nameOf = namer(slugs);
  const named = (text) => Object.keys(slugs).reduce((result, key) => result.replaceAll(key, () => nameOf(key)), text);
  return [
    errorText(error),
    ...(explanation ? describeExplanation(explanation).map((sentence) => `  ${oneLine(named(sentence))}`) : []),
    ...lockProblems.map(lockProblemLine(nameOf)).map(oneLine),
    ...(incompleteLibraries.length > 0 ? listed("Needed, but unknown, closed to this project or not completely readable", incompleteLibraries) : []),
    ...problemSection("What could not be read:", problems.filter(({ libraryId }) => libraryId === undefined || incompleteLibraries.includes(libraryId))),
    ...(solverFailure === "missing" ? [NO_SOLVER] : []),
  ];
}
function resolveOptions(projectId, { studio, at, mode = "install", target = [], keep, replace, beside }) {
  const type = mode === "update-all" ? "updateAll" : mode;
  return { studioRoot: studio, store: openDiskStore(studio), projectId, at, mode: type === "update" ? { type, targets: target.map(parseKey) } : { type }, solver: processSolver({ command: solverPath() }), choices: { keep, replace, beside } };
}
const isResolveCommand = ([project], { mode = "install", target }) => isId("project", project) && MODES.includes(mode) && (mode === "update") === (target !== undefined) && (target ?? []).every(parseKey);

async function preview(projectId, options) {
  const { result, slugs, releases, problems, plan } = await previewApply(resolveOptions(projectId, options));
  const nameOf = namer(slugs);
  const last = "Preview only: nothing was written.";
  if (!plan) return { code: PROVEN.includes(result.error.code) && !result.solverFailure ? 1 : 3, json: { result, slugs, problems }, lines: [...failedLines(result, problems, slugs), last] };
  const { mode, target = [] } = options;
  const hasConflicts = plan.conflicts.length > 0;
  // The paths of the Studio and of --at are the caller's own, and no output holds one.
  const command = ["studio apply", projectId, "--digest", plan.digest, ...(mode ? ["--mode", mode] : []), ...target.flatMap((key) => ["--target", key]),
    // With "=", also a path that begins with "-" is one.
    ...CHOICES.flatMap((choice) => (options[choice] ?? []).map((path) => `--${choice}=${shellWord(path)}`)), ...(options.at === undefined ? [] : ["--at <dir>"]), "--studio <root>"].join(" ");
  return {
    code: hasConflicts ? 1 : 0, json: { result, slugs, problems, plan },
    lines: [...resolvedLines(result, releases, nameOf), ...planLines(plan, nameOf), ...(hasConflicts || plan.isCurrent ? [] : ["To do exactly this:", `  ${command}`]), last],
  };
}

/** Several resources as one (M6-ADR-0078): shown first, and then exactly that. */
async function bundle(resources, { studio, project: projectId, at, target: [target] = [], feature = [], name, description, version, digest, apply }) {
  const features = feature.map(parseAssignment);
  const options = {
    studioRoot: studio, store: openDiskStore(studio), projectId, at, solver: processSolver({ command: solverPath() }), bundle: target ? parseKey(target) : null,
    selected: resources.map((resource) => ({ target: parseKey(resource), features: features.filter(({ key }) => key === resource).map(({ text }) => text) })),
  };
  const trial = await tryBundle(options);
  const { parts, last, next, refused, along, result, problems, slugs, releases } = trial;
  const keyOf = (resource) => formatResourceKey(resource);
  const nameOf = (key) => trial.names[key] ?? key;
  const before = new Set(last?.parts.map(({ resource }) => keyOf(resource)));
  const isOtherShape = parts.length !== before.size || parts.some(({ resource }) => !before.has(keyOf(resource)));
  const words = { name: name ?? last?.words.name, description: description ?? last?.words.description, version: version ?? (next ? isOtherShape ? next.minor : next.patch : "1.0.0") };
  const seen = trial.digest && blobDigest(canonicalBytes({ parts, words: { ...words, name: words.name ?? null, description: words.description ?? null } }));
  const json = { words, parts, last, refused, along, result, problems, slugs, digest: seen };
  const versions = new Map(releases.map(({ manifest }) => [keyOf(manifest.identity), manifest.version]));
  if (!trial.digest) {
    const isProven = refused.length > 0 || (PROVEN.includes(result.error?.code) && !result.solverFailure);
    return { code: isProven ? 1 : 3, json, lines: ["This cannot be a bundle.", ...refused.map((one) => `  ${oneLine(nameOf(keyOf(one.resource)))}  ${errorText(one.error)}`), ...(result.status === "failed" ? failedLines(result, problems, slugs) : [])] };
  }
  const lines = [
    `bundle ${words.version}  ${oneLine(words.name ?? "(no name)")}${last ? `, after ${last.words.version}` : ", a new resource"}`,
    ...listed("Parts", parts.map(({ resource, range }) => `${nameOf(keyOf(resource))}  ${range}, now ${versions.get(keyOf(resource))}`)),
    ...(along.length > 0 ? listed("Comes along by itself", along.filter(({ resource }) => !parts.some((part) => keyOf(part.resource) === keyOf(resource))).map(({ resource, version: found }) => `${nameOf(keyOf(resource))}  ${found}`)) : []),
  ];
  const missing = ["name", "description"].filter((word) => !words[word]);
  if (missing.length > 0) return { code: 1, json, lines: [...lines, "Not everything is said yet. Add:", ...missing.map((word) => `  --${word} <text>`)] };
  if (!apply) return { code: 0, json, lines: [...lines, "Preview only: nothing was written. A version that is published stays, and cannot be changed. To publish it, add:", `  --digest ${seen} --apply`] };
  if (digest !== seen) throw new StudioError("PLAN_STALE", {}, { message: "This is not what the preview with that digest has shown. Look at it again." });
  const { status, record } = await publishBundle({ ...options, resourceId: options.bundle?.resourceId ?? createId("resource"), words, parts });
  const release = `${formatResourceKey(record)}@${record.version}`;
  return { code: 0, json: { ...json, status, record }, lines: [...lines, status === "published" ? `Published as ${release}.` : `Nothing is new since ${release}, so nothing was published.`] };
}

/** `library/resource=text`, or null. */
function parseAssignment(text) {
  const at = text.indexOf("=");
  const key = at < 0 || at === text.length - 1 ? null : parseKey(text.slice(0, at));
  return key && { key: formatResourceKey(key), text: text.slice(at + 1) };
}
async function select([projectId, ...resources], { studio, at, into = [], feature = [], digest, apply }) {
  const [places, features] = [into, feature].map((given) => given.map(parseAssignment));
  const selected = resources.map((resource) => {
    const of = (list) => list.filter(({ key }) => key === resource).map(({ text }) => text);
    return { target: parseKey(resource), features: of(features), mountPath: of(places).at(-1) };
  });
  const options = { studioRoot: studio, store: openDiskStore(studio), projectId, at, selected, solver: processSolver({ command: solverPath() }) };
  const { status, trial, error, yaml } = apply ? await addSelection({ ...options, digest }) : { trial: await trySelection(options) };
  const { result, slugs, problems, present, refused, chosen, along, offered, releases } = trial;
  const nameOf = namer(slugs);
  const keyOf = (resource) => formatResourceKey(resource);
  const shown = new Map(releases.map((release) => [keyOf(release.manifest.identity), chosenLine(nameOf, release)]));
  const by = (needed) => (needed.length > 0 ? `  for ${needed.map(({ resource, feature: name }) => `${nameOf(keyOf(resource))}${name === undefined ? "" : ` (${name})`}`).join(", ")}` : "");
  const command = ["studio project select", projectId, ...resources, ...places.map((one) => `--into=${one.key}=${shellWord(one.text)}`), ...features.map((one) => `--feature=${one.key}=${shellWord(one.text)}`), "--digest", trial.digest, "--apply", ...(at === undefined ? [] : ["--at <dir>"]), "--studio <root>"].join(" ");
  const last = status === "refused" ? [errorText(error), "All bindings, to be put there by hand:", "", yaml.trimEnd()]
    : [status === "changed" ? "project.yaml is written. To see which files change: studio resolve --preview" : status === "unchanged" ? "Nothing changed." : "Preview only: nothing was written."];
  const isProven = result.status === "resolved" || (PROVEN.includes(result.error.code) && !result.solverFailure);
  const isKnown = refused.every((one) => one.error.code !== "SOURCE_INCOMPLETE") && isProven;
  return {
    code: status === "refused" ? 1 : status || trial.digest || present.length === resources.length ? 0 : isKnown ? 1 : 3,
    json: { ...(status ? { status } : {}), ...(error ? { error, yaml } : {}), digest: trial.digest, present, refused, chosen, along, offered, result, slugs, problems },
    lines: [
      ...(present.length > 0 ? listed("In the project already", present.map((resource) => nameOf(keyOf(resource)))) : []),
      ...(refused.length > 0 ? ["Cannot be chosen:", ...refused.map((one) => `  ${nameOf(keyOf(one.resource))}  ${errorText(one.error)}`)] : []),
      ...(result.status === "failed" ? failedLines(result, problems, slugs) : [
        ...(chosen.length > 0 ? listed("Chosen", chosen.map(({ resource, version, newest }) => `${shown.get(keyOf(resource))}${version === newest ? "" : `  (the newest is ${newest})`}`)) : []),
        ...(along.length > 0 ? listed("Comes along", along.map(({ resource, from, by: needed }) => `${shown.get(keyOf(resource))}${from === null ? "" : `  instead of ${from}`}${by(needed)}`)) : []),
        ...(offered.length > 0 ? listed("Could come along", offered.map((one) => `--feature=${keyOf(one.by)}=${one.feature}  ${nameOf(keyOf(one.by))} with ${one.resources.map((resource) => nameOf(keyOf(resource))).join(", ")}`)) : []),
      ]),
      ...(!status && trial.digest ? ["To add exactly this:", `  ${command}`] : []), ...last,
    ],
  };
}

const RECOVERIES = {
  nothing: "No change of this project was interrupted.",
  undone: "An interrupted change was taken back. The project is as it was before that.",
  finished: "An interrupted change was complete already. What it left behind is gone.",
};
async function apply(projectId, { digest, ...options }) {
  const { status, preview: { result, slugs, problems }, plan, recovery, replaced, generationId } = await applyPlan({ ...resolveOptions(projectId, options), planDigest: digest });
  const { changes } = result;
  const nameOf = namer(slugs);
  const isDone = status === "applied";
  return {
    code: 0, json: { status, recovery, replaced, generationId, result, slugs, problems, plan },
    lines: [
      ...(recovery === "nothing" ? [] : [RECOVERIES[recovery]]),
      ...(isDone && changes.length > 0 ? ["Changes to the lock:", ...changes.map(changeLine(nameOf))] : []),
      ...planLines(plan, nameOf), ...(replaced ? [`The files that were replaced or removed by choice are in ${replaced}/.`] : []), isDone ? "Applied." : "Nothing changed.",
    ],
  };
}

const PREVIEWED = "Preview only: nothing was written. Add --apply to do it.";
const ASSIGNED = {
  new: () => "The project gets a new record of this session.",
  resumed: ({ sessionId }) => `The project goes on with the record it had before, ${sessionId}.`,
  moved: ({ sessionId }) => `This is ${sessionId}, which is in the project already. Its file is here from now on.`,
  unchanged: ({ sessionId }) => `It is in the project already, as ${sessionId}. Nothing changed.`,
  conflict: ({ sessionId }) => `Conflict: the file does not begin with what was recorded of this session as ${sessionId}. It was rewritten, or it is another session with the same ID. To begin a new record and close that one, add --restart.`,
};
function assignmentResult(assignment) {
  const { status, isWritten, sessionId, hostSessionId, closes, folder } = assignment;
  return {
    code: status === "conflict" ? 1 : 0, json: { assignment },
    lines: [
      `Pi session ${hostSessionId}${folder === null ? "" : `, which ran in ${oneLine(folder)}`}`, ASSIGNED[status](assignment),
      ...(closes ? [`The record ${closes.sessionId} of ${closes.projectId} is closed. That project reads nothing of it any more.`] : []),
      ...(["unchanged", "conflict"].includes(status) ? [] : isWritten ? [`Assigned as ${sessionId}. Record it with: studio session record ${sessionId} --studio <root> --apply`] : [PREVIEWED]),
    ],
  };
}
const FILE_STAYS = "Pi's session file is not touched: it is still there, and can be assigned again as a new record. Backups you made before still hold the record, but restoring one does not bring it back.";
function deletionResult(deletion) {
  const { status, isWritten, record } = deletion;
  const what = record && `${count(record.events, "event")}${record.notes > 0 ? `, ${count(record.notes, "note")} of yours` : ""} and ${record.branches} ${record.branches === 1 ? "branch" : "branches"} of Pi session ${record.hostSessionId}, recorded for ${record.projectId}${record.isInProject ? ", which reads them now" : ""}`;
  return {
    code: 0, json: { deletion },
    lines: status === "unchanged" ? ["It was deleted before. Nothing changed."] : [`${isWritten ? "Deleted for good" : "This would delete for good"}: ${what}.`, FILE_STAYS, ...(isWritten ? [] : [PREVIEWED])],
  };
}
const REPLACED = {
  backup: "The records that were there are in the file you named, as a backup.", damagedFiles: "The database that was there is damaged. Its files are where you named, as they were.", nothing: "There was no database, so nothing was replaced.",
};
function restoringResult(restoring) {
  const { isWritten, records, deleted, ended, missing, missingNotes, replaced } = restoring;
  const list = (title, ids) => (ids.length > 0 ? [title, ...some(ids, (id) => id)] : []);
  return {
    code: 0, json: { restoring },
    lines: [
      `The backup is sound. There ${isWritten ? "are" : "would be"} ${count(records, "record")}.`,
      ...list("Deleted since the backup, so not restored:", deleted), ...list("Taken out since the backup, so in no project until you assign it again:", ended),
      ...list(`Not in the backup, so ${isWritten ? "no longer here" : "they would go"}:`, missing ?? []), ...(missing === null ? ["What is there now cannot be read, so this cannot say what the backup lacks."] : []),
      ...(missingNotes > 0 ? [`${count(missingNotes, "note")} of yours, or what ${missingNotes === 1 ? "it says" : "they say"} now, ${missingNotes === 1 ? "is" : "are"} not in the backup. Only the file for what is replaced keeps that.`] : []),
      "What was recorded since the backup can be recorded again from the session files.", isWritten ? REPLACED[replaced] : PREVIEWED,
    ],
  };
}
function upgradeResult(upgrade, records = "records") {
  const { status, isWritten, from, to, backup } = upgrade;
  return { code: 0, json: { upgrade }, lines: status === "unchanged" ? [`The ${records} are of this version already, or there are none. Nothing changed.`] : [`Version ${from} to ${to}.`, isWritten ? `Upgraded. The backup is ${oneLine(basename(backup))}.` : PREVIEWED] };
}
const SESSION_STATES = {
  notRecorded: () => "nothing recorded yet", current: () => "recorded", grown: () => "there is more to record", stale: () => "its recorded part changed", removed: () => "taken out",
  unavailable: ({ error }) => `${error.code}: ${error.message}`,
};
const sessionLines = (session) => [
  `${session.sessionId}  ${session.projectId}  ${SESSION_STATES[session.state](session)}`,
  `  ${count(session.events, "event")}, ${session.branches} ${session.branches === 1 ? "branch" : "branches"}${session.path === null ? "" : `  ${oneLine(session.path)}`}`,
];
/** A list that a damaged file can make very long. */
const some = (items, line) => [...items.slice(0, 10).map((item) => `  ${line(item)}`), ...(items.length > 10 ? [`  and ${items.length - 10} more`] : [])];
function recordingResult(recording) {
  const { status, isWritten, added, events, incompleteTail, damage, noLongerReadable } = recording;
  const main = {
    stale: () => [`The recorded part of the file has changed. Nothing was recorded, and the ${count(events, "event")} from before stay as they are.`, "To go on with the file as it is now, assign it again with --restart."],
    unchanged: () => [`Nothing is new. ${count(events, "event")} recorded.`],
    recorded: () => [`${count(added, "new event")}, ${events} in all.`, ...(isWritten ? ["Recorded."] : [PREVIEWED])],
  };
  return {
    code: status === "stale" ? 1 : 0, json: { recording },
    lines: [
      ...(damage.length > 0 ? [`${count(damage.length, "line")} of the file cannot be used, nor what depends on them:`, ...some(damage, ({ line, rule }) => `line ${line}  ${rule}`)] : []),
      ...(noLongerReadable.length > 0 ? ["Recorded before, but not readable any more:", ...some(noLongerReadable, oneLine)] : []),
      ...(incompleteTail ? ["The last line is not complete yet, so it does not count."] : []),
      ...main[status](),
    ],
  };
}
function branchLine({ branchId, firstEntryId, parent, events }) {
  return `  ${branchId}  from ${firstEntryId}, ${count(events, "event")}${parent ? `  left ${parent.branchId} after ${parent.cutoffEventId}` : ""}`;
}
const eventLine = ({ seq, eventId, hostEventId, type, payload }) => `  ${seq}  ${hostEventId}  ${type}${typeof payload.role === "string" ? ` ${oneLine(payload.role)}` : ""}  ${eventId}`;

const nodeLine = (depth, { nodeId, shape, kind, author, title, outcome }) =>
  `${"  ".repeat(depth)}${shape}${kind && kind !== shape ? ` (${kind})` : ""}${depth === 0 && author ? ` by ${author}` : ""}${outcome ? ` ${outcome}` : ""}${title ? `  ${oneLine(title)}` : ""}\n${"  ".repeat(depth + 1)}${nodeId}`;
function graphLines({ nodes, edges }) {
  const depths = new Map();
  for (const { type, from, to } of edges) if (type === "contains") depths.set(to, (depths.get(from) ?? 0) + 1);
  return nodes.map((node) => nodeLine(depths.get(node.nodeId) ?? 0, node));
}

const IN_REASONS = {
  fixed: "instructions and tools", newestMessage: "your newest message", locked: "locked", goesWith: "something else needs it", priority: "your priority", note: "your note", recent: "recent", sharedWords: "it, or what it answers, shares words with your newest message",
};
const OUT_REASONS = {
  excluded: "you excluded it", withExcluded: "made from something you excluded, or inseparable from it", unfinishedCall: "a tool call without its result", noCall: "a result without its call", brokenOff: "the answer broke off", notKnown: "an unknown kind of entry",
  keptBack: "kept from the model", edited: "Pi sends something else instead", outdated: "a note calls it invalid or superseded", newerSummary: "a later summary holds it", repeated: "all it was made from is in", noRoom: "no room",
};
const HOST_NOTES = { sent: "", edited: "; Pi sends it changed", replaced: "; Pi sends only a summary of it", leftOut: "; Pi does not send it" };
const tokensText = ({ estimate, upTo }) => `about ${estimate}, up to ${upTo}`;
const planLine = ({ nodeId, entryId, title, reason, tokens, host, fidelity, outdatedBy, note }, reasons) => [
  `  ${note ? `your note, ${[note.kind, note.state].filter(Boolean).join(", ")}: ` : fidelity === "excerpt" ? "excerpt: " : ""}${title === null ? entryId : oneLine(title)}`,
  `    ${reasons[reason]}; ${tokensText(tokens)}${note ? "" : HOST_NOTES[host]}`, ...(outdatedBy ? [`    HOLDS WHAT A NOTE CALLS INVALID OR SUPERSEDED: ${outdatedBy.join(", ")}`] : []),
  ...(note?.conflictsWith.length ? [`    CONFLICT: contradicts ${note.conflictsWith.join(", ")}, and it is not decided which holds`] : []), `    ${nodeId ?? note.noteId}`,
];
const SHARES = { given: "", session: " by the file", assumed: ", which nobody told: a quarter is kept free" };
function planResult(plan) {
  const { status, budget, included, omitted, conflicts, host } = plan;
  const talk = included.filter(({ reason, note }) => reason !== "fixed" && !note);
  const back = talk.filter((item) => item.host !== "sent");
  const lost = omitted.filter((item) => !item.note && (item.host === "sent" || item.host === "edited"));
  return {
    code: status === "planned" ? 0 : 1, json: { plan },
    lines: [
      "A plan only: nothing is sent or changed. All tokens are estimates, and the plan keeps to the upper end.",
      `Budget ${budget.window}: instructions and tools ${budget.fixed.tokens}${SHARES[budget.fixed.from]}; answer ${budget.reserve.tokens}${SHARES[budget.reserve.from]}; left for the conversation ${budget.available}, of it your newest message ${budget.newestMessage}.`,
      ...(status === "conflict" ? ["No plan. This has to be in, and cannot:", ...conflicts.flatMap(({ id, reason, excluded }) => [`  ${id}`, `    ${OUT_REASONS[reason]}${excluded ? `: ${excluded}` : ""}`])] : [
        status === "tooSmall" ? `No plan. What has to be in needs ${budget.used}, which is ${budget.shortBy} too much:` : `Would go in, ${budget.used} at most:`, ...included.flatMap((item) => planLine(item, IN_REASONS)),
        "Would stay out:", ...omitted.flatMap((item) => planLine(item, OUT_REASONS)),
        `Beside Pi, which would send ${tokensText(host.tokens)} of this conversation: the plan leaves out ${count(lost.length, "piece")} that Pi sends, and brings in ${back.length} that Pi does not send, or not like this.`,
      ]),
      ...(host.counted ? [`Counted by the provider, all included, up to ${host.counted.entryId}: ${host.counted.tokens}.`] : []),
      `Studio cannot make Pi follow this. What you exclude, Pi may still send. ${piHostProfile("").disabled.contextApply} What the provider adds is not known.`,
    ],
  };
}

const LINK_OPTIONS = { supersedes: "supersedes", derivedFrom: "derived-from", contradicts: "contradicts" };
const LINK_TEXT = { supersedes: "Takes the place of", derivedFrom: "Comes from", contradicts: "Contradicts" };
/** What the options say about a note. */
function noteChange({ text, kind, state, "follow-up": later, "no-follow-up": done, ...options }) {
  return {
    text, kind: kind === "none" ? null : kind, state, followUp: later ? true : done ? false : undefined,
    ...Object.fromEntries(NOTE_LINKS.map((type) => [type, options[LINK_OPTIONS[type]]?.filter((id) => id !== "none")])),
  };
}
const contentLines = ({ text, kind, state, followUp, ...links }) => [
  `  ${[kind, state, ...(followUp ? ["follow up"] : [])].filter(Boolean).join(", ")}`, ...(text === "" ? [] : text.split("\n").map((line) => `  ${line}`)),
  ...NOTE_LINKS.flatMap((type) => (links[type].length > 0 ? [`  ${LINK_TEXT[type]} ${links[type].join(", ")}`] : [])),
];
/** Where the quote stands: the only place in the entry. */
async function spanOfQuote({ sessionId, entryId, quote, ...request }) {
  const { blocks } = await readEntryText({ ...request, host: piSessions, sessionId, entryId });
  const places = blocks.flatMap(({ blockIndex, text }) => {
    const [first, last] = [text.indexOf(quote), text.lastIndexOf(quote)];
    return [...new Set([first, last])].filter((start) => start >= 0).map((start) => ({ blockIndex, text, start }));
  });
  if (places.length !== 1) throw new StudioError("INVALID_SCHEMA", { documentType: "Note", issues: [{ pointer: "/quote", rule: places.length === 0 ? "note.quoteNotFound" : "note.quoteNotUnique" }] });
  const [{ blockIndex, text, start }] = places;
  return createSourceSpan(textBlockBytes(text), { target: { kind: "sessionText", sessionId, entryId, blockIndex }, ...utf16RangeToBytes(text, start, start + quote.length) });
}
async function writeNote(id, { studio, project = null, node, entry, quote, apply, ...options }) {
  const request = { studioRoot: studio, projectId: project };
  const writing = { ...request, by: "human", change: noteChange(options), apply };
  const written = isId("note", id) ? await reviseNote({ ...writing, noteId: id })
    : await addNote({ ...writing, host: piSessions, sessionId: id, on: node === undefined ? { span: await spanOfQuote({ ...request, sessionId: id, entryId: entry, quote }) } : { nodeId: node } });
  const { status, isWritten, noteId, content } = written;
  return { code: 0, json: { written }, lines: [noteId ?? "A new note:", ...contentLines(content), status === "unchanged" ? "Nothing changed." : isWritten ? "Written." : PREVIEWED] };
}
const SOURCES = { changed: "The session file has changed, so nothing proves any more what this stands on.", unavailable: "The session file is not there, so what this stands on cannot be shown." };
const noteLines = ({ noteId, entryId, now, revisions, state, supersededBy, conflictsWith, source, quote }) => [
  `${noteId}  on ${entryId}${revisions.length > 1 ? `, changed ${count(revisions.length - 1, "time")}` : ""}`, `  > ${source === "current" ? summary(quote) : SOURCES[source]}`, ...contentLines({ ...now, state }),
  ...(supersededBy.length > 0 ? [`  Its place was taken by ${supersededBy.join(", ")}`] : []), ...(conflictsWith.length > 0 ? [`  CONFLICT: also confirmed, and contradicts it: ${conflictsWith.join(", ")}`] : []),
];
const UNSEARCHED = {
  removed: "was taken out, so its file is not known any more", unavailable: "its file cannot be read", changed: "the recorded part of its file has changed", damaged: "some entries cannot be read any more", unquotable: "a text holds characters that cannot be quoted",
  notRecorded: "its file has more than was recorded",
};
const hitLines = ({ sessionId, branchId, entryId, nodeId, excerpt, note }) => [
  `${note ? `${note.noteId} (${note.state})  ` : ""}${excerpt}`, `  ${sessionId}  ${branchId}  ${entryId}`, ...(nodeId ? [`  ${nodeId}`] : []),
];

const taskName = ({ taskId, title }) => `${taskId}${title === null ? "" : `  ${oneLine(title)}`}`;
const LACKS = { room: "limits: its attempts have used them up, so raise them", scope: "allowedChanges: which files it may change", criterion: "criteria: at least one way to tell that it is done", limits: "limits: how many attempts, minutes and tokens it may take" };
const WAITS = {
  notAccepted: () => "is not accepted yet", noArtifact: ({ artifactKind }) => `is accepted, but there is no ${artifactKind} of it`, failed: () => "has failed",
  cancelled: () => "was cancelled, so this never comes: revise what depends on it", deleted: () => "was deleted, so this never comes: revise what depends on it",
};
const waitLine = (wait) => `${wait.type} ${taskName(wait)}, which ${WAITS[wait.reason](wait)}`;
/** Free text, marked on every line, so that none of it passes for a line of Studio's own. */
const quotedLines = (text) => text.replace(/\n$/, "").split("\n").map((line) => `  | ${line}`);
const CRITERIA = {
  // As a list, because that is what the program gets: no shell reads it.
  command: ({ run, directory, timeoutSeconds }) => [`    runs ${JSON.stringify(run)}`, `    in ${directory ? `${directory}/` : "the project's root"}, for at most ${count(timeoutSeconds, "second")}`],
  file: ({ path }) => [`    there is a file ${path}`], manual: () => ["    you say so"],
};
/** Text that is not Studio's, of files or programs, in which nothing that is there goes unseen. */
const seen = (text) => text.replaceAll("\t", "⇥   ").replace(/[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, (character) => (character === "\n" ? character : `⟦U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`));
/** The name of a file, on one line: with a line break in it, it could look like words of Studio. */
const seenName = (name) => seen(name).replaceAll("\n", "⟦U+000A⟧");
const seenLines = (text) => (text === "" ? [] : quotedLines(seen(text)));
/** All that a task says, and nothing shortened: a person agrees to it. */
function taskLines({ title, priority, objective, inputs, allowedChanges, criteria, dependencies, limits }) {
  return [
    `${oneLine(title)}${priority === "normal" ? "" : `  (${priority} priority)`}`, ...quotedLines(objective),
    ...(inputs.length > 0 ? listed("Needs these files", inputs) : []),
    ...listed("May change", allowedChanges.map((path) => (path === "./" ? "./  the whole project, but not .git, .studio or files that usually hold secrets" : path))),
    ...(criteria.length > 0 ? ["Done when:", ...criteria.flatMap((criterion) => [`  ${criterion.criterionId}: ${oneLine(criterion.description)}`, ...CRITERIA[criterion.kind](criterion)])] : ["Done when: none"]),
    ...(dependencies.length > 0 ? listed("Depends on", dependencies.map(({ taskId, type, artifactKind }) => `${type} ${artifactKind ? `the ${artifactKind} of ` : ""}${taskId}`)) : []),
    limits ? `Limits: ${count(limits.attempts, "attempt")}, ${count(limits.minutes, "minute")} and ${count(limits.tokens, "token")} for all of them together` : "Limits: none",
  ];
}
const openLines = ({ lacks, waitsFor, state }) => [
  ...(lacks.length > 0 && ["draft", "ready", "failed"].includes(state) ? listed(state === "ready" ? "Before another attempt, it needs" : "Before it can be released, it needs", lacks.map((name) => LACKS[name])) : []),
  ...(waitsFor.length > 0 ? listed(["draft", "blocked", "cancelled"].includes(state) ? "Waits for" : "Stands on what is not there any more", waitsFor.map(waitLine)) : []),
];
/** Said before anything changes, because nobody else says it to those tasks. */
const dependentLines = (dependents) => (dependents.length > 0
  ? listed("Tasks that depend on this one", dependents.map((task) => `${taskName(task)}  ${task.before === task.after ? `stays ${task.after}` : `${task.before} → ${task.after}`}`)) : []);
/** Said wherever a person lets the checks of a task run: the agent writes what they start. */
const CHECKS = "An Agent can change what they start, such as a test, a script or package.json, as far as the task lets it change files. So through them it can run anything, with all your rights and without a question.";
const AGREED = "Its commands run later without another question, by Studio and by the Agent, just as they are shown, but for those that you are asked about each time.";
/** Each command of a task that is asked about all the same, and why. */
const askedLines = ({ criteria }) => {
  const asked = criteria.flatMap((criterion) => (criterion.kind === "command" ? [[criterion.criterionId, marksOf(wordsOf(criterion.run))]] : [])).filter(([, marks]) => marks.length > 0);
  return asked.length > 0 ? listed("When the Agent wants to run these, you are asked each time", asked.map(([id, marks]) => `${id}: ${marks.map((mark) => MARKED[mark]).join("; ")}`)) : [];
};
const hasCommand = ({ criteria }) => criteria.some(({ kind }) => kind === "command");
function taskChangeResult(change, done) {
  const { status, isWritten, taskId, state, previous, revision, content, lacks, cycle, isNewContract, dependents } = change;
  const refusal = cycle ? listed("Refused, because these tasks would wait for each other in a circle", cycle.map(taskName)) : listed("Refused. It needs", lacks.map((name) => LACKS[name]));
  const isRelease = ["draft", "failed"].includes(previous) && !["draft", "failed", "cancelled"].includes(state);
  const lines = status === "refused" ? [...refusal, "Nothing changed."] : [
    `${taskId ?? "A new task"}  revision ${revision}, ${previous === null || previous === state ? state : `${previous} → ${state}`}`, ...taskLines(content), ...(state === "cancelled" ? [] : openLines(change)),
    ...(status === "unchanged" ? ["Nothing changed."] : [
      ...(isNewContract && previous !== "draft" ? ["What you agreed to and what was proved for the revision before does not count for this one. The old revision stays readable."] : []),
      ...(isRelease && hasCommand(content) ? [AGREED, CHECKS, ...askedLines(content)] : []), ...dependentLines(dependents), isWritten ? done : PREVIEWED,
    ]),
  ];
  return { code: status === "refused" ? 1 : 0, json: { change }, lines };
}
const listedTaskLines = (task) => [`${taskName(task)}  ${task.state}`, ...openLines(task).map((line) => `  ${line}`)];
const changeOptions = (taskId, { studio, project = null, revision, apply }) => ({ studioRoot: studio, projectId: project, taskId, revision: Number(revision), by: "human", apply });
const isAttempt = ([attempt]) => isId("attempt", attempt);
const isOperation = ([operation]) => isId("operation", operation);
const ANSWER_OPTIONS = { yes: "once", "yes-for-run": "run", no: "no" };
const isTaskChange = ([task], { revision }) => isId("task", task) && /^[1-9]\d{0,8}$/.test(revision);
function taskDeletionResult(deletion) {
  const { status, isWritten, task } = deletion;
  const lines = status === "unchanged" ? ["It was deleted before. Nothing changed."] : [
    `${isWritten ? "Deleted for good" : "This would delete for good"}: ${oneLine(task.title)}, with ${count(task.revisions, "revision")}, of ${task.projectId}.`, ...dependentLines(task.dependents),
    ...(task.trees > 0 ? [`${count(task.trees, "work tree")} of its attempts ${task.trees === 1 ? "stays" : "stay"}, with ${task.trees === 1 ? "its branch" : "their branches"}. To remove one: studio task remove-tree <attempt>. See: studio task attempts`] : []),
    ...(task.commits.length > 0 ? [`Studio ${isWritten ? "keeps" : "would keep"} these commits no longer. Those that are on no branch or tag of yours are lost when Git next cleans up; until then \`git branch <name> <commit>\` saves one:`, ...task.commits.map(({ commit, attemptId, isElsewhere }) => `  ${commit}  of ${attemptId}${isElsewhere ? ", also on a branch or tag" : ", NOWHERE ELSE"}`)] : []),
    ...(task.unseen.length > 0 ? listed("The repository of these attempts is not there, so nobody knows which commits it keeps for them", task.unseen) : []), ...(isWritten && !deletion.isLetGo ? ["The repository still has names for its results. To take them away: studio task reconcile --studio <root> --apply"] : []),
    ...(task.sessions > 0 ? [`${count(task.sessions, "Pi session")} of its runs ${task.sessions === 1 ? "stays" : "stay"}. What Pi was told is in there, and so are the task's words. Delete ${task.sessions === 1 ? "it" : "them"} in Pi. Where: studio task show-run <attempt>`] : []),
    "Backups you made before still hold it, but restoring one does not bring it back. A file that you wrote it from is not touched.", ...(isWritten ? [] : [PREVIEWED]),
  ];
  return { code: 0, json: { deletion }, lines };
}
function taskRestoringResult(restoring) {
  const { isWritten, tasks, deleted, missing, older, atWorkThen, atWorkNow, replaced } = restoring;
  const list = (title, ids) => (ids.length > 0 ? [title, ...some(ids, (id) => id)] : []);
  return {
    code: 0, json: { restoring },
    lines: [
      `The backup is sound. There ${isWritten ? "are" : "would be"} ${count(tasks, "task")}.`, ...list("Deleted since the backup, so not restored:", deleted),
      ...list(`Not in the backup, so ${isWritten ? "no longer here" : "they would go"}:`, missing ?? []),
      ...list(`Changed since the backup, so ${isWritten ? "as they were then" : "they would be as they were then"}, also what was cancelled since:`, older ?? []),
      ...list("At work when the backup was made. What became of these attempts since is not in it:", atWorkThen), ...list("At work now, and not in the backup. Their work trees stay:", atWorkNow ?? []),
      ...(missing === null ? ["What is there now cannot be read, so this cannot say what the backup lacks."] : []), isWritten ? REPLACED[replaced] : PREVIEWED, ...(isWritten ? ["What was allowed then does not count any more, and a workflow that was not done has ended; its tasks can be started again.", "Before anything is claimed again: studio task reconcile --studio <root>"] : []),
    ],
  };
}

const STANDINGS = {
  preparing: () => "its work tree is not complete; reconcile goes on with it", waiting: () => "its work tree is ready, and nobody has begun. To let Pi work in it: studio task run <attempt> --model <provider>/<model>",
  running: ({ isOverdue, renewedAt, fate, isChecking }) => `${isChecking ? "it has ended, and Studio runs the checks of its task there" : "at work"}${isOverdue ? `, but silent since ${renewedAt}` : ""}${fate === "cannotLook" ? ", as far as it said itself" : ""}`,
  quarantined: () => "QUARANTINED: nobody can say whether something still writes there", over: () => "over; reconcile writes that down", closed: () => "nothing writes there any more",
};
const FATES = {
  unseen: "Its process is not seen, nor another one of it. That proves nothing: one that it started may have left its group and hide.",
  traces: "Its own process is not seen, but others have to do with it: they were started for it, name it, or work in its folder. One of them may be your own terminal or editor.",
  cannotLook: "This system does not say which processes there are.",
};
const WHAT_TO_DO = "Look for them and stop them, or restart the computer, after which reconcile knows. If you are sure that none is left: studio task give-up <attempt> --processes-gone";
const TREES = { making: "not complete", ready: "there", removing: "being removed", removed: "removed", gone: "its folder is gone" };
const USED = { reserved: ({ reserved }) => `up to ${reserved} set aside`, settled: ({ used }) => `${used} used`, unknown: ({ reserved }) => `use not known, so all ${reserved} count` };
const limitLines = ({ status, limits }) => (status === null || limits.length === 0 ? [] : [`  ${limits.filter(({ dimension }) => dimension !== "attempts").map((one) => `${one.dimension}: ${USED[one.state](one)}`).join("; ")}`]);
const processLines = (processes) => (processes.length > 0 ? [`  Processes: ${processes.slice(0, 20).map(({ pid, isCertain }) => `${pid}${isCertain ? " (its own)" : ""}`).join(", ")}${processes.length > 20 ? ` and ${processes.length - 20} more` : ""}`] : []);
const attemptLines = (attempt) => [
  ...(attempt.isAsking ? ["WAITS FOR YOU: it wants to run a command. See: studio task approvals"] : []),
  `${attempt.attemptId}  ${attempt.status ?? "not known to the database"}${attempt.number === null ? "" : `, attempt ${attempt.number} at ${attempt.taskId}, revision ${attempt.taskRevision}`}`, `  ${STANDINGS[attempt.standing](attempt)}`,
  ...(attempt.standing === "quarantined" ? [`  ${FATES[attempt.fate]}`] : []), ...processLines(attempt.processes), ...(attempt.standing === "quarantined" ? [`  ${WHAT_TO_DO}`] : []),
  ...limitLines(attempt), `  Work tree: ${TREES[attempt.tree]}${attempt.tree === "removed" ? "" : `, ${oneLine(attempt.path)}`}`, ...(attempt.tree === "removed" ? [] : [`  Branch: ${attempt.branch}`]),
];
/** Every file by its name, because a person decides by it. */
const missingLines = ({ changed, untracked, ignored, submodules, isSparse, lfsPointers, hooks }) => [
  ...(changed.length + untracked.length > 0 ? listed("NOT in it, because it is not committed", [...changed.map((path) => `changed  ${path}`), ...untracked.map((path) => `new      ${path}`)]) : []),
  ...(ignored.length > 0 ? listed("Not in it, because Git ignores it", ignored) : []), ...(submodules.length > 0 ? listed("Empty in it, because these are repositories of their own (submodules)", submodules) : []),
  ...(isSparse ? ["Only the part of the files that your sparse checkout names is in it."] : []),
  ...(lfsPointers.length > 0 ? listed("Only pointers in it, because their content is in Git LFS", lfsPointers) : []), ...(hooks.length > 0 ? listed("Hooks of the repository that Studio does not run", hooks) : []),
];
const NO_CLAIMS = {
  nothingReady: () => ["No task can be started now. See: studio task order"], notReady: ({ task }) => [`${taskName(task)} cannot be started yet.`, ...openLines(task)], room: ({ task }) => [`${taskName(task)}: its attempts have used up its limits. Raise them with: studio task revise`],
  writer: ({ others }) => [...listed("One attempt at a time may write for a project, and there is", others), "See: studio task attempts"],
  unmerged: ({ task, basis }) => [
    `${taskName(task)} depends on accepted work that is not in commit ${basis.commit}${basis.goesOn ? `, with which you wanted to go on from attempt ${basis.goesOn.attemptNumber}` : ""}:`, ...basis.standsOn.filter(({ isIn }) => !isIn).map(({ taskId, commit }) => `  ${taskId}, accepted as ${commit}`),
    "Accepted is not merged. Merge it first, or name a commit that has it with --commit. See: studio task merge-preview <attempt>", "To begin without it all the same: --unmerged",
  ],
  unknownTree: ({ others }) => [...listed("There are work trees of attempts that the database does not know, as after an older backup. Something may be running there", others), "First: studio task reconcile --apply"],
};
function claimResult(claim) {
  const { status, why, task, share, basis, place, attempt, isWritten, error } = claim;
  if (why) return { code: 1, json: { claim }, lines: [...NO_CLAIMS[why](claim), "Nothing changed."] };
  const { commit, branch } = basis;
  const lines = [
    `${taskName(task)}  revision ${task.revision}`, basis.goesOn ? `Goes on from the result of attempt ${basis.goesOn.attemptNumber}, commit ${commit}` : `Starts from commit ${commit}${branch === null ? "" : `, with you on ${oneLine(branch)}`}`,
    ...(basis.standsOn?.some(({ isIn }) => !isIn) ? listed("WITHOUT this accepted work, on which the task depends", basis.standsOn.filter(({ isIn }) => !isIn).map(({ taskId, commit: missing }) => `${taskId}, ${missing}`)) : []), ...missingLines(basis),
    `Set aside for this attempt: ${count(share.minutes, "minute")} and ${count(share.tokens, "token")}`,
    ...(isWritten ? [] : [`Its work tree would be a new folder in ${oneLine(place)}, on a new branch below studio/. Your own folder, branch, index and stash stay as they are.`, `To do exactly this:`, `  studio task claim ${task.taskId} --revision ${task.revision}${basis.goesOn ? "" : ` --commit ${commit}`}${basis.standsOn?.some(({ isIn }) => !isIn) ? " --unmerged" : ""} --studio <root> --apply`, "Preview only: nothing was written."]),
  ];
  if (status === "claimed") return { code: 0, json: { claim }, lines: [...lines, ...(attempt ? attemptLines(attempt) : [])] };
  const known = error?.toPublic();
  return {
    code: status === "failed" ? 1 : 3, json: { claim: { ...claim, ...(known ? { error: known } : {}) } },
    lines: [...lines, ...(known ? [errorText(known)] : []), ...(status === "failed" ? ["The work tree could not be made, so the attempt has not begun. The task is ready again, and nothing was used of its limits."] : ["Claimed, but its work tree is not complete. To go on: studio task reconcile --studio <root> --apply"])],
  };
}
function snapshotLines(snapshot) {
  if (!snapshot) return ["There is no snapshot: its work tree was never complete, or it was found without a record."];
  const { snapshotId, commit, tree, lockDigest, generationId, beyondCommit, createdAt, notRecorded, rules } = snapshot;
  return [
    `Started from ${snapshotId}, ${createdAt}`, `  commit ${commit}`, `  files  ${tree}`, `  lock   ${lockDigest ?? "none"}`, `  applied ${generationId ?? "nothing"}`, `  git ${rules.git}, node ${rules.node}, rules ${rules.attempt}`,
    ...(beyondCommit.length > 0 ? listed("In it, but not as in the commit: resources of the project, or what Git writes differently here", beyondCommit) : []), ...missingLines(notRecorded),
    ...(Object.values(notRecorded).some((names) => names === true || names.length > 0) ? ["These are only named here. Nothing in Studio can bring them back."] : []),
  ];
}
function givingUpResult(givingUp) {
  const { status, isWritten, attempt, taskState } = givingUp;
  const { fate, standing } = attempt;
  const last = {
    unchanged: () => ["It has ended already. Nothing changed."],
    refused: () => [fate === "running" ? "Refused: its own process is running. Stop that first." : "Refused, because nobody knows whether something still writes there.", "Nothing changed."],
    changed: () => [
      ...(standing === "quarantined" ? ["On your word that nothing of it is running."] : []), ...(taskState ? [`Its task ${isWritten ? "is" : "would be"} ${taskState}${taskState === "failed" ? ", because its limits leave no room for another attempt" : " again"}.`] : []),
      ...(attempt.tree === "ready" ? ["Its work tree stays. To remove it: studio task remove-tree <attempt>"] : []), isWritten ? "Given up." : PREVIEWED,
    ],
  };
  return { code: status === "refused" ? 1 : 0, json: { givingUp }, lines: [...attemptLines(attempt), ...last[status]()] };
}
const RUNNER = fileURLToPath(new URL("./studio-run.mjs", import.meta.url));
const DRIVER = fileURLToPath(new URL("./studio-workflow.mjs", import.meta.url));
/** Loads all of Pi, which takes a second, so only where it is needed. */
const piHost = async () => (await import("../../studio-adapter-pi/src/runs.ts")).piRuns;
const NO_RUNS = {
  attempt: () => ["It cannot be run: only an attempt whose work tree is ready and that nobody has begun can. An attempt is run once; for another try, claim the task again."],
  model: () => ["Pi knows no model with this name. It is <provider>/<model>, as Pi's own list of models has it."],
  credentials: ({ model }) => [`Pi has no credentials for ${oneLine(model.provider)}. Log in with Pi first; Studio neither asks for them nor keeps them.`],
};
const handoffLines = ({ version, digest, instructions, text }) => [`Pi is told exactly this (version ${version}, ${digest}). First, as the instructions of the session:`, ...quotedLines(instructions), "and then, as its first message:", ...quotedLines(text)];
function runRefusal({ attempt, model }, why) {
  return [...attemptLines(attempt), ...NO_RUNS[why]({ model }), "Nothing changed."];
}
const plainPreview = ({ prepared, ...rest }) => ({ ...rest, prepared: prepared && { ...prepared, task: undefined } });
function runPreviewResult(preview, name) {
  const { why, attempt, model, host, prepared } = preview;
  if (why) return { code: 1, json: { preview: plainPreview(preview) }, lines: runRefusal(preview, why) };
  const { limits, handoff, skills, task } = prepared;
  return {
    code: 0, json: { preview: plainPreview(preview) },
    lines: [
      ...attemptLines(attempt), `Model: ${oneLine(model.name)}, ${oneLine(model.provider)}/${oneLine(model.id)}, with ${host.name} ${host.version}`,
      model.isPriced ? "This costs money: Pi has a price for this model." : "Pi has no price for this model. If its provider charges for it, this costs money all the same.",
      `Credentials: Pi's own for ${oneLine(model.provider)}, from ${oneLine(model.credentials)}. Studio neither reads nor stores them.`,
      `Limits: ${count(limits.minutes, "minute")} and ${count(limits.tokens, "token")}, with repeated requests and summaries counted. A request that by Studio's estimate does not fit is not sent. One that was sent is not cut off for its tokens, so its answer can go over by up to ${count(model.maxOutput, "token")}, and its question by as much as the estimate is wrong.`,
      "It may read and search the project's files, and change files here:", ...listed("  Changes", task.allowedChanges).slice(1),
      ...(hasCommand(task) ? ["It runs the commands of the task's criteria without asking.", CHECKS, ...askedLines(task)] : []),
      `Before any other command it asks you, and waits up to ${COMMAND_POLICY.waitHours} hours for each answer. Meanwhile its minutes do not count, no model is asked, and no other task of the project can begin. See: studio task approvals`,
      "A command runs with all your rights. This is no sandbox: it can read and change whatever you can, also your own repository, and it can use the network. It does not get your environment, so no keys from there.",
      "Its other tools do not reach files outside of the project, those of Git and Studio, and those that usually hold secrets.",
      "It loads no extension, no MCP server, no hook, and no settings, neither yours nor the project's.",
      ...listed("Skills", skills.directories.map((path) => basename(path))), ...(skills.leftOut.length > 0 ? listed("Skills that are not given, because they are not as locked", skills.leftOut.map(({ name: skill, reason }) => `${skill}: ${reason}`)) : []),
      ...handoffLines(handoff), "To do exactly this:", `  studio task run ${attempt.attemptId} --model=${shellWord(name)} --studio <root> --apply`, "Preview only: no model was asked, and nothing was written.",
    ],
  };
}
function runStartResult(start) {
  const { status, why, attempt, runId, error } = start;
  if (why) return { code: 1, json: { start: plainPreview(start) }, lines: runRefusal(start, why) };
  const last = {
    started: () => [`${runId} has begun. It goes on when you close this window.`, `To see it: studio task show-run ${attempt.attemptId}`, `To stop it: studio task stop ${attempt.attemptId} --studio <root> --apply`],
    failed: () => [...(error ? [errorText(error)] : []), attempt.standing === "running" ? "Another command has begun it just now." : "It has not begun."],
    unknown: () => ["The runner was started, but has not said that it has begun. See: studio task show-run <attempt>"],
  };
  return { code: status === "started" ? 0 : 3, json: { start: plainPreview(start) }, lines: [...attemptLines(attempt), ...last[status]()] };
}
const RUN_ENDS = {
  finished: "It ended by itself. That proves nothing about its work. To look at it: studio task collect <attempt>", failed: "It failed", cancelled: "It was cancelled.", limit: "It was stopped at a limit", interrupted: "It was interrupted, and may have left something half done",
};
const RUN_REASONS = {
  noAnswer: "nobody answered a question in time", processes: "a command left something running that could not be ended", minutes: "its minutes were over", tokens: "the next request would have gone over its tokens", signal: "the system or somebody ended its process", crashed: "there was a fault in the runner", ledger: "Studio could not write down what happened", start: "the session could not be opened",
  model: "the model or its server gave an error; the session says which", answerCutOff: "the model's answer was cut off at its greatest length", host: "Pi could not go on", givenUp: "a person gave it up",
};
const requestLine = ({ sent, tokens, unknown }) => `Requests: ${sent}, ${count(tokens, "token")} counted by the provider${unknown > 0 ? `, and an unknown number for ${count(unknown, "request")}` : ""}`;
function runResult({ attempt, run, stopRequestedAt }) {
  if (!run) return { code: 0, json: { attempt, run, stopRequestedAt }, lines: [...attemptLines(attempt), ...(stopRequestedAt ? [`Asked to stop: ${stopRequestedAt}`] : []), "There is no run of this attempt."] };
  const { runId, startedAt, endedAt, profile, handoff, session, outcome, reason, events, commands, requests } = run;
  const end = outcome === null ? "It has not ended, as far as was written down." : `${RUN_ENDS[outcome]}${reason && !RUN_ENDS[outcome].endsWith(".") ? `: ${RUN_REASONS[reason] ?? reason}` : ""}`;
  return {
    code: 0, json: { attempt, run, stopRequestedAt }, lines: [
      ...attemptLines(attempt), `${runId}  ${startedAt} to ${endedAt ?? "now"}`, ...(stopRequestedAt ? [`Asked to stop: ${stopRequestedAt}`] : []), end, `Model: ${oneLine(profile.model)}, with ${profile.host} ${profile.hostVersion}, gate ${profile.gate}, rules for commands ${profile.policyVersion ?? "none"}, node ${profile.node}`, requestLine(requests),
      session === null ? "It has no session yet." : `Session: ${session.id}, ${oneLine(session.path)}${session.isThere ? "" : "  (no such file: it is written with the first message, or was deleted)"}`,
      ...listed("What happened", events.map(({ seq, occurredAt, type, payload }) => `${seq}  ${occurredAt}  ${type}${Object.keys(payload).length > 0 ? `  ${Object.entries(payload).filter(([, value]) => value !== null).map(([key, value]) => `${key}=${value}`).join(" ")}` : ""}`)),
      ...(commands.length > 0 ? ["Commands:", ...commands.flatMap((command) => briefLines(command).map((line) => `  ${line}`))] : []), ...handoffLines(handoff),
    ],
  };
}
const MARKED = {
  network: "it uses the network, or may", publish: "it publishes or uploads something, or may", privilege: "it asks for more rights, or sets up what runs later", outside: "it changes something outside of the project, or goes there",
  repository: "it reaches for the files of Git or Studio, or for what your repository shares with this work tree",
};
const COMMAND_RULES = { check: "It is a check of the task, so nobody was asked.", allowedForRun: "You have allowed exactly this for the rest of the run.", notACheck: "It is not written like a check of the task.", marked: "You are asked about such a command each time." };
const ENDED_BY = { itself: "", time: ", ended because its time was over", stopped: ", ended because the run was stopped", notStarted: ", could not be started" };
const COMMAND_STATES = {
  waiting: () => "WAITS FOR YOUR ANSWER", approved: () => "allowed, and not begun yet", denied: () => "you said no", dropped: ({ answer }) => (answer ? "allowed, but not run, and it will not be" : "nobody answered in time, or the run ended before; it was not run"), running: () => "running, as far as was written down",
  unknown: () => "UNKNOWN: it was let begin, and nobody knows whether and how far it ran. It is not run again by itself. Look at what it would have changed",
  ended: ({ result: { exitCode, signal, endedBy, milliseconds } }) => `ended${exitCode === null ? "" : ` with ${exitCode}`}${signal ? ` by ${signal}` : ""}${ENDED_BY[endedBy]}, after ${(milliseconds / 1000).toFixed(1)} seconds`,
};
/** What a person has to know about what it left, and only then. */
const resultLines = ({ result }) => (!result ? [] : [
  ...(result.left > 0 ? [`It left ${count(result.left, "process", "processes")} running${result.remaining === 0 ? ", which Studio ended." : "."}`] : []), ...(result.remaining === null ? ["Whether it left something running could not be seen."] : result.remaining > 0 ? [`${count(result.remaining, "process", "processes")} of it could NOT be ended.`] : []),
  ...(result.others > 0 ? [`${count(result.others, "other process", "other processes")} worked in its folder afterwards, perhaps your own terminal or editor.`] : []),
  ...(result.repository.length > 0 ? listed("While it ran, this changed in YOUR OWN repository. If it was not you, look at it before you use Git there, because hooks and settings can run programs", result.repository) : []),
]);
/** The beginning of a command on one line. All of it is only shown by commandLines. */
function briefLines(command) {
  const { lines } = shownText(textOf(command.operation));
  const all = lines.join(" ");
  return [`${command.operationId}  ${command.askedAt}  ${COMMAND_STATES[command.state](command)}`, `  | ${all.slice(0, 100)}`, ...(all.length > 100 ? [`  (the first 100 of ${all.length} characters)`] : []), ...command.marks.map((mark) => `  ${MARKED[mark]}`), ...resultLines(command).map((line) => `  ${line}`)];
}
function commandLines(command) {
  const { operation, operationId, attemptId, taskId, digest, marks, rule, askedAt, answer, note, answeredAt, takenBackAt, isOverdue, heardAt, state } = command;
  const { lines, unusual } = shownText(textOf(operation));
  return [
    `${operationId}  ${COMMAND_STATES[state](command)}`, `Asked for by ${attemptId}, at ${taskId}, ${askedAt}`,
    ...(isOverdue && ["waiting", "approved", "running"].includes(state) ? [`Its runner was last heard ${heardAt}. If it is gone, nothing is run whatever you answer. See: studio task reconcile`] : []),
    `The command, all of it, ${count(lines.length, "line")}, as the model wrote it:`, ...lines.map((line) => `  | ${line}`),
    ...(unusual > 0 ? [`${count(unusual, "character")} in it cannot be seen, or may look like another one. ${unusual === 1 ? "It stands" : "They stand"} there by number, as ⟦U+…⟧.`] : []),
    "run" in operation.command ? "No shell reads it: the program gets exactly these words." : `Read by ${operation.command.shell.join(" ")}`,
    `Runs in ${operation.directory === "" ? "the project's folder" : JSON.stringify(operation.directory)}, ${oneLine(operation.folder)}`, `For at most ${count(operation.timeoutSeconds, "second")}, with these variables only: ${oneLine(Object.entries(operation.environment).sort().map(([name, value]) => `${name}=${value}`).join("  "))}`,
    COMMAND_RULES[rule], ...(marks.length > 0 ? listed("What can be seen in it", marks.map((mark) => MARKED[mark])) : state === "waiting" ? ["Nothing special was recognised in it. That says little: a script that it starts can do anything."] : []),
    ...(answer ? [`Answered ${answeredAt}: ${{ once: "yes, once", run: "yes, for the rest of the run", no: "no" }[answer]}${takenBackAt ? `, taken back ${takenBackAt}` : ""}`, ...(note ? quotedLines(note) : [])] : []), ...resultLines(command), `Digest: ${digest}`,
  ];
}
function answeringResult({ status, isWritten, command }, answer) {
  const last = {
    changed: () => (isWritten ? [answer === "no" ? "Answered: no. It is not run." : "Answered: yes. It begins within a second or so, if the run is still there then."] : ["A yes lets it run with all your rights. This is no sandbox.", PREVIEWED]),
    unchanged: () => ["That was your answer before. Nothing changed."], late: () => ["Nobody waits for this answer any more, or there was another one first. Nothing changed."],
    refused: () => ["Refused: such a command can only be allowed once, with --yes. Nothing changed."],
  };
  return { code: ["changed", "unchanged"].includes(status) ? 0 : 1, json: { answering: { status, isWritten, command } }, lines: [...commandLines(command), ...last[status]()] };
}
function stoppingResult({ status, isWritten, attempt, outcome }) {
  const last = {
    unchanged: () => ["Nothing of it is running. Nothing changed."],
    stopped: () => (isWritten ? [outcome === "finished" ? "It had ended by itself before." : "It has stopped, and nothing of it is seen any more.", ...(attempt.tree === "ready" ? ["Its work tree stays."] : [])] : ["It would be asked to stop, and ended if it does not.", PREVIEWED]),
    unconfirmed: () => ["It was asked to stop, but nobody can say that nothing of it is running."],
  };
  return { code: status === "unconfirmed" ? 3 : 0, json: { stopping: { status, isWritten, attempt, outcome } }, lines: [...attemptLines(attempt), ...last[status]()] };
}
const ACTIONS_TAKEN = {
  repeated: () => "What was left undone outside of the database:", closed: (isWritten) => (isWritten ? "Now closed." : "Would be closed: it is known that nothing of it is running."), none: () => "Nothing to do.", person: () => "Only you can decide this.",
};
const TOPICS = { "tree.make": "make the work tree", "tree.remove": "remove the work tree", "tree.discard": "remove the work tree with all in it", "refs.drop": "let go of the results of a deleted task" };
const OUTCOMES_OF_STEPS = { done: "done", waiting: "not done, still to do", refused: "not possible" };
const withPublic = ({ error, ...rest }) => ({ ...rest, ...(error ? { error: error.toPublic() } : {}) });
const stepLines = ({ attemptId, topic, status, error, work }) => [`  ${attemptId}  ${TOPICS[topic]}: ${OUTCOMES_OF_STEPS[status]}`, ...(error ? [`    ${errorText(error.toPublic())}`] : []), ...(work ? ["    There is work in it that is nowhere else, so it stays."] : [])];
function reconcileResult({ isWritten, attempts, steps, unread }) {
  const isOpen = attempts.some(({ action }) => action === "person") || steps.some(({ status }) => status === "waiting") || unread.length > 0;
  return {
    code: isOpen ? 3 : 0, json: { reconciliation: { isWritten, attempts, steps: steps.map(withPublic), unread: unread.map(withPublic) } },
    lines: [
      ...attempts.flatMap(({ attempt, action, wasUnknown }) => [...attemptLines(attempt), ...(wasUnknown ? [isWritten ? "  Its work tree was found, and is written down now." : "  Its work tree was found. The database does not know it."] : []), `  ${ACTIONS_TAKEN[action](isWritten)}`]),
      ...(steps.length > 0 ? ["Done outside of the database:", ...steps.flatMap(stepLines)] : []),
      ...(unread.length > 0 ? ["Not looked at, so there may be work trees that nobody knows:", ...unread.map(({ projectId, error }) => `  ${projectId}  ${errorText(error.toPublic())}`)] : []),
      ...(attempts.length + steps.length === 0 ? ["No attempt is at work, and nothing was left undone."] : isWritten ? [] : [PREVIEWED]),
    ],
  };
}
const workLines = ({ changed, untracked, ignored, commits, repositories }) => [
  ...(changed.length + untracked.length + ignored.length > 0 ? listed("Files in it that are nowhere else", [...changed.map((path) => `changed  ${path}`), ...untracked.map((path) => `new      ${path}`), ...ignored.map((path) => `ignored  ${path}`)]) : []),
  ...(commits > 0 ? [`${count(commits, "commit")} that no branch or tag holds`] : []), ...(repositories.length > 0 ? listed("Repositories inside, at which Studio does not look", repositories) : []),
];
function treeRemovalResult({ status, isWritten, attempt, work, error }) {
  const known = error?.toPublic();
  const last = {
    unchanged: () => ["It was removed before. Nothing changed."],
    refused: () => [...(work ? ["Refused, because there is work in it. To give that up, add --discard."] : ["Refused, because the attempt has not ended for certain. First: studio task give-up <attempt>"]), "Nothing changed."],
    unfinished: () => [...(known ? [errorText(known)] : []), "It is not removed yet. To go on: studio task reconcile --studio <root> --apply"],
    changed: () => [work === null && !isWritten ? "Nobody can say what is in it." : "Its branch stays if it has commits that are nowhere else.", isWritten ? "Removed." : PREVIEWED],
  };
  return { code: status === "refused" ? 1 : status === "unfinished" ? 3 : 0, json: { removal: { status, isWritten, attempt, work, ...(known ? { error: known } : {}) } }, lines: [...attemptLines(attempt), ...(work ? workLines(work) : []), ...last[status]()] };
}

const PROBLEMS = {
  repository: "a repository of its own is in there. Its files or commits would be missing", privateKey: "it holds a private key", tooLarge: "it is larger than 100 MB", linkOutside: "it is a link that leads out of the work tree, or may",
  unreadable: "it, or its name, cannot be read", notReversible: "Git would change its bytes, as with line ends of two kinds, and not give the same back",
};
const NO_RESULTS = {
  notOver: () => ["Not yet: it is not known that nothing writes there any more. See above, and: studio task reconcile"], neverBegan: () => ["Nobody has worked in it, so there is nothing to look at."],
  noTree: () => ["Its work tree is not there, or its repository does not know it. If the project was moved: studio project register --root <dir>"], noTask: () => ["Its task was deleted."],
  problems: ({ content }) => ["Refused, because the result would lack these without anybody seeing it:", ...content.problems.map(({ path, rule }) => `  ${seenName(path)}  ${PROBLEMS[rule]}`), "Remove them from the work tree, let Git ignore them, or send the attempt back."],
  tooMany: () => ["Refused: more than 20000 files are different. Most likely Git should ignore a folder that a tool has made."],
};
const boundedNames = (title, names, most = 20) => (names.length > 0 ? [`${title}:`, ...names.slice(0, most).map((name) => `  ${seenName(name)}`), ...(names.length > most ? [`  and ${names.length - most} more; --json has all`] : [])] : []);
const leftOutNow = ({ ignored, studio, studioGone, system, submodules, notHere }) => [
  ...boundedNames("NOT in the result, because Git ignores it", ignored), ...boundedNames("Not in it, because it is a file of the system", system), ...boundedNames("Not in it, because Studio put it there for the project's resources", studio),
  ...boundedNames("Studio put these there, and they were REMOVED", studioGone), ...boundedNames("Submodules with something in them. What was changed inside is NOT in the result", submodules), ...boundedNames("Left as in the commit, because your sparse checkout does not have them", notHere),
];
const resultHead = (result) => [
  `Result ${result.resultId}, ${result.recordedAt}`, `  commit ${result.commit}, made by Studio on top of ${result.base}`, `  files  ${result.tree}`, `  digest ${result.digest}`,
  ...(result.changes.length === 0 ? ["  It changes NOTHING"] : []),
  ...(result.ownCommits > 0 ? [`  The agent made ${count(result.ownCommits, "commit")} itself. Studio keeps ${result.ownCommits === 1 ? "it" : "them"} under refs/studio/${result.attemptId}/, but the result has only the files as they are now.`] : []),
];
const KINDS_OF_CHANGE = { added: "new", deleted: "deleted", changed: "changed", type: "another kind" };
const CHANGE_WORDS = {
  outside: "NOT ALLOWED by the task", check: "a check of the task names it", link: "a link", module: "another repository", program: "can be run", settings: "tools read it by themselves", instructions: "tells Agents what to do", testGone: "a test that is gone", testLess: "a test from which lines were taken",
};
const fileChangeLine = ({ path, kind, added, removed, before, after, marks }) => `  ${KINDS_OF_CHANGE[kind].padEnd(8)}${seenName(path)}${added === null ? "" : `  +${added} -${removed}`}${before && after && before.mode !== after.mode ? `  ${before.mode} → ${after.mode}` : ""}${marks.length > 0 ? `  (${marks.map((mark) => CHANGE_WORDS[mark]).join("; ")})` : ""}`;
function collectingResult(collecting) {
  const { status, why, isWritten, attempt, result, content } = collecting;
  const last = why ? [...NO_RESULTS[why](collecting), "Nothing changed."]
    : status === "unchanged" ? [...resultHead(result), "It is what stands in the work tree now. Nothing changed."]
      : [...(result ? resultHead(result) : boundedNames("Would be different from where the attempt began", content.different)), ...leftOutNow(content), ...(content.different.length === 0 ? ["Nothing is different from where the attempt began."] : []), ...(isWritten ? [`Next: studio task changes ${attempt.attemptId}, and studio task check ${attempt.attemptId} --digest ${result.digest}`] : [PREVIEWED])];
  return { code: why ? 1 : 0, json: { collecting }, lines: [...attemptLines(attempt), ...last] };
}
const NOT_SHOWN = { binary: "Not shown: it is no text in UTF-8.", tooLarge: "Not shown: it is larger than a megabyte.", cut: "Only its beginning is shown. All of it: --file", notShown: "Not shown: this is too much at once. Look at it with --file" };
function changesResult({ result, changes }) {
  const isMarked = changes.some(({ marks }) => marks.length > 0);
  return {
    code: 0, json: { result, changes },
    lines: [
      ...resultHead(result), ...(changes.length === 0 ? [] : [`${count(changes.length, "file")} changed. ${isMarked ? "First what is not allowed, or what runs or decides later without anybody looking. This goes by names and kinds only: a file without a remark can do harm as well." : "None stands out by its name or kind, which says little."}`, ...changes.map(fileChangeLine)]),
      ...leftOutNow(result.leftOut), ...changes.flatMap((change) => ["", `${fileChangeLine(change).trim()}`, ...seenLines((change.patch ?? "").replace(/\n$/, "")), ...(change.missing ? [`  ${NOT_SHOWN[change.missing]}`] : [])]),
    ],
  };
}
const STANDINGS_OF_CRITERIA = { passed: "passed", failed: "FAILED", couldNotRun: "COULD NOT BE RUN, so nothing is known", running: "being checked now", open: "not looked at yet" };
const ENDS_OF_CHECKS = { itself: "", time: "its time was over", stopped: "it was stopped", notStarted: "there is no such program, or it cannot be run", noFolder: "its folder is not there", crash: "Studio itself was ended in between, so nobody saw what became of it" };
const NO_NUMBERS = "An exit code of 0 says nothing about tests that were skipped or taken out. Look at what was printed: studio task review <attempt> --criterion <name>";
function outcomeText({ state, outcome }) {
  if (!outcome || state === "running") return "";
  if ("isThere" in outcome) return outcome.isThere ? ", the file is in the result" : ", there is no such file in the result";
  if ("note" in outcome) return ", as you said";
  const { exitCode, signal, endedBy, milliseconds } = outcome;
  return `${endedBy === "itself" ? signal ? `, ended by ${signal}` : `, ended with ${exitCode}` : `, ${ENDS_OF_CHECKS[endedBy]}`}${milliseconds === undefined ? "" : ` after ${(milliseconds / 1000).toFixed(1)} seconds`}`;
}
const criterionStandingLines = ({ criterion, state, receipt, failedBefore, outdated }) => [
  `  ${criterion.criterionId}: ${STANDINGS_OF_CRITERIA[state]}${receipt ? outcomeText(receipt) : ""}${receipt?.endedAt ? `, ${receipt.endedAt}` : ""}`,
  ...(receipt?.outcome?.changed?.count > 0 ? [`    While it ran, ${count(receipt.outcome.changed.count, "file")} changed. ${receipt.outcome.isAltered ? "Some of them are the result's, so it may have looked at something else, and ending with 0 is no pass" : "They are new ones, so it counts for the result"}`] : []), ...(receipt?.outcome && "changed" in receipt.outcome && receipt.outcome.changed === null ? ["    Whether it changed the files could not be seen"] : []),
  ...(failedBefore > 0 ? [`    For the very same files it FAILED ${failedBefore === 1 ? "once" : `${failedBefore} times`} before`] : []), ...(state === "open" && outdated.length > 0 ? ["    What was seen before does not count any more, because the task says something else now"] : []),
  ...(state === "open" && criterion.kind === "manual" ? ["    Only you can say"] : []),
];
const OBSTACLES = { criteria: "Not every criterion has passed.", outside: "It changes what the task does not allow." };
const obstacleLines = ({ obstacles, outside }) => [...obstacles.map((name) => OBSTACLES[name]), ...boundedNames("Not allowed", outside.map(({ path }) => path)), ...(obstacles.length > 0 ? ["There is no way round this. Send it back, or let the task say something else with: studio task revise"] : [])];
const hasRunCheck = (standings) => standings.some(({ criterion, state }) => criterion.kind === "command" && state === "passed");
function receiptLines({ receiptId, state, beganAt, subject, outcome }) {
  const { command, system } = subject;
  return [
    `${receiptId}  ${STANDINGS_OF_CRITERIA[state]}${outcomeText({ state, outcome })}, ${beganAt}, revision ${subject.taskRevision}`, `  For commit ${subject.commit}, files ${subject.tree}, lock ${subject.lockDigest ?? "none"}`,
    `  ${system.platform} ${system.release} ${system.arch}, ${system.git === null ? "" : `git ${system.git}, `}node ${system.node}, rules ${subject.rules.receipt} and ${subject.rules.policy}`,
    ...(command ? [
      `  In ${oneLine(command.folder)}, with ${command.program ? `${oneLine(command.program.path)}, ${command.program.sizeBytes} bytes of ${command.program.modifiedAt}` : "a program that was not found"}`,
      ...besideLines(command.beside).map((line) => `  ${line}`), ...(outcome && "output" in outcome ? [...resultLines({ result: outcome }).map((line) => `  ${line}`), ...boundedNames("  Changed while it ran", outcome.changed?.names ?? []), `  It printed ${count(outcome.outputBytes, "byte")}, kept as ${outcome.outputDigest}:`, ...seenLines(outcome.output)] : []),
    ] : outcome && "note" in outcome && outcome.note ? quotedLines(outcome.note) : []),
  ];
}
/** What the place of the checks leaves open. Said before and after. */
const besideLines = (beside) => (beside && beside.ignored.count + beside.submodules.count + beside.studioGone.count > 0 ? [
  "It runs in the attempt's own work tree. This is there, too, and not in the result, so the attempt may have changed it, and it can decide how a check ends:", ...[...beside.ignored.names, ...beside.submodules.names].slice(0, 20).map((name) => `  ${seenName(name)}`), ...(beside.ignored.count + beside.submodules.count > 20 ? [`  and ${beside.ignored.count + beside.submodules.count - 20} more`] : []),
  ...(beside.studioGone.count > 0 ? [`  MISSING are ${count(beside.studioGone.count, "file")} that Studio had put there`] : []),
] : []);
const NO_CHECKS = {
  ...NO_RESULTS, otherTree: ({ different }) => [`Refused: ${count(different.count, "file")} in the work tree ${different.count === 1 ? "is" : "are"} not as in the result any more:`, ...different.names.slice(0, 20).map((name) => `  ${seenName(name)}`), "To make a new result of what is there now: studio task collect <attempt> --apply"],
  lock: () => ["Refused: the result has another project.lock.yaml than the one whose resources stand in the work tree, so a check would prove nothing about it."],
};
function checkingResult(checking) {
  const { status, why, attempt, result, chosen, standings, different, beside } = checking;
  const commands = standings.filter(({ criterion }) => chosen.includes(criterion.criterionId) && criterion.kind === "command").map(({ criterion }) => criterion);
  const last = {
    planned: () => [...(commands.length > 0 ? ["Would run, one after the other:", ...commands.flatMap((criterion) => [`  ${criterion.criterionId}`, ...CRITERIA.command(criterion), ...marksOf(wordsOf(criterion.run)).map((mark) => `    ${MARKED[mark]}`)]), CHECKS, "These run with all your rights. This is no sandbox."] : []), ...besideLines(beside), PREVIEWED],
    done: () => [...besideLines(beside), ...(hasRunCheck(standings) ? [NO_NUMBERS] : [])], nothing: () => ["There is nothing left that Studio can check."], refused: () => [...NO_CHECKS[why](checking), "Nothing was run."],
    stopped: () => ["Not all of them were run.", ...(different.count > 0 ? ["Files changed while the last one ran, so the next one would check something else:", ...different.names.slice(0, 20).map((name) => `  ${seenName(name)}`), `To have the result there again, for tracked files: git -C ${shellWord(attempt.path)} restore --source=${result.commit} --worktree -- .`] : [])],
  };
  const hasFailed = standings.some(({ criterion, state }) => chosen.includes(criterion.criterionId) && state !== "passed");
  return { code: status === "refused" ? 1 : status === "stopped" ? 3 : status === "done" && hasFailed ? 1 : 0, json: { checking }, lines: [`Of the result ${result.resultId}, commit ${result.commit}:`, ...standings.flatMap(criterionStandingLines), ...last[status]()] };
}
function reviewResult(review, attemptId, name) {
  const { task, result, standings, obstacles, decisions, hasRoom } = review;
  const one = standings.find(({ criterion }) => criterion.criterionId === name);
  if (name !== undefined && result && !one) return { code: 1, json: { review }, lines: [`The task has no criterion ${name}.`] };
  return {
    code: 0, json: { review }, lines: [
      `${taskName(task)}  revision ${task.revision}, ${task.state}`,
      ...(!result ? ["There is no result of this attempt yet. First: studio task collect"] : one ? [...resultHead(result), ...criterionStandingLines(one), ...[...one.outdated, ...(one.receipt ? [one.receipt] : [])].flatMap(receiptLines)] : [
        ...resultHead(result), "Criteria:", ...standings.flatMap(criterionStandingLines), ...(hasRunCheck(standings) ? [NO_NUMBERS] : []), ...obstacleLines(review),
        ...(obstacles.length === 0 && task.state === "review" ? ["To accept exactly this:", `  studio task accept ${attemptId} --revision ${task.revision} --digest ${result.digest} --studio <root> --apply`] : []),
      ]),
      ...(task.state === "review" && !hasRoom ? ["Its limits leave no room for another attempt, so sent back it has failed until you raise them."] : []),
      ...(decisions.length > 0 ? ["Decided:", ...decisions.flatMap((decision) => [`  ${decision.decidedAt}  ${decision.decision === "accepted" ? "accepted" : `sent back${decision.goesOn ? ", to go on from there" : ""}`}, ${decision.attemptId}, revision ${decision.taskRevision}`, ...(decision.note ? quotedLines(decision.note).map((line) => `  ${line}`) : [])])] : []),
    ],
  };
}
function decidingResult(deciding, done) {
  const { status, isWritten, task, previous, result, standings } = deciding;
  return {
    code: status === "refused" ? 1 : 0, json: { deciding },
    lines: [
      `${taskName(task)}  revision ${task.revision}, ${status === "refused" ? task.state : `${previous} → ${task.state}`}`, ...(result ? [...resultHead(result), ...standings.flatMap(criterionStandingLines)] : ["There is no result of this attempt."]),
      ...(status === "refused" ? ["Refused.", ...obstacleLines(deciding), "Nothing changed."] : [...dependentLines(deciding.dependents), ...done(deciding), ...(isWritten ? [] : [PREVIEWED])]),
    ],
  };
}
const sentBackLines = (goesOn) => ({ task, outside, result }) => [
  goesOn ? `The next attempt begins from this result, ${result.commit}.` : "The next attempt begins from your own commit, without any of this work. The result stays.",
  ...(task.state === "failed" ? ["Its limits leave no room for another attempt, so it has failed. Raise them with: studio task revise, and then: studio task ready"] : []), ...(goesOn && outside.length > 0 ? boundedNames("It would begin with changes that the task does not allow, and only a command can take them back", outside.map(({ path }) => path)) : []),
];
function mergeResult(merge) {
  const { status, result, isAccepted, into, conflicts, isResultTree, inTheWay, hasDrivers, command } = merge;
  return {
    code: status === "conflicts" ? 1 : 0, json: { merge }, lines: [
      ...resultHead(result), ...(isAccepted ? [] : ["You have not accepted it."]), `Into ${into.branch === null ? "no branch" : oneLine(into.branch)}, at ${into.commit}:`,
      ...(status === "merged" ? ["All of it is there already. There is nothing to merge."] : [
        ...(status === "conflicts" ? [...boundedNames("CONFLICTS. Both changed these", conflicts, 200), "Git would ask you about them. Or send it back, and let the next attempt begin from your commit."] : [isResultTree ? "It fits, and gives exactly the files of the result." : "It fits. But together with your own changes since these are OTHER files than those of the result, so no check of Studio has seen them. Run the checks yourself after merging."]),
        ...(hasDrivers ? ["Your settings name a program that merges some files. Studio does not run it, so Git may do better than this."] : []), ...boundedNames("Not committed in your folder and touched by this, so Git refuses until you commit or stash them", inTheWay, 200),
        "To merge it yourself:", `  ${command.map(shellWord).join(" ")}`, "Studio changed nothing.",
      ]),
    ],
  };
}
const NO_WORKFLOWS = {
  nothing: () => ["No task of this project is released. First: studio task ready <task>"], model: () => NO_RUNS.model(), credentials: ({ model }) => NO_RUNS.credentials({ model }),
  notReleased: ({ others }) => listed("These tasks are neither released nor in review", others.map(({ taskId }) => taskId)), room: ({ others }) => listed("The attempts at these tasks have used up their limits. Raise them with: studio task revise", others.map(({ taskId }) => taskId)),
  elsewhere: ({ others }) => listed("These tasks are in a workflow that is not over. To go on with it: studio workflow continue. To end it: studio workflow cancel", others.map(({ taskId, workflowId }) => `${taskId}  in ${workflowId}`)),
};
const mostText = ({ attempts, minutes, tokens }) => (attempts === 0 ? "no attempt by itself: its work waits for its checks and for you" : `at most ${count(attempts, "attempt")}, ${count(minutes, "minute")} and ${count(tokens, "token")}`);
const DRIVING = {
  driving: () => ["It goes on when you close this window."], unknown: () => ["The process that drives it was started, but has not said that it does. See: studio workflow show"],
  failed: ({ error }) => [...(error ? [errorText(error)] : []), "The workflow is written down, but nothing drives it. To try that again: studio workflow continue"],
};
const drivingCode = (driving) => (driving && driving.status !== "driving" ? 3 : 0);
function workflowStartResult(start, name) {
  const { why, digest, content, tasks, model, first, workflow, driving, isWritten } = start;
  if (why) return { code: 1, json: { start }, lines: [...NO_WORKFLOWS[why](start), "Nothing changed."] };
  const nameOf = new Map(tasks.map(({ name: own, task }) => [own, task]));
  const all = tasks.reduce((sum, { most }) => ({ attempts: sum.attempts + most.attempts, minutes: sum.minutes + most.minutes, tokens: sum.tokens + most.tokens }), { attempts: 0, minutes: 0, tokens: 0 });
  const marked = tasks.flatMap(({ content: task }) => askedLines(task).slice(1));
  return {
    code: drivingCode(driving), json: { start: { ...start, first: first && { ...first, ...(first.error ? { error: first.error.toPublic() } : {}) } } }, lines: [
      ...listed("Steps", content.definition.steps.map(({ stepId, kind, task, dependsOn = [] }) => `${stepId}: ${STEP_WORDS[kind]} ${taskName(nameOf.get(task))}${dependsOn.length > 0 ? `, after ${dependsOn.join(" and ")}` : ""}`)),
      ...tasks.flatMap(({ task, content: said, most }) => [`${taskName(task)}  revision ${task.revision}, ${task.state}`, `  May change: ${said.allowedChanges.map(oneLine).join("  ")}`, ...said.criteria.flatMap((criterion) => [`  ${criterion.criterionId}: ${oneLine(criterion.description)}`, ...CRITERIA[criterion.kind](criterion).map((line) => `  ${line}`)]), `  ${mostText(most)}`]),
      `Model: ${oneLine(model.name)}, ${oneLine(model.provider)}/${oneLine(model.id)}. ${model.isPriced ? "This costs money: Pi has a price for this model." : "Pi has no price for this model. If its provider charges for it, this costs money all the same."}`,
      `All together ${mostText(all)}. Each attempt can go over its tokens by its last answer, up to ${count(model.maxOutput, "token")}.`,
      content.retries === 0 ? "By itself there is one attempt at each task, and no other." : `After a fault of the model or its server it tries again by itself, up to ${count(content.retries, "time")} at each task, with longer and longer pauses. After any other end it waits for you.`,
      `While Pi works, it asks you before any command that is not a check of the task, and waits up to ${COMMAND_POLICY.waitHours} hours for each answer. See: studio task approvals`,
      ...(tasks.some(({ content: said }) => hasCommand(said)) ? ["The commands above are run by Studio without another question, and by Pi as well.", CHECKS, ...(marked.length > 0 ? ["Pi asks you each time for these, but Studio runs them once for the result:", ...marked] : [])] : []),
      "It stops where only you can decide: it accepts nothing, merges nothing and publishes nothing. A task that depends on another one begins only after you have accepted and merged that. A task that you revise is not worked on any further here.",
      ...(first ? first.why ? ["The first task could not begin now:", ...NO_CLAIMS[first.why](first).map((line) => `  ${line}`)] : [`The first one, ${first.task.taskId}, would begin from commit ${first.basis.commit}, and each later one from what you have checked out then.`, ...missingLines(first.basis)] : []),
      ...(isWritten ? [`${workflow.workflowId} has begun.`, ...DRIVING[driving.status](driving), `To see it: studio workflow show ${workflow.workflowId}`]
        : ["To do exactly this, the same command with:", `  --digest ${digest} --apply`, `Preview only: ${name} was not asked, and nothing was written.`]),
    ],
  };
}
const STEP_WORDS = { agentTask: "Pi works on", verification: "Studio runs the checks of", humanReview: "you look at" };
const STEP_STATES = { pending: "comes later", eligible: "can go on by itself", running: "at work", waiting: "WAITS FOR YOU", needsLook: "NEEDS A LOOK: nobody knows what became of something", failed: "NOT PASSED", stopped: "does not go on here", done: "done" };
/** Why a step does not go on, and what lets it: a command of the person, after which `continue`, unless something else is said. */
const STEP_WHYS = {
  unmerged: ({ halt }) => ["It depends on accepted work that is not in what you have checked out. Merge that first, in the project's folder:", ...halt.about.flatMap(({ attemptId, commit }) => [`  git merge --no-ff ${commit}`, `  To see what that gives: studio task merge-preview ${attemptId}`])],
  place: ({ halt }) => [`Another attempt has the project: ${halt.about.map(({ attemptId }) => attemptId).join(", ")}. See: studio task attempts`], unknownTree: () => ["There are work trees of attempts that the database does not know. First: studio task reconcile --apply"],
  model: () => NO_RUNS.model(), credentials: () => ["Pi has no credentials for this model. Log in with Pi first."],
  unseen: ({ attemptId }) => ["Its process is not seen, and nobody can say that nothing of it is running.", `See: studio task attempt ${attemptId}`, WHAT_TO_DO], noProgress: () => ["It was tried several times, and nothing came of it."], error: () => ["It could not go on."],
  problems: ({ attemptId }) => [`Something it left cannot go into a result. See: studio task collect ${attemptId}`], tooMany: ({ attemptId }) => [`It changed too many files for a result. See: studio task collect ${attemptId}`],
  noTree: ({ attemptId }) => [`Its work tree is gone. See: studio task attempt ${attemptId}`], noTask: () => ["Its task was deleted."], neverBegan: () => ["Nobody has worked there."],
  otherTree: ({ attemptId }) => [`Somebody has changed its work tree since the result was made. To make a new one of it: studio task collect ${attemptId} --apply`], lock: ({ attemptId }) => [`The result has another project.lock.yaml, so Studio cannot check it. See: studio task review ${attemptId}`],
  revised: () => ["The task was revised, so it is another one than you agreed to. Start another workflow for it."], deleted: () => ["The task was deleted."], cancelled: () => ["The task was cancelled."], before: () => ["A step before it does not go on."],
  notReleased: () => ["The task is not released any more, as after an older backup. See: studio task show"], noRoom: () => ["The limits of the task leave no room for another attempt. Raise them with studio task revise, and start another workflow for it."],
  dependency: ({ waitsFor }) => [...waitsFor.map((wait) => `It ${waitLine(wait)}`)], sentBack: ({ taskId }) => ["You sent the work back. To have Pi try again with your note:", `  studio workflow continue <workflow> --again ${taskId} --apply`],
  ended: ({ taskId, attemptId, end }) => [`Its run ended without a result to look at${end?.outcome ? `: ${end.outcome}${end.reason ? `, ${RUN_REASONS[end.reason] ?? end.reason}` : ""}` : ""}. See: studio task show-run ${attemptId}`, "To try again:", `  studio workflow continue <workflow> --again ${taskId} --apply`],
  notMade: ({ taskId, attemptId }) => [`The attempt ended before anybody began, because its work tree could not be made or you gave it up. See: studio task attempt ${attemptId}`, "To try again:", `  studio workflow continue <workflow> --again ${taskId} --apply`],
  byHand: ({ attemptId }) => [`You have claimed an attempt at it yourself. To let Pi work in it: studio task run ${attemptId}`], answer: () => ["WAITS FOR YOU: Pi wants to run a command. It goes on by itself when you have answered. See: studio task approvals"],
  review: ({ attemptId }) => [`Look at it: studio task review ${attemptId}, and studio task changes ${attemptId}. Then accept it or send it back`],
  interrupted: ({ taskId, attemptId }) => [`Its run was interrupted, or a command of it began and nobody saw its end. It may have left something half done. See: studio task show-run ${attemptId}`, "When you have looked, for another attempt:", `  studio workflow continue <workflow> --again ${taskId} --apply`],
  olderDatabase: ({ taskId }) => ["This workflow has started an attempt at it that the database does not know, as after an older backup. Look at its work tree and its Pi session before you pay for another one. For another attempt:", `  studio workflow continue <workflow> --again ${taskId} --apply`],
  checkUnseen: ({ attemptId }) => [`Studio was ended while a check ran, so nobody knows what it did. It is not run again by itself. See: studio task review ${attemptId}`], checks: ({ attemptId }) => [`Not every check has passed. None is run again by itself. See: studio task review ${attemptId}`],
  damaged: () => ["What is written down about it does not fit together. See: studio task attempts"],
};
const stepStandingLines = (step, workflowId) => [
  `  ${step.stepId}: ${STEP_STATES[step.state]}`, ...(step.why ? STEP_WHYS[step.why](step).map((line) => `    ${line.replace("<workflow>", workflowId)}`) : []), ...(step.halt?.error ? [`    ${errorText(step.halt.error).replaceAll("\n", "\n    ")}`] : []),
  ...(step.notBefore && step.state === "eligible" ? [`    The model or its server had a fault. It tries again after ${step.notBefore}`] : []),
];
const WORKFLOW_STATES = {
  done: "done: you have accepted every task", stopped: "over: nothing is left that could go on here", cancelled: "cancelled", cancelling: "CANCELLED, but it is not known yet that nothing of it runs. Do it again: studio workflow cancel", paused: "paused: nothing new begins", running: "goes on by itself",
  idle: "could go on, but no process drives it. To go on: studio workflow continue", needsLook: "NEEDS A LOOK", waiting: "WAITS FOR YOU. When you have done your part: studio workflow continue",
};
const workflowHead = ({ workflowId, projectId, startedAt, state, driver }) => [`${workflowId}  ${projectId}  ${startedAt}`, `  ${WORKFLOW_STATES[state]}`, ...(driver?.isSilent ? [`  Its process was last heard ${driver.heardAt}. If it is gone, studio workflow continue starts another one.`] : [])];
const workflowLines = (workflow, steps = workflow.steps) => [
  ...workflowHead(workflow), ...workflow.tasks.flatMap(({ taskId, title, revision }) => { const own = steps.filter((step) => step.taskId === taskId); return own.length > 0 ? [`${taskName({ taskId, title })}  revision ${revision}`, ...own.flatMap((step) => stepStandingLines(step, workflow.workflowId))] : []; }),
];
function continuingResult(continuing) {
  const { status, isWritten, workflow, next, again, driving } = continuing;
  const more = again.map(({ taskId, share }) => `One more attempt at ${taskId}${share ? `, up to ${count(share.minutes, "minute")} and ${count(share.tokens, "token")}, with ${oneLine(workflow.model)}` : ""}`);
  const last = {
    over: () => ["It is over. Nothing changed."], cancelling: () => ["You have cancelled it. Nothing changed."], nothing: () => ["All that is left waits for you, so there is nothing to go on with."],
    changed: () => [...(isWritten ? [] : listed("Would go on, or be tried again", next.map(({ stepId }) => stepId))), ...more, ...(driving ? DRIVING[driving.status](driving) : []), ...(isWritten ? [] : [PREVIEWED])],
  };
  return { code: ["over", "cancelling"].includes(status) ? 1 : drivingCode(driving), json: { continuing }, lines: [...workflowLines(workflow), ...last[status]()] };
}
function cancellingResult(cancelling) {
  const { status, isWritten, workflow, open, isDriven } = cancelling;
  return {
    code: status === "unconfirmed" ? 3 : 0, json: { cancelling }, lines: [
      ...workflowHead(workflow), ...(status === "unchanged" ? ["It was over before. Nothing changed."] : status === "cancelled" ? isWritten ? ["Nothing of it is running any more. Its results, work trees and tasks stay."] : [...(open.length > 0 ? ["Would stop:", ...open.flatMap(attemptLines)] : []), PREVIEWED]
        : ["Nothing new begins, but nobody can say that nothing of it is running.", ...(isDriven ? ["The process that drives it has not ended yet. Do the same again."] : []), ...open.flatMap(attemptLines)]),
    ],
  };
}
const SET_RULES = { "private.path": "names a folder of this machine", "private.user": "holds your user name", "secret.assigned": "looks like a password", "secret.token": "holds a key", "secret.privateKey": "holds a private key", "file.lfsPointer": "is a pointer of Git LFS" };
const SET_FIELDS = { title: "title", objective: "objective, line", inputs: "inputs, number", allowedChanges: "allowedChanges, number", criteria: "criteria, number" };
/** Tasks as a workflow of the library (M6-ADR-0079): shown first, and then exactly that. */
async function keepWorkflow(tasks, { studio, project: projectId, new: isNew = false, target: [target] = [], name, description, version, partly = false, digest, apply }) {
  const { root } = await placeOf(studio, projectId);
  const options = { studioRoot: studio, store: openDiskStore(studio), projectId, tasks, own: { paths: [homedir(), root], user: userInfo().username } };
  const look = await lookAtTaskSet({ ...options, ...(isNew ? { resource: null } : target ? { resource: parseKey(target) } : {}) });
  const { last, next, outside, problems, remarks } = look;
  const words = { name: name ?? last?.words.name, description: description ?? last?.words.description, version: version ?? (next ? next.isOtherShape ? next.minor : next.patch : "1.0.0") };
  const seenDigest = blobDigest(canonicalBytes({ basis: look.basis, partly, words: { ...words, name: words.name ?? null, description: words.description ?? null } }));
  const titleOf = new Map(look.tasks.map((task) => [task.name, task.title]));
  const findings = (title, list) => (list.length > 0 ? listed(title, list.map(({ name: own, field, line, rule }) => `${titleOf.get(own)}: ${SET_FIELDS[field]}${field === "title" ? "" : ` ${line}`} ${SET_RULES[rule]}`)) : []);
  const json = { ...look, words, digest: seenDigest };
  const lines = [
    `workflow ${words.version}  ${oneLine(words.name ?? "(no name)")}${last ? `, after ${last.words.version}` : ", a new resource"}`,
    ...listed("Tasks", look.tasks.map((task) => `${task.name}: ${task.title}${task.after.length > 0 ? `, after ${task.after.join(" and ")}` : ""}`)),
    ...(outside.length > 0 ? listed("Waits for one that is not among them, and would not say so any more", outside.map((one) => `${titleOf.get(one.name)}: ${one.title ?? "a task that was deleted"}`)) : []),
    ...findings("Keeps it from being published", problems), ...findings("Look at these yourself", remarks),
  ];
  const missing = ["name", "description"].filter((word) => !words[word]);
  if (missing.length > 0) return { code: 1, json, lines: [...lines, "Not everything is said yet. Add:", ...missing.map((word) => `  --${word} <text>`)] };
  if (problems.length > 0) return { code: 1, json, lines: [...lines, "Change these tasks first, or leave them out."] };
  if (outside.length > 0 && !partly) return { code: 1, json, lines: [...lines, "Name those tasks as well, or leave out that they come first: --partly"] };
  if (!apply) return { code: 0, json, lines: [...lines, "Preview only: nothing was written. A version that is published stays, and cannot be changed. To publish it, add:", `  --digest ${seenDigest} --apply`] };
  if (digest !== seenDigest) throw new StudioError("PLAN_STALE", {}, { message: "This is not what the preview with that digest has shown. Look at it again." });
  const { status, record } = await publishTaskSet({ ...options, resource: last?.key ?? null, resourceId: last?.key.resourceId ?? createId("resource"), words, tree: look.tree, basis: look.basis, leaveOut: partly });
  const release = `${formatResourceKey(record)}@${record.version}`;
  return { code: 0, json: { ...json, status, record }, lines: [...lines, status === "published" ? `Published as ${release}.` : `Nothing is new since ${release}, so nothing was published.`] };
}
async function useWorkflow([name], { studio, project: projectId, apply }) {
  const options = { studioRoot: studio, store: openDiskStore(studio), projectId, release: parseRelease(name) };
  const set = await openTaskSet(options);
  const drafting = await draftTaskSet({ ...options, by: "human", apply });
  return {
    code: 0, json: { set, drafting }, lines: [
      `${oneLine(set.name)}  ${name}`,
      ...set.tasks.flatMap(({ name: own, after, content }) => [`${own}${after.length > 0 ? `, after ${after.join(" and ")}` : ""}`, ...taskLines(content).map((line) => `  ${line}`), ...askedLines(content).map((line) => `  ${line}`)]),
      ...(set.made.length > 0 ? listed("Drafts of it that this project has already", set.made.map((made) => `of ${made.version}, tasks: ${made.tasks}`)) : []),
      ...(drafting.isWritten ? listed("Drafts, of which nothing is released", drafting.tasks.map(taskName)) : ["Somebody else may have written all of this. Its commands run only after you have released a task and begun it.", PREVIEWED]),
    ],
  };
}
const isWorkflow = ([workflow]) => isId("workflow", workflow);
/** `<task>`, or `<name>=<task>` for a file with steps. */
const namedTask = (text) => { const [taskId, name] = text.split("=").reverse(); return { taskId, ...(name === undefined ? {} : { name }) }; };
const isDecision = ([attempt], { revision }) => isId("attempt", attempt) && /^[1-9]\d{0,8}$/.test(revision);
const decisionOptions = (attemptId, { studio, project = null, revision, digest, apply }) => ({ studioRoot: studio, projectId: project, attemptId, revision: Number(revision), digest, by: "human", apply });
/** Ends a check in an orderly way when the person stops the command. */
async function untilStopped(work) {
  const ending = new AbortController();
  const stop = () => ending.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);
  try {
    return await work(ending.signal);
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

const STATES = ["published", "deprecated", "yanked", "archived", "revoked"];
const ACTIONS = ["publish", "lifecycle"];
const MODES = ["install", "update", "update-all", "frozen"];
const isKindIfAny = (kind) => kind === undefined || RESOURCE_KINDS.includes(kind);

/** `library/resource`, or null. */
function parseKey(text) {
  try {
    return parseResourceKey(text);
  } catch {
    return null;
  }
}
/** `library/resource@version`, or null. */
function parseRelease(text) {
  const at = text.indexOf("@");
  const key = at < 0 ? null : parseKey(text.slice(0, at));
  return key && { ...key, version: text.slice(at + 1) };
}

/** The person knows where it is, and nobody else has to. */
const withoutPlace = (found) => Object.fromEntries(Object.entries(found).filter(([name]) => !["folder", "studioRoot", "isItself"].includes(name)));
const NOT_IN_IT = "Not in it: the projects' own files, Pi's sessions, and the work trees of attempts.";
const amountOf = ({ resources, releases, projects, chats, tasks }) => [count(resources, "resource"), count(releases, "release"), count(projects, "project"), ...(chats === null ? [] : [count(chats, "chat")]), ...(tasks === null ? [] : [count(tasks, "task")])].join(", ");
const NO_PART = { unknown: "nothing that Studio knows", oldCopies: "databases as they were before an upgrade", link: "a link", special: "no ordinary file" };
/** What was wrong with the Studio itself, and what is no part of it. */
const notesOfBackup = ({ problems, leftOut }) => [
  ...(problems.length > 0 ? ["Damaged in the Studio already:", ...some(problems, ({ path, why, release }) => `${release ?? oneLine(path)}: ${why}`)] : []),
  ...(leftOut.length > 0 ? ["Left out:", ...some(leftOut, ({ path, why }) => `${oneLine(path)}: ${NO_PART[why]}`)] : []),
];
const LOSSES = {
  file: ({ name }) => oneLine(name), release: ({ name }) => `the content of ${name}; publishing the same again repairs it`, resource: ({ name }) => `${name}, with all its releases`,
  chats: () => "which chats belong to which project, and all notes", tasks: () => "all tasks", sources: () => "which sources may publish", projects: () => "which projects there are, and what they may read", grants: () => "what projects may read of each other",
  deletions: () => "the list of what was deleted",
};
const UNTOLD = { chats: "chats", tasks: "tasks", grants: "grants", releases: "revoked releases", sources: "sources", attempts: "attempts" };
const lossLines = (losses) => (losses.length > 0 ? ["Damaged in the backup, so it does not come back:", ...some(losses, (loss) => LOSSES[loss.what](loss))] : []);

async function backUp(_, { studio, to }) {
  const backup = withoutPlace(await untilStopped((signal) => backupStudio({ studioRoot: studio, to, signal })));
  return {
    code: backup.problems.length > 0 ? 3 : 0, json: { backup },
    lines: [`Backed up and checked: ${count(backup.sizeBytes, "byte")} in ${oneLine(backup.name)}.`, amountOf(backup.counts), NOT_IN_IT, ...(backup.isNoted ? [] : ["The Studio could not write down where this backup is: its disk is full, or can only be read. So it does not know of it."]), ...notesOfBackup(backup)],
  };
}
const severalBackups = (found) => ({ code: 1, json: { found: found.map(withoutPlace) }, lines: ["There are several backups. Name one:", ...found.map(({ name, startedAt, sizeBytes }) => `  ${oneLine(name)}  ${startedAt}  ${count(sizeBytes, "byte")}`)] });
/** One database, from a backup of its own or from one of the whole Studio, which is a folder. */
async function fromBackup(name, given, put) {
  if (!await stat(given).then((found) => found.isDirectory(), () => false)) return put(given);
  const found = await findBackups(given);
  if (found.length > 1) return severalBackups(found);
  return untilStopped((signal) => withDatabaseOf({ backup: found[0]?.folder ?? given, name, signal }, put));
}
const ADDS = {
  project: ({ name, ids: [id] }) => `project ${id} in ${oneLine(name)}`, release: ({ name, ids: [key] }) => `release ${oneLine(name)}  ${key}`, lifecycle: ({ ids: [key] }) => `another state for a release of ${key}`,
  source: ({ name, ids: [source, library, project] }) => `source ${source} may ${name} in ${library}, ${project ? `private to ${project}` : "which all projects read"}`, sourceWithdrawn: ({ ids: [source] }) => `source ${source} may do nothing any more`,
  grant: ({ ids: [reader, owner] }) => `${reader} may read all that is private to ${owner}`, grantWithdrawn: ({ ids: [grant] }) => `${grant} is withdrawn`, deleted: ({ ids: [path] }) => `something that was deleted: ${path}`,
};
async function putLostBack(backup, { studio, digest, apply }) {
  const restoring = await untilStopped((signal) => restoreLost({ backup, studioRoot: studio, digest, apply, signal }));
  const { files, records, lost, others, isWritten, isKnown, seal, adds } = restoring;
  const found = [...(files > 0 ? [`${count(files, "file")} of releases`] : []), ...(records > 0 ? [count(records, "record")] : [])];
  return {
    code: lost + others.length > 0 ? 3 : 0, json: { restoring },
    lines: [
      found.length === 0 ? "Nothing that this backup holds is missing or damaged here." : `${found.join(" and ")} ${isWritten ? "put back" : "would be put back"}, as they were. What was written since stays.`,
      ...(lost > 0 ? [`${count(lost, "file")} can not be put back, because the backup is damaged there, too.`] : []),
      ...(others.length > 0 ? listed("Not touched, because something else was written there since", others) : []),
      ...(isKnown || found.length === 0 ? [] : [...listed("This is not the last backup of this Studio as it was made, so somebody may have put something into it. It says that these were here", adds.map((one) => ADDS[one.what](one))), ...(isWritten ? [] : [`If all of it is yours, add: --digest ${seal}`])]),
      ...(found.length > 0 && !isWritten ? [PREVIEWED] : []),
    ],
  };
}
async function restore([given], { studio, to, partly: isPartly = false, lost = false, digest, apply }) {
  const found = await findBackups(given);
  if (found.length > 1) return severalBackups(found);
  const options = { backup: found[0]?.folder ?? given, beside: studio };
  if (lost) return putLostBack(options.backup, { studio, digest, apply });
  if (apply) {
    const restored = withoutPlace(await untilStopped((signal) => restoreStudio({ ...options, to, isPartly, signal })));
    const { losses, knowsSince, untold, startedAt } = restored;
    return {
      code: losses.length + untold.length > 0 ? 3 : 0, json: { restored },
      lines: [
        `Restored as it was at ${startedAt}.`, ...lossLines(losses),
        ...(untold.length > 0 ? [`The Studio that you use now is damaged itself and could not tell all of this, so some of it may be back: ${untold.map((what) => UNTOLD[what]).join(", ")}.`] : []),
        ...(knowsSince ? ["From now on use only one of the two: neither knows what is done in the other."] : ["Nobody could say what was deleted, revoked or withdrawn since, so it is back."]),
        "Nothing that was at work then goes on by itself, and a workflow that was not done has ended; its tasks can be started again. Look at: studio task reconcile", "A project whose folder is elsewhere now: studio project register",
      ],
    };
  }
  const look = await untilStopped((signal) => lookAtBackup({ ...options, signal }));
  return {
    code: look.losses.length > 0 ? 3 : 0, json: { look: withoutPlace(look) },
    lines: [
      `${oneLine(look.studioName)}, as it was at ${look.startedAt}: ${count(look.sizeBytes, "byte")}.`, amountOf(look.counts), NOT_IN_IT, ...notesOfBackup(look), ...lossLines(look.losses),
      look.knowsSince ? "What was deleted, revoked or withdrawn in the Studio that you use now stays so." : "What was deleted, revoked or withdrawn since comes back: only the same Studio could tell, named by --studio.",
      `Preview only: nothing was written. Add --to <new dir>${look.losses.length > 0 ? " --partly" : ""} --apply to do it.`,
    ],
  };
}

/** How this very command line is started, for a shell in any folder. */
const HERE = `npm --prefix ${shellWord(fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, ""))} run --silent studio --`;
const PARTS = { chats: "the notes, and which chat belongs to which project", tasks: "the tasks", projects: "the list of projects", sources: "the list of who may publish", grants: "the list of what projects may read of each other" };
const someOf = (names, number) => `${names.map(oneLine).join(", ")}${number > names.length ? ", …" : ""}`;
const whereIn = (at) => (!at ? "" : ` (${[...(at.line ? [`line ${at.line}, column ${at.column}`] : []), ...(at.pointer ? [oneLine(at.pointer)] : [])].join(", ")})`);
const ofList = ({ commands }) => (commands[0]?.includes("--lost") ? "The last backup still has it." : "Begin it anew. What it said is lost: an older backup can then bring back what you deleted.");
/** What each finding means, and where no command can say it, what to do. */
export const FOUND = {
  "studio.missing": () => "There is no studio.yaml, so this is no Studio, or it has lost that file. Its projects say which one it is; the name you choose again.",
  "studio.damaged": () => "studio.yaml cannot be read, so nothing works. Its projects say which Studio it is; the name you choose again.",
  "studio.empty": () => "There is nothing in this Studio yet. If there was, its folder .studio is gone, and only a backup brings it back:",
  "studio.newer": () => "A newer version of Studio has written here. Update this one; nothing was changed.",
  "path.unreadable": ({ name }) => `${oneLine(name)} cannot be read or written. Look at its rights, and whether the disk is well. Until then nobody knows more about it.`,
  "disk.full": ({ name, sizeBytes }) => `The disk of ${oneLine(name)} is full: ${count(sizeBytes, "byte")} left. Nothing new can be written there. Make room.`,
  "disk.readOnly": ({ name }) => `The disk of ${oneLine(name)} can only be read. Mount it for writing.`,
  "records.damaged": ({ what, commands }) => `Damaged: ${PARTS[what]}. ${what === "projects" ? "No project can be opened." : what === "sources" ? "Nothing can be published or applied." : "No project can read anything of the library."} ${commands[0]?.includes("--lost") ? "The last backup still has it." : "It cannot be mended. All that is whole goes into a new Studio, and you say this anew there."}`,
  "deletions.damaged": (one) => `The list of what was deleted of ${PARTS[one.what]} is damaged, so they stay closed. ${ofList(one)}`,
  "deletions.missing": (one) => `The list of what was deleted of ${PARTS[one.what]} is gone, so they stay closed. ${ofList(one)}`,
  "backups.changed": ({ name }) => `The last backup is not as it was made: ${oneLine(name)}. Somebody has changed it, so nothing here goes by it. Make a new one; to look at what it holds: studio restore`,
  "backups.unknown": ({ name }) => `The last backup was made before Studio kept a seal of each, so nobody can say whether it was changed since, and nothing here goes by it: ${oneLine(name)}. If you are sure of it, look at it with studio restore.`,
  "backups.damaged": () => "The list of your backups is damaged, so nobody knows when the last one was. The backups themselves are not touched by that. Move it away; the next backup begins a new one.",
  "records.lost": ({ what }) => `A part is gone that the last backup still has: ${PARTS[what]}.`,
  "records.other": ({ what, name }) => `${name === null ? PARTS[what] : `The records of ${oneLine(name)}`}: something was lost, and something else was written in its place since. Both cannot stand there. The last backup becomes a Studio of its own; bring over by hand what is newer here.`,
  "release.lost": ({ names, count: number, commands }) => `There were ${count(number, "release")} of which every record is gone: ${someOf(names, number)}. ${commands[0]?.includes("--lost") ? "The last backup still has them." : "Publish them again from the same folders, or import them from another Studio. For all of them at once there is only a backup."}`,
  "release.nameless": ({ names, count: number }) => `${count(number, "release")} without a record, as after a publishing that was stopped: ${someOf(names, number)}. They harm nothing. To have one, publish it again.`,
  "resource.damaged": ({ name, commands }) => `The records of ${oneLine(name)} are damaged, so none of its versions can be used, and nothing can be resolved with its library. ${commands[0]?.includes("--lost") ? "The last backup still has them." : "They cannot be mended. All that is whole goes into a new Studio; publish this one there again."}`,
  "release.content": ({ name }) => `Files of ${oneLine(name)} are missing or damaged, so it cannot be applied. The same files put it right. If nobody has them any more, revoke this version: studio resource lifecycle`,
  "release.stranger": ({ name }) => `${oneLine(name)} is from a source that this Studio does not know, so it is not used. If it is yours, approve the source again. That settles for good who can read its library: --project keeps it private to that project, and --shared lets all projects read it.`,
  "release.unmarked": ({ name }) => `${oneLine(name)} is revoked, but the second mark of that is missing. The same once more writes it.`,
  "database.damaged": ({ what, commands }) => `Damaged: ${PARTS[what]}. ${commands[0]?.[2] === "restore" ? "The last backup brings back what was written until then. What is there now goes into a file beside the Studio." : "There is no backup of it. All that is whole goes into a new Studio, without these."}`,
  "database.missing": ({ what, commands }) => `Gone: ${PARTS[what]}. There was to be a database, and there is none. ${commands.length > 0 ? "The last backup brings back what was written until then." : "If you had any, they are lost, as there is no backup. New ones can be written."}`,
  "database.older": ({ what }) => `An older version of Studio has written ${PARTS[what]}. Upgrade them; a backup is made first.`,
  "database.behind": ({ what }) => `Something that you deleted or took out still stands among ${PARTS[what]}, as after putting back an older file. The next command that reads them takes it out.`,
  "index.damaged": () => "The index for searching is damaged. It is made anew from the library.",
  "project.gone": ({ name }) => `The project is not in ${oneLine(name)} any more. Say where it is now, or connect the disk. If you have given it up, nothing is wrong.`,
  "project.damaged": ({ name, at, commands }) => `project.yaml of ${oneLine(name)} is gone or cannot be read${whereIn(at)}, so the project is closed. ${commands.length > 1 ? "If you have just changed it, correct that. Or take it as it was committed last; yours is kept beside it." : commands.length > 0 ? "Git has it as it was committed last." : "Repair it by hand, or take it from a copy of your own: Studio has none."}`,
  "project.lock": ({ name, at, commands }) => `project.lock.yaml of ${oneLine(name)} cannot be read${whereIn(at)}, so nothing can be applied. ${commands[0]?.[0] === "mv" ? "Without it the versions are chosen anew." : "Git has it as it was committed last; what stands there now is kept beside it."}`,
  "project.interrupted": ({ name }) => `A change of the files of ${oneLine(name)} was interrupted. This takes it back, or finishes it.`,
  "project.leftBehind": ({ name }) => `A change of the files of ${oneLine(name)} was interrupted, and what it left cannot be read. Move that away, compare it with the project, and apply again.`,
  "project.records": ({ name }) => `What Studio remembers of its files in ${oneLine(name)} is damaged. Without it, files that are as the lock says are taken over again.`,
  "project.resources": ({ name, count: number }) => `${count(number, "resource")} for agents in ${oneLine(name)} ${number === 1 ? "is" : "are"} missing or not as published. Applying puts them back.`,
  "project.files": ({ name, count: number }) => `${count(number, "file")} that Studio has put into ${oneLine(name)} ${number === 1 ? "is" : "are"} gone. Applying puts them back.`,
  "project.changed": ({ name, count: number }) => `${count(number, "file")} that Studio has put into ${oneLine(name)} ${number === 1 ? "was" : "were"} changed there. That is asked about when you update.`,
  "project.unknown": ({ name }) => `There are tasks of a project that is not registered: ${oneLine(name)}. Register its folder.`,
  "project.repository": ({ name }) => `Git does not work in ${oneLine(name)}, so nobody knows which work trees there are. Look at what this says there: git status`,
  "attempt.over": ({ name }) => `Nobody works on this attempt any more, and that is not written down: ${oneLine(name)}`,
  "attempt.unsure": ({ name }) => `Nobody can say whether something of this attempt still runs: ${oneLine(name)}. Look for it and stop it, or restart the computer. If you are sure that nothing is left:`,
  "attempt.elsewhere": ({ name }) => `The database names a folder for this attempt that Studio would not have chosen: ${oneLine(name)}. No command touches it. This happens when the database was changed, or the repository was moved in several steps.`,
  "attempt.undone": ({ name }) => `Something was left undone for this attempt: ${oneLine(name)}`,
  "tree.unknown": ({ name }) => `Nobody has written down this work tree, as after an older backup: ${oneLine(name)}`,
  "tree.gone": ({ name }) => `The work tree of this attempt was removed by somebody else: ${oneLine(name)}`,
  "node.unfit": ({ name }) => `SQLite of Node ${name} is too old, or can damage a database. Use Node 22.22.3 or later.`,
  "git.missing": () => "Git is missing or older than 2.40, so no task can be begun. Install it.",
  "solver.missing": () => "The solver is not built, so nothing can be applied but what is locked already.",
  "solver.broken": () => "The solver does not answer as it should. Build it again.",
  "files.unknown": ({ name, count: number }) => `${count(number, "thing")} in the folder of the Studio ${number === 1 ? "is" : "are"} not of Studio, and in no backup: ${oneLine(name)}${number > 3 ? ", …" : ""}`,
  "files.left": ({ count: number, sizeBytes }) => `${count(number, "file")} of processes that were stopped, ${count(sizeBytes, "byte")}. They harm nothing.`,
};
const SEVERITIES = { broken: "BROKEN  ", look: "LOOK    ", note: "        " };
const DAY_MS = 86_400_000;
function agoOf(at) {
  const days = Math.floor((Date.now() - Date.parse(at)) / DAY_MS);
  return days <= 0 ? "less than a day ago" : `${count(days, "day")} ago`;
}
async function doctor(_, { studio, verify }) {
  const solver = { port: processSolver({ command: solverPath() }), build: ["cargo", "build", "--locked", "--release", "--manifest-path", fileURLToPath(new URL("../../studio-solver/Cargo.toml", import.meta.url))] };
  const diagnosis = await untilStopped((signal) => examineStudio({ studioRoot: studio, verify, solver, signal }));
  const { findings, counts: { releases, projects }, backup } = diagnosis;
  const commandsOf = ({ commands }) => commands.map((words) => commandLine(words, HERE));
  const isWell = findings.every(({ severity }) => severity === "note");
  return {
    // What could not be looked at may hold anything.
    code: findings.some(({ rule }) => rule === "path.unreadable") ? 3 : isWell ? 0 : 1,
    json: { diagnosis: { ...diagnosis, backup: backup && { startedAt: backup.startedAt, sizeBytes: backup.sizeBytes, isThere: backup.isThere }, findings: findings.map((one) => ({ ...one, commands: commandsOf(one) })) } },
    lines: [
      ...findings.flatMap((one) => [`${SEVERITIES[one.severity]}${FOUND[one.rule](one)}`, ...(one.isAfter ? ["          First what stands above. Then look again."] : commandsOf(one).map((line) => `          ${line}`))]),
      [
        ...(isWell && !findings.some(({ rule }) => rule === "studio.empty") ? [`Sound${verify ? ", down to each byte" : ""}: ${count(releases, "release")}${projects === null ? "" : `, ${count(projects, "project")}`}.`] : []),
        backup ? `Last backup ${agoOf(backup.startedAt)}${backup.isThere ? "" : ", in a folder that is not there now"}.` : "Never backed up.",
      ].join(" "),
    ],
  };
}

/** Each: how many operands it takes, the options it needs and may have, what else must hold, and what it does. */
const COMMANDS = {
  init: {
    operands: 0, needs: ["name", "path"], may: [],
    async run(_, options) {
      const studio = await initStudio({ ...options, identity: identityByBackup });
      return { code: 0, json: { studio }, lines: [`${studio.studioId}  ${oneLine(studio.name)}`] };
    },
  },
  backup: { operands: 0, needs: ["to", "studio"], may: [], run: backUp },
  restore: {
    operands: 1, needs: [], may: ["studio", "to", "partly", "lost", "digest", "apply"],
    check: (_, { studio, to, partly, lost, digest, apply }) => (lost ? studio !== undefined && to === undefined && !partly : digest === undefined && (!apply || to !== undefined)), run: restore,
  },
  doctor: { operands: 0, needs: ["studio"], may: ["verify"], isForAnyFolder: true, run: doctor },
  "project create": {
    operands: 0, needs: ["root", "name", "studio"], may: ["template"],
    check: (_, { template }) => template === undefined || parseKey(template) !== null,
    run: async (_, { root, name, studio, template }) => projectResult(await (template ? createProjectFrom({ studioRoot: studio, store: openDiskStore(studio), root, name, template: parseKey(template) }) : createProject({ studioRoot: studio, root, name }))),
  },
  "project register": {
    operands: 0, needs: ["root", "studio"], may: ["adopt", "apply"],
    check: (_, { adopt, apply }) => adopt || !apply,
    run: async (_, { root, studio, adopt, apply }) => (adopt ? adoptionResult(await adoptProject({ studioRoot: studio, root, apply })) : projectResult(await registerProject({ studioRoot: studio, root }))),
  },
  "project export": {
    operands: 1, needs: ["studio"], may: ["at", "to", "include", "preview"],
    check: ([project], { to, include = [], preview }) => isId("project", project) && (preview || to !== undefined) && include.every(parseKey),
    run: ([projectId], options) => exportTo(projectId, options),
  },
  "project import": {
    operands: 1, needs: ["studio"], may: ["preview"],
    run: ([directory], options) => importFrom(directory, options),
  },
  "project list": {
    operands: 0, needs: ["studio"], may: [],
    async run(_, { studio }) {
      const grants = await readGrants(studio);
      const found = new Map((await listProjects(studio)).map(({ projectId, name, state }) => [projectId, { name, state }]));
      const projects = (await readProjects(studio)).map((project) => ({ ...project, ...found.get(project.projectId) }));
      const line = (project) => `${projectLine(project)}  ${project.state === "there" ? oneLine(project.name) : project.state === "gone" ? "(not there)" : "(cannot be read)"}`;
      return { code: 0, json: { projects, grants }, lines: projects.length > 0 ? [...projects.map(line), ...grants.map(grantLine)] : ["No project is registered."] };
    },
  },
  "project grant": {
    operands: 1, needs: ["reads", "studio"], may: ["expires"],
    check: ([reader], { expires }) => isId("project", reader) && (expires === undefined || isUtcTimestamp(expires)),
    run: async ([readerId], { studio, reads, expires }) => grantResult(await grantRead({ studioRoot: studio, readerId, ownerId: reads, expiresAt: expires })),
  },
  "project revoke": {
    operands: 1, needs: ["studio"], may: [],
    check: ([grant]) => isId("grant", grant),
    async run([grantId], { studio }) {
      const result = await revokeGrant({ studioRoot: studio, grantId });
      const { readerId, ownerId } = result.grant;
      const others = (await readGrants(studio)).filter((grant) => grant.readerId === readerId && grant.ownerId === ownerId && grant.status === "inForce");
      return grantResult(result, others.length > 0 ? [`${readerId} can still read ${ownerId}, because of:`, ...others.map((grant) => `  ${grantLine(grant)}`)] : []);
    },
  },
  "project bind": {
    operands: 2, needs: ["studio"], may: ["at", "range", "pin", "no-pin", "feature", "mount", "apply"],
    check: ([project, resource], { pin, "no-pin": unpin }) => isId("project", project) && parseKey(resource) && !(pin && unpin),
    async run([projectId, resource], { studio, at, range, pin, "no-pin": unpin, feature, mount, apply }) {
      const { slug, kind, ...change } = await bindResource({
        studioRoot: studio, store: openDiskStore(studio), projectId, at, target: parseKey(resource), range, isPinned: pin ? true : unpin ? false : undefined, features: feature, mountPath: mount, apply,
      });
      const { code, json, lines } = bindingResult(`${slug}  ${kind}  ${resource}`, change);
      return { code, json: { slug, kind, ...json }, lines };
    },
  },
  "project select": {
    operands: 2, optional: 999, needs: ["studio"], may: ["at", "into", "feature", "digest", "apply"],
    check: ([project, ...resources], { into = [], feature = [], digest, apply = false }) => isId("project", project) && resources.every(parseKey) && apply === (digest !== undefined)
      && [...into, ...feature].every((text) => resources.includes(parseAssignment(text)?.key)),
    run: select,
  },
  "project unbind": {
    operands: 2, needs: ["studio"], may: ["at", "apply"],
    check: ([project, resource]) => isId("project", project) && parseKey(resource),
    // It may be one that the project can no longer read, so it has no name here.
    run: async ([projectId, resource], { studio, at, apply }) => bindingResult(resource, await unbindResource({ studioRoot: studio, projectId, at, target: parseKey(resource), apply })),
  },
  "project recover": {
    operands: 1, needs: ["studio"], may: ["at"],
    check: ([project]) => isId("project", project),
    async run([projectId], { studio, at }) {
      const { status } = await recoverProject({ studioRoot: studio, projectId, at });
      return { code: 0, json: { status }, lines: [RECOVERIES[status]] };
    },
  },
  resolve: {
    operands: 1, needs: ["studio", "preview"], may: ["at", "mode", "target", ...CHOICES],
    check: isResolveCommand,
    run: ([projectId], options) => preview(projectId, options),
  },
  apply: {
    operands: 1, needs: ["studio", "digest"], may: ["at", "mode", "target", ...CHOICES],
    check: (operands, options) => isResolveCommand(operands, options) && /^sha256:[0-9a-f]{64}$/.test(options.digest),
    run: ([projectId], options) => apply(projectId, options),
  },
  "resource keep": {
    operands: 1, optional: 999, needs: ["project", "studio"], may: ["at", "attempt", "new", "target", ...KEEP_WORDS, "also", "leave-out", "keep-folder", "drop-folder", "digest", "apply"],
    check: (_, { new: isNew, target, kind, attempt, at, "keep-folder": keepFolder, "drop-folder": dropFolder, digest, apply = false }) => !(isNew && target) && !(keepFolder && dropFolder) && (target === undefined || (target.length === 1 && parseKey(target[0]) !== null)) && (kind === undefined || ["skill", "knowledge", "asset", "template"].includes(kind))
      && (attempt === undefined || (isId("attempt", attempt) && at === undefined)) && apply === (digest !== undefined),
    run: keep,
  },
  "resource bundle": {
    operands: 1, optional: 999, needs: ["project", "studio"], may: ["at", "target", "name", "description", "version", "feature", "digest", "apply"],
    check: (resources, { target, feature = [], digest, apply = false }) => resources.every(parseKey) && (target === undefined || (target.length === 1 && parseKey(target[0]) !== null)) && apply === (digest !== undefined)
      && feature.every((text) => resources.includes(parseAssignment(text)?.key)),
    run: bundle,
  },
  "resource create": {
    operands: 1, needs: ["library"], may: ["kind", "entry", "name", "slug", "description"],
    check: (_, { kind }) => isKindIfAny(kind),
    run: ([directory], options) => create(directory, options),
  },
  "resource validate": {
    operands: 1, needs: [], may: [],
    async run([directory]) {
      const report = await validateDraft(directory);
      return report.ok ? { code: 0, json: { report }, lines: reportLines(report) } : invalidDraft(report);
    },
  },
  "resource publish": {
    operands: 1, needs: ["studio"], may: ["preview", "source"],
    check: (_, { preview, source }) => preview || source !== undefined,
    async run([directory], options) {
      if (!options.preview) return publish(directory, options);
      const { report, outcome } = await previewPublish({ draft: directory, studioRoot: options.studio, sourceId: options.source });
      return {
        code: report.ok && outcome.status !== "conflict" ? 0 : 1,
        json: { report, outcome },
        lines: [...reportLines(report), ...(outcome ? [OUTCOMES[outcome.status](outcome)] : []), "Preview only: nothing was written."],
      };
    },
  },
  "resource lifecycle": {
    operands: 2, needs: ["studio", "source"], may: ["reason", "irreversible"],
    // The flag belongs to revoking alone, so that it cannot become a habit.
    check: ([release, state], { irreversible = false }) => parseRelease(release) && STATES.includes(state) && irreversible === (state === "revoked"),
    async run([release, state], { studio, source, reason }) {
      const { status, previous, record, event } = await changeLifecycle({ studioRoot: studio, sourceId: source, release: parseRelease(release), state, reason });
      const name = `${record.libraryId}/${record.resourceId}@${record.version}`;
      return { code: 0, json: { status, previous, state, record, event }, lines: [status === "changed" ? `${name} was ${previous} and is now ${state}.` : `${name} is ${state} already. Nothing changed.`] };
    },
  },
  "source approve": {
    operands: 1, needs: ["studio", "allow"], may: ["source", "project", "shared"],
    // A new library has no source yet that could be changed.
    check: ([library], { allow, source, project, shared }) => !(project && shared) && (library === "new" ? source === undefined : isId("library", library)) && allow.split(",").every((action, index, all) => ACTIONS.includes(action) && all.indexOf(action) === index),
    run: async ([library], { studio, allow, project, shared, source = createId("source") }) => sourceResult(await approveSource({
      studioRoot: studio, sourceId: source, libraryId: library === "new" ? createId("library") : library, projectId: project, isShared: shared, allow: allow.split(","),
    })),
  },
  "source list": {
    operands: 0, needs: ["studio"], may: [],
    async run(_, { studio }) {
      const sources = await readSources(studio);
      return { code: 0, json: { sources }, lines: sources.length > 0 ? sources.map(sourceLine) : ["No source is approved."] };
    },
  },
  "source withdraw": {
    operands: 1, needs: ["studio"], may: [],
    check: ([source]) => isId("source", source),
    run: async ([sourceId], { studio }) => sourceResult(await withdrawSource({ studioRoot: studio, sourceId })),
  },
  "registry rebuild": {
    operands: 0, needs: ["studio"], may: ["verify"],
    async run(_, { studio, verify = false }) {
      const { resources, releases, problems, quarantined } = await rebuildRegistryIndex({ studioRoot: studio, store: openDiskStore(studio), verify });
      return {
        code: problems.length > 0 ? 3 : 0,
        json: { resources, releases, verified: verify, problems, quarantined },
        lines: [
          `The index holds ${count(releases, "release")} of ${count(resources, "resource")}.`,
          ...(quarantined ? [`The old index was damaged. It is now .studio/db/${quarantined}.`] : []),
          ...(verify && problems.length === 0 ? ["All content of these releases is there and sound."] : []),
          ...problemSection("Missing or damaged:", problems),
        ],
      };
    },
  },
  "registry search": {
    operands: 0, optional: 1, needs: ["studio"], may: ["kind", "library", "project", "all"],
    check: (_, { kind }) => isKindIfAny(kind),
    async run([text], { studio, kind, library, project, all }) {
      const libraries = library !== undefined ? [library] : project === undefined ? await catalogLibraries(studio) : undefined;
      const { resources, problems } = await searchRegistry({ studioRoot: studio, store: openDiskStore(studio), libraries, projectId: project, text, kind, all });
      return {
        code: problems.length > 0 ? 3 : 0,
        json: { resources, problems },
        lines: [...(resources.length > 0 ? resources.flatMap(foundLines) : ["No resource was found."]), ...problemSection("Not everything could be read, so there may be more:", problems)],
      };
    },
  },
  "registry show": {
    operands: 1, needs: ["studio"], may: ["project"],
    check: ([release]) => parseRelease(release),
    async run([release], { studio, project = null }) {
      const opened = await openRelease({ studioRoot: studio, store: openDiskStore(studio), projectId: project, release: parseRelease(release) });
      const { record, lifecycle, source, manifest, tree } = opened;
      return { code: 0, json: { record, lifecycle, source, manifest, tree }, lines: releaseLines(opened) };
    },
  },
  "session assign": {
    operands: 1, needs: ["studio", "project"], may: ["restart", "apply"],
    run: async ([path], { studio, project, restart, apply }) => assignmentResult(await assignSession({ studioRoot: studio, host: piSessions, path, projectId: project, restart, apply })),
  },
  "session remove": {
    operands: 1, needs: ["studio"], may: ["apply"],
    check: ([session]) => isId("session", session),
    async run([sessionId], { studio, apply }) {
      const removal = await removeSession({ studioRoot: studio, sessionId, apply });
      const { status, isWritten, projectId } = removal;
      return { code: 0, json: { removal }, lines: status === "unchanged" ? ["It is in no project. Nothing changed."] : [`${isWritten ? "It was" : "It would be"} taken out of ${projectId}, which then reads nothing of it. The record stays.`, ...(isWritten ? [] : [PREVIEWED])] };
    },
  },
  "session delete": {
    operands: 1, needs: ["studio"], may: ["apply"],
    check: ([session]) => isId("session", session),
    run: async ([sessionId], { studio, apply }) => deletionResult(await deleteSession({ studioRoot: studio, sessionId, apply })),
  },
  "session backup": {
    operands: 0, needs: ["to", "studio"], may: [],
    async run(_, { studio, to }) {
      const manifest = await backupContext({ studioRoot: studio, to });
      return { code: 0, json: { manifest }, lines: [`Backed up and checked: ${manifest.sizeBytes} bytes, ${manifest.digest}. Keep the file and its .manifest.json together. The session files are not in it.`] };
    },
  },
  "session restore": {
    operands: 1, needs: ["replaced", "studio"], may: ["apply"],
    run: ([given], { studio, replaced, apply }) => fromBackup("context", given, async (backup) => restoringResult(await restoreContext({ studioRoot: studio, backup, replaced, apply }))),
  },
  "session upgrade": {
    operands: 0, needs: ["to", "studio"], may: ["apply"],
    run: async (_, { studio, to, apply }) => upgradeResult(await upgradeContext({ studioRoot: studio, to, apply })),
  },
  "session new-log": {
    operands: 0, needs: ["studio"], may: ["apply"],
    async run(_, { studio, apply }) {
      const { status, isWritten } = await beginNewLog({ studioRoot: studio, apply });
      return {
        code: 0, json: { status, isWritten },
        lines: status === "unchanged" ? ["The log of what was taken out and deleted is there. Nothing changed."]
          : ["What was taken out or deleted before is not known any more, so an older backup, or this database if it is one, can bring it back. Look at: studio session list", isWritten ? "A new log begins." : PREVIEWED],
      };
    },
  },
  "session list": {
    operands: 0, needs: ["studio"], may: ["project"],
    async run(_, { studio, project = null }) {
      const sessions = await listSessions({ studioRoot: studio, host: piSessions, projectId: project });
      return { code: 0, json: { sessions }, lines: sessions.length > 0 ? sessions.flatMap(sessionLines) : ["No session is assigned."] };
    },
  },
  "session record": {
    operands: 1, needs: ["studio"], may: ["apply"],
    check: ([session]) => isId("session", session),
    run: async ([sessionId], { studio, apply }) => recordingResult(await recordSession({ studioRoot: studio, host: piSessions, sessionId, apply })),
  },
  "session show": {
    operands: 1, needs: ["studio"], may: ["project", "branch"],
    check: ([session]) => isId("session", session),
    async run([sessionId], { studio, project = null, branch }) {
      const session = await readRecorded({ studioRoot: studio, projectId: project, sessionId, branchId: branch });
      return { code: 0, json: { session }, lines: [`${sessionId}  ${session.projectId}  Pi session ${session.hostSessionId}`, "Branches:", ...session.branches.map(branchLine), "Events:", ...session.events.map(eventLine)] };
    },
  },
  "session text": {
    operands: 2, needs: ["studio"], may: ["project"],
    check: ([session]) => isId("session", session),
    async run([sessionId, entryId], { studio, project = null }) {
      const { digest, blocks } = await readEntryText({ studioRoot: studio, host: piSessions, projectId: project, sessionId, entryId });
      return { code: 0, json: { entryId, digest, blocks }, lines: blocks.length > 0 ? blocks.map(({ text }) => text) : ["This entry holds no text."] };
    },
  },
  "session graph": {
    operands: 1, needs: ["studio", "branch"], may: ["project"],
    check: ([session]) => isId("session", session),
    async run([sessionId], { studio, project = null, branch }) {
      const graph = await readGraph({ studioRoot: studio, host: piSessions, projectId: project, sessionId, branchId: branch });
      return { code: 0, json: { graph }, lines: graphLines(graph) };
    },
  },
  "session plan": {
    operands: 1, needs: ["studio", "branch", "budget"], may: ["project", "fixed", "reserve", "margin", "at", "lock", "exclude"],
    check: ([session], { budget, fixed = "0", reserve = "0", margin = "0" }) => isId("session", session) && [budget, fixed, reserve, margin].every((tokens) => /^\d{1,12}$/.test(tokens)),
    async run([sessionId], { studio, project = null, branch, budget, fixed, reserve, margin, at, lock = [], exclude = [] }) {
      const tokens = (given) => (given === undefined ? undefined : Number(given));
      return planResult(await planContext({
        studioRoot: studio, host: piSessions, projectId: project, sessionId, branchId: branch, cutoffEntryId: at,
        directives: [...lock.map((id) => ({ id, mode: "lock" })), ...exclude.map((id) => ({ id, mode: "exclude" }))], budget: { window: Number(budget), fixed: tokens(fixed), reserve: tokens(reserve), margin: tokens(margin) },
      }));
    },
  },
  "session note": {
    operands: 1, needs: ["studio"], may: ["project", "node", "entry", "quote", "text", "kind", "state", "follow-up", "no-follow-up", ...Object.values(LINK_OPTIONS), "apply"],
    check([id], { node, entry, quote, kind = "none", state = "proposed", "follow-up": later, "no-follow-up": done, ...options }) {
      const isNew = isId("session", id);
      const isPlaced = node !== undefined ? entry === undefined && quote === undefined : entry !== undefined && quote !== undefined;
      const links = Object.values(LINK_OPTIONS).map((name) => options[name] ?? []);
      return (isNew ? isPlaced : isId("note", id) && [node, entry, quote].every((one) => one === undefined)) && [...NOTE_KINDS, "none"].includes(kind) && NOTE_STATES.includes(state) && !(later && done)
        && links.every((ids) => (ids.length === 1 && ids[0] === "none") || ids.every((one) => isId("note", one)));
    },
    run: ([id], options) => writeNote(id, options),
  },
  "session notes": {
    operands: 1, needs: ["studio"], may: ["project", "branch"],
    check: ([session]) => isId("session", session),
    async run([sessionId], { studio, project = null, branch }) {
      const notes = await readNotes({ studioRoot: studio, host: piSessions, projectId: project, sessionId, branchId: branch });
      return { code: 0, json: { notes }, lines: notes.length > 0 ? notes.flatMap(noteLines) : ["There is no note."] };
    },
  },
  "session delete-note": {
    operands: 1, needs: ["studio"], may: ["apply"],
    check: ([note]) => isId("note", note),
    async run([noteId], { studio, apply }) {
      const deletion = await deleteNote({ studioRoot: studio, noteId, by: "human", apply });
      const { status, isWritten, note } = deletion;
      const lines = status === "unchanged" ? ["It was deleted before. Nothing changed."] : [
        `${isWritten ? "Deleted for good" : "This would delete for good"}: the note with ${count(note.revisions, "revision")}${note.referredBy > 0 ? `. ${count(note.referredBy, "other note")} will no longer name it` : ""}.`,
        "Backups you made before still hold it, but restoring one does not bring it back.", ...(isWritten ? [] : [PREVIEWED]),
      ];
      return { code: 0, json: { deletion }, lines };
    },
  },
  "session search": {
    operands: 1, needs: ["studio"], may: ["project", "session", "branch", "limit", "cursor"],
    check: (_, { session, branch, limit = "1" }) => (branch === undefined || session !== undefined) && /^[1-9]\d{0,8}$/.test(limit) && Number(limit) <= MAX_HITS,
    async run([query], { studio, project = null, session, branch, limit, cursor }) {
      const result = await searchSessions({ studioRoot: studio, host: piSessions, projectId: project, query, sessionId: session, branchId: branch, limit: limit && Number(limit), cursor });
      const { hits, next, unsearched } = result;
      return {
        code: 0, json: { result },
        lines: [
          ...(hits.length > 0 ? hits.flatMap(hitLines) : ["Nothing was found."]), ...(unsearched.length > 0 ? ["Not searched, or not all of it:", ...unsearched.map(({ sessionId, reason }) => `  ${sessionId}  ${UNSEARCHED[reason]}`)] : []),
          ...(next ? [`There may be more. Add: --cursor ${next}`] : []),
        ],
      };
    },
  },
  "task create": {
    operands: 0, needs: ["from", "project", "studio"], may: ["apply"],
    run: async (_, { studio, project, from, apply }) => taskChangeResult(await createTask({ studioRoot: studio, projectId: project, by: "human", task: await readTaskFile(from), apply }), "Written down."),
  },
  "task revise": {
    operands: 1, needs: ["from", "revision", "studio"], may: ["project", "apply"], check: isTaskChange,
    run: async ([taskId], options) => taskChangeResult(await reviseTask({ ...changeOptions(taskId, options), task: await readTaskFile(options.from) }), "Written down."),
  },
  "task ready": {
    operands: 1, needs: ["revision", "studio"], may: ["project", "apply"], check: isTaskChange,
    run: async ([taskId], options) => taskChangeResult(await releaseTask(changeOptions(taskId, options)), "Released. Nothing runs yet. To begin: studio task claim"),
  },
  "task cancel": {
    operands: 1, needs: ["revision", "studio"], may: ["project", "apply"], check: isTaskChange,
    run: async ([taskId], options) => taskChangeResult(await cancelTask(changeOptions(taskId, options)), "Cancelled."),
  },
  "task delete": {
    operands: 1, needs: ["revision", "studio"], may: ["apply"], check: isTaskChange,
    run: async ([taskId], options) => taskDeletionResult(await deleteTask(changeOptions(taskId, options))),
  },
  "task show": {
    operands: 1, needs: ["studio"], may: ["project", "yaml"],
    check: ([task]) => isId("task", task),
    async run([taskId], { studio, project = null, yaml }) {
      const task = await readTask({ studioRoot: studio, projectId: project, taskId });
      const { projectId, revision, state, content, dependents } = task;
      return {
        code: 0, json: { task }, lines: yaml ? [taskFileOf(content).trimEnd()] : [
          `${taskId}  revision ${revision}, ${state}  ${projectId}`, ...taskLines(content), ...openLines(task),
          ...(dependents.length > 0 ? listed("Tasks that depend on this one", dependents.map((other) => `${taskName(other)}  ${other.state}`)) : []),
        ],
      };
    },
  },
  "task list": {
    operands: 0, needs: ["studio"], may: ["project"],
    async run(_, { studio, project = null }) {
      const tasks = await listTasks({ studioRoot: studio, projectId: project });
      return { code: 0, json: { tasks }, lines: tasks.length > 0 ? tasks.map((task) => `${taskName(task)}  ${task.state}, revision ${task.revision}${project === null ? `  ${task.projectId}` : ""}`) : ["There is no task."] };
    },
  },
  "task order": {
    operands: 0, needs: ["project", "studio"], may: [],
    async run(_, { studio, project }) {
      const order = await orderTasks({ studioRoot: studio, projectId: project });
      const { ready, later } = order;
      return {
        code: 0, json: { order },
        lines: [...(ready.length > 0 ? ["Could be started now, the first one first:", ...ready.flatMap((task) => [`  ${taskName(task)}`, ...openLines(task).map((line) => `    ${line}`)])] : ["Nothing could be started now."]), ...(later.length > 0 ? ["Not yet:", ...later.flatMap(listedTaskLines).map((line) => `  ${line}`)] : [])],
      };
    },
  },
  "task claim": {
    operands: 0, optional: 1, needs: ["studio"], may: ["project", "revision", "commit", "unmerged", "apply"],
    check: ([task], { project, revision }) => (task === undefined ? project !== undefined && revision === undefined : revision !== undefined && isTaskChange([task], { revision })),
    run: async ([taskId], { studio, project = null, revision, commit, unmerged, apply }) => claimResult(await claimTask({ studioRoot: studio, store: openDiskStore(studio), projectId: project, taskId, revision: revision && Number(revision), by: "human", commit, unmerged, apply })),
  },
  "task collect": {
    operands: 1, needs: ["studio"], may: ["project", "apply"], check: isAttempt,
    run: async ([attemptId], { studio, project = null, apply }) => collectingResult(await collectResult({ studioRoot: studio, projectId: project, attemptId, by: "human", apply })),
  },
  "task changes": {
    operands: 1, needs: ["studio"], may: ["project", "file"], check: isAttempt,
    run: async ([attemptId], { studio, project = null, file }) => changesResult(await readChanges({ studioRoot: studio, projectId: project, attemptId, path: file })),
  },
  "task review": {
    operands: 1, needs: ["studio"], may: ["project", "criterion"], check: (operands, { criterion = [] }) => isAttempt(operands) && criterion.length <= 1,
    run: async ([attemptId], { studio, project = null, criterion: [name] = [] }) => reviewResult(await readReview({ studioRoot: studio, projectId: project, attemptId }), attemptId, name),
  },
  "task check": {
    operands: 1, needs: ["digest", "studio"], may: ["project", "criterion", "apply"], check: isAttempt,
    run: ([attemptId], { studio, project = null, digest, criterion, apply }) => untilStopped(async (signal) => checkingResult(await checkResult({ studioRoot: studio, projectId: project, attemptId, digest, criteria: criterion, by: "human", apply, signal }))),
  },
  "task judge": {
    operands: 1, needs: ["digest", "criterion", "studio"], may: ["project", "passed", "failed", "note", "apply"], check: (operands, { criterion, passed = false, failed = false }) => isAttempt(operands) && criterion.length === 1 && passed !== failed,
    async run([attemptId], { studio, project = null, digest, criterion: [criterionId], passed = false, note, apply }) {
      const judging = await judgeCriterion({ studioRoot: studio, projectId: project, attemptId, digest, criterionId, isPassed: passed, note, by: "human", apply });
      return { code: 0, json: { judging }, lines: [...resultHead(judging.result), ...judging.standings.flatMap(criterionStandingLines), judging.isWritten ? "Written down." : `You would say that ${criterionId} has ${passed ? "passed" : "failed"}. ${PREVIEWED}`] };
    },
  },
  "task accept": {
    operands: 1, needs: ["revision", "digest", "studio"], may: ["project", "apply"], check: isDecision,
    run: async ([attemptId], options) => decidingResult(await acceptResult(decisionOptions(attemptId, options)), ({ isWritten, standings }) => [...(hasRunCheck(standings) ? [NO_NUMBERS] : []), `${isWritten ? "Accepted. " : ""}Your branch and files stay as they are. To see how it fits: studio task merge-preview ${attemptId}`]),
  },
  "task send-back": {
    operands: 1, needs: ["revision", "note", "studio"], may: ["project", "digest", "go-on", "apply"], check: isDecision,
    run: async ([attemptId], { note, "go-on": goesOn = false, ...options }) => decidingResult(await sendBack({ ...decisionOptions(attemptId, options), note, goesOn }), sentBackLines(goesOn)),
  },
  "task take-up": {
    operands: 1, needs: ["revision", "digest", "studio"], may: ["project", "apply"], check: isDecision,
    run: async ([attemptId], options) => decidingResult(await takeUpResult(decisionOptions(attemptId, options)), () => ["It is up for review, for the task as it says now."]),
  },
  "task merge-preview": {
    operands: 1, needs: ["studio"], may: ["project"], check: isAttempt,
    run: async ([attemptId], { studio, project = null }) => mergeResult(await previewMerge({ studioRoot: studio, projectId: project, attemptId })),
  },
  "task attempts": {
    operands: 0, needs: ["studio"], may: ["project"],
    async run(_, { studio, project = null }) {
      const attempts = await listAttempts({ studioRoot: studio, projectId: project });
      return { code: 0, json: { attempts }, lines: attempts.length > 0 ? attempts.flatMap(attemptLines) : ["There was no attempt yet."] };
    },
  },
  "task attempt": {
    operands: 1, needs: ["studio"], may: ["project"], check: isAttempt,
    async run([attemptId], { studio, project = null }) {
      const attempt = await readAttempt({ studioRoot: studio, projectId: project, attemptId });
      return { code: 0, json: { attempt }, lines: [...attemptLines(attempt), ...snapshotLines(attempt.snapshot)] };
    },
  },
  "task run": {
    operands: 1, needs: ["model", "studio"], may: ["project", "apply"], check: isAttempt,
    async run([attemptId], { studio, project = null, model, apply }) {
      const request = { studioRoot: studio, store: openDiskStore(studio), projectId: project, attemptId, by: "human", host: await piHost(), model };
      return apply ? runStartResult(await startRun({ ...request, runner: RUNNER })) : runPreviewResult(await previewRun(request), model);
    },
  },
  "task stop": {
    operands: 1, needs: ["studio"], may: ["project", "apply"], check: isAttempt,
    run: async ([attemptId], { studio, project = null, apply }) => stoppingResult(await stopAttempt({ studioRoot: studio, store: openDiskStore(studio), projectId: project, attemptId, by: "human", apply })),
  },
  "task show-run": {
    operands: 1, needs: ["studio"], may: ["project"], check: isAttempt,
    run: async ([attemptId], { studio, project = null }) => runResult(await readRun({ studioRoot: studio, projectId: project, attemptId })),
  },
  "task approvals": {
    operands: 0, needs: ["studio"], may: ["project"],
    async run(_, { studio, project = null }) {
      const approvals = await listApprovals({ studioRoot: studio, projectId: project });
      return {
        code: 0, json: { approvals },
        lines: approvals.length === 0 ? ["Nothing waits for you."] : [...approvals.flatMap((command) => [...briefLines(command), ...(command.isOverdue ? [`  Its runner was last heard ${command.heardAt}.`] : [])]), "Look at all of one before you answer: studio task approval <operation>"],
      };
    },
  },
  "task approval": {
    operands: 1, needs: ["studio"], may: ["project"], check: isOperation,
    async run([operationId], { studio, project = null }) {
      const command = await readApproval({ studioRoot: studio, projectId: project, operationId });
      const answering = `  studio task answer ${operationId} --digest ${command.digest} --studio <root> --apply`;
      return { code: 0, json: { command }, lines: [...commandLines(command), ...(command.state === "waiting" ? ["To answer:", `${answering} --yes`, ...(command.marks.length > 0 ? [] : [`${answering} --yes-for-run`]), `${answering} --no`] : [])] };
    },
  },
  "task answer": {
    operands: 1, needs: ["digest", "studio"], may: ["project", "yes", "yes-for-run", "no", "note", "apply"], check: (operands, options) => isOperation(operands) && Object.keys(ANSWER_OPTIONS).filter((name) => options[name]).length === 1,
    async run([operationId], { studio, project = null, digest, note, apply, ...options }) {
      const answer = ANSWER_OPTIONS[Object.keys(ANSWER_OPTIONS).find((name) => options[name])];
      return answeringResult(await answerApproval({ studioRoot: studio, projectId: project, operationId, digest, answer, note, by: "human", apply }), answer);
    },
  },
  "task take-back": {
    operands: 1, needs: ["studio"], may: ["project", "apply"], check: isOperation,
    async run([operationId], { studio, project = null, apply }) {
      const { status, isWritten, command } = await takeBackApproval({ studioRoot: studio, projectId: project, operationId, by: "human", apply });
      return { code: 0, json: { takingBack: { status, isWritten, command } }, lines: [...commandLines(command), status === "unchanged" ? "There is nothing to take back. Nothing changed." : isWritten ? "Taken back. From now on you are asked again." : PREVIEWED] };
    },
  },
  "task give-up": {
    operands: 1, needs: ["studio"], may: ["project", "processes-gone", "apply"], check: isAttempt,
    run: async ([attemptId], { studio, project = null, "processes-gone": processesGone, apply }) => givingUpResult(await giveUpAttempt({ studioRoot: studio, store: openDiskStore(studio), projectId: project, attemptId, by: "human", processesGone, apply })),
  },
  "task reconcile": {
    operands: 0, needs: ["studio"], may: ["apply"],
    run: async (_, { studio, apply }) => reconcileResult(await reconcileAttempts({ studioRoot: studio, store: openDiskStore(studio), apply })),
  },
  "task remove-tree": {
    operands: 1, needs: ["studio"], may: ["discard", "apply"], check: isAttempt,
    run: async ([attemptId], { studio, discard, apply }) => treeRemovalResult(await removeAttemptTree({ studioRoot: studio, store: openDiskStore(studio), attemptId, by: "human", discard, apply })),
  },
  "task backup": {
    operands: 0, needs: ["to", "studio"], may: [],
    async run(_, { studio, to }) {
      const manifest = await backupTasks({ studioRoot: studio, to });
      return { code: 0, json: { manifest }, lines: [`Backed up and checked: ${manifest.sizeBytes} bytes, ${manifest.digest}. Keep the file and its .manifest.json together.`] };
    },
  },
  "task restore": {
    operands: 1, needs: ["replaced", "studio"], may: ["apply"],
    run: ([given], { studio, replaced, apply }) => fromBackup("execution", given, async (backup) => taskRestoringResult(await restoreTasks({ studioRoot: studio, backup, replaced, apply }))),
  },
  "task upgrade": {
    operands: 0, needs: ["to", "studio"], may: ["apply"],
    run: async (_, { studio, to, apply }) => upgradeResult(await upgradeTasks({ studioRoot: studio, to, apply }), "tasks"),
  },
  "task new-log": {
    operands: 0, needs: ["studio"], may: ["apply"],
    async run(_, { studio, apply }) {
      const { status, isWritten } = await beginNewTaskLog({ studioRoot: studio, apply });
      return {
        code: 0, json: { status, isWritten },
        lines: status === "unchanged" ? ["The log of the deleted tasks is there. Nothing changed."]
          : ["What was deleted before is not known any more, so an older backup, or this database if it is one, can bring it back. Look at: studio task list", isWritten ? "A new log begins." : PREVIEWED],
      };
    },
  },
  "workflow start": {
    operands: 0, needs: ["model", "project", "studio"], may: ["task", "from", "retries", "digest", "apply"],
    check: (_, { task = [], from, retries = "0", digest, apply }) => /^\d$/.test(retries) && Number(retries) <= MAX_RETRIES && task.every((text) => isId("task", namedTask(text).taskId) && (namedTask(text).name === undefined) === (from === undefined)) && (!apply || digest !== undefined),
    async run(_, { studio, project, model, task, from, retries = "0", digest, apply }) {
      const definition = from === undefined ? undefined : await readWorkflowFile(from);
      return workflowStartResult(await startWorkflow({ studioRoot: studio, store: openDiskStore(studio), projectId: project, by: "human", host: await piHost(), model, definition, tasks: task?.map(namedTask), retries: Number(retries), driver: DRIVER, digest, apply }), model);
    },
  },
  "workflow list": {
    operands: 0, needs: ["studio"], may: ["project"],
    async run(_, { studio, project = null }) {
      const workflows = await listWorkflows({ studioRoot: studio, projectId: project });
      return { code: 0, json: { workflows }, lines: workflows.length > 0 ? workflows.flatMap((workflow) => workflowLines(workflow, ["done", "cancelled"].includes(workflow.state) ? [] : workflow.steps.filter(waitsForPerson))) : ["There is no workflow."] };
    },
  },
  "workflow show": {
    operands: 1, needs: ["studio"], may: ["project"], check: isWorkflow,
    async run([workflowId], { studio, project = null }) {
      const workflow = await readWorkflow({ studioRoot: studio, projectId: project, workflowId });
      return { code: 0, json: { workflow }, lines: [...workflowLines(workflow), `Model: ${oneLine(workflow.model)}, with up to ${count(workflow.retries, "retry", "retries")} at each task after faults of the model or its server`] };
    },
  },
  "workflow continue": {
    operands: 1, needs: ["studio"], may: ["project", "again", "apply"], check: (operands, { again = [] }) => isWorkflow(operands) && again.every((task) => isId("task", task)),
    run: async ([workflowId], { studio, project = null, again, apply }) => continuingResult(await continueWorkflow({ studioRoot: studio, projectId: project, workflowId, by: "human", again, driver: DRIVER, apply })),
  },
  "workflow pause": {
    operands: 1, needs: ["studio"], may: ["project", "apply"], check: isWorkflow,
    async run([workflowId], { studio, project = null, apply }) {
      const { status, isWritten, workflow } = await pauseWorkflow({ studioRoot: studio, projectId: project, workflowId, by: "human", apply });
      return { code: 0, json: { pausing: { status, isWritten, workflow } }, lines: [...workflowLines(workflow), status === "unchanged" ? "Nothing changed." : isWritten ? "Paused. What runs goes on; to end that: studio task stop. To go on: studio workflow continue" : PREVIEWED] };
    },
  },
  "workflow cancel": {
    operands: 1, needs: ["studio"], may: ["project", "apply"], check: isWorkflow,
    run: async ([workflowId], { studio, project = null, apply }) => cancellingResult(await cancelWorkflow({ studioRoot: studio, store: openDiskStore(studio), projectId: project, workflowId, by: "human", apply })),
  },
  "workflow keep": {
    operands: 1, optional: 99, needs: ["project", "studio"], may: ["new", "target", "name", "description", "version", "partly", "digest", "apply"],
    check: (tasks, { new: isNew, target, digest, apply = false }) => tasks.every((task) => isId("task", task)) && !(isNew && target) && (target === undefined || (target.length === 1 && parseKey(target[0]) !== null)) && apply === (digest !== undefined),
    run: keepWorkflow,
  },
  "workflow use": { operands: 1, needs: ["project", "studio"], may: ["apply"], check: ([name]) => parseRelease(name) !== null, run: useWorkflow },
};
/** The options that are IDs, and of what. */
const ID_OPTIONS = { source: "source", library: "library", project: "project", reads: "project", branch: "branch", session: "session" };
const OPTIONS = {
  ...Object.fromEntries(["json", "preview", "irreversible", "verify", "all", "pin", "no-pin", "apply", "adopt", "restart", "follow-up", "no-follow-up", "yaml", "processes-gone", "discard", "yes", "yes-for-run", "no", "unmerged", "passed", "failed", "go-on", "new", "partly", "lost", "shared", "keep-folder", "drop-folder"].map((name) => [name, { type: "boolean" }])),
  ...Object.fromEntries(["name", "path", "root", "studio", "source", "allow", "reason", "kind", "library", "project", "reads", "expires", "entry", "slug", "description", "range", "mount", "mode", "digest", "to", "replaced", "at", "branch", "session", "node", "quote", "text", "state", "limit", "cursor", "budget", "fixed", "reserve", "margin", "from", "revision", "commit", "model", "note", "file", "retries", "attempt", "version", "license", "template"].map((name) => [name, { type: "string" }])),
  ...Object.fromEntries(["feature", "target", "criterion", "include", "task", "again", "lock", "exclude", "also", "leave-out", "into", ...Object.values(LINK_OPTIONS), ...CHOICES].map((name) => [name, { type: "string", multiple: true }])),
};

function readCommandLine(args) {
  try {
    const { values: { json = false, ...options }, positionals } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
    const words = Object.hasOwn(COMMANDS, positionals[0]) ? 1 : 2;
    const [name, operands] = [positionals.slice(0, words).join(" "), positionals.slice(words)];
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!command || operands.length < command.operands || operands.length > command.operands + (command.optional ?? 0) || operands.includes("") || Object.values(options).flat().includes("")) return null;
    if (command.needs.some((option) => options[option] === undefined) || Object.keys(options).some((option) => ![...command.needs, ...command.may].includes(option))) return null;
    if (Object.entries(ID_OPTIONS).some(([option, kind]) => options[option] !== undefined && !isId(kind, options[option]))) return null;
    if (command.check && !command.check(operands, options)) return null;
    return {
      json,
      async run() {
        // Everything below a mistyped path would be made as if it were a new Studio.
        if (options.studio !== undefined && !command.isForAnyFolder) await readStudio(options.studio);
        return command.run(operands, options);
      },
    };
  } catch {
    return null;
  }
}

/** Runs one command. What it prints goes through `out` and `err`, a finished text at a time; the result is the exit code. */
export async function main(args, { out, err }) {
  const request = readCommandLine(args);
  if (!request) {
    err(`${USAGE}\n`);
    return 2;
  }
  try {
    const { code, json, lines } = await request.run();
    out(visible(`${request.json ? JSON.stringify({ ok: code === 0, ...json }, null, 2) : lines.join("\n")}\n`));
    return code;
  } catch (error) {
    // The public form only: the cause may hold paths of this machine.
    const known = toStudioError(error).toPublic();
    if (request.json) out(visible(`${JSON.stringify({ ok: false, error: known }, null, 2)}\n`));
    else err(visible(`${errorText(known)}\n`));
    const isOwnFile = known.code === "INVALID_SCHEMA" && ["Task", "Workflow"].includes(known.details.documentType);
    return isOwnFile || ["IDENTITY_CONFLICT", "DIRTY_CONFLICT", "PLAN_INVALID", "UNSATISFIABLE"].includes(known.code) ? 1 : 3;
  }
}
