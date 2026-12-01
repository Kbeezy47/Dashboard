import React, { useState, useEffect } from 'react';
import {
  TerminalSquare,
  ExternalLink,
  Copy,
  Check,
  Loader2,
  AlertCircle,
  Clock,
  X,
} from 'lucide-react';
import { TerminalStatus } from '../types';
import { startTerminal, stopTerminal } from '../services/api';

interface TerminalControlProps {
  status: TerminalStatus | null;
  onStatusChange: (next: TerminalStatus) => void;
}

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;

  const pad = (n: number) => String(n).padStart(2, '0');
  if (days > 0) return `${days}d ${hours}h ${pad(minutes)}m`;
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  return `${minutes}m ${pad(seconds)}s`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

const TerminalControl: React.FC<TerminalControlProps> = ({ status, onStatusChange }) => {
  const [busy, setBusy] = useState<'starting' | 'stopping' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const running = status?.running ?? false;
  const port = status?.port ?? 8765;

  useEffect(() => {
    if (!running || !status?.startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, status?.startedAt]);

  const handleToggle = async () => {
    if (busy) return;
    setError(null);
    const wantStart = !running;
    setBusy(wantStart ? 'starting' : 'stopping');
    try {
      const next = wantStart ? await startTerminal() : await stopTerminal();
      onStatusChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCopy = async (url: string) => {
    const ok = await copyToClipboard(url);
    if (ok) {
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl((prev) => (prev === url ? null : prev)), 1500);
    }
  };

  const uptimeDisplay =
    running && status?.startedAt
      ? formatDuration((now - Date.parse(status.startedAt)) / 1000)
      : '--';

  const pillText = busy
    ? busy === 'starting'
      ? 'STARTING'
      : 'STOPPING'
    : running
      ? 'RUNNING'
      : 'STOPPED';

  const pillClasses = busy
    ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
    : running
      ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
      : 'bg-neutral-800/80 text-neutral-400 border-neutral-700';

  const dotClasses = busy
    ? 'bg-amber-400 animate-pulse'
    : running
      ? 'bg-emerald-400 animate-pulse'
      : 'bg-neutral-500';

  // Pick the best quick-launch URL based on how the user is currently viewing the dashboard
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  const primaryLaunchUrl =
    currentHost === 'localhost' || currentHost === '127.0.0.1'
      ? (status?.urls?.local ?? `http://localhost:${port}`)
      : status?.urls?.tailscale && currentHost.endsWith('.ts.net')
        ? status.urls.tailscale
        : `http://${currentHost}:${port}`;

  const urlEntries: Array<{ label: string; url: string }> = [];
  if (status?.urls?.tailscale) urlEntries.push({ label: 'Tailscale', url: status.urls.tailscale });
  if (status?.urls?.lan) urlEntries.push({ label: 'LAN', url: status.urls.lan });
  if (status?.urls?.local) urlEntries.push({ label: 'Local', url: status.urls.local });

  return (
    <section className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`p-2 rounded-lg border shrink-0 ${
              running
                ? 'bg-blue-500/10 border-blue-500/30 text-blue-400'
                : 'bg-neutral-800/80 border-neutral-700 text-neutral-400'
            }`}
          >
            <TerminalSquare className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-white leading-tight truncate">
              PowerShell Terminal PWA
            </h2>
            <p className="text-xs text-neutral-400 font-mono truncate">
              0.0.0.0:{port} · Mobile Shell
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span
            className={`hidden sm:inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-mono font-semibold border ${pillClasses}`}
          >
            <span className={`w-2 h-2 rounded-full ${dotClasses}`} />
            {pillText}
          </span>

          {/* Enable / Disable Toggle Switch */}
          <button
            type="button"
            role="switch"
            aria-checked={running}
            aria-label={running ? 'Stop PowerShell Terminal PWA' : 'Start PowerShell Terminal PWA'}
            disabled={Boolean(busy)}
            onClick={() => void handleToggle()}
            className={`relative inline-flex h-8 w-14 items-center rounded-full border transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/50 ${
              busy
                ? 'bg-amber-500/20 border-amber-500/40 cursor-wait'
                : running
                  ? 'bg-blue-600 border-blue-500 cursor-pointer'
                  : 'bg-neutral-800 border-neutral-700 cursor-pointer'
            }`}
          >
            <span
              className={`inline-flex h-6 w-6 transform items-center justify-center rounded-full bg-white shadow transition-transform ${
                running ? 'translate-x-7' : 'translate-x-1'
              }`}
            >
              {busy && <Loader2 className="w-3.5 h-3.5 text-neutral-700 animate-spin" />}
            </span>
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between text-xs font-mono text-neutral-400 px-1">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-neutral-500" />
          Uptime: <span className="text-neutral-200">{uptimeDisplay}</span>
        </span>
        <span className="inline-flex items-center gap-2">
          <span className={`sm:hidden inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${pillClasses}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${dotClasses}`} />
            {pillText}
          </span>
          <span>
            PID: <span className="text-neutral-200">{running && status?.pid ? status.pid : '--'}</span>
          </span>
        </span>
      </div>

      {/* Quick-Launch Link & Network URLs when Active */}
      {running && !busy && (
        <div className="space-y-2.5 pt-1">
          <a
            href={primaryLaunchUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full py-3 px-4 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 active:scale-[0.99] border border-blue-500/40 text-blue-300 font-semibold text-sm flex items-center justify-center gap-2 transition-all"
          >
            <ExternalLink className="w-4 h-4" />
            Open PowerShell Terminal
          </a>

          {urlEntries.length > 0 && (
            <div className="space-y-1.5">
              {urlEntries.map(({ label, url }) => (
                <div
                  key={label}
                  className="flex items-center justify-between gap-2 bg-neutral-950/70 border border-neutral-800/90 rounded-lg px-3 py-2 text-xs font-mono"
                >
                  <span className="text-neutral-500 shrink-0 w-16">{label}</span>
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-400 hover:text-blue-300 truncate flex-1"
                  >
                    {url}
                  </a>
                  <button
                    type="button"
                    onClick={() => void handleCopy(url)}
                    aria-label={`Copy ${label} URL`}
                    className="p-1.5 rounded-md bg-neutral-800/80 hover:bg-neutral-700 text-neutral-300 transition-colors shrink-0"
                  >
                    {copiedUrl === url ? (
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start justify-between gap-2 bg-red-950/50 border border-red-800/80 text-red-200 text-xs rounded-lg px-3 py-2.5">
          <span className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            {error}
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-red-400 hover:text-red-200 p-0.5"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </section>
  );
};

export default TerminalControl;
