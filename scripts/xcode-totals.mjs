// SPDX-License-Identifier: Apache-2.0
// Prints the counts and the failures of an Xcode result bundle, for the log of a CI job:
//   node scripts/xcode-totals.mjs <path>.xcresult
// The bundle itself holds the machine's identifier, so it does not leave the self-hosted Mac.
import { execFileSync } from 'node:child_process';

const bundle = process.argv[2];
if (!bundle) throw new Error('usage: xcode-totals.mjs <path>.xcresult');
const json = execFileSync(
  'xcrun',
  ['xcresulttool', 'get', 'test-results', 'summary', '--path', bundle],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
);
const s = JSON.parse(json);
console.log(
  `${s.result}: ${s.totalTestCount} tests, ${s.passedTests} passed, ${s.failedTests} failed, ${s.skippedTests} skipped, ${s.expectedFailures} expected failures`,
);
for (const f of s.testFailures ?? [])
  console.log(`FAIL ${f.targetName} ${f.testIdentifierString}: ${f.failureText}`);
