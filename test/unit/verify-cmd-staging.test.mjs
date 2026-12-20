import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approvalTokenFor, stagedPackagesFor, VERIFY_STAGE_PACKAGES, VERIFY_STAGED_PACKAGE_VERSIONS } from '../../src/host/verify-cmd-policy.js';
import { executeApprovedVerifyCmd } from '../../src/host/verify-cmd-run.js';

const ID41 = 'm_01M9TNX03F36RQ392DTF';
const COMMAND41 = `node -e "const s=require('semver');console.log(s.satisfies('0.3.0-rc.2','>=0.2.2-rc.1 <0.3.0',{includePrerelease:true}))"`;
const proc41 = { id: ID41, title: 'semver engines gate', verifyCmd: COMMAND41 };
const proc11 = { id: 'm_01M82NWDJ70YHN01V8XW', title: 'asar header', verifyCmd: 'node -e "console.log(0)"' };

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-stage-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStage(t, version = VERIFY_STAGED_PACKAGE_VERSIONS.semver) {
  const root = withTempDir(t);
  const pkg = join(root, 'semver');
  mkdirSync(join(pkg, 'functions'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'semver', version, main: 'index.js' }), 'utf8');
  writeFileSync(join(pkg, 'index.js'), 'module.exports = {};\n', 'utf8');
  writeFileSync(join(pkg, 'functions', 'satisfies.js'), 'module.exports = () => true;\n', 'utf8');
  return { root, pkg };
}

test('only #41 declares staged packages, pinned to semver 7.7.3, and only while allowlisted', () => {
  assert.deepEqual(Object.keys(VERIFY_STAGE_PACKAGES), [ID41]);
  assert.deepEqual([...VERIFY_STAGE_PACKAGES[ID41]], ['semver']);
  assert.equal(VERIFY_STAGED_PACKAGE_VERSIONS.semver, '7.7.3');
  assert.deepEqual(stagedPackagesFor(ID41), ['semver']);
  assert.deepEqual(stagedPackagesFor('m_01M82NWDJ70YHN01V8XW'), []);
  assert.deepEqual(stagedPackagesFor('m_other'), []);
  assert.deepEqual(stagedPackagesFor(ID41, []), [], 'not allowlisted → nothing staged');
});

test('on valentines #41 gets a fresh read-only copy of semver inside the throw-away cwd and the audit records it', (t) => {
  const { root } = makeStage(t);
  let seen = null;
  const fake = (command, opts) => {
    seen = { command, cwd: opts.cwd };
    // Inside the runner the staged package must already be present in the isolated cwd.
    const manifest = JSON.parse(readFileSync(join(opts.cwd, 'node_modules', 'semver', 'package.json'), 'utf8'));
    assert.equal(manifest.name, 'semver');
    assert.equal(manifest.version, '7.7.3');
    assert.equal(readFileSync(join(opts.cwd, 'node_modules', 'semver', 'functions', 'satisfies.js'), 'utf8'), 'module.exports = () => true;\n');
    return { status: 0, signal: null, stdout: 'true\n', stderr: '', error: null };
  };
  const result = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41) }, { host: 'VALENTINES', runner: fake, stageRoot: root });
  assert.equal(seen.command, COMMAND41);
  assert.equal(result.status, 'ran');
  assert.equal(result.executed, true);
  assert.equal(result.audit.outcome, 'observed_exit_0');
  assert.equal(result.audit.exitCode, 0);
  assert.deepEqual(result.audit.stagedDependencies, ['semver']);
  assert.match(result.audit.isolation, /staged-readonly-deps\(semver\)/);
  assert.match(result.text, /staged read-only deps: semver/);
  // The source package is untouched and the temp cwd is gone afterwards.
  assert.ok(existsSync(join(root, 'semver', 'package.json')));
  assert.equal(existsSync(seen.cwd), false, 'temp cwd removed after the run');
});

test('missing, wrong-name or wrong-version stage sources refuse to run (blocked_by_staging, nothing executed)', (t) => {
  const calls = [];
  const fake = () => { calls.push(1); return { status: 0, stdout: 'should not run', stderr: '' }; };
  const missing = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41) }, { host: 'VALENTINES', runner: fake });
  assert.equal(missing.status, 'blocked_by_staging');
  assert.equal(missing.executed, false);
  assert.equal(missing.audit.executed, false);
  assert.equal(missing.audit.policyStatus, 'blocked_by_staging');
  assert.match(missing.reason, /stage root directory is required/);

  const wrongVersionRoot = withTempDir(t);
  const wrongVersion = makeStage(t, '6.3.0');
  // Place the wrong-version package under the requested stage root.
  const pkgDir = join(wrongVersionRoot, 'semver');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'semver', version: '6.3.0' }), 'utf8');
  const wrongVersionResult = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41) }, { host: 'VALENTINES', runner: fake, stageRoot: wrongVersionRoot });
  assert.equal(wrongVersionResult.status, 'blocked_by_staging');
  assert.match(wrongVersionResult.reason, /must be version 7\.7\.3/);
  assert.ok(wrongVersion.pkg);

  const wrongNameRoot = withTempDir(t);
  mkdirSync(join(wrongNameRoot, 'semver'), { recursive: true });
  writeFileSync(join(wrongNameRoot, 'semver', 'package.json'), JSON.stringify({ name: 'not-semver', version: '7.7.3' }), 'utf8');
  const wrongNameResult = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41) }, { host: 'VALENTINES', runner: fake, stageRoot: wrongNameRoot });
  assert.equal(wrongNameResult.status, 'blocked_by_staging');
  assert.match(wrongNameResult.reason, /name mismatch/);
  assert.equal(calls.length, 0, 'the runner must never be invoked when staging fails');
});

test('stageRoot may arrive in the single CLI request object (the CLI passes one object)', (t) => {
  const { root } = makeStage(t);
  let stagedSeen = null;
  const fake = (command, opts) => { stagedSeen = readFileSync(join(opts.cwd, 'node_modules', 'semver', 'package.json'), 'utf8'); return { status: 0, stdout: 'true', stderr: '' }; };
  const result = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41), stageRoot: root }, { host: 'VALENTINES', runner: fake });
  assert.equal(result.status, 'ran');
  assert.equal(result.executed, true);
  assert.equal(JSON.parse(String(stagedSeen)).version, '7.7.3');
});

test('staging never bypasses the policy/host gates and is not used for procedures without declared packages', (t) => {
  const { root } = makeStage(t);
  const wrongHost = executeApprovedVerifyCmd({ procedure: proc41, approvedToken: approvalTokenFor(COMMAND41) }, { host: 'INVICTUS', runner: () => { throw new Error('must not run'); }, stageRoot: root });
  assert.equal(wrongHost.status, 'blocked_by_host');
  const noToken = executeApprovedVerifyCmd({ procedure: proc41 }, { host: 'VALENTINES', runner: () => { throw new Error('must not run'); }, stageRoot: root });
  assert.equal(noToken.status, 'awaiting_consent');
  let ran = 0;
  const other = executeApprovedVerifyCmd({ procedure: proc11, approvedToken: approvalTokenFor(proc11.verifyCmd) }, { host: 'VALENTINES', runner: () => { ran += 1; return { status: 0, stdout: 'ok', stderr: '' }; } });
  assert.equal(other.status, 'ran');
  assert.equal(ran, 1);
  assert.deepEqual(other.audit.stagedDependencies, []);
  assert.equal(other.audit.isolation, 'fresh-temp-cwd + minimal-env + timeout + no-persistence');
});
