/**
 * BrowserEngine abstraction layer (GAP-25a).
 *
 * Decouples job execution from a specific browser/profile manager.
 * Three implementations ship:
 *   AdsPowerEngine  — connects via AdsPower Local API + CDP (current default)
 *   NativeEngine    — launches plain Chromium via Playwright CDP (no AdsPower; GAP-25b)
 *   CloakBrowserEngine — reserved for future CloakBrowser-first workflows
 *
 * jobRunner.ts accepts either the legacy (adspower + connect) deps OR a BrowserEngine,
 * allowing a smooth migration without breaking existing tests.
 */
import { connectProfile, type BrowserSession } from './browser';
import type { AdsPowerClient } from './profileManager';
import { AgentError, errorMessage, type Logger } from './util';

export type EngineKind = 'adspower' | 'native' | 'cloakbrowser';

/** Options passed to the engine when starting a browser for a job. */
export interface EngineConnectOptions {
  /** AdsPower profile ID, or a local path/tag for NativeEngine profiles. */
  profileId: string;
  logger: Logger;
}

/**
 * BrowserEngine — one object that handles the full browser lifecycle for a job:
 *   1. `connect()` → opens/starts the browser for a profile, returns a session.
 *   2. After the job, the caller calls `session.close()`.
 *   3. `disconnect()` → stops/closes the profile-level process (e.g. AdsPower stop).
 *
 * Errors from `connect()` should be thrown as `AgentError('ADSPOWER_ERROR', ...)` so
 * jobRunner can map them to the correct ErrorCode.
 */
export interface BrowserEngine {
  readonly kind: EngineKind;
  /** Is this engine ready on this machine (AdsPower running, Chromium installed, etc.)? */
  available(): Promise<boolean>;
  /** Open the browser for a profile. Throws AgentError on failure. */
  connect(opts: EngineConnectOptions): Promise<BrowserSession>;
  /**
   * Stop/release the profile-level process after the browser session is closed.
   * Must never throw — log and swallow errors.
   */
  disconnect(profileId: string, logger: Logger): Promise<void>;
}

// ─────────────────────── AdsPowerEngine ───────────────────────

/**
 * Default engine: uses AdsPower Local API to start a managed profile, then connects
 * to its CDP endpoint. The CloakBrowser humanize layer is applied by `connectProfile`.
 */
export class AdsPowerEngine implements BrowserEngine {
  readonly kind: EngineKind = 'adspower';

  constructor(
    private readonly adspower: Pick<AdsPowerClient, 'start' | 'stop' | 'status'>,
    private readonly connectFn: (wsEndpoint: string, logger: Logger) => Promise<BrowserSession> = connectProfile,
  ) {}

  async available(): Promise<boolean> {
    try {
      const s = await this.adspower.status();
      return s === 'running';
    } catch {
      return false;
    }
  }

  async connect(opts: EngineConnectOptions): Promise<BrowserSession> {
    try {
      const { wsEndpoint } = await this.adspower.start(opts.profileId);
      return await this.connectFn(wsEndpoint, opts.logger);
    } catch (e) {
      if (e instanceof AgentError) throw new AgentError('ADSPOWER_ERROR', e.message);
      throw new AgentError('ADSPOWER_ERROR', `Could not attach to profile browser: ${errorMessage(e)}`);
    }
  }

  async disconnect(profileId: string, logger: Logger): Promise<void> {
    try {
      await this.adspower.stop(profileId);
    } catch (e) {
      logger.warn('adspower stop failed', { profile_id: profileId, reason: errorMessage(e).slice(0, 80) });
    }
  }
}

// ─────────────────────── NativeEngine stub ───────────────────────
// Full implementation in GAP-25b (engine-native.ts). This stub is here so
// the BrowserEngine interface is exercised in tests before the native backend lands.

export class NativeEngine implements BrowserEngine {
  readonly kind: EngineKind = 'native';
  async available(): Promise<boolean> { return false; }
  async connect(_opts: EngineConnectOptions): Promise<BrowserSession> {
    throw new AgentError('INTERNAL', 'NativeEngine is not yet available — GAP-25b');
  }
  async disconnect(_profileId: string, _logger: Logger): Promise<void> { /* nothing to stop */ }
}
