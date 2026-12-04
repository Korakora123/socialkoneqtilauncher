import type { ErrorCode, Job, JobResultRequest, Playbook } from '../shared/contract';
import type { BrowserSession } from './browser';
import type { DownloadFn } from './download';
import type { BrowserEngine } from './engine';
import { runPlaybook } from './executor';
import type { AdsPowerClient } from './profileManager';
import type { SessionStore } from './sessionVault';
import { AgentError, errorMessage, type Logger, type SleepFn } from './util';

export interface JobRunnerDeps {
  agentId: () => string;
  fetchPlaybook: (type: string) => Promise<Playbook>;
  /**
   * GAP-25a: preferred path — a BrowserEngine handles start/connect/stop atomically.
   * When provided, `adspower` and `connect` are ignored.
   */
  engine?: BrowserEngine;
  /** Legacy path (kept for backward compat with existing tests). Ignored when `engine` is set. */
  adspower?: Pick<AdsPowerClient, 'start' | 'stop'>;
  /** Legacy path. Ignored when `engine` is set. */
  connect?: (wsEndpoint: string) => Promise<BrowserSession>;
  download: DownloadFn;
  sleep: SleepFn;
  sessions?: SessionStore;
  now?: () => Date;
  logger: Logger;
  onProgress?: (job: Job, stepIndex: number, stepTotal: number, label: string) => void;
  /**
   * POST /agent/progress — the brain's cancel channel. Resolves true when the brain cancelled
   * the job. Network errors must resolve false (never block a job on a progress call).
   */
  reportProgress?: (job: Job, stepIndex: number, stepTotal: number, label: string) => Promise<boolean>;
  /**
   * GAP-24: POST /agent/checkpoint — record a completed step for crash-safe resume.
   * Fire-and-forget in the caller; errors are logged and swallowed.
   */
  reportCheckpoint?: (job: Job, stepIndex: number, stepName: string, outputs: Record<string, unknown>) => void;
  /**
   * GAP-24: duplicate-post guard. Returns true when the brain already has POSTING_COMPLETE
   * for this job's post_id. Passed to the executor for the check_already_posted step.
   */
  checkAlreadyPosted?: (job: Job) => Promise<boolean>;
}

const cancelledByBrain = (): AgentError => new AgentError('CANCELLED', 'Cancelled by the brain');

/**
 * Executes one leased job end to end and returns the JobResultRequest to report.
 * Never throws. The playbook lives only in this function's scope.
 */
export async function executeJob(job: Job, deps: JobRunnerDeps, signal?: AbortSignal): Promise<JobResultRequest> {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const base = { job_id: job.id, agent_id: deps.agentId(), started_at: startedAt };

  if (Date.parse(job.expires_at) < now().getTime()) {
    return { ...base, status: 'expired', finished_at: now().toISOString() };
  }

  // Pre-start progress call (step 0): a job cancelled while it waited locally never starts.
  if (deps.reportProgress && (await deps.reportProgress(job, 0, 0, 'Starting').catch(() => false))) {
    const err = cancelledByBrain();
    deps.logger.info('job cancelled before start', { job_id: job.id, type: job.type });
    return { ...base, status: 'cancelled', finished_at: now().toISOString(), error: { code: err.code, message: err.message } };
  }

  // Local controller: aborts on the parent signal (shutdown) or on a brain cancel.
  const ctrl = new AbortController();
  const onParentAbort = (): void => ctrl.abort(signal?.reason);
  if (signal?.aborted) onParentAbort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  let session: BrowserSession | null = null;
  let profileStarted = false;
  try {
    let playbook: Playbook;
    try {
      playbook = await deps.fetchPlaybook(job.type);
    } catch (e) {
      throw new AgentError('INTERNAL', `Playbook unavailable: ${errorMessage(e)}`);
    }
    if (ctrl.signal.aborted) throw ctrl.signal.reason instanceof AgentError ? ctrl.signal.reason : cancelledByBrain();

    // GAP-25a: BrowserEngine path (preferred) vs legacy adspower+connect path.
    if (deps.engine) {
      session = await deps.engine.connect({
        profileId: job.adspower_profile_id,
        logger: deps.logger,
        extraPayload: job.payload as Record<string, unknown> | undefined,
      });
      profileStarted = true;
    } else {
      if (!deps.adspower || !deps.connect) throw new AgentError('INTERNAL', 'No browser engine configured');
      const started = await deps.adspower.start(job.adspower_profile_id);
      profileStarted = true;
      try {
        session = await deps.connect(started.wsEndpoint);
      } catch (e) {
        throw new AgentError('ADSPOWER_ERROR', `Could not attach to profile browser: ${errorMessage(e)}`);
      }
    }
    const out = await runPlaybook(job, playbook, {
      driver: session.driver,
      sleep: deps.sleep,
      download: deps.download,
      ...(deps.sessions ? { sessions: deps.sessions } : {}),
      signal: ctrl.signal,
      onProgress: (i, total, label) => {
        deps.onProgress?.(job, i, total, label);
        if (!deps.reportProgress) return;
        void deps.reportProgress(job, i, total, label)
          .then((cancel) => { if (cancel && !ctrl.signal.aborted) ctrl.abort(cancelledByBrain()); })
          .catch(() => undefined);
      },
      onStepComplete: (stepIndex, stepName, outputs) => {
        deps.reportCheckpoint?.(job, stepIndex, stepName, outputs);
      },
      ...(deps.checkAlreadyPosted ? { checkAlreadyPosted: () => deps.checkAlreadyPosted!(job) } : {}),
    });
    return {
      ...base,
      status: 'success',
      finished_at: now().toISOString(),
      outputs: out.outputs,
      ...(out.screenshot_b64 ? { screenshot_b64: out.screenshot_b64 } : {}),
    };
  } catch (e) {
    const err = e instanceof AgentError ? e : new AgentError('UNKNOWN', errorMessage(e));
    // GAP-24: duplicate-post guard — executor threw CANCELLED with this sentinel when the
    // brain's transaction_log already shows POSTING_COMPLETE. Treat as success, not cancellation.
    if (err.code === 'CANCELLED' && err.message === '__already_posted__') {
      deps.logger.info('post already live — skipping re-post', { job_id: job.id, type: job.type });
      return { ...base, status: 'success', finished_at: now().toISOString(), outputs: {} };
    }
    let screenshot: string | undefined;
    if (session && err.code !== 'CANCELLED') {
      try { screenshot = (await session.driver.screenshot()).toString('base64'); } catch { /* evidence is best effort */ }
    }
    const code: ErrorCode = err.code;
    deps.logger.warn('job failed', { job_id: job.id, type: job.type, code, step_id: err.stepId });
    return {
      ...base,
      status: code === 'CANCELLED' ? 'cancelled' : 'failed',
      finished_at: now().toISOString(),
      error: { code, message: err.message.slice(0, 500), ...(err.stepId ? { step_id: err.stepId } : {}) },
      ...(screenshot ? { screenshot_b64: screenshot } : {}),
    };
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
    if (session) await session.close().catch(() => undefined);
    if (profileStarted) {
      if (deps.engine) {
        await deps.engine.disconnect(job.adspower_profile_id, deps.logger);
      } else {
        await deps.adspower?.stop(job.adspower_profile_id).catch((e: unknown) => {
          deps.logger.warn('adspower stop failed', { job_id: job.id, reason: e instanceof AgentError ? e.code : 'unknown' });
        });
      }
    }
  }
}
