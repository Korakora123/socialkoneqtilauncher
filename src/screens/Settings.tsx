import { useEffect, useState } from 'react';
import { sk } from '../renderer/bridge';
import type { AgentSnapshot, SettingsView } from '../shared/ipc';
import { Card, Details, Notice } from '../components/ui';

type Msg = { kind: 'ok' | 'error' | 'info'; text: string; details?: string } | null;

export function Settings({ snap }: { snap: AgentSnapshot }): JSX.Element {
  const [s, setS] = useState<SettingsView | null>(null);
  const [brainUrl, setBrainUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [adsUrl, setAdsUrl] = useState('');
  const [adsKey, setAdsKey] = useState('');
  const [msg, setMsg] = useState<Msg>(null);
  const [busy, setBusy] = useState(false);
  const [updateReady, setUpdateReady] = useState<string | null>(null);

  useEffect(() => {
    void sk.getSettings().then((v) => { setS(v); setBrainUrl(v.brain_url); setAdsUrl(v.adspower_url); });
    return sk.onUpdateReady((info) => setUpdateReady(info.version));
  }, []);

  if (!s) return <div className="text-ink-2">Loading…</div>;

  const save = async (): Promise<void> => {
    setBusy(true);
    const r = await sk.saveSettings({
      ...(brainUrl !== s.brain_url ? { brain_url: brainUrl } : {}),
      ...(adsUrl !== s.adspower_url ? { adspower_url: adsUrl } : {}),
      ...(apiKey ? { api_key: apiKey } : {}),
      ...(adsKey ? { adspower_api_key: adsKey } : {}),
    });
    setBusy(false);
    if (r.ok) { setS(r.data); setApiKey(''); setAdsKey(''); setMsg({ kind: 'ok', text: 'Saved — reconnecting…' }); }
    else setMsg({ kind: 'error', text: r.error.message });
  };

  const validate = async (): Promise<void> => {
    setBusy(true);
    const r = await sk.validateKey();
    setBusy(false);
    setMsg(r.ok
      ? { kind: 'ok', text: `API key is valid — ${r.data.user.name ?? 'your account'} (${r.data.user.plan} plan)` }
      : { kind: 'error', text: 'This API key was not accepted. Copy it again from Settings in the dashboard.', details: r.error.message });
  };

  const testConn = async (): Promise<void> => {
    setBusy(true);
    const r = await sk.testConnection();
    setBusy(false);
    if (!r.ok) return setMsg({ kind: 'error', text: 'Test failed', details: r.error.message });
    const parts = [r.data.brain ? 'SocialKoneqti reachable' : 'SocialKoneqti not reachable', r.data.adspower === 'running' ? 'AdsPower running' : 'AdsPower not detected'];
    setMsg({ kind: r.data.brain && r.data.adspower === 'running' ? 'ok' : 'error', text: parts.join(' · ') });
  };

  const toggleAuto = async (v: boolean): Promise<void> => {
    const r = await sk.saveSettings({ auto_start: v });
    if (r.ok) setS(r.data);
  };

  const switchEngine = async (engine: 'adspower' | 'native'): Promise<void> => {
    setBusy(true);
    const r = await sk.saveSettings({ browser_engine: engine });
    setBusy(false);
    if (r.ok) { setS(r.data); setMsg({ kind: 'ok', text: `Switched to ${engine === 'native' ? 'Native Chromium' : 'AdsPower'} engine — reconnecting…` }); }
    else setMsg({ kind: 'error', text: r.error.message });
  };

  const updates = async (): Promise<void> => {
    const r = await sk.checkForUpdates();
    setMsg(r.ok ? { kind: r.data.available ? 'ok' : 'info', text: r.data.message } : { kind: 'error', text: r.error.message });
  };

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <h1 className="font-display text-2xl font-bold">Settings</h1>

      <Card title="Connection">
        <div className="grid grid-cols-[140px_1fr] items-center gap-x-4 gap-y-3 text-sm">
          <label className="text-ink-2" htmlFor="brain">Brain URL</label>
          <input id="brain" className="input" value={brainUrl} onChange={(e) => setBrainUrl(e.target.value)} />
          <label className="text-ink-2" htmlFor="key">API key</label>
          <input id="key" className="input font-mono" type="password" autoComplete="off"
            placeholder={s.has_api_key ? s.api_key_masked : 'sk_live_… (from dashboard → Settings)'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>Save</button>
          <button type="button" className="btn-ghost" disabled={busy || !s.has_api_key} onClick={() => void validate()}>Validate key</button>
          <button type="button" className="btn-ghost" disabled={busy} onClick={() => void testConn()}>Test connection</button>
        </div>
      </Card>

      <Card title="AdsPower">
        <div className="grid grid-cols-[140px_1fr] items-center gap-x-4 gap-y-3 text-sm">
          <label className="text-ink-2" htmlFor="ads">Local API URL</label>
          <input id="ads" className="input" value={adsUrl} onChange={(e) => setAdsUrl(e.target.value)} />
          <label className="text-ink-2" htmlFor="adskey">API key (optional)</label>
          <input id="adskey" className="input font-mono" type="password" autoComplete="off"
            placeholder={s.has_adspower_api_key ? 'Saved' : 'Only if AdsPower API security is on'} value={adsKey} onChange={(e) => setAdsKey(e.target.value)} />
        </div>
        <div className="mt-4"><button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>Save</button></div>
      </Card>

      <Card title="Browser Engine">
        <p className="mb-3 text-sm text-ink-2">Choose how the agent opens browser profiles to run jobs.</p>
        <div className="space-y-2">
          <label className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm transition-colors hover:bg-navy-4"
            style={{ borderColor: s.browser_engine === 'adspower' ? 'var(--violet)' : 'var(--border)' }}>
            <input type="radio" name="engine" className="accent-violet-600" checked={s.browser_engine === 'adspower'}
              onChange={() => void switchEngine('adspower')} disabled={busy} />
            <span>
              <span className="font-medium text-ink-1">AdsPower</span>
              <span className="ml-2 text-ink-2">Uses AdsPower Local API · full anti-fingerprint profile management</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm transition-colors hover:bg-navy-4"
            style={{ borderColor: s.browser_engine === 'native' ? 'var(--violet)' : 'var(--border)' }}>
            <input type="radio" name="engine" className="accent-violet-600" checked={s.browser_engine === 'native'}
              onChange={() => void switchEngine('native')} disabled={busy} />
            <span>
              <span className="font-medium text-ink-1">Native Chromium</span>
              <span className="ml-2 text-ink-2">Playwright Chromium directly · no AdsPower required · persistent profile per account</span>
            </span>
          </label>
        </div>
        {s.browser_engine === 'native' && (
          <p className="mt-2 text-xs text-ink-2">Profile data is stored in your app data folder under <span className="font-mono">native-profiles/</span>.</p>
        )}
      </Card>

      <Card title="Preferences">
        <label className="flex cursor-pointer items-center justify-between py-1.5 text-sm">
          <span>Start automatically when Windows starts</span>
          <input type="checkbox" className="h-4 w-4 accent-violet-600" checked={s.auto_start} onChange={(e) => void toggleAuto(e.target.checked)} />
        </label>
        <label className="flex cursor-pointer items-center justify-between py-1.5 text-sm">
          <span>Pause all agents</span>
          <input type="checkbox" className="h-4 w-4 accent-violet-600" checked={snap.paused_local} onChange={(e) => void (e.target.checked ? sk.pause() : sk.resume())} />
        </label>
      </Card>

      <Card title="About">
        <div className="flex items-center justify-between text-sm">
          <span className="text-ink-2">Version {s.version}{snap.latest_version && snap.latest_version !== s.version ? ` · ${snap.latest_version} available` : ''}</span>
          <button type="button" className="btn-ghost btn-sm" onClick={() => void updates()}>Check for updates</button>
        </div>
        {updateReady && (
          <div className="mt-3 flex items-center justify-between rounded-lg border border-mint/30 bg-mint/10 px-3 py-2 text-sm">
            <span className="text-mint">v{updateReady} downloaded — quit the app to install</span>
            <button type="button" className="btn-sm ml-3 rounded bg-mint px-3 py-1 font-medium text-navy-1 hover:bg-mint/90"
              onClick={() => void sk.quitAndInstall()}>
              Quit &amp; Install
            </button>
          </div>
        )}
      </Card>

      {msg && <Notice kind={msg.kind}>{msg.text}{msg.details && <Details text={msg.details} />}</Notice>}
    </div>
  );
}
