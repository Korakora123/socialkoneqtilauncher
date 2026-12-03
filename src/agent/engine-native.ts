/**
 * NativeEngine — GAP-25b
 * Launches a plain Chromium profile via Playwright CDP, with no AdsPower dependency.
 *
 * Each "profile" is a persistent user-data directory at:
 *   <profilesDir>/<adsPowerId>/
 * The adsPowerId field is reused as a local profile key so the job system needs
 * no changes — the brain still sends `adspower_profile_id` in every job, and the
 * NativeEngine treats it as a local profile name.
 *
 * Proxy: if the brain's job payload contains `_proxy` = "host:port[:user:pass]"
 * we pass it as a Playwright server proxy. This mirrors AdsPower's proxy-per-profile
 * model, with the proxy value embedded in the job payload by the brain.
 *
 * CloakBrowser humanize layer is applied when available (same as AdsPowerEngine).
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';
import { PlaywrightDriver, resolveEsmEntry } from './browser';
import type { BrowserSession } from './browser';
import type { BrowserEngine, EngineConnectOptions } from './engine';
import { AgentError, errorMessage, type Logger } from './util';

// Same ESM-import trick as browser.ts (cloakbrowser is ESM-only).
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importEsm = new Function('s', 'return import(s)') as (s: string) => Promise<unknown>;

export interface NativeEngineOptions {
  /** Root directory where per-profile user-data dirs are stored. */
  profilesDir: string;
  /**
   * Absolute path to a Chromium/Chrome executable.
   * If omitted, Playwright's bundled browser is used.
   */
  executablePath?: string;
  /** Additional Chrome flags (e.g. --disable-blink-features=AutomationControlled). */
  extraArgs?: string[];
}

/** Proxy descriptor parsed from the payload `_proxy` field: "host:port[:user:pass]". */
interface ProxyConfig { server: string; username?: string; password?: string }

function parseProxy(raw: string): ProxyConfig | null {
  const parts = raw.trim().split(':');
  if (parts.length < 2) return null;
  const host = parts[0];
  const port = parts[1];
  if (!host || !port || isNaN(Number(port))) return null;
  const server = `http://${host}:${port}`;
  if (parts.length >= 4) return { server, username: parts[2], password: parts[3] };
  return { server };
}

export class NativeChromiumEngine implements BrowserEngine {
  readonly kind = 'native' as const;
  private readonly running = new Map<string, Browser>();

  constructor(private readonly opts: NativeEngineOptions) {}

  async available(): Promise<boolean> {
    try {
      const { chromium } = await import('playwright-core');
      const path = this.opts.executablePath ?? chromium.executablePath();
      return existsSync(path);
    } catch {
      return false;
    }
  }

  async connect(opts: EngineConnectOptions): Promise<BrowserSession> {
    const profileDir = this.profileDir(opts.profileId);
    if (!existsSync(profileDir)) mkdirSync(profileDir, { recursive: true });

    const proxyRaw = opts.extraPayload?.['_proxy'];
    const proxy = typeof proxyRaw === 'string' ? parseProxy(proxyRaw) : null;

    const { chromium } = await import('playwright-core');
    const executablePath = this.opts.executablePath ?? chromium.executablePath();

    let browser: Browser;
    try {
      // launchPersistentContext keeps the profile across runs (cookies, storage, etc.)
      const context: BrowserContext = await chromium.launchPersistentContext(profileDir, {
        headless: false,
        executablePath,
        ...(proxy ? { proxy } : {}),
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          ...(this.opts.extraArgs ?? []),
        ],
      });
      browser = context.browser()!;
    } catch (e) {
      throw new AgentError('ADSPOWER_ERROR', `NativeEngine could not launch browser: ${errorMessage(e)}`);
    }

    this.running.set(opts.profileId, browser);

    // Apply CloakBrowser humanize layer when available.
    let humanized = false;
    try {
      const cloak = (await importEsm(resolveEsmEntry('cloakbrowser'))) as {
        humanizeBrowser?: (b: Browser, o: { humanize: boolean }) => Promise<void>;
      };
      if (typeof cloak.humanizeBrowser === 'function') {
        await cloak.humanizeBrowser(browser, { humanize: true });
        humanized = true;
      }
    } catch {
      opts.logger.warn('cloakbrowser humanize layer unavailable on NativeEngine', {});
    }

    const contexts = browser.contexts();
    const ctx = contexts[0] ?? (await browser.newContext());
    const page = ctx.pages()[0] ?? (await ctx.newPage());

    return {
      driver: new PlaywrightDriver(page),
      humanized,
      close: async () => {
        try { await browser.close(); } catch { /* best effort */ }
      },
    };
  }

  async disconnect(profileId: string, logger: Logger): Promise<void> {
    const b = this.running.get(profileId);
    if (b) {
      try { await b.close(); } catch (e) {
        logger.warn('NativeEngine: browser close failed', { profile_id: profileId, reason: errorMessage(e).slice(0, 80) });
      }
      this.running.delete(profileId);
    }
  }

  private profileDir(profileId: string): string {
    // Sanitise the profileId so it's safe as a directory name.
    const safe = profileId.replace(/[^\w-]/g, '_').slice(0, 100);
    return join(this.opts.profilesDir, safe);
  }
}
