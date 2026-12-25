# Studio (fork only)

Files: `app/api/studio/**`, `lib/studio-settings.ts`, `lib/studio-http.ts`, `lib/studio-service.ts`, `lib/studio-lock-file.ts` and its four callers (`app/api/files/[...path]/route.ts`, `lib/html-preview.ts`, `lib/text-edit-write.ts`, `lib/git-changes.ts`). The engine is `packages/studio-core` (its README, and the ADRs below `docs/architecture/`); the reasons for this part are in `docs/architecture/ui/adr/0035-studio-in-pi-web.md`.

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

## The lock file
- A project's lock is a POSIX lock on `.studio/write-lock.sqlite`, held by this process while it applies. Closing any other handle of that file in this process releases it (M2-ADR-0030). So code that opens a file of a project by a path from outside asks `isStudioLockFile()` first, with links resolved. Child processes may open it. pi's own tools, such as `read`, run in this process and are not covered.

## Tests
- `app/api/studio/__fixtures__/studio-routes.mjs` calls the routes with an agent directory of their own. jiti keeps the first `node:fs/promises` function it was asked for, so faults injected with `patchFs()` do not reach code that jiti loaded: use the package natively for those.
- Tests that need the solver use `solverTest` and are skipped without it; the CI job `solver` runs them through `packages/studio-core/scripts/test-solver.mjs`, which finds them below `app/api/studio/` by their import.
