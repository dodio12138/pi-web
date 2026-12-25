# Studio (fork only)

Files: `app/api/studio/**`, `lib/studio-settings.ts`, `lib/studio-http.ts`, `lib/studio-service.ts`, `lib/studio-lock-file.ts` and its four callers (`app/api/files/[...path]/route.ts`, `lib/html-preview.ts`, `lib/text-edit-write.ts`, `lib/git-changes.ts`). The engine is `packages/studio-core` (its README, and the ADRs below `docs/architecture/`); the reasons for this part are in `docs/architecture/ui/adr/0035-studio-in-pi-web.md` (routes) and `0036-studio-tab.md` (the tab, `components/studio/`).

Nothing of this goes upstream: keep changes to files that upstream owns as small as they are.

## Off means absent
- The switch is `pi-web-studio.json` in the agent directory, never pi's `settings.json`. No file is off; a damaged one is an error on every route and is never overwritten.
- While it is off no code of `packages/studio-core` may be loaded and no file or directory made; every route but `settings` answers 404. `lib/studio-service.ts` is the only file that imports the package at run time, with `import()` inside `loadCore()`. Elsewhere use `import type`. `app/api/studio/off.test.mjs` holds it.

## Routes
- A route is one line: `answerStudio(request, studioIsOn, work)`. It checks the request, then the switch, then the body, and turns whatever is thrown into `{ error: { code, message, details } }`. The table from code to status is in `lib/studio-http.ts` and nowhere else. A preview that does not resolve is 422 whatever its code.
- `cwd` goes through `projectFolder()`, which is the explorer's own check for a folder it writes to. Every call into the package gets that folder as `at`, so a worktree works and the place where the project is registered, which nobody may have allowed here, is never touched instead.
- The Studio's path comes from the settings only. No answer but the settings' own holds a path of this machine: do not pass on `project.root` or `previousRoot`. The tests look for one in every answer.
- `apply` must be said in `bind` and `unbind`; a request without it is refused, not taken for a yes.
- Never pass `request.signal` to an apply: it ends, or is taken back, whether or not the page is still there. A page that lost the answer sends the same request again and gets `unchanged`.

## The tab (`components/studio/`)
- `AppShell` may import `studio-tab.ts` only; the panel and `studio.css` come with `next/dynamic`. While Studio is off the page asks for the settings once and nothing else. The browser gets types of `studio-core`, never its code.
- `StudioPanel` keys everything by the open chat's folder (`projectTrustCwd`), so no state of one project can reach another. Keep new state below that key.
- What a rule decides (what waits, conflict rows, which choices still fit, the words for an error) is in `studio-view.ts` as plain functions with tests. A new error code gets a key there, or is shown as Studio says it.
- Whether something waits is known only from a preview, never from the overview alone. A preview takes seconds with hundreds of applied files: show what was known before, and never let it be applied. `Apply` sends the digest of the preview that belongs to the choices on the screen.
- A running apply lives in `studio-runs.ts`, outside the components and in `sessionStorage`; do not tie it to the tab.
- Focus: name the element with `data-studio-focus` and call `focusOn(name)`; it waits until the element is on the page. Buttons that a person has just pressed get `aria-disabled`, not `disabled`, which would drop the focus. Escape goes one step back and must be marked as handled, or it stops the agent.
- The top bar's labels go below 950 px, and below 1030 px while Studio's button is there. Measure again when a label changes.

## The lock file
- A project's lock is a POSIX lock on `.studio/write-lock.sqlite`, held by this process while it applies. Closing any other handle of that file in this process releases it (M2-ADR-0030). So code that opens a file of a project by a path from outside asks `isStudioLockFile()` first, with links resolved. Child processes may open it. pi's own tools, such as `read`, run in this process and are not covered.

## Tests
- `app/api/studio/__fixtures__/studio-routes.mjs` calls the routes with an agent directory of their own. jiti keeps the first `node:fs/promises` function it was asked for, so faults injected with `patchFs()` do not reach code that jiti loaded: use the package natively for those.
- Tests that need the solver use `solverTest` and are skipped without it; the CI job `solver` runs them through `packages/studio-core/scripts/test-solver.mjs`, which finds them below `app/api/studio/` by their import.
- `e2e/studio.mjs` is a script of its own, because `run.mjs` checks a page with Studio off. It needs the solver; CI builds it in the `e2e` job. `e2e/studio-fixtures.mjs` makes the synthetic Studio, also for looking at the tab by hand.
