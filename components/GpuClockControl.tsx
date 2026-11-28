import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Gauge,
  Cpu,
  MemoryStick,
  RotateCcw,
  ShieldAlert,
  AlertCircle,
  Lock,
  ArrowUpToLine,
} from 'lucide-react';
import { GpuClockStatus, ClockLockMode } from '../types';
import {
  fetchGpuClockStatus,
  updateGpuClock,
  resetGpuClock,
  updateMemoryClock,
  resetMemoryClock,
} from '../services/api';

const POLL_MS = 5_000;

function roundToStep(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function buildPresets(min: number, max: number, step: number): number[] {
  if (max <= min) return [];
  const raw = [0.65, 0.8, 0.9, 1.0].map((ratio) => {
    const val = ratio === 1.0 ? max : roundToStep(max * ratio, step);
    return Math.min(max, Math.max(min, val));
  });
  return Array.from(new Set(raw)).sort((a, b) => a - b);
}

const GpuClockControl: React.FC = () => {
  const [status, setStatus] = useState<GpuClockStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // GPU clock interaction state
  const [gpuDraft, setGpuDraft] = useState<number | null>(null);
  const [gpuMode, setGpuMode] = useState<ClockLockMode>('cap');
  const [gpuDragging, setGpuDragging] = useState(false);
  const [gpuApplying, setGpuApplying] = useState(false);

  // Memory clock interaction state
  const [memDraft, setMemDraft] = useState<number | null>(null);
  const [memMode, setMemMode] = useState<ClockLockMode>('cap');
  const [memDragging, setMemDragging] = useState(false);
  const [memApplying, setMemApplying] = useState(false);

  const gpuDraggingRef = useRef(false);
  const gpuCommittingRef = useRef(false);
  const memDraggingRef = useRef(false);
  const memCommittingRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const s = await fetchGpuClockStatus();
      setStatus(s);
      if (s.gpuClockLock) setGpuMode(s.gpuClockLock.mode);
      if (s.memClockLock) setMemMode(s.memClockLock.mode);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
    const id = setInterval(() => {
      if (
        !gpuDraggingRef.current &&
        !gpuCommittingRef.current &&
        !memDraggingRef.current &&
        !memCommittingRef.current
      ) {
        void load();
      }
    }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  const supported = status?.supported ?? false;
  const isAdmin = status?.isAdmin ?? false;
  const canControl = supported && isAdmin;

  const gpuMin = status?.minGpuClockMHz ?? 210;
  const gpuMax = status?.maxGpuClockMHz ?? 0;
  const gpuCurrent = status?.currentGpuClockMHz ?? null;
  const gpuEffective = status?.gpuClockLock?.maxMHz ?? gpuCurrent ?? gpuMax;
  const gpuSliderValue = gpuDraft ?? gpuEffective;
  const gpuPresets = buildPresets(gpuMin, gpuMax, 15);

  const memMin = status?.minMemClockMHz ?? 405;
  const memMax = status?.maxMemClockMHz ?? 0;
  const memCurrent = status?.currentMemClockMHz ?? null;
  const memEffective = status?.memClockLock?.maxMHz ?? memCurrent ?? memMax;
  const memSliderValue = memDraft ?? memEffective;
  const memPresets = buildPresets(memMin, memMax, 50);

  // --- GPU Clock handlers ---
  const commitGpuClock = async (mhz: number, mode: ClockLockMode = gpuMode): Promise<void> => {
    if (gpuCommittingRef.current) return;
    gpuCommittingRef.current = true;
    gpuDraggingRef.current = true;
    setGpuDraft(mhz);
    setGpuApplying(true);
    setError(null);
    try {
      const s = await updateGpuClock(mhz, mode);
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      gpuCommittingRef.current = false;
      gpuDraggingRef.current = false;
      setGpuApplying(false);
      setGpuDraft(null);
      setGpuDragging(false);
    }
  };

  const handleGpuRelease = (): void => {
    if (gpuCommittingRef.current) return;
    gpuDraggingRef.current = false;
    setGpuDragging(false);
    const target = gpuDraft;
    if (target === null) return;
    if (status?.gpuClockLock && status.gpuClockLock.maxMHz === target && status.gpuClockLock.mode === gpuMode) {
      setGpuDraft(null);
      return;
    }
    void commitGpuClock(target, gpuMode);
  };

  const handleResetGpu = async (): Promise<void> => {
    if (!canControl || gpuApplying) return;
    setGpuApplying(true);
    setError(null);
    try {
      const s = await resetGpuClock();
      setStatus(s);
      setGpuDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGpuApplying(false);
    }
  };

  // --- Memory Clock handlers ---
  const commitMemClock = async (mhz: number, mode: ClockLockMode = memMode): Promise<void> => {
    if (memCommittingRef.current) return;
    memCommittingRef.current = true;
    memDraggingRef.current = true;
    setMemDraft(mhz);
    setMemApplying(true);
    setError(null);
    try {
      const s = await updateMemoryClock(mhz, mode);
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      memCommittingRef.current = false;
      memDraggingRef.current = false;
      setMemApplying(false);
      setMemDraft(null);
      setMemDragging(false);
    }
  };

  const handleMemRelease = (): void => {
    if (memCommittingRef.current) return;
    memDraggingRef.current = false;
    setMemDragging(false);
    const target = memDraft;
    if (target === null) return;
    if (status?.memClockLock && status.memClockLock.maxMHz === target && status.memClockLock.mode === memMode) {
      setMemDraft(null);
      return;
    }
    void commitMemClock(target, memMode);
  };

  const handleResetMem = async (): Promise<void> => {
    if (!canControl || memApplying) return;
    setMemApplying(true);
    setError(null);
    try {
      const s = await resetMemoryClock();
      setStatus(s);
      setMemDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMemApplying(false);
    }
  };

  const renderModeToggle = (
    mode: ClockLockMode,
    onChange: (next: ClockLockMode) => void,
    disabled: boolean,
    accent: 'cyan' | 'purple',
  ) => {
    const activeClasses =
      accent === 'cyan'
        ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
        : 'bg-purple-500/20 text-purple-300 border-purple-500/40';
    return (
      <div className="inline-flex rounded-lg bg-neutral-950/80 border border-neutral-800 p-0.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange('cap')}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors border ${
            mode === 'cap'
              ? activeClasses
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          } disabled:opacity-40`}
          title="Cap max boost clock (0 – Target MHz)"
        >
          <ArrowUpToLine className="w-3 h-3" />
          Cap
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange('lock')}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors border ${
            mode === 'lock'
              ? activeClasses
              : 'border-transparent text-neutral-400 hover:text-neutral-200'
          } disabled:opacity-40`}
          title="Lock fixed clock (Target MHz)"
        >
          <Lock className="w-3 h-3" />
          Lock
        </button>
      </div>
    );
  };

  return (
    <div className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-2">
          <Gauge className="w-5 h-5 text-cyan-400" />
          <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide">
            GPU Clock Controls
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {status && !status.isAdmin && (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/40 text-amber-300">
              <ShieldAlert className="w-3.5 h-3.5" />
              Run server as Admin to adjust
            </span>
          )}
        </div>
      </div>

      {/* Banners */}
      {loadError && !status && (
        <div className="mb-4 flex items-center justify-between gap-3 text-xs text-red-300 bg-red-950/40 border border-red-800/60 rounded-lg px-3 py-2">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4" /> {loadError}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            className="px-2 py-1 rounded bg-red-900/60 hover:bg-red-800 border border-red-700/60 font-semibold"
          >
            Retry
          </button>
        </div>
      )}
      {status && !supported && (
        <div className="mb-4 text-xs text-neutral-400 bg-neutral-800/50 border border-neutral-700/60 rounded-lg px-3 py-2">
          nvidia-smi is unavailable — live GPU and memory clock controls are disabled.
        </div>
      )}
      {error && (
        <div className="mb-4 flex items-start gap-2 text-xs text-red-300 bg-red-950/40 border border-red-800/60 rounded-lg px-3 py-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Section 1: GPU Core Clock */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-cyan-400" />
            <span className="text-sm font-semibold text-white">GPU Clock</span>
            <span
              className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full border ${
                status?.gpuClockLock
                  ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40'
                  : 'bg-neutral-800/80 text-neutral-400 border-neutral-700'
              }`}
            >
              {status?.gpuClockLock
                ? status.gpuClockLock.mode === 'lock'
                  ? `LOCK ${status.gpuClockLock.maxMHz} MHz`
                  : `CAP ≤ ${status.gpuClockLock.maxMHz} MHz`
                : 'AUTO'}
            </span>
          </div>
          {renderModeToggle(
            gpuMode,
            (next) => {
              setGpuMode(next);
              if (status?.gpuClockLock && canControl && !gpuApplying) {
                void commitGpuClock(status.gpuClockLock.maxMHz, next);
              }
            },
            !canControl || gpuApplying,
            'cyan',
          )}
        </div>

        <div className="flex items-baseline justify-between">
          <span className="text-xs font-mono text-neutral-400">
            Live: <span className="text-neutral-200">{gpuCurrent !== null ? `${gpuCurrent} MHz` : '-- MHz'}</span>
          </span>
          <span className="text-2xl font-bold text-white font-mono">
            {gpuSliderValue > 0 ? `${gpuSliderValue}` : '--'}
            <span className="text-sm font-normal text-neutral-400 ml-1">MHz</span>
          </span>
        </div>

        <input
          type="range"
          min={gpuMin}
          max={gpuMax > gpuMin ? gpuMax : gpuMin + 15}
          step={15}
          value={Math.min(gpuMax > gpuMin ? gpuMax : gpuMin + 15, Math.max(gpuMin, gpuSliderValue))}
          disabled={!canControl || gpuApplying}
          onChange={(e) => {
            setGpuDraft(Number(e.target.value));
            gpuDraggingRef.current = true;
            setGpuDragging(true);
          }}
          onMouseUp={handleGpuRelease}
          onTouchEnd={handleGpuRelease}
          onKeyUp={handleGpuRelease}
          onPointerUp={handleGpuRelease}
          className="w-full h-2.5 cursor-pointer accent-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed"
        />

        <div className="flex justify-between text-xs text-neutral-500 font-mono">
          <span>{gpuMin} MHz</span>
          <span className="text-neutral-400">
            {gpuDragging
              ? 'Release to apply'
              : gpuApplying
                ? 'Applying…'
                : !status
                  ? 'Connecting…'
                  : `Max ${gpuMax} MHz`}
          </span>
          <span>{gpuMax} MHz</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {gpuPresets.map((mhz) => (
            <button
              key={mhz}
              type="button"
              disabled={!canControl || gpuApplying}
              onClick={() => void commitGpuClock(mhz, gpuMode)}
              className={`px-3 py-1.5 text-xs font-semibold font-mono rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                status?.gpuClockLock?.maxMHz === mhz
                  ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300'
                  : 'bg-neutral-800/80 border-neutral-700 text-neutral-200 hover:border-cyan-500/50 hover:text-cyan-300'
              }`}
            >
              {mhz}
            </button>
          ))}
          <button
            type="button"
            disabled={!canControl || gpuApplying}
            onClick={() => void handleResetGpu()}
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Auto
          </button>
        </div>
      </div>

      {/* Divider */}
      <div className="my-5 border-t border-neutral-800" />

      {/* Section 2: Memory Clock */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MemoryStick className="w-4 h-4 text-purple-400" />
            <span className="text-sm font-semibold text-white">Memory Clock</span>
            <span
              className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full border ${
                status?.memClockLock
                  ? 'bg-purple-500/15 text-purple-300 border-purple-500/40'
                  : 'bg-neutral-800/80 text-neutral-400 border-neutral-700'
              }`}
            >
              {status?.memClockLock
                ? status.memClockLock.mode === 'lock'
                  ? `LOCK ${status.memClockLock.maxMHz} MHz`
                  : `CAP ≤ ${status.memClockLock.maxMHz} MHz`
                : 'AUTO'}
            </span>
          </div>
          {renderModeToggle(
            memMode,
            (next) => {
              setMemMode(next);
              if (status?.memClockLock && canControl && !memApplying) {
                void commitMemClock(status.memClockLock.maxMHz, next);
              }
            },
            !canControl || memApplying,
            'purple',
          )}
        </div>

        <div className="flex items-baseline justify-between">
          <span className="text-xs font-mono text-neutral-400">
            Live: <span className="text-neutral-200">{memCurrent !== null ? `${memCurrent} MHz` : '-- MHz'}</span>
          </span>
          <span className="text-2xl font-bold text-white font-mono">
            {memSliderValue > 0 ? `${memSliderValue}` : '--'}
            <span className="text-sm font-normal text-neutral-400 ml-1">MHz</span>
          </span>
        </div>

        <input
          type="range"
          min={memMin}
          max={memMax > memMin ? memMax : memMin + 50}
          step={50}
          value={Math.min(memMax > memMin ? memMax : memMin + 50, Math.max(memMin, memSliderValue))}
          disabled={!canControl || memApplying}
          onChange={(e) => {
            setMemDraft(Number(e.target.value));
            memDraggingRef.current = true;
            setMemDragging(true);
          }}
          onMouseUp={handleMemRelease}
          onTouchEnd={handleMemRelease}
          onKeyUp={handleMemRelease}
          onPointerUp={handleMemRelease}
          className="w-full h-2.5 cursor-pointer accent-purple-400 disabled:opacity-50 disabled:cursor-not-allowed"
        />

        <div className="flex justify-between text-xs text-neutral-500 font-mono">
          <span>{memMin} MHz</span>
          <span className="text-neutral-400">
            {memDragging
              ? 'Release to apply'
              : memApplying
                ? 'Applying…'
                : !status
                  ? 'Connecting…'
                  : `Max ${memMax} MHz`}
          </span>
          <span>{memMax} MHz</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {memPresets.map((mhz) => (
            <button
              key={mhz}
              type="button"
              disabled={!canControl || memApplying}
              onClick={() => void commitMemClock(mhz, memMode)}
              className={`px-3 py-1.5 text-xs font-semibold font-mono rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                status?.memClockLock?.maxMHz === mhz
                  ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                  : 'bg-neutral-800/80 border-neutral-700 text-neutral-200 hover:border-purple-500/50 hover:text-purple-300'
              }`}
            >
              {mhz}
            </button>
          ))}
          <button
            type="button"
            disabled={!canControl || memApplying}
            onClick={() => void handleResetMem()}
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Auto
          </button>
        </div>
      </div>

      {/* Footer status */}
      {status?.lastAction && (
        <div className="mt-4 pt-3 border-t border-neutral-800/80 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-mono text-neutral-400">
          <span>{status.lastAction}</span>
          {status.lastActionAt && (
            <>
              <span className="text-neutral-600">•</span>
              <span className="text-neutral-500">
                {new Date(status.lastActionAt).toLocaleTimeString()}
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default GpuClockControl;
