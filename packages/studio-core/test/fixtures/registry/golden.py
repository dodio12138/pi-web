"""Computes golden.json from golden-draft.json without any code of this package.

    python3 golden.py > golden.json

Written from the text of M0-ADR-0006 and M1-ADR-0020: JSON as RFC 8785 writes
it (this data has no fractions), tree entries and set-like lists ordered by
UTF-16 code units, SHA-256 over the UTF-8 bytes.
"""
import hashlib
import json
import pathlib

draft = json.loads(pathlib.Path(__file__).with_name("golden-draft.json").read_text("utf-8"))


def code_units(text):
    return text.encode("utf-16-be")


def canonical(value):
    # sort_keys orders by code point; every key here is ASCII, where that is the same.
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


entries = [{"type": "directory", "path": path} for path in draft["emptyDirectories"]]
for file in draft["files"]:
    data = file["text"].encode("utf-8")
    entries.append({"type": "file", "path": file["path"], "blobDigest": digest(data), "sizeBytes": len(data), "executable": file["executable"]})
entries.sort(key=lambda entry: code_units(entry["path"]))
tree_digest = digest(canonical({"schemaVersion": 1, "entries": entries}).encode("utf-8"))

manifest = {**draft["manifest"], "treeDigest": tree_digest}
manifest["metadata"] = {**manifest["metadata"], "tags": sorted(manifest["metadata"]["tags"], key=code_units)}
manifest["permissionsRequested"] = sorted(manifest["permissionsRequested"], key=code_units)
manifest["dependencies"] = sorted(manifest["dependencies"], key=lambda item: code_units(canonical(item)))
revision_digest = digest(canonical(manifest).encode("utf-8"))

print(json.dumps({
    "note": "Written by golden.py, not by this package.",
    "paths": [entry["path"] for entry in entries],
    "treeDigest": tree_digest,
    "revisionDigest": revision_digest,
}, indent=2, ensure_ascii=False))
