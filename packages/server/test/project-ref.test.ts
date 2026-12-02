import assert from "node:assert/strict";
import { test } from "node:test";

import { isProjectName } from "../src/api/project-ref.js";

// A project is a name, not an address. Filing captures under a filesystem path is how
// unrelated repositories ended up in one project: the hook sent cwd, the server created
// a project from it, and every session that ran from ~/.hermes joined the same graph.

test("a repository name is a project, and an org/repo reference is one too", () => {
  assert.equal(isProjectName("retaindb"), true);
  assert.equal(isProjectName("home-cluster4/iac"), true, "a relative org/repo names a project");
});

test("an absolute filesystem path is refused instead of becoming a project", () => {
  assert.equal(isProjectName("/home/nikitalepesevich/.hermes"), false, "this is the path that mixed two repositories");
  assert.equal(isProjectName("~/.hermes"), false);
  assert.equal(isProjectName("C:\\Users\\nikita\\repo"), false, "a Windows path is a path too");
  assert.equal(isProjectName("\\\\server\\share"), false);
});

test("an ordinary name with spaces still works", () => {
  assert.equal(isProjectName("my project"), true);
  assert.equal(isProjectName("   "), false, "a blank reference is not a project name");
});
