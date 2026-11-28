import React, { useState, useEffect, useRef } from 'react';
import {
  Terminal,
  Play,
  Square,
  Loader2,
  AlertCircle,
  Clock,
  X,
} from 'lucide-react';
import { BridgeStatus } from '../types';
import { startBridge, stopBridge } from '../services/api';

interface BridgeControlProps {
  status: BridgeStatus | null;
  onStatusChange: (next: BridgeStatus) => void;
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

const BridgeControl: React.FC<BridgeControlProps> = ({ status, onStatusChange }) => {
  const [busy, setBusy] = useState<'starting' | 'stopping' | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const confirmTimerRef = useRef<number | null>(null);

  const running = status?.running ?? false;

  useEffect(() => {
    if (!running || !status?.startedAt) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running, status?.startedAt]);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const clearConfirm = () => {
    setConfirmStop(false);
    if (confirmTimerRef.current) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  };

  const handleStart = async () => {
    if (busy) return;
    setError(null);
    setBusy('starting');
    try {
      const next = await startBridge();
      onStatusChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleStopClick = async () => {
    if (busy) return;

    if (!confirmStop) {
      setConfirmStop(true);
      confirmTimerRef.current = window.setTimeout(() => {
        setConfirmStop(false);
        confirmTimerRef.current = null;
      }, 4000);
      return;
    }

    clearConfirm();
    setError(null);
    setBusy('stopping');
    try {
      const next = await stopBridge();
      onStatusChange(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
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

  return (
    <section className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`p-2 rounded-lg border ${
              running
                ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
                : 'bg-neutral-800/80 border-neutral-700 text-neutral-400'
            }`}
          >
            <Terminal className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-white leading-tight">API Bridge</h2>
            <p className="text-xs text-neutral-400 font-mono">
              agent_bridge.py · :{status?.port ?? 8787}
            </p>
          </div>
        </div>

        <span
          className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-mono font-semibold border ${pillClasses}`}
        >
          <span className={`w-2 h-2 rounded-full ${dotClasses}`} />
          {pillText}
        </span>
      </div>

      <div className="flex items-center justify-between text-xs font-mono text-neutral-400 px-1">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-neutral-500" />
          Uptime: <span className="text-neutral-200">{uptimeDisplay}</span>
        </span>
        <span>
          PID: <span className="text-neutral-200">{running && status?.pid ? status.pid : '--'}</span>
        </span>
      </div>

      {busy ? (
        <button
          type="button"
          disabled
          className="w-full py-3.5 px-4 rounded-xl bg-neutral-800/90 border border-neutral-700 text-neutral-300 font-semibold text-sm flex items-center justify-center gap-2 cursor-not-allowed"
        >
          <Loader2 className="w-4 h-4 animate-spin" />
          {busy === 'starting' ? 'Starting Bridge & Tailscale Funnel…' : 'Stopping Bridge & Funnel…'}
        </button>
      ) : running ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleStopClick()}
            className={`flex-1 py-3.5 px-4 rounded-xl border font-semibold text-sm flex items-center justify-center gap-2 transition-all active:scale-[0.99] ${
              confirmStop
                ? 'bg-red-600 hover:bg-red-500 border-red-500 text-white'
                : 'bg-red-950/45 hover:bg-red-950/75 border-red-800/70 text-red-200'
            }`}
          >
            <Square className="w-4 h-4 fill-current" />
            {confirmStop ? 'Tap Again to Stop Bridge & Funnel' : 'Stop API Bridge'}
          </button>
          {confirmStop && (
            <button
              type="button"
              onClick={clearConfirm}
              aria-label="Cancel stop"
              className="p-3.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => void handleStart()}
          className="w-full py-3.5 px-4 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 active:scale-[0.99] border border-emerald-500/40 text-emerald-300 font-semibold text-sm flex items-center justify-center gap-2 transition-all"
        >
          <Play className="w-4 h-4 fill-current" />
          Start API Bridge
        </button>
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

export default BridgeControl;
