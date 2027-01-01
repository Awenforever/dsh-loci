/**
 * verifyCmd isolated executor — user-triggered CLI only (2026-12-20, RFC §8.2).
 *
 * Safety posture:
 * - Only procedures in `VERIFY_ALLOWLIST` (user-approved first batch #11/#14/#18/#41) can be planned as ready.
 * - Only the `VALENTINES` test host may really execute (explicit user instruction: tests only on valentines).
 * - Every run needs the exact per-command approval token (`--approve <token>` = sha256(command)[:16]).
 * - Each run uses a fresh empty temp working directory, a minimal environment (no credentials/user profile vars),
 *   a hard timeout (default 15s) and output caps; the temp dir is removed afterwards.
 * - On Windows commands run in Windows PowerShell with `-NoProfile -NonInteractive -EncodedCommand`; stdin is closed.
 * - Nothing is persisted to the memory store; exit status is recorded in the audit summary as an observation only and
 *   never changes memory state, trust or verification status.
 *
 * The process runner is injectable (`options.runner`) so unit tests on invictus never spawn a real process; real
 * execution is exercised only on valentines.
 *
 * @module dsh-loci/verify-cmd-run
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { planVerifyRun, stagedPackagesFor, VERIFY_ALLOWLIST, VERIFY_EXECUTION_HOSTS, VERIFY_STAGED_PACKAGE_VERSIONS } from './verify-cmd-policy.js';
import { buildVerifyAuditSummary, renderVerifyAuditSummary } from './verify-cmd-audit.js';

export const RUN_DEFAULTS = Object.freeze({ timeoutMs: 15000, maxBufferBytes: 1024 * 1024 });

function minimalEnv(tempDir) {
  const env = {
    SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
    PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
    PATH: process.env.PATH ?? '',
    TEMP: tempDir,
    TMP: tempDir,
  };
  if (process.env.windir) env.windir = process.env.windir;
  return env;
}

/**
 * Validate a read-only dependency staged for a declared procedure: a real directory (not a symlink) inside the stage
 * root whose package.json declares the expected name and pinned version. Returns `{source}` or `{error}`.
 */
function validateStagedPackage(stageRoot, name) {
  if (typeof stageRoot !== 'string' || stageRoot.trim().length === 0) return { error: 'a stage root directory is required for staged dependency: ' + name };
  const root = resolve(stageRoot);
  const source = resolve(root, name);
  if (source === root || !source.startsWith(root + sep)) return { error: 'staged package path escapes the stage root' };
  try {
    if (lstatSync(source).isSymbolicLink() || !statSync(source).isDirectory()) return { error: 'staged package must be a real directory: ' + name };
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    if (manifest.name !== name) return { error: 'staged package name mismatch: expected ' + name };
    const expected = VERIFY_STAGED_PACKAGE_VERSIONS[name];
    if (expected && manifest.version !== expected) return { error: 'staged package ' + name + ' must be version ' + expected + ' (found ' + String(manifest.version) + ')' };
    return { source };
  } catch (error) {
    return { error: 'staged package is missing or unreadable: ' + name + ' (' + String(error?.message ?? error).slice(0, 120) + ')' };
  }
}

/** Copy a validated package tree into the throw-away cwd; regular files/directories only, symlinks rejected. */
function copyPackageTree(sourceDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const from = join(sourceDir, entry.name);
    const to = join(targetDir, entry.name);
    if (entry.isSymbolicLink()) throw new Error('staged package contains a symbolic link: ' + entry.name);
    if (entry.isDirectory()) copyPackageTree(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else throw new Error('unsupported entry in staged package: ' + entry.name);
  }
}

/** Real process runner used only on an approved test host. Never called from tests on invictus. */
function defaultRunner(command, { cwd, timeoutMs, maxBuffer }) {
  const env = minimalEnv(cwd);
  if (process.platform === 'win32') {
    // ProgressPreference SilentlyContinue keeps Windows PowerShell from writing CLIXML progress records to stderr
    // when captured (that noise would otherwise fill the bounded audit stderr field).
    const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue'; ${command}`, 'utf16le').toString('base64');
    return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      cwd,
      env,
      input: '',
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      windowsHide: true,
    });
  }
  return spawnSync('/bin/sh', ['-c', command], { cwd, env, input: '', encoding: 'utf8', timeout: timeoutMs, maxBuffer, windowsHide: true });
}

/**
 * Plan, then (only if policy + host gate pass) execute one verifyCmd. Returns a plain result; never throws for policy
 * refusals. `options.host` defaults to this machine's hostname; tests inject a runner and host explicitly.
 */
export function executeApprovedVerifyCmd(request = {}, options = {}) {
  const procedure = request.procedure ?? request;
  const approvedToken = request.approvedToken ?? request.approve;
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : VERIFY_ALLOWLIST;
  // 8.6.237 (round 292): the caller's Store clock (request.now from the CLI, or options.now for programmatic callers)
  // is what decides whether the procedure's event-time interval is current; without it the policy falls back to the
  // wall clock.
  const now = Number.isFinite(options.now) ? options.now : Number.isFinite(request.now) ? request.now : undefined;
  const plan = planVerifyRun(procedure, { allowlist, approvedToken, ...(now === undefined ? {} : { now }) });
  const host = String(options.host ?? hostname()).toUpperCase();
  const hosts = Array.isArray(options.hosts) ? options.hosts : VERIFY_EXECUTION_HOSTS;
  const base = { status: plan.status, executed: false, reason: plan.reason, token: plan.token, host, isolation: 'none' };
  if (plan.status !== 'ready_for_executor') {
    return { ...base, audit: buildVerifyAuditSummary({ procedureId: plan.id, title: plan.title, command: procedure.verifyCmd, executed: false, policyStatus: plan.status }) };
  }
  if (!hosts.includes(host)) {
    const status = 'blocked_by_host';
    const reason = `execution is allowed only on approved test host(s): ${hosts.join(', ')} (this host: ${host})`;
    return { ...base, status, reason, audit: buildVerifyAuditSummary({ procedureId: plan.id, title: plan.title, command: procedure.verifyCmd, executed: false, policyStatus: status }) };
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : RUN_DEFAULTS.timeoutMs;
  const maxBuffer = Number.isFinite(options.maxBuffer) && options.maxBuffer > 0 ? options.maxBuffer : RUN_DEFAULTS.maxBufferBytes;
  const runner = options.runner ?? defaultRunner;
  // CLI passes one request object ({procedure, approvedToken, stageRoot}); programmatic callers may pass stageRoot in options.
  const stageRoot = options.stageRoot !== undefined ? options.stageRoot : request.stageRoot;
  const stagedNames = stagedPackagesFor(plan.id, allowlist);
  let tempDir = null;
  let result;
  let errorText = '';
  let stagingError = null;
  let spawned = false;
  const started = Date.now();
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-loci-verify-'));
    const cwd = join(tempDir, 'empty-cwd');
    mkdirSync(cwd, { recursive: true });
    for (const name of stagedNames) {
      const checked = validateStagedPackage(stageRoot, name);
      if (checked.error) { stagingError = checked.error; break; }
      copyPackageTree(checked.source, join(cwd, 'node_modules', name));
    }
    if (stagingError === null) {
      spawned = true;
      result = runner(procedure.verifyCmd, { cwd, timeoutMs, maxBuffer });
    }
  } catch (error) {
    errorText = String(error?.message ?? error);
    result = null;
    if (!spawned && stagedNames.length > 0) stagingError = errorText;
  }
  const durationMs = Date.now() - started;
  try {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* cleanup is best effort; no store is touched */
  }
  if (stagingError !== null) {
    return {
      status: 'blocked_by_staging',
      executed: false,
      reason: stagingError,
      token: plan.token,
      host,
      isolation: 'none',
      audit: buildVerifyAuditSummary({ procedureId: plan.id, title: plan.title, command: procedure.verifyCmd, executed: false, policyStatus: 'blocked_by_staging' }),
    };
  }
  const timedOut = result?.error?.code === 'ETIMEDOUT' || result?.signal === 'SIGTERM' && result?.status === null;
  const exitCode = Number.isInteger(result?.status) ? result.status : null;
  const outcome = result === null ? 'runner_error' : timedOut ? 'timed_out' : exitCode === 0 ? 'observed_exit_0' : exitCode !== null ? `observed_exit_${exitCode}` : 'observed_no_exit_code';
  const audit = buildVerifyAuditSummary({
    procedureId: plan.id,
    title: plan.title,
    command: procedure.verifyCmd,
    executed: true,
    policyStatus: 'ready_for_executor',
    outcome,
    exitCode,
    signal: typeof result?.signal === 'string' ? result.signal : null,
    timedOut,
    durationMs,
    isolation: stagedNames.length > 0 ? 'fresh-temp-cwd + minimal-env + timeout + no-persistence + staged-readonly-deps(' + stagedNames.join(',') + ')' : 'fresh-temp-cwd + minimal-env + timeout + no-persistence',
    stagedDependencies: stagedNames,
    stdout: result?.stdout ?? '',
    stderr: (result?.stderr ?? '') + (errorText ? `\nrunner error: ${errorText}` : ''),
  });
  return { status: 'ran', executed: true, reason: 'command ran in isolated temp cwd on approved test host; exit status is an observation only', token: plan.token, host, isolation: audit.isolation, stagedDependencies: stagedNames, timedOut, audit, text: renderVerifyAuditSummary(audit) };
}
