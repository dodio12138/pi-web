// A Studio with several projects, a shared library, and a private one for each project.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createId } from "../../src/index.ts";
import { approveSource, changeLifecycle, createProject, initStudio, openDiskStore, openRelease, publishDraft } from "../../src/registry/index.ts";
import { temporaryDirectory } from "./databases.mjs";
import { withoutFlushes } from "./disk-steps.mjs";
import { draftDirectory } from "./drafts.mjs";

/** `names` are the projects. Libraries go by the project's name, and by `shared`. */
export async function projectSetting(t, names = ["a", "b", "c"]) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const studioRoot = join(place, "studio");
  await initStudio({ path: studioRoot, name: "Test" });
  const store = openDiskStore(studioRoot);
  const [projects, libraries, sources] = [{}, {}, {}];
  for (const name of [...names, "shared"]) {
    if (name !== "shared") {
      mkdirSync(join(place, name));
      projects[name] = (await createProject({ studioRoot, root: join(place, name), name })).project.projectId;
    }
    libraries[name] = createId("library");
    sources[name] = createId("source");
    await approveSource({ studioRoot, sourceId: sources[name], libraryId: libraries[name], projectId: projects[name], allow: ["publish", "lifecycle"] });
  }
  return {
    place, studioRoot, store, projects, libraries, sources,
    /** Publishes a resource, new unless `resourceId` is given, and returns its release's name. */
    async add(library, { resourceId = createId("resource"), version = "1.0.0", slug = "sample", files, ...manifest } = {}) {
      const release = { libraryId: libraries[library], resourceId, version };
      const draft = draftDirectory(t, { files, manifest: { identity: { libraryId: libraries[library], resourceId, slug }, version, ...manifest } });
      await publishDraft({ studioRoot, store, sourceId: sources[library], draft });
      return release;
    },
    set: (library, release, state) => changeLifecycle({ studioRoot, sourceId: sources[library], release, state }),
    open: (project, release, from = store) => openRelease({ studioRoot, store: from, projectId: project && projects[project], release }),
  };
}

/** A file of an opened release as text. */
export async function textOf(opened, path) {
  const chunks = [];
  for await (const chunk of opened.read(path)) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
