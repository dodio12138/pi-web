# Studio (fork only)

Files: `app/api/studio/**`, `lib/studio-settings.ts`, `lib/studio-http.ts`, `lib/studio-service.ts`, `lib/studio-skills.ts`, `lib/studio-session.ts`, `lib/studio-context.ts`, `lib/studio-context-child.ts`, `lib/studio-tasks.ts`, `lib/studio-tasks-child.ts`, `lib/studio-task-moments.ts`, `lib/studio-keep.ts`, `lib/studio-workflow.ts`, `lib/studio-backup.ts`, `lib/studio-job.ts`, `lib/studio-backup-job.ts`, `lib/studio-doctor.ts`, `lib/studio-doctor-job.ts`, `lib/studio-commands.ts`, `lib/studio-trouble.ts`, `lib/studio-seen.ts`, `lib/studio-child-log.ts`, `lib/studio-lock-file.ts` and its other callers (`app/api/files/[...path]/route.ts`, `lib/html-preview.ts`, `lib/text-edit-write.ts`, `lib/git-changes.ts`, `lib/subagent-input.ts`). The engine is `packages/studio-core` (its README, and the ADRs below `docs/architecture/`); the reasons for this part are in `docs/architecture/ui/adr/0035-studio-in-pi-web.md` (routes), `0036-studio-tab.md` (the tab, `components/studio/`), `0037-skills-for-pi.md` (sessions), `0043-context-view.md` (the view of the open chat) and `0045-notes-in-the-view.md` (writing notes in it), and for tasks in `docs/architecture/m4/adr/0067-tasks-on-the-screen.md` to `0069-done-once.md`, and for what goes into the library in `docs/architecture/m5/adr/0070-from-a-project-into-the-library.md` to `0072-keeping-on-the-screen.md`, for how chats and tasks know each other in `0074-chats-and-tasks.md`, for the list of all projects in `0075-all-projects.md`, for the way from nothing in `0076-the-way-from-nothing.md`, for backing up the whole Studio in `docs/architecture/m6/adr/0077-the-whole-studio.md`, for bundles and templates in `0078-bundles-and-templates-on-the-screen.md`, for several tasks at once and workflows in `0079-several-tasks-and-workflows.md`, for whether all of it is sound in `0080-is-the-studio-sound.md`, for what a backup may decide in `0081-what-a-backup-may-decide.md`, for Studios of earlier versions in `0082-studios-of-then.md`, for the guide and the help of the command line in `0083-the-guide-and-help.md`, and for projects and workflows from somebody else in `0084-a-project-from-somebody-else.md`.

Nothing of this goes upstream: keep changes to files that upstream owns as small as they are.

## Off means absent
- The switch is `pi-web-studio.json` in the agent directory, never pi's `settings.json`. No file is off; a damaged one is an error on every route and is never overwritten.
- While it is off no code of `packages/studio-core` may be loaded and no file or directory made; every route but `settings` and `backup` answers 404. `lib/studio-service.ts` is the only file that imports the package at run time, with `import()` inside `loadCore()`. Elsewhere use `import type`. `app/api/studio/off.test.mjs` holds it.

## Routes
- A route is one line: `answerStudio(request, studioIsOn, work)`. It checks the request, then the switch, then the body, and turns whatever is thrown into `{ error: { code, message, details } }`. The table from code to status is in `lib/studio-http.ts` and nowhere else. A preview that does not resolve is 422 whatever its code.
- `cwd` goes through `projectFolder()`, which is the explorer's own check for a folder it writes to. Every call into the package gets that folder as `at`, so a worktree works and the place where the project is registered, which nobody may have allowed here, is never touched instead.
- The Studio's path comes from the settings only. No answer but the settings' own, those of `backup` and `doctor`, that of `open` in `projects`, and `command` of a stuck task, holds a path of this machine: do not pass on `project.root` or `previousRoot`. The tests look for one in every answer.
- `apply` must be said in `bind`, `unbind` and `select`; a request without it is refused, not taken for a yes.
- Never pass `request.signal` to an apply: it ends, or is taken back, whether or not the page is still there. A page that lost the answer sends the same request again and gets `unchanged`.

## The tab (`components/studio/`)
- `AppShell` may import `studio-tab.ts` only; the panel and `studio.css` come with `next/dynamic`. While Studio is off the page asks for the settings once and nothing else. The browser gets types of `studio-core`, never its code.
- `StudioPanel` keys everything by the open chat's folder (`projectTrustCwd`), so no state of one project can reach another. Keep new state below that key.
- What a rule decides (what waits, conflict rows, which choices still fit, the words for an error) is in `studio-view.ts` as plain functions with tests. A new error code gets a key there, or is shown as Studio says it.
- Whether something waits is known only from a preview, never from the overview alone. A preview takes seconds with hundreds of applied files: show what was known before, and never let it be applied. `Apply` sends the digest of the preview that belongs to the choices on the screen.
- A running apply lives in `studio-runs.ts`, outside the components and in `sessionStorage`; do not tie it to the tab.
- Focus: name the element with `data-studio-focus` and call `focusOn(name)`; it waits until the element is on the page. Buttons that a person has just pressed get `aria-disabled`, not `disabled`, which would drop the focus. Escape goes one step back and must be marked as handled, or it stops the agent.
- The pixel skin has one size of text, 12px without bold: a rule at the end of `studio.css` sets it for the whole tab, with its square lamps and ruled gauge. A new row that is a button with an icon goes into the exceptions of the hover rule in `app/skin-pixel.css`, or the whole row lights up. Look at a new part with `pi-skin` set to `pixel`, too.
- The top bar's labels go below 950 px, and below 1030 px while Studio's button is there. Measure again when a label changes.

## Skills in a session
- `createStudioExtension()` is an inline extension of every session but Chat only. pi asks its `resources_discover` handler at each start and reload, so nothing else has to know when Skills change. It is listed last: its `tool_call` handler must see the path that other handlers leave.
- `studioSkills(cwd)` is the only way to the applied Skills. It never throws and never takes longer than 10 seconds; what is left out goes into `note`, which the session shows and `/api/skills` puts among its diagnostics. It does not look at trust: the caller asks first (`ctx.isProjectTrusted()`, `getProjectTrustStatus().trusted`).
- `readAppliedSkills()` compares every byte with the release in the Studio's store. Do not hand out a directory below `.studio/resources/` that it did not name, and do not skip the comparison to be faster.
- A subagent with `load_skills: false` gets the extension with `loadSkills: false`, because pi's `noSkills` keeps what an extension provides.
- An open chat keeps its Skills until a reload. After a second apply the directories it knows are gone.

## The lock file
- A project's lock is a POSIX lock on `.studio/write-lock.sqlite`, held by this process while it applies. Closing any other handle of that file in this process releases it (M2-ADR-0030). So code that opens a file of a project by a path from outside asks `isStudioLockFile()` first, with links resolved. Child processes may open it. For pi's `read`, `edit` and `write` the session's extension asks, with the path as pi's `read` would find it; a new built-in tool that opens files in this process belongs into `OPENING_TOOLS`. Tools of other extensions are not covered.

## The view of the open chat
- `packages/studio-core/src/context/` never runs in this process. `runContext()` in `lib/studio-context.ts` starts `lib/studio-context-child.ts` for one request, with limits, and kills it with the request. Whatever writes for a person (`add` and the notes) gets no signal.
- The child runs from source in `next dev` and in tests, and as `.next/server/studio-context.js` in a build, which `next.config.ts` adds as a webpack entry. So it imports relative files with their extension, and neither `@/` nor anything of Next.js. Nothing in the server may import it but its types.
- It prints one JSON to stdout and nothing else. Exit code 0 is an answer and 3 Studio's public error; anything else goes to the server's log.
- The browser names a chat by Pi's ID and an entry by its ID, and `sessionFile()` checks that the chat ran in the folder. Every question is asked for that folder's project. A chat of another project is only taken after a second request with `move`.
- The page gets a line for each entry and never a graph. What belongs to one entry comes when it is opened, or with the next plan (`open`).
- `shownLeafId` of the toolbar feed says how far the chat is shown. Not `branchActiveLeafId`, which an append leaves behind.
- What a person locks or leaves out is state of `StudioContext` and stored nowhere. Two that contradict each other are an error to Studio, so `pick()` drops the older.
- The list draws only the rows in view, by arithmetic: every row has the height `--studio-row` of `studio.css`, and one of them may be open. The focused row stays drawn.
- Numbers are upper ends with a "~", hatched and dashed. What a provider counted belongs into the chat's own ring only.

## Notes in the view
- One press on a flag writes a confirmed note, and the next opens its form. A flag stands for the note of its place, and `heldAt()` says which; no other mark may say the same thing beside it. Nothing shows as decided before Studio has answered.
- What is being written lives in `studio-notes.ts`, outside the components and in `localStorage`, by the note's ID. A draft goes away only when it is clean and a view has the note (`dropClean`), or when the person throws it away. A new way to close, move or redraw something must not touch it.
- The page makes up the ID of a new note and sends the revision that it showed (`expected`), so any request can be sent again. Never drop either, and never write over a newer revision without showing what it says: `meet()` decides.
- The page sends only what changed, and links as `add` and `remove`: a note can name others on a branch that the page does not see.
- An answer to a write has the new view with it, and `accept()` takes it in the place of a question that is on its way.
- `by: "human"` is said by `writeNote()` in the child. It is a claim, not a proof: any program that reaches the route can make it.
- The words of a note may be in no error and no log. `logOf()` in the child leaves out the message of what was not foreseen.
- Deleting for good: `deleteNote()` asks for the owner only, so `writeNote()` first looks for the note among those of this chat and project. Enter must not delete.

## Tasks on the page
- `packages/studio-core/src/execution/` never runs in the server's process. `askStudioTasks()` in `lib/studio-tasks.ts` keeps one `lib/studio-tasks-child.ts` as long as somebody asks ([ADR 0068](../architecture/m4/adr/0068-a-process-for-tasks.md)): loading its code takes longer than anything that it is asked for. The server alone decides when it goes. Work that goes on after its answer says `working`, or it is ended in the middle.
- Four programs are webpack entries of `next.config.ts`: this child, that of the chat, and `studio-workflow.mjs` and `studio-run.mjs`, which outlive Pi Web. In a build each is one `.js` file in `.next/server`; the driver finds the runner beside itself. So a new import in any of them has to work from source and from a bundle, and `new URL(…, import.meta.url)` does not. After a change there run `e2e/studio.mjs` with `E2E_SERVER_MODE=start` in a copy that was built.
- `momentOf()` in `lib/studio-task-moments.ts` is the only place that says where a task stands for a person, and whether it waits for them. The list, the page of a task and the number on the Studio button go by it. A new `StepWhy` needs a moment there and words in `components/studio/task-view.ts`.
- `list` is asked for every few seconds: `readOverview()` may use no process, Git or file of the project.
- No answer names a place on this machine, but for what the person or the agent wrote, and `command` in the answer to `task`: the whole line for a task that is stuck, which `lib/studio-commands.ts` makes. A new `StepWhy` needs an entry there, and `lib/studio-commands.test.mjs` tries it. `Operation.folder`, its environment, `Attempt.path`, `Subject.command.folder` and the `-C` of a merge command stay in the child.
- Every decision goes through `sendOrder()` with an ID, and through `doOnce()` in the child ([ADR 0069](../architecture/m4/adr/0069-done-once.md)): the ID is written with the first change. Carry the revision, digest or attempt that the person has seen; without one the order must not exist. An error that means "no answer" has the code `CANCELLED`, or the page takes it for a refusal.
- `assertFromPage()` keeps out what does not say that it comes from the page. It proves nothing, and no text may claim that only a person can answer.
- What may cost money says so before the press, with the model and the most it may use. Accepting starts nothing that was not agreed to when all of it was begun: see "Several tasks and workflows".
- What is typed lives in `task-form.ts` by the task's, attempt's or question's ID, and goes away only when it was sent or thrown away. The form must give back a task that nobody changed exactly as it was, with the order of its criteria.
- `studio-watch.ts` is the only one that asks again and again. It is in the first load of the page, by way of `studio-tab.ts`; keep it small.
- A question's answers stand after all of the command, are dead for half a second, and never take the focus by themselves.

## Chats and tasks
- The folder of a run is told by its name (`runFolderOf()` in `lib/studio-run-folder.ts`, [ADR 0074](../architecture/m5/adr/0074-chats-and-tasks.md)): the page and the server ask the same function, also with Studio off and after the work tree has gone. Whoever moves or renames the work trees of `execution/work-tree.ts` changes it, too; `app/api/studio/task-links.test.mjs` compares with a real run.
- No agent of this server works in such a folder, and its session file and files are not written: `assertNoStudioRun()` stands in `startRpcSession()`, `setRpcSessionTools()` and the rename; the fork route, `deleteSessions()` and `resolveManagedDirectory()` have a check of their own. A new way to start a session, to write a session file without a wrapper, or to change a file in a project's folder needs one as well. Hiding a button is not enough.
- The way on is "Continue in another folder": a copy in the person's own folder is an ordinary chat, although it holds the `studio-run` entry. So do not go by that entry.
- The page opens no stream and renews no lease for such a chat, because both start a wrapper; `useAgentSession` reads the file again every 5 seconds instead. `readOnlyBar` of `ChatWindow` stands in the composer's place and takes away whatever would write.
- In `AppShell` everything of Studio goes by `studioCwd`, the project's folder also while a run's chat is open. Do not give the tab `projectTrustCwd`.
- `studio-ask.ts` is how the rest of the page asks the tab for something. The view of the tasks takes it, once; a passage always becomes a draft of its own.
- Where a task is from (`TaskOrigin`) stands in the JSON of its first revision, beside what the task says and never in `TaskContent`. It is no contract and no part of the handoff.
- A refusal that comes as an answer of the engine (`status: "refused"`) has to become an error in the child, or the page takes it for done and drops the draft.

## All projects
- `POST projects` ([ADR 0075](../architecture/m5/adr/0075-all-projects.md)) is the only route that tells of more than one project. It takes no `cwd`, and `listProjects()` and `readOverviews()` behind it take no project to ask for and refuse `STUDIO_ATTEMPT`. Never let a route or tool of one project use them.
- The numbers come from `rowsOf()` in `lib/studio-tasks-child.ts`, as those of `list` do. Do not count anything another way.
- `counts` is asked again and again: it may touch no project's folder, which can lie on a disk that does not answer. `list` reads each `project.yaml` and is asked for once, when the list opens.
- A registered folder is not an allowed one. Its path goes to the page only by `open`, after a press, and the page opens it through `/api/cwd/validate` like any other (`openStudioProject()` in `AppShell`).
- `openStudioProject()` takes the chat that was open there last only if it ran in that very folder: one of another work tree would lead to a tab without tasks.
- The number on the button is of the open project, the dot of the others. `studio-projects.ts` says when there is one: a question until it is answered, anything else until it was seen. It is in the first load of the page; keep it small.
- `StudioFolder` begins anew in another folder, so where one arrives is asked for with `askStudio()`, a frame later, because a new chat takes the caret first.

## The way from nothing
- Guidance is the empty state and the next button where one stands ([ADR 0076](../architecture/m5/adr/0076-the-way-from-nothing.md)): no tour, no list of steps, no sample content. A new state in which there is nothing to show needs one button that puts right what its sentence says. "Try again" is only for what another try can change.
- One solid button on a page. `next()` of `e2e/studio-fixtures.mjs` waits for exactly that, so a second one fails the walk.
- Settings lie over the tab and give no focus event when they close. What they can change comes by a prop (`modelsKey`) or by the Studio's folder in the key of `StudioFolder`; `changeStudioSettings()` forgets what was known of the Studio before.
- `chat.isCovered` is true whenever the panel lies over the chat: on a phone, below `SPLIT_PANEL_MIN_WIDTH`, and drawn out. Whatever shows something in the chat calls `uncoverChat()` in `AppShell`.
- The panel can be 300 px wide (`RIGHT_PANEL_MIN_WIDTH`), narrower than a phone, and its header does not scroll.

## Into the library
- `registry/keep.ts` does it in two steps: `lookAtFiles()` reads and writes nothing, `publishFiles()` publishes exactly the entries that come back, or answers PLAN_STALE. What is published and is neither a file nor a word on the page goes into `basis`; a new field of that kind goes into `restOf()`, or it can change unseen.
- Nothing is written into the project: no `resource.yaml` and no draft. The draft is `KeepDraft` in the browser (`keep-form.ts`), kept like that of a task.
- A resource's ID and version make a publication one of a kind, so the same request may be sent again without a request ID. `publishFiles()` looks for the release before it looks at the project.
- It runs in the tasks' process, by `lib/studio-keep.ts`. A look gets the request's signal; a publication never does.
- What Git knows comes from `execution/kept-files.ts`, and so do the files of an accepted result, which stand in a temporary folder only while `work` runs. The registry does not start Git.
- `text-scan.ts` says where something stands and never what. A rule that keeps a file out has no way around it on the page, so it needs a pattern that is hardly ever wrong. No text may say that something holds no secret.
- `ownSource()` makes the person's library with the first publication. It must not be called for anything but a press on that button, and never makes one after an approval was withdrawn.
- `stateOf()` decides what is missing, whether anything is new, and which version is proposed. The page asks for all that is missing at once.

## The whole Studio
- `packages/studio-core/src/backup/` copies all that a Studio holds into a new folder, and makes a new Studio of that ([M6-ADR-0077](../architecture/m6/adr/0077-the-whole-studio.md)). Whatever is new below a Studio's folder goes into `inventory.ts`: into `KNOWN`, and if nobody can make it again also into one of the two lists and into `placeOf()`. Otherwise a backup names it as unknown and leaves it out.
- The order in there keeps a backup whole while others write: what refers to something is copied before that is listed. No list may be made earlier than it is needed.
- A backup is one only by the last line of its list. Nothing may write a list before the content was read back, and nothing may finish one that was left.
- A backup comes from outside. No path of it is used before `placeOf()` knows it, and only files that the list names are opened. One record that is damaged costs its whole group, or a revoked release comes back as a good one.
- What is taken back somewhere (deleted, revoked, withdrawn) has to be carried over in `carryOver()` of `restore.ts`, and what could go on by itself has to end in `layToRest()`.
- It runs in a process of its own, by `runStudioJob()`, and never with the request's signal. How it stands is in `lib/studio-backup-job.ts`, not in the page. There is one at a time, in a slot of `lib/studio-job.ts`.
- The route answers while Studio is off, because one who has lost the Studio has nothing to switch on; before a folder is picked it loads nothing. A new action has to keep that; `off.test.mjs` asks.
- Nothing is switched over to a restored Studio but by the person's press, and that two must not be used is said where there are two.

## Is it sound
- `packages/studio-core/src/doctor/` looks at a whole Studio and writes nothing, not even beside a database ([M6-ADR-0080](../architecture/m6/adr/0080-is-the-studio-sound.md)). So it may use neither `keptExecution.read()` nor whatever calls it: read by `lookIntoDatabase()`, and hand the rows on. `doctor.test.mjs` compares every byte, inode and time.
- It has no rules of its own about what is sound: ask the reader that the work itself uses, catch what that throws, and go on.
- A new kind of finding goes into `FINDINGS`, into `FOUND` of `studio-cli.mjs` and into `WORDS` of `components/studio/doctor-view.ts` with six languages, and into the table of `doctor.test.mjs` or `doctor-projects.test.mjs`, which does exactly what the finding says and looks again. Advice that was not followed there is no advice.
- `docs/architecture/m6/items.md` names tests by their very names, and `items.test.mjs` compares. Whoever renames, removes or skips one changes that page as well, and judges the item anew.
- `scripts/demo.mjs` (`npm run demo`) is the demonstration of the specification, with processes that a person could start. Its attempts go on alone: whatever stops it has to end them (`endAll()`).
- What is only in the middle of something is no damage. Ask `isLocked()` where a lock says so; everything is looked at twice anyway. `isLocked()` closes a handle of the lock file, so never call it in a process that may hold that lock.
- Records only grow, so what something else speaks of and is not there was lost: `lostReleases()` in `library.ts`, and `compareLogs()` in `backup/lost.ts` against the last backup. A log that a person may begin anew (`new-log`) is no loss.
- Names of what is kept aside come from `Remedies.free()` in `doctor/remedies.ts` and from nowhere else, and the order from `inOrder()` in `findings.ts`: each command has to succeed when all are done from top to bottom, also the second time that something breaks.
- A database or a backup may come from somebody else ([M6-ADR-0081](../architecture/m6/adr/0081-what-a-backup-may-decide.md)). Whatever runs, writes, moves or removes at a stored place takes an `OwnPlace`, which only `ownPlace()` gives; do not cast to it. What a restored database could still make happen by itself ends in `layToRest()`. No finding offers a command from a backup but through `Remedies.backup`, which is null unless its seal is the one that was noted. Names of files go behind `--` in a printed command.
- It mends nothing. A repair goes into the command that it belongs to, and never guesses.
- The settings learn of damage from what is read anyway: `learnFrom()` in `lib/studio-http.ts` and `lib/studio-trouble.ts`. No route may look for damage by itself. The look runs only when a person presses for it, by `runStudioJob()`. The button stands with those of the backups (`onCheck`), or with the warning once damage was met, never in both.
- SQLite and Git do not always say that a disk is full. `isFull()` in `storage/room.ts` tells, where such an error is made; the words "disk is full" have to reach the person.
- `test/support/disks.mjs` makes a small disk in memory that can be full, read-only or gone; on Linux only as root or on CI. Whatever is new and writes goes into the table of `full-disk.test.mjs`.

## Studios of earlier versions
- `packages/studio-core/test/fixtures/old/` holds Studios that the code of each accepted stage really made, with what it said about them ([M6-ADR-0082](../architecture/m6/adr/0082-studios-of-then.md)). `old-studios.test.mjs` and `old-databases.test.mjs` ask the same commands of today's program and compare every field: a field may be added, and none may change or go. When one fails, the change breaks what people have; do not make the fixtures anew.
- When a stage is accepted, or a database gets another version, add its commit to `STAGES` in `test/support/old-studios.mjs` and run `scripts/old-studios.mjs <stage>`. `old-maker.mjs` runs with the code of then: it may import nothing of today's.
- The paths in a fixture are replaced by others of exactly the same length, as SQLite needs. What has a digest over a path is sealed anew by `seals()`; a new record of that kind belongs there.
- `scripts/old-studios.mjs back` lets the old programs open what today's has worked in, as [going-back.md](../architecture/m6/going-back.md) says. Run it after a change of what is written, and keep that page true: an old program must read rightly or refuse.

## The guide and the command line
- `docs/studio.md` is for the person who uses it: one page, in Chinese, without words of the code ([M6-ADR-0083](../architecture/m6/adr/0083-the-guide-and-help.md)). Whoever changes a name or a step on the page changes it there. `lib/studio-guide.test.mjs` finds every 「…」 of it and of `going-back.md` among the Chinese texts and reads every command, those of the engine's README, too; `e2e/studio-guide.mjs` goes through its first hour in its order, each name asked for with `named("…")`.
- `COMMANDS` in `studio-cli.mjs` says all there is to say about a command. Its `forms` are the grammar and the only place where an operand or option stands: `command-line.mjs` makes the parser, the list and `--help` out of them. A `<text>` that not everything may stand for goes into `SHAPES`, a meaning into `says` or `WORDS`; `check` is only for what a form cannot say.
- `writes` is a promise. `test/command-help.test.mjs` runs the example of every command that is not marked in a Studio with something of everything, and no byte may change.

## Several for the project
- Choosing in the library (M5-ADR-0073): `selection.ts` holds the rules, `useSelection.ts` the choice and the requests, `StudioSelection.tsx` the line under the list and the page. What goes together is only ever Studio's answer (`trySelection()` in `packages/studio-core/src/project/selection.ts`): never work out a dependency in the page.
- `POST select` without `apply` writes nothing and ends with the request; with it, it needs the digest of the trial that was shown, and does not end with the request. The answer before stays on the page while the next one is awaited, and nothing can be added from it.
- `verdictOf()` tells apart what cannot be, what cannot be had, a missing solver and no answer. A new way to fail must become one of these, and only `fits` can be added.
- The server keeps the last catalog that a trial has read (`CatalogMemory`) and uses it while the logs are the same. Only trials and adding use it, and one with problems is never kept.

## Bundles and templates
- [M6-ADR-0078](../architecture/m6/adr/0078-bundles-and-templates-on-the-screen.md). A bundle is a release that only has dependencies. `tryBundle()` in `project/bundle.ts` solves its parts without the project's bindings and lock, through the same `tryTogether()` as a choice for the project; do not give it the project's.
- `placedIn()` in `project/plan.ts` alone says what stands among the project's own files, the assets and templates of a bundle included. Whatever asks for that (`misplacedOf()`, `selection.ts`) goes by it and not by the mount of a binding.
- `template.yaml` and `bundle.yaml` hold `schemaVersion: 1` and are written by `layoutOf()` in `registry/keep.ts`. Nothing may read more out of them; what is to be known goes into the manifest.
- A look and a request speak of the paths in the project's folder. Only the `Layout` of a draft turns them into those of the package, on the way into the store. A path that goes back to the page (the license's file, what a new version is compared with) has to be turned round.
- In the page a bundle is a `KeepDraft` with `parts` in the place of files, so drafts, sending again and places are those of `useKeeps.ts`. Its parts are picked in the library's own list (`bundle` of `StudioLibrary`), and `useBundle()` gives them the shape of a choice, so that `StudioSelection.tsx` shows both.
- What the project has can be ticked, too. `withoutBound()` drops only what the project got since, and `NOT_READ` tells "not read yet" from "nothing".
- A template is used once: no row of it may offer an update.

## Several tasks and workflows
- [M6-ADR-0079](../architecture/m6/adr/0079-several-tasks-and-workflows.md). `task-choice.ts` says which tasks can be ticked and what comes along; whether they can begin is Studio's to say, by the plan of the page before the start. That page is `StudioTaskStart.tsx` for one and for several.
- `momentsOf()` tells the one at work from those in line, so it needs all tasks of a project; do not call `momentOf()` for a list. A task whose steps are all stopped in a workflow is not in it any more, for the page (`isFlowOver()`) and for a new start (`isGoingOn()`).
- Only an acceptance lets a workflow go on by itself (`goOnAfter()` in `lib/studio-tasks-child.ts`), and only one that is `idle`: never what was paused. A failure there is no failure of the acceptance.
- `packages/studio-core/src/execution/task-sets.ts` alone knows what a workflow of the library holds. Whatever a task gets as a new field has to be looked through in `findingsIn()`, or a secret leaves by it. No ID of a project may get into the files or the manifest.
- A workflow comes from outside. `readSet()` has checked all of it before anything is shown, and `seenContent()` in `lib/studio-workflow.ts` makes every character visible, for the task's own page as well (`words`; the form begins with `content`). Its commands are shown whole with their marks, never as a part of the words.
- A project never binds a workflow: it takes drafts. They are the person's; nothing may change them afterwards. Where they are from stands in the origin of their first revision (`SetOrigin`), beside that of a passage.
- In the page a workflow that is being kept is a `KeepDraft` with `tasks` in the place of files.

## Sessions in the Studio
- `packages/studio-core/src/context/` keeps which Pi session belongs to which project, and its events, in `.studio/db/context.sqlite` ([ADR 0038](../architecture/m3/adr/0038-sessions-in-studio.md)). Pi Web uses it only through the child process above; search, deleting sessions and backups of this database alone are on the command line only.
- It is authoritative: never drop, rebuild or recreate it. A new table is a new migration, and an existing database then has to be upgraded by the person (`session upgrade`) before it opens; `differences()` also runs on one that is not upgraded yet. A table that points at a session also belongs into `settle()`, or deleting fails its check. No virtual table: a search index goes into a rebuildable database of its own, and restoring refuses one here.
- What was taken out or deleted also stands in `.studio/local/sessions/` ([ADR 0039](../architecture/m3/adr/0039-deletion-and-backups.md)), because an older database may be put back. Reach the database only through `readContext()` and `changeContext()`: they bring it in line with that log first. Deleting writes the log before the database, taking out the database before the log.
- No old copy of the database may be put below `.studio/`: a deletion has to be gone from every file there.
- A new exported function of `context/` goes into the table of `test/context-access.test.mjs`.
- `studio-core` gets the host from the caller (`SessionHost`, implemented by `piSessions` in `packages/studio-adapter-pi`). Do not import the adapter in `src/`.
- What a session says about itself is computed on each request and stored nowhere ([ADR 0040](../architecture/m3/adr/0040-graph-of-a-session.md)): `graphOf()` is pure, and a node ID says where the node stands. Another way to split needs another `GRAPH_RULES`. No rule may give more than `proposal` and `proposed` to what an assistant wrote.
- Only a person's note says that something is decided ([ADR 0041](../architecture/m3/adr/0041-notes-and-search.md)). Its text may hold anything: never put it into an error or a log. Revisions are only added. What a note is superseded by, or conflicts with, is computed in `notesOf()` from what the caller sees, never stored.
- Search reads the files and keeps no index. Its rules stand beside those of the index in `storage/search-text.ts`; change both together.
- A plan of the next request ([ADR 0042](../architecture/m3/adr/0042-shadow-compiler.md)) is computed in `context/plan.ts` and stored nowhere. `plan-verify.ts` may not share a decision with it. Another order needs another `PLAN_RULES`, another way to count another `COUNTER_RULES`. Split an entry only when a directive or a note names it, or up to `MAX_IN_PIECES` that do not fit: splitting all takes seconds and gigabytes.
- What fills the room is said in [ADR 0046](../architecture/m3/adr/0046-choosing-with-little-room.md): a quarter for the newest, then the shared words for their size, then the newest again. A change there has to earn its place on both sets of the corpus and at many budgets, not at the three of the standard; `slowPlan()` in `test/support/plans-of-sessions.mjs`, ADR 0042 and the words of the reasons (six languages, `studio-cli.mjs`) follow it. Divide, but take no logarithm: the plan has to be the same bit for bit on every machine.
- `test/context-replay.test.mjs` holds the hard gates of M3 ([ADR 0044](../architecture/m3/adr/0044-replay-and-baselines.md)) and compares with the recorded plans of both sets, 144 in `fixtures/replay` and 96 in `fixtures/replay-2`. After a new `PLAN_RULES`, `GRAPH_RULES` or `COUNTER_RULES` record them anew with `scripts/context-replay.mjs corpus --write`, and again with `--corpus test/fixtures/replay-2`; without a new number a difference is a fault. `test/support/replay-gates.mjs` may use neither the compiler nor `verifyPlan`. Quality is only reported: write what is counted, and every change to the corpus, into the `manifest.yaml` of the set before a comparison, never after seeing one.
- What Pi sends is said by facts of the adapter's `contentOf()` (`isKeptBack`, `edit`, `firstKeptEntryId`, `fixed`) and compared with the SDK in `sdk-parity.test.mjs`. What cannot be quoted has a size there and never its text. A plan changes nothing: Pi still sends what it excludes.
- `sessionFor()` alone decides who may read a session. After reading the file, ask again. A grant between projects does not open one.
- A path stands in `sessions.path` only. `ListedSession.path` and `Assignment.folder` are for the person at the machine: no answer of a route may hold them.
- Were this ever to run inside Pi Web's process, the rule above for the lock file would have to cover `context.sqlite`, too: closing another handle of it in the same process drops SQLite's locks.

## Tasks in the Studio
- `packages/studio-core/src/execution/` keeps what a person wants done, and the attempts at it, in `.studio/db/execution.sqlite` ([ADR 0047](../architecture/m4/adr/0047-tasks.md), [0048](../architecture/m4/adr/0048-states-and-dependencies.md)). Pi Web uses it only through a process of its own, see above.
- It is authoritative, like `context.sqlite`, and both go through `storage/kept-database.ts` and `kept-copies.ts`: no way around `keptExecution.read()` and `change()`. A new table is a new migration; one that points at a task also belongs into `settle` of `execution/database.ts`, or deleting fails its check.
- `blocked` is computed and never stored. A step from one state to another goes into the one table of `task-rules.ts`, with who may take it; no command and no state that nothing can reach without saying so.
- Which fields void a release and a proof is said by `isSameContract()` alone. A new field of a task goes into `CONTRACT` or is left out on purpose; `test/task-rules.test.mjs` asks for each.
- `taskFor()` alone decides who may see a task. A new exported function of `execution/` goes into the table of `test/execution-access.test.mjs`.
- What a person agrees to is shown whole: never shorten a command, its directory or its time in a preview, and keep the mark in front of free text.
- One attempt at a time writes for a project. That stands in `WRITERS_PER_PROJECT` and nowhere else ([ADR 0049](../architecture/m4/adr/0049-claims-and-limits.md)). No Git, file or process inside of a transaction: write a row into the outbox, and do it in `steps.ts`, in a way that can be done again after a kill at any point. `test/support/attempt-worker.mjs` kills at each step.
- Git is started by `git()` in `execution/git.ts` only: it leaves out hooks, the file monitor, filters and the caller's `GIT_*`. Looking at a person's repository may not change a byte of it; `test/execution-trees.test.mjs` compares ([ADR 0050](../architecture/m4/adr/0050-work-trees-and-snapshots.md)).
- A work tree that has Git's index is never written anew, and nothing in one is deleted that is nowhere else, unless the person said so. A new kind of work belongs into `workIn()`.
- A lease that has run out proves nothing, and neither does a PID ([ADR 0051](../architecture/m4/adr/0051-leases-and-reconciling.md)). Only `fateOf()` and `standingOf()` say that a process is gone. What cannot be known goes to the person; do not make it "probably over".
- A process is let in by `startAttempt()` before it does anything. It writes a mark beside the work tree first, because the database may be an older one. Every process that is started for an attempt gets the `env` that it returns; `startRun()` gives it to the runner.
- Use that is not known is `unknown` and counts whole. Never show it as 0.
- A task's text may be in no error and no log. Stored revisions are not checked again when they are read: a rule that becomes stricter must not make old ones unreadable.

## Runs of an attempt
- `scripts/studio-run.mjs` is a process of its own that works on one attempt and outlives whoever started it ([ADR 0052](../architecture/m4/adr/0052-runs.md)). The core knows the host by `protocol/run.ts` only; `packages/studio-adapter-pi/src/runs.ts` is Pi. An attempt is run once, and nothing starts one again by itself.
- A session of a run finds nothing by itself: no extension, setting, MCP server, prompt or AGENTS.md, neither the project's nor the person's. Do not go back to `DefaultResourceLoader`, whose `no…` options leave some of it. What a run shall load is handed to it.
- No tool touches a file but with the hands of the gate ([ADR 0053](../architecture/m4/adr/0053-the-gate.md)). A new tool goes into `ACTIONS` and gets its work done by `Hands`; a new kind of action goes into `gate-rules.ts`. Pi's own `grep` reads past any gate, and Pi downloads it when it is missing. Whatever is not known is a no.
- Hands work one at a time, and a command alone: it could swap a folder between two looks. Do not take `inTurn` out of the gate.
- A path is judged by `realpath`, right before and right after it is opened. Never compare what the model wrote.
- What the agent is told comes from `handoffOf()` alone, which is pure ([ADR 0054](../architecture/m4/adr/0054-handoff.md)). Another word needs another `HANDOFF_VERSION`. Names of files and what is known of earlier attempts stay JSON; only the task's own text is the person's.
- Every request to a model passes `beforeRequest()` and is written down before it is sent ([ADR 0055](../architecture/m4/adr/0055-limits-and-ends.md)). Pi's cache warming and its HTTP client's own retries go another way, so they stay off. Use that the provider did not report is unknown; the estimate only decides when to stop.
- Events are only added, each with a key that is the same however often it is told. They name entries of Pi's session and repeat nothing of it, but for the path of the file that a tool has read or written. `nowIn()` in `overview.ts` makes the line "what it did last" of them; of a command only `firstWords()` may be shown there.
- An end is written by `endAttemptRecord()` alone, for the attempt, its run and its task. `finished` says that the session stopped by itself, and leads to `review`.
- `stopAttempt()` says "stopped" only after another look. A request to stop is a row that the runner looks for each second; a signal goes only to a process that is known by more than its PID, or that carries `STUDIO_ATTEMPT`.
- `test/support/fake-host.mjs` is a host without a model, and `run-worker.mjs` a runner with it that can be killed at each step. The real SDK is in `packages/studio-adapter-pi/test/run.test.mjs`. A test may ask no model but the one of `model-server.mjs`.

## Commands of a run
- A command is an `Operation` first ([ADR 0056](../architecture/m4/adr/0056-operations-and-approvals.md)). What is shown, stored and started is read from that one object, and what is started from the stored row. Never trim, join or prettify its text.
- `decide()` is the only place that allows. A mark (`marksOf()`) is help for the person and only ever makes more questions. Another value in `COMMAND_POLICY`, its patterns included, needs another version. No pattern may look for something after "anything": that is `Later` ([M6-ADR-0084](../architecture/m6/adr/0084-a-project-from-somebody-else.md)).
- A yes is used up in the transaction of `beginOperation()`, which compares everything again. A command that began and has no end is `unknown`, and is never run again.
- A check of the task runs what the agent wrote, so approvals stop accidents and no hostile model. Keep saying so (`CHECKS` in `studio-cli.mjs`).
- A command gets the variables of `COMMAND_POLICY.environment` and no others ([ADR 0057](../architecture/m4/adr/0057-running-commands.md)): any name may hold a key. After each one `leftBy()` says what it left; only what is certainly its own is killed.
- After a command the tree and the repository may hold anything ([ADR 0058](../architecture/m4/adr/0058-after-a-command.md)). Git in an attempt's tree gets `treeEnvironment()`, never its own way to the repository, and never looks into a submodule. A new use of the tree has to be safe against a planted `.git`, filter, hook or link; add it to the hostile script in `test/commands.test.mjs`.
- `listApprovals()` is for asking again and again: no process, file or Git in it. Whoever shows a command uses `shownText()`; `--json` and the API give the raw text.
- `assertPerson()` refuses whatever carries `STUDIO_ATTEMPT`. A program can drop that, so it is no protection.

## Results, checks and decisions
- What an attempt has made is a commit of Studio's own ([ADR 0059](../architecture/m4/adr/0059-results.md)), read by `readContent()` file by file and never by the attempt's index. A new way to hide something from Git goes into the first test of `test/results.test.mjs`. Every Git command with that temporary index needs the settings that take filters away, also those that only seem to read.
- What Git would leave out silently is either named in `leftOut` or refuses the result. No result may lack a file without a word.
- A ref below `refs/studio/<attempt>/` is written before the row that speaks of it, and nothing in the repository holds a word of the task.
- Only `checks.ts` writes a receipt for a command ([ADR 0060](../architecture/m4/adr/0060-checks-and-receipts.md)), after proving that the work tree is the result, and `passes()` alone says what a pass is. Whether a receipt counts is said by `standingsOf()` alone; do not look for "a pass" anywhere else.
- While checks run, the attempt has a lease with `work = 'check'`. Whatever changes a closed attempt's tree has to look for a lease, and `release()` is the only way to take one away: it also ends the receipt that nobody saw end.
- The marks of `change-rules.ts` move a change to the front and prove nothing ([ADR 0061](../architecture/m4/adr/0061-what-to-look-at.md)). Only `outside` keeps a result from being accepted, by the gate's own rule.
- A decision goes through `decide()` in `review.ts`, which proves everything again in the transaction that writes it ([ADR 0062](../architecture/m4/adr/0062-deciding.md)). There is no way to accept over a failed check, and none may be added.
- Accepted is not merged. `claimTask()` looks whether the commit has the work that the task depends on; keep that where a new way to begin an attempt is added.
- Studio never merges ([ADR 0063](../architecture/m4/adr/0063-merge-preview.md)). `merged()` in `git.ts` writes objects only and runs no merge driver.

## Workflows
- A workflow takes released tasks through work, checks and review, and stops wherever a person has to decide ([ADR 0064](../architecture/m4/adr/0064-workflows.md)). It is no second word on a task: where a step stands is computed by `stepsOf()` in `workflow-rules.ts` from tasks, attempts, receipts and decisions. Store only what cannot be computed; a new table that points at a task or an attempt belongs into `settle` of `execution/database.ts`.
- What a person agreed to at the start is one immutable row, compared by its digest. Whatever costs money or runs a command has to be in the preview. Another revision of a task is another task.
- Another attempt by itself comes only after a fault of the model, within `retries` ([ADR 0065](../architecture/m4/adr/0065-where-a-workflow-stands.md)). A person's `--again` is good for one, by `placeOf()`. Nothing whose end nobody saw is done again: that is `needsLook`. Do not add a state for "skipped".
- `driveWorkflow()` is the one process that acts ([ADR 0066](../architecture/m4/adr/0066-driving-a-workflow.md)). It does what a person can do by hand, by the same functions, and leaves when all that is left waits for a person. Who drives is known by the process, never by a time. A new action needs a key in `keyOf()`, has to be safe to do twice, and needs an answer in `perform()` to every refusal.
- `noteStarted()` comes before the runner is started: it is how an older database is found out.
- `listWorkflows()` is for asking again and again: no process, file of a project or Git in it. A new `StepWhy` needs its words in `STEP_WHYS` of `studio-cli.mjs`, with the command that leads on.
- `test/support/workflows.mjs` drives in the test's own process; `workflow-worker.mjs` is a driver that can be killed at each step.

## Tests
- `app/api/studio/__fixtures__/faux-sessions.mjs` starts real sessions with a model that answers what the test says, and gives back the system prompt it was sent.
- `app/api/studio/__fixtures__/studio-routes.mjs` calls the routes with an agent directory of their own. jiti keeps the first `node:fs/promises` function it was asked for, so faults injected with `patchFs()` do not reach code that jiti loaded: use the package natively for those.
- Tests that need the solver use `solverTest` and are skipped without it; the CI job `solver` runs them through `packages/studio-core/scripts/test-solver.mjs`, which finds them below `app/api/studio/` by their import.
- `e2e/studio.mjs` is a script of its own, because `run.mjs` checks a page with Studio off. It needs the solver; CI builds it in the `e2e` job. `e2e/studio-fixtures.mjs` makes the synthetic Studio, also for looking at the tab by hand. `e2e/studio-tasks.mjs` is the path of the tasks, with a model on 127.0.0.1, `e2e/studio-links.mjs`, right after it and in its folder, that between chats and tasks, `e2e/studio-library.mjs` that from a project into the library, `e2e/studio-select.mjs` that of choosing several, `e2e/studio-bundles.mjs` that of bundles and templates, `e2e/studio-workflows.mjs` that of several tasks and workflows, `e2e/studio-backup.mjs` that of backing up and putting back, `e2e/studio-doctor.mjs`, right after it because it needs its backup, that of damage in the library, `e2e/studio-guide.mjs` the first hour of the guide in Chinese, and `e2e/studio-old.mjs`, the last one, that of a Studio whose tasks have to be upgraded. `e2e/studio-walk.mjs` is another script with a server of its own: it begins with Studio off and nothing there, may call no route, and ends with Pi's sessions unchanged; `e2e/studio-first.mjs` is its part for what goes wrong on the way. `e2e/studio-shots.mjs` makes pictures into `test-results/studio-shots/` on CI or with `STUDIO_SHOTS=1`, and fails nothing.
