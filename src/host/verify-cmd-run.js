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
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { planVerifyRun, VERIFY_ALLOWLIST, VERIFY_EXECUTION_HOSTS } from './verify-cmd-policy.js';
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
  const plan = planVerifyRun(procedure, { allowlist, approvedToken });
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
  let tempDir = null;
  let result;
  let errorText = '';
  const started = Date.now();
  try {
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-loci-verify-'));
    mkdirSync(join(tempDir, 'empty-cwd'), { recursive: true });
    result = runner(procedure.verifyCmd, { cwd: join(tempDir, 'empty-cwd'), timeoutMs, maxBuffer });
  } catch (error) {
    errorText = String(error?.message ?? error);
    result = null;
  }
  const durationMs = Date.now() - started;
  try {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  } catch {
    /* cleanup is best effort; no store is touched */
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
    isolation: 'fresh-temp-cwd + minimal-env + timeout + no-persistence',
    stdout: result?.stdout ?? '',
    stderr: (result?.stderr ?? '') + (errorText ? `\nrunner error: ${errorText}` : ''),
  });
  return { status: 'ran', executed: true, reason: 'command ran in isolated temp cwd on approved test host; exit status is an observation only', token: plan.token, host, isolation: 'fresh-temp-cwd + minimal-env + timeout + no-persistence', timedOut, audit, text: renderVerifyAuditSummary(audit) };
}
