import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Zap, ShieldAlert, Thermometer, AlertCircle } from 'lucide-react';
import { GpuPowerStatus, AutoThermalConfig } from '../types';
import {
  fetchGpuPowerStatus,
  updateGpuPowerLimit,
  updateGpuAutoThermal,
} from '../services/api';

const POLL_MS = 5_000;

interface AutoDraft {
  maxTempC: string;
  stepWatts: string;
  cooldownSec: string;
}

type AutoField = keyof AutoDraft;

const GpuPowerControl: React.FC = () => {
  const [status, setStatus] = useState<GpuPowerStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draftWatts, setDraftWatts] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [applying, setApplying] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [autoDraft, setAutoDraft] = useState<AutoDraft>({
    maxTempC: '90',
    stepWatts: '5',
    cooldownSec: '45',
  });

  // Refs let the polling interval and release handlers read the latest drag /
  // commit state without being re-created on every render.
  const draggingRef = useRef(false);
  const committingRef = useRef(false);
  const focusedFieldRef = useRef<AutoField | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await fetchGpuPowerStatus();
      setStatus(s);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  // Poll every 5s, but pause while the user is dragging or a commit is in
  // flight so the slider never snaps back mid-interaction.
  useEffect(() => {
    void load();
    const id = setInterval(() => {
      if (!draggingRef.current && !committingRef.current) void load();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  // Keep the Auto-Thermal numeric inputs in sync with the server, except for the
  // field the user is currently editing (so a poll cannot clobber their typing).
  useEffect(() => {
    if (!status) return;
    const a = status.autoThermal;
    setAutoDraft((prev) => ({
      maxTempC: focusedFieldRef.current === 'maxTempC' ? prev.maxTempC : String(a.maxTempC),
      stepWatts: focusedFieldRef.current === 'stepWatts' ? prev.stepWatts : String(a.stepWatts),
      cooldownSec: focusedFieldRef.current === 'cooldownSec' ? prev.cooldownSec : String(a.cooldownSec),
    }));
  }, [status]);

  const supported = status?.supported ?? false;
  const isAdmin = status?.isAdmin ?? false;
  const canControl = supported && isAdmin;
  const minW = Math.ceil(status?.minLimitWatts ?? 0);
  const maxW = Math.floor(status?.maxLimitWatts ?? 0);
  const defaultW = status?.defaultLimitWatts ?? 0;
  const currentLimit = status?.currentLimitWatts ?? 0;
  const currentDraw = status?.currentDrawWatts ?? null;
  const sliderValue = draftWatts ?? currentLimit;
  const pct = defaultW > 0 ? Math.round((sliderValue / defaultW) * 100) : 0;
  const limitPct = defaultW > 0 ? Math.round((currentLimit / defaultW) * 100) : 0;

  const activeSensor = status?.hotSpotTempC != null
    ? `Hot Spot: ${status.hotSpotTempC.toFixed(0)}°C`
    : status?.coreTempC != null
      ? `Core: ${status.coreTempC.toFixed(0)}°C`
      : 'No temp sensor';

  const commitWatts = async (watts: number): Promise<void> => {
    if (committingRef.current) return;
    committingRef.current = true;
    draggingRef.current = true; // pause polling during the apply
    setDraftWatts(watts);
    setApplying(true);
    setError(null);
    try {
      const s = await updateGpuPowerLimit(watts);
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      committingRef.current = false;
      draggingRef.current = false;
      setApplying(false);
      setDraftWatts(null);
      setIsDragging(false);
    }
  };

  const handleSliderChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    setDraftWatts(Number(e.target.value));
    draggingRef.current = true;
    setIsDragging(true);
  };

  // Fired on release (mouse / touch / pointer / keyboard). The committingRef
  // guard makes the overlapping pointerup+mouseup events idempotent.
  const handleRelease = (): void => {
    if (committingRef.current) return;
    draggingRef.current = false;
    setIsDragging(false);
    const target = draftWatts;
    if (target === null) return;
    if (target === currentLimit) {
      setDraftWatts(null);
      return;
    }
    void commitWatts(target);
  };

  const applyPreset = (pctValue: number): void => {
    if (!canControl || defaultW <= 0) return;
    const watts = Math.round((defaultW * pctValue) / 100);
    const clamped = Math.min(maxW, Math.max(minW, watts));
    void commitWatts(clamped);
  };

  const toggleAuto = async (): Promise<void> => {
    if (!status || !canControl) return;
    const enabled = !status.autoThermal.enabled;
    setAutoBusy(true);
    setError(null);
    try {
      const s = await updateGpuAutoThermal({ enabled });
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAutoBusy(false);
    }
  };

  const updateAutoDraft = (field: AutoField, value: string): void => {
    setAutoDraft((prev) => {
      const next: AutoDraft = { ...prev };
      next[field] = value;
      return next;
    });
  };

  const commitAutoField = async (field: AutoField): Promise<void> => {
    if (!status) return;
    const raw = autoDraft[field];
    const value = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(value)) {
      updateAutoDraft(field, String(status.autoThermal[field]));
      return;
    }
    if (value === status.autoThermal[field]) return;

    const patch: Partial<AutoThermalConfig> =
      field === 'maxTempC' ? { maxTempC: value }
        : field === 'stepWatts' ? { stepWatts: value }
          : { cooldownSec: value };

    setAutoBusy(true);
    setError(null);
    try {
      const s = await updateGpuAutoThermal(patch);
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      updateAutoDraft(field, String(status.autoThermal[field]));
    } finally {
      setAutoBusy(false);
    }
  };

  const renderAutoInput = (
    field: AutoField,
    label: string,
    unit: string,
    min: number,
    max: number,
  ): React.ReactNode => (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-neutral-400 font-medium">{label}</span>
      <div className="relative">
        <input
          type="number"
          value={autoDraft[field]}
          min={min}
          max={max}
          step={1}
          disabled={!canControl || autoBusy}
          onFocus={() => { focusedFieldRef.current = field; }}
          onChange={(e) => updateAutoDraft(field, e.target.value)}
          onBlur={() => {
            focusedFieldRef.current = null;
            void commitAutoField(field);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          className="w-full bg-neutral-800/80 border border-neutral-700 rounded-lg px-2.5 py-1.5 pr-8 text-sm text-white font-mono focus:outline-none focus:border-amber-500/60 disabled:opacity-50"
        />
        <span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-neutral-500 font-mono pointer-events-none">
          {unit}
        </span>
      </div>
    </label>
  );

  return (
    <div className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur">
      {/* Header row */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div className="flex items-center gap-2">
          <Zap className="w-5 h-5 text-amber-400" />
          <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide">
            GPU Power Control
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono px-2.5 py-1 rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-200">
            {currentDraw !== null ? `${Math.round(currentDraw)}W` : '--W'} / {currentLimit}W ({limitPct}%)
          </span>
          {status && !status.isAdmin && (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg bg-amber-500/10 border border-amber-500/40 text-amber-300">
              <ShieldAlert className="w-3.5 h-3.5" />
              Run server as Admin to adjust
            </span>
          )}
        </div>
      </div>

      {/* Status / error banners */}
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
          nvidia-smi is unavailable — live power control is disabled. Telemetry appears once the NVIDIA driver is reachable.
        </div>
      )}
      {error && (
        <div className="mb-4 flex items-start gap-2 text-xs text-red-300 bg-red-950/40 border border-red-800/60 rounded-lg px-3 py-2">
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Slider */}
      <div>
        <div className="flex items-baseline justify-between mb-2">
          <span className="text-sm text-neutral-400 font-medium">Power Limit</span>
          <span className="text-2xl font-bold text-white font-mono">
            {sliderValue}W
            <span className="text-base font-normal text-neutral-400 ml-1.5">({pct}% TDP)</span>
          </span>
        </div>
        <input
          type="range"
          min={minW}
          max={maxW > minW ? maxW : minW + 1}
          step={1}
          value={sliderValue}
          disabled={!canControl || applying}
          onChange={handleSliderChange}
          onMouseUp={handleRelease}
          onTouchEnd={handleRelease}
          onKeyUp={handleRelease}
          onPointerUp={handleRelease}
          className="w-full h-2 cursor-pointer accent-amber-500 disabled:opacity-50 disabled:cursor-not-allowed"
        />
        <div className="flex justify-between text-xs text-neutral-500 font-mono mt-1.5">
          <span>{minW}W</span>
          <span className="text-neutral-400">
            {isDragging
              ? 'Release to apply'
              : applying
                ? 'Applying…'
                : !status
                  ? 'Connecting…'
                  : `Default ${defaultW}W`}
          </span>
          <span>{maxW}W</span>
        </div>

        {/* Quick presets */}
        <div className="flex flex-wrap items-center gap-2 mt-3">
          <span className="text-xs text-neutral-500 font-mono mr-1">Presets:</span>
          {[83, 90, 95].map((p) => (
            <button
              key={p}
              type="button"
              disabled={!canControl || applying}
              onClick={() => applyPreset(p)}
              className="px-3 py-1 text-xs font-semibold rounded-lg bg-neutral-800/80 border border-neutral-700 text-neutral-200 hover:border-amber-500/50 hover:text-amber-300 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {p}%
            </button>
          ))}
        </div>
      </div>

      {/* Auto-Thermal Guard */}
      <div className="mt-5 pt-4 border-t border-neutral-800">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-white flex items-center gap-2">
              <Thermometer className="w-4 h-4 text-orange-400" />
              Auto-Thermal Guard
            </h3>
            <p className="text-xs font-normal text-neutral-500 mt-0.5">
              Steps the limit down at {status?.autoThermal.maxTempC ?? 90}°C, back up after cooling
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={status?.autoThermal.enabled ?? false}
            disabled={!canControl || autoBusy}
            onClick={() => void toggleAuto()}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
              status?.autoThermal.enabled ? 'bg-green-500' : 'bg-neutral-700'
            }`}
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                status?.autoThermal.enabled ? 'translate-x-6' : 'translate-x-1'
              }`}
            />
          </button>
        </div>

        <div className="grid grid-cols-3 gap-3 mt-3">
          {renderAutoInput('maxTempC', 'Max Temp', '°C', 60, 95)}
          {renderAutoInput('stepWatts', 'Step', 'W', 1, 20)}
          {renderAutoInput('cooldownSec', 'Cooldown', 's', 10, 300)}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-mono text-neutral-400">
          <span className="inline-flex items-center gap-1">
            <Thermometer className="w-3.5 h-3.5 text-orange-400" />
            {activeSensor}
          </span>
          <span className="text-neutral-600">•</span>
          <span>{status?.lastAction ?? 'No automatic adjustments yet'}</span>
          {status?.lastActionAt && (
            <span className="text-neutral-600">
              {new Date(status.lastActionAt).toLocaleTimeString()}
            </span>
          )}
        </div>
        <p className="mt-2 text-[11px] text-neutral-600">
          Manual slider changes set the Auto-Thermal ceiling while the guard is enabled.
        </p>
      </div>
    </div>
  );
};

export default GpuPowerControl;
