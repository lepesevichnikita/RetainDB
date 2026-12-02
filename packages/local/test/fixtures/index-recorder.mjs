#!/usr/bin/env node
// Records the argv the session-start hook handed to the indexer so a test can
// prove auto-indexing ran with the repository root and nothing else.
import { appendFileSync } from "node:fs";

const target = process.env.RETAINDB_TEST_INDEX_LOG;
const line = JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + "\n";
if (target) appendFileSync(target, line);
else process.stderr.write(line);
