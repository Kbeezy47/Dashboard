import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Gauge,
  Cpu,
  MemoryStick,
  RotateCcw,
  ShieldAlert,
  AlertCircle,
  Minus,
  Plus,
} from 'lucide-react';
import { GpuClockStatus } from '../types';
import {
  fetchGpuClockStatus,
  updateGpuClockOffset,
  resetGpuClock,
  updateMemoryClockOffset,
  resetMemoryClock,
  resetAllGpuClocks,
} from '../services/api';

const POLL_MS = 5_000;
const GPU_STEP_MHZ = 15;
const MEM_STEP_MHZ = 50;

const CORE_PRESET_CANDIDATES = [-200, -100, 0, 100, 200, 300];
const MEM_PRESET_CANDIDATES = [-500, 0, 500, 1000, 2000, 2500];

function formatOffset(offset: number): string {
  if (offset > 0) return `+${offset}`;
  if (offset < 0) return `${offset}`;
  return '+0';
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function getZeroPositionPct(min: number, max: number): number {
  if (max <= min) return 50;
  return clamp(((0 - min) / (max - min)) * 100, 0, 100);
}

const GpuClockControl: React.FC = () => {
  const [status, setStatus] = useState<GpuClockStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Core Clock Offset interaction state
  const [gpuDraft, setGpuDraft] = useState<number | null>(null);
  const [gpuDragging, setGpuDragging] = useState(false);
  const [gpuApplying, setGpuApplying] = useState(false);

  // Memory Clock Offset interaction state
  const [memDraft, setMemDraft] = useState<number | null>(null);
  const [memDragging, setMemDragging] = useState(false);
  const [memApplying, setMemApplying] = useState(false);

  const [resettingAll, setResettingAll] = useState(false);

  const gpuDraggingRef = useRef(false);
  const gpuCommittingRef = useRef(false);
  const memDraggingRef = useRef(false);
  const memCommittingRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const s = await fetchGpuClockStatus();
      setStatus(s);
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
  const offsetSupported = status?.offsetSupported ?? false;
  const isAdmin = status?.isAdmin ?? false;
  const canControl = supported && offsetSupported && isAdmin;
  const anyBusy = gpuApplying || memApplying || resettingAll;

  const gpuMin = status?.minGpuOffsetMHz ?? -1000;
  const gpuMax = status?.maxGpuOffsetMHz ?? 1000;
  const gpuOffset = status?.gpuOffsetMHz ?? 0;
  const gpuSliderValue = gpuDraft ?? gpuOffset;
  const gpuZeroPct = getZeroPositionPct(gpuMin, gpuMax);
  const gpuPresets = CORE_PRESET_CANDIDATES.filter((v) => v >= gpuMin && v <= gpuMax);

  const memMin = status?.minMemOffsetMHz ?? -2000;
  const memMax = status?.maxMemOffsetMHz ?? 6000;
  const memOffset = status?.memOffsetMHz ?? 0;
  const memSliderValue = memDraft ?? memOffset;
  const memZeroPct = getZeroPositionPct(memMin, memMax);
  const memPresets = MEM_PRESET_CANDIDATES.filter((v) => v >= memMin && v <= memMax);

  const hasNonZeroOffset = gpuOffset !== 0 || memOffset !== 0;

  // --- Core Clock Offset handlers ---
  const commitGpuOffset = async (offsetMHz: number): Promise<void> => {
    if (gpuCommittingRef.current) return;
    const clamped = clamp(Math.round(offsetMHz), gpuMin, gpuMax);
    gpuCommittingRef.current = true;
    gpuDraggingRef.current = true;
    setGpuDraft(clamped);
    setGpuApplying(true);
    setError(null);
    try {
      const s = await updateGpuClockOffset(clamped);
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
    if (target === gpuOffset) {
      setGpuDraft(null);
      return;
    }
    void commitGpuOffset(target);
  };

  const handleResetGpu = async (): Promise<void> => {
    if (!canControl || anyBusy) return;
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

  // --- Memory Clock Offset handlers ---
  const commitMemOffset = async (offsetMHz: number): Promise<void> => {
    if (memCommittingRef.current) return;
    const clamped = clamp(Math.round(offsetMHz), memMin, memMax);
    memCommittingRef.current = true;
    memDraggingRef.current = true;
    setMemDraft(clamped);
    setMemApplying(true);
    setError(null);
    try {
      const s = await updateMemoryClockOffset(clamped);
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
    if (target === memOffset) {
      setMemDraft(null);
      return;
    }
    void commitMemOffset(target);
  };

  const handleResetMem = async (): Promise<void> => {
    if (!canControl || anyBusy) return;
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

  const handleResetAll = async (): Promise<void> => {
    if (!canControl || anyBusy) return;
    setResettingAll(true);
    setError(null);
    try {
      const s = await resetAllGpuClocks();
      setStatus(s);
      setGpuDraft(null);
      setMemDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setResettingAll(false);
    }
  };

  const offsetTextColor = (val: number, accent: 'cyan' | 'purple'): string => {
    if (val > 0) return accent === 'cyan' ? 'text-cyan-300' : 'text-purple-300';
    if (val < 0) return 'text-amber-300';
    return 'text-white';
  };

  const badgeStyle = (val: number, accent: 'cyan' | 'purple'): string => {
    if (val > 0) {
      return accent === 'cyan'
        ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/40'
        : 'bg-purple-500/15 text-purple-300 border-purple-500/40';
    }
    if (val < 0) return 'bg-amber-500/15 text-amber-300 border-amber-500/40';
    return 'bg-neutral-800/80 text-neutral-400 border-neutral-700';
  };

  return (
    <div className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-2">
          <Gauge className="w-5 h-5 text-cyan-400" />
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide leading-tight">
              GPU Overclocking
            </h2>
            <p className="text-[11px] font-mono text-neutral-400">
              Offset from stock base curve (NVML)
              {status?.pstate !== null && status?.pstate !== undefined ? ` · P${status.pstate}` : ''}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {status && !status.isAdmin && (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/40 text-amber-300">
              <ShieldAlert className="w-3.5 h-3.5" />
              Run server as Admin to adjust
            </span>
          )}
          <button
            type="button"
            disabled={!canControl || anyBusy}
            onClick={() => void handleResetAll()}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
              hasNonZeroOffset
                ? 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                : 'bg-neutral-800/80 border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:text-white'
            }`}
            title="Reset Core & Memory offsets back to stock Base (+0 MHz)"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset All
          </button>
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
      {status && (!supported || !offsetSupported) && (
        <div className="mb-4 text-xs text-neutral-400 bg-neutral-800/50 border border-neutral-700/60 rounded-lg px-3 py-2">
          NVML clock offset control is unavailable on this system.
        </div>
      )}
      {error && (
        <div className="mb-4 flex items-start gap-2 text-xs text-red-300 bg-red-950/40 border border-red-800/60 rounded-lg px-3 py-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Section 1: Core Clock Offset */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-cyan-400" />
            <span className="text-sm font-semibold text-white">Core Clock</span>
            <span
              className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full border ${badgeStyle(gpuOffset, 'cyan')}`}
            >
              {gpuOffset === 0 ? 'BASE' : `${formatOffset(gpuOffset)} MHz`}
            </span>
          </div>
          <span className="text-xs font-mono text-neutral-400">
            Live:{' '}
            <span className="text-neutral-200">
              {status?.currentGpuClockMHz !== null && status?.currentGpuClockMHz !== undefined
                ? `${status.currentGpuClockMHz} MHz`
                : '-- MHz'}
            </span>
            {status?.baseMaxGpuClockMHz ? (
              <span className="text-neutral-500"> · Base {status.baseMaxGpuClockMHz}</span>
            ) : null}
          </span>
        </div>

        <div className="flex items-baseline justify-between">
          <span className="text-xs font-mono text-neutral-500">
            Offset from Base ({gpuMin} to +{gpuMax} MHz)
          </span>
          <span className={`text-2xl font-bold font-mono ${offsetTextColor(gpuSliderValue, 'cyan')}`}>
            {formatOffset(gpuSliderValue)}
            <span className="text-sm font-normal text-neutral-400 ml-1">MHz</span>
          </span>
        </div>

        {/* Slider with fine-tune - / + buttons and 0-Base marker */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            disabled={!canControl || anyBusy || gpuOffset <= gpuMin}
            onClick={() => void commitGpuOffset(gpuOffset - GPU_STEP_MHZ)}
            aria-label={`Decrease Core Clock offset by ${GPU_STEP_MHZ} MHz`}
            className="p-2 rounded-lg bg-neutral-800/90 border border-neutral-700 text-neutral-200 hover:border-cyan-500/50 hover:text-cyan-300 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Minus className="w-4 h-4" />
          </button>

          <div className="relative flex-1 flex items-center py-2">
            {/* Zero (Base) tick mark */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-neutral-500/70 rounded-full"
              style={{ left: `${gpuZeroPct}%` }}
            />
            <input
              type="range"
              min={gpuMin}
              max={gpuMax}
              step={GPU_STEP_MHZ}
              value={clamp(gpuSliderValue, gpuMin, gpuMax)}
              disabled={!canControl || anyBusy}
              onChange={(e) => {
                setGpuDraft(Number(e.target.value));
                gpuDraggingRef.current = true;
                setGpuDragging(true);
              }}
              onMouseUp={handleGpuRelease}
              onTouchEnd={handleGpuRelease}
              onKeyUp={handleGpuRelease}
              onPointerUp={handleGpuRelease}
              className="relative z-10 w-full h-2.5 cursor-pointer accent-cyan-400 disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>

          <button
            type="button"
            disabled={!canControl || anyBusy || gpuOffset >= gpuMax}
            onClick={() => void commitGpuOffset(gpuOffset + GPU_STEP_MHZ)}
            aria-label={`Increase Core Clock offset by ${GPU_STEP_MHZ} MHz`}
            className="p-2 rounded-lg bg-neutral-800/90 border border-neutral-700 text-neutral-200 hover:border-cyan-500/50 hover:text-cyan-300 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        <div className="flex justify-between text-xs text-neutral-500 font-mono">
          <span>{gpuMin} MHz</span>
          <span className="text-neutral-400">
            {gpuDragging
              ? 'Release to apply'
              : gpuApplying
                ? 'Applying…'
                : !status
                  ? 'Connecting…'
                  : '0 = Stock Base'}
          </span>
          <span>+{gpuMax} MHz</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {gpuPresets.map((val) => (
            <button
              key={val}
              type="button"
              disabled={!canControl || anyBusy}
              onClick={() => void commitGpuOffset(val)}
              className={`px-3 py-1.5 text-xs font-semibold font-mono rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                gpuOffset === val
                  ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300'
                  : 'bg-neutral-800/80 border-neutral-700 text-neutral-200 hover:border-cyan-500/50 hover:text-cyan-300'
              }`}
            >
              {val === 0 ? 'Base' : formatOffset(val)}
            </button>
          ))}
          <button
            type="button"
            disabled={!canControl || anyBusy || gpuOffset === 0}
            onClick={() => void handleResetGpu()}
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            0
          </button>
        </div>
      </div>

      {/* Divider */}
      <div className="my-5 border-t border-neutral-800" />

      {/* Section 2: Memory Clock Offset */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MemoryStick className="w-4 h-4 text-purple-400" />
            <span className="text-sm font-semibold text-white">Memory Clock</span>
            <span
              className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded-full border ${badgeStyle(memOffset, 'purple')}`}
            >
              {memOffset === 0 ? 'BASE' : `${formatOffset(memOffset)} MHz`}
            </span>
          </div>
          <span className="text-xs font-mono text-neutral-400">
            Live:{' '}
            <span className="text-neutral-200">
              {status?.currentMemClockMHz !== null && status?.currentMemClockMHz !== undefined
                ? `${status.currentMemClockMHz} MHz`
                : '-- MHz'}
            </span>
            {status?.baseMaxMemClockMHz ? (
              <span className="text-neutral-500"> · Base {status.baseMaxMemClockMHz}</span>
            ) : null}
          </span>
        </div>

        <div className="flex items-baseline justify-between">
          <span className="text-xs font-mono text-neutral-500">
            Offset from Base ({memMin} to +{memMax} MHz)
          </span>
          <span className={`text-2xl font-bold font-mono ${offsetTextColor(memSliderValue, 'purple')}`}>
            {formatOffset(memSliderValue)}
            <span className="text-sm font-normal text-neutral-400 ml-1">MHz</span>
          </span>
        </div>

        {/* Slider with fine-tune - / + buttons and 0-Base marker */}
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            disabled={!canControl || anyBusy || memOffset <= memMin}
            onClick={() => void commitMemOffset(memOffset - MEM_STEP_MHZ)}
            aria-label={`Decrease Memory Clock offset by ${MEM_STEP_MHZ} MHz`}
            className="p-2 rounded-lg bg-neutral-800/90 border border-neutral-700 text-neutral-200 hover:border-purple-500/50 hover:text-purple-300 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Minus className="w-4 h-4" />
          </button>

          <div className="relative flex-1 flex items-center py-2">
            {/* Zero (Base) tick mark */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-neutral-500/70 rounded-full"
              style={{ left: `${memZeroPct}%` }}
            />
            <input
              type="range"
              min={memMin}
              max={memMax}
              step={MEM_STEP_MHZ}
              value={clamp(memSliderValue, memMin, memMax)}
              disabled={!canControl || anyBusy}
              onChange={(e) => {
                setMemDraft(Number(e.target.value));
                memDraggingRef.current = true;
                setMemDragging(true);
              }}
              onMouseUp={handleMemRelease}
              onTouchEnd={handleMemRelease}
              onKeyUp={handleMemRelease}
              onPointerUp={handleMemRelease}
              className="relative z-10 w-full h-2.5 cursor-pointer accent-purple-400 disabled:opacity-50 disabled:cursor-not-allowed"
            />
          </div>

          <button
            type="button"
            disabled={!canControl || anyBusy || memOffset >= memMax}
            onClick={() => void commitMemOffset(memOffset + MEM_STEP_MHZ)}
            aria-label={`Increase Memory Clock offset by ${MEM_STEP_MHZ} MHz`}
            className="p-2 rounded-lg bg-neutral-800/90 border border-neutral-700 text-neutral-200 hover:border-purple-500/50 hover:text-purple-300 active:scale-95 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        <div className="flex justify-between text-xs text-neutral-500 font-mono">
          <span>{memMin} MHz</span>
          <span className="text-neutral-400">
            {memDragging
              ? 'Release to apply'
              : memApplying
                ? 'Applying…'
                : !status
                  ? 'Connecting…'
                  : '0 = Stock Base'}
          </span>
          <span>+{memMax} MHz</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          {memPresets.map((val) => (
            <button
              key={val}
              type="button"
              disabled={!canControl || anyBusy}
              onClick={() => void commitMemOffset(val)}
              className={`px-3 py-1.5 text-xs font-semibold font-mono rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                memOffset === val
                  ? 'bg-purple-500/20 border-purple-500/50 text-purple-300'
                  : 'bg-neutral-800/80 border-neutral-700 text-neutral-200 hover:border-purple-500/50 hover:text-purple-300'
              }`}
            >
              {val === 0 ? 'Base' : formatOffset(val)}
            </button>
          ))}
          <button
            type="button"
            disabled={!canControl || anyBusy || memOffset === 0}
            onClick={() => void handleResetMem()}
            className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-300 hover:border-neutral-500 hover:text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            0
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