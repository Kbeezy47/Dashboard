import React, { useState, useEffect, useRef } from 'react';
import { Power, Play, Square, Loader2, AlertCircle, Clock, X, Flame } from 'lucide-react';
import { MinerStatus } from '../types';
import { startMiner, stopMiner } from '../services/api';

interface MinerControlProps {
  status: MinerStatus | null;
  onStatusChange: (next: MinerStatus) => void;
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

const MinerControl: React.FC<MinerControlProps> = ({ status, onStatusChange }) => {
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
      const next = await startMiner();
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
      const next = await stopMiner();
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
      ? 'bg-green-500/10 text-green-400 border-green-500/30'
      : 'bg-neutral-800/80 text-neutral-400 border-neutral-700';

  const dotClasses = busy
    ? 'bg-amber-400 animate-pulse'
    : running
      ? 'bg-green-400 animate-pulse'
      : 'bg-neutral-500';

  return (
    <section className="bg-[#18181b] border border-neutral-800 rounded-xl p-5 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`p-2 rounded-lg border ${
              running
                ? 'bg-green-500/10 border-green-500/20 text-green-400'
                : 'bg-neutral-800/80 border-neutral-700 text-neutral-400'
            }`}
          >
            <Power className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-white leading-tight">Miner Control</h2>
            <p className="text-xs text-neutral-400 font-mono">krig-miner.exe</p>
          </div>
        </div>

        <span
          className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-mono font-semibold border ${pillClasses}`}
        >
          <span className={`w-2 h-2 rounded-full ${dotClasses}`} />
          {pillText}
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-neutral-400 px-1">
        <span className="inline-flex items-center gap-1.5">
          <Clock className="w-3.5 h-3.5 text-neutral-500" />
          Uptime: <span className="text-neutral-200">{uptimeDisplay}</span>
        </span>
        <span className="inline-flex items-center gap-1 text-amber-400/90" title="Automatically stops miner if GPU hotspot exceeds threshold">
          <Flame className="w-3.5 h-3.5" />
          Cutoff &gt; {status?.thermalShutdownThresholdC ?? 90}°C
        </span>
        <span>
          PID: <span className="text-neutral-200">{running && status?.pid ? status.pid : '--'}</span>
        </span>
      </div>

      {!running && status?.lastThermalShutdown && (
        <div className="flex items-start gap-2 bg-amber-950/50 border border-amber-700/70 text-amber-200 text-xs rounded-lg px-3 py-2.5">
          <Flame className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <span>
            Thermal cutoff triggered at{' '}
            <strong className="font-mono text-amber-100">
              {status.lastThermalShutdown.hotSpotTempC.toFixed(1)}°C
            </strong>{' '}
            GPU hotspot (&gt; {status.lastThermalShutdown.thresholdC}°C) at{' '}
            {new Date(status.lastThermalShutdown.triggeredAt).toLocaleTimeString()}.
            {status.lastThermalShutdown.error
              ? ` Stop error: ${status.lastThermalShutdown.error}`
              : ' Miner was shut down automatically.'}
          </span>
        </div>
      )}

      {busy ? (
        <button
          type="button"
          disabled
          className="w-full py-3.5 px-4 rounded-xl bg-neutral-800/90 border border-neutral-700 text-neutral-300 font-semibold text-sm flex items-center justify-center gap-2 cursor-not-allowed"
        >
          <Loader2 className="w-4 h-4 animate-spin text-amber-400" />
          {busy === 'starting' ? 'Starting Miner...' : 'Stopping Miner...'}
        </button>
      ) : running ? (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleStopClick}
            className={`flex-1 py-3.5 px-4 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition-colors border ${
              confirmStop
                ? 'bg-red-600 hover:bg-red-500 border-red-500 text-white'
                : 'bg-red-950/50 hover:bg-red-900/60 border-red-800/70 text-red-300'
            }`}
          >
            <Square className="w-4 h-4 fill-current" />
            {confirmStop ? 'Tap Again to Confirm Stop' : 'Stop Miner'}
          </button>
          {confirmStop && (
            <button
              type="button"
              onClick={clearConfirm}
              className="px-4 py-3.5 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-300 text-sm font-medium transition-colors"
            >
              Cancel
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={handleStart}
          className="w-full py-3.5 px-4 rounded-xl bg-green-950/60 hover:bg-green-900/70 border border-green-700/70 text-green-300 font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
        >
          <Play className="w-4 h-4 fill-current" />
          Start Miner
        </button>
      )}

      {error && (
        <div className="flex items-start justify-between gap-2 bg-red-950/50 border border-red-800/80 text-red-200 text-xs rounded-lg px-3 py-2.5">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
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

export default MinerControl;