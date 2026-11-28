import React, { useState, useEffect } from 'react';
import {
  Power,
  RotateCcw,
  LogOut,
  MonitorCog,
  OctagonX,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  Loader2,
  X,
} from 'lucide-react';
import { SystemPowerAction } from '../types';
import { triggerSystemPowerAction, killDashboardApp } from '../services/api';

interface SystemControlPanelProps {
  onAppKilled?: () => void;
}

type PendingActionId = SystemPowerAction | 'kill-app';

interface ActionMeta {
  id: PendingActionId;
  label: string;
  subtitle: string;
  confirmTitle: string;
  confirmDescription: string;
  confirmButtonLabel: string;
  icon: React.ReactNode;
  buttonClasses: string;
  iconBoxClasses: string;
  confirmButtonClasses: string;
}

const SYSTEM_ACTIONS: ActionMeta[] = [
  {
    id: 'signout',
    label: 'Sign Out',
    subtitle: 'End Windows session',
    confirmTitle: 'Sign out of Windows?',
    confirmDescription:
      'Your current Windows session will be signed out and open apps will close. Any unsaved work may be lost.',
    confirmButtonLabel: 'Sign Out Now',
    icon: <LogOut className="w-5 h-5" />,
    buttonClasses:
      'bg-sky-950/35 hover:bg-sky-950/60 active:scale-[0.99] border-sky-800/50 text-sky-200',
    iconBoxClasses: 'bg-sky-500/15 border-sky-500/30 text-sky-400',
    confirmButtonClasses: 'bg-sky-600 hover:bg-sky-500 border-sky-500 text-white',
  },
  {
    id: 'restart',
    label: 'Restart',
    subtitle: 'Reboot this PC',
    confirmTitle: 'Restart PC?',
    confirmDescription:
      'Your computer will restart in 5 seconds. Active mining and dashboard connections will disconnect until Windows boots back up.',
    confirmButtonLabel: 'Restart PC',
    icon: <RotateCcw className="w-5 h-5" />,
    buttonClasses:
      'bg-amber-950/35 hover:bg-amber-950/60 active:scale-[0.99] border-amber-800/50 text-amber-200',
    iconBoxClasses: 'bg-amber-500/15 border-amber-500/30 text-amber-400',
    confirmButtonClasses: 'bg-amber-600 hover:bg-amber-500 border-amber-500 text-white',
  },
  {
    id: 'shutdown',
    label: 'Power Off PC',
    subtitle: 'Shut down computer',
    confirmTitle: 'Power off PC?',
    confirmDescription:
      'Your computer will shut down in 5 seconds. You will not be able to reach this dashboard remotely until the PC is powered back on.',
    confirmButtonLabel: 'Power Off PC',
    icon: <Power className="w-5 h-5" />,
    buttonClasses:
      'bg-red-950/40 hover:bg-red-950/65 active:scale-[0.99] border-red-800/60 text-red-200',
    iconBoxClasses: 'bg-red-500/15 border-red-500/30 text-red-400',
    confirmButtonClasses: 'bg-red-600 hover:bg-red-500 border-red-500 text-white',
  },
];

const KILL_SWITCH_ACTION: ActionMeta = {
  id: 'kill-app',
  label: 'App Kill Switch',
  subtitle: 'Shut down dashboard server completely',
  confirmTitle: 'Shut down Dashboard App?',
  confirmDescription:
    'This completely terminates the Dashboard backend server on port 3000. You will need to relaunch it on your PC (via StartMiningDashboard / start_miner.vbs) to reconnect.',
  confirmButtonLabel: 'Kill App Now',
  icon: <OctagonX className="w-5 h-5" />,
  buttonClasses:
    'bg-rose-950/50 hover:bg-rose-950/80 active:scale-[0.99] border-rose-700/70 text-rose-200',
  iconBoxClasses: 'bg-rose-500/20 border-rose-500/40 text-rose-400',
  confirmButtonClasses: 'bg-rose-600 hover:bg-rose-500 border-rose-500 text-white',
};

const SystemControlPanel: React.FC<SystemControlPanelProps> = ({ onAppKilled }) => {
  const [pendingAction, setPendingAction] = useState<ActionMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Allow dismissing the confirmation modal with Escape.
  useEffect(() => {
    if (!pendingAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        setPendingAction(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingAction, busy]);

  const handleConfirm = async (): Promise<void> => {
    if (!pendingAction || busy) return;
    setBusy(true);
    setError(null);
    setResultMessage(null);
    try {
      if (pendingAction.id === 'kill-app') {
        const res = await killDashboardApp();
        setResultMessage(res.message);
        setPendingAction(null);
        onAppKilled?.();
      } else {
        const res = await triggerSystemPowerAction(pendingAction.id);
        setResultMessage(res.message);
        setPendingAction(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPendingAction(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <MonitorCog className="w-5 h-5 text-neutral-300" />
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide">
              System
            </h2>
          </div>
          <span className="text-xs font-mono text-neutral-500">
            Confirmation required
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {SYSTEM_ACTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setPendingAction(item);
              }}
              className={`flex items-center gap-3.5 p-3.5 min-h-[68px] rounded-xl border text-left transition-all disabled:opacity-50 ${item.buttonClasses}`}
            >
              <div className={`p-2.5 rounded-lg border shrink-0 ${item.iconBoxClasses}`}>
                {item.icon}
              </div>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-white leading-tight">
                  {item.label}
                </div>
                <div className="text-xs text-neutral-400 mt-0.5 truncate">
                  {item.subtitle}
                </div>
              </div>
            </button>
          ))}
        </div>

        {/* App Kill Switch */}
        <div className="pt-3 border-t border-neutral-800/80">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setPendingAction(KILL_SWITCH_ACTION);
            }}
            className={`w-full flex items-center justify-between gap-3.5 p-3.5 min-h-[68px] rounded-xl border text-left transition-all disabled:opacity-50 ${KILL_SWITCH_ACTION.buttonClasses}`}
          >
            <div className="flex items-center gap-3.5 min-w-0">
              <div className={`p-2.5 rounded-lg border shrink-0 ${KILL_SWITCH_ACTION.iconBoxClasses}`}>
                {KILL_SWITCH_ACTION.icon}
              </div>
              <div className="min-w-0">
                <div className="text-sm font-bold text-white leading-tight">
                  {KILL_SWITCH_ACTION.label}
                </div>
                <div className="text-xs text-rose-200/75 mt-0.5 truncate">
                  {KILL_SWITCH_ACTION.subtitle}
                </div>
              </div>
            </div>
            <span className="shrink-0 text-[11px] font-mono font-semibold uppercase tracking-wider px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-300">
              Kill
            </span>
          </button>
        </div>

        {resultMessage && (
          <div className="flex items-center justify-between gap-2 bg-green-950/40 border border-green-800/60 text-green-200 text-xs rounded-lg px-3 py-2.5">
            <span className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-green-400 shrink-0" />
              {resultMessage}
            </span>
            <button
              type="button"
              onClick={() => setResultMessage(null)}
              className="text-green-400 hover:text-green-200 p-0.5"
              aria-label="Dismiss message"
            >
              <X className="w-3.5 h-3.5" />
            </button>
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

      {/* Confirmation Modal */}
      {pendingAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="sys-confirm-title"
          className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          onClick={() => {
            if (!busy) setPendingAction(null);
          }}
        >
          <div
            className="w-full max-w-md bg-[#18181b] border border-neutral-700/80 rounded-2xl p-5 shadow-2xl space-y-4 mb-2 sm:mb-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3.5">
              <div className={`p-2.5 rounded-xl border shrink-0 ${pendingAction.iconBoxClasses}`}>
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h3
                  id="sys-confirm-title"
                  className="text-base font-bold text-white leading-snug"
                >
                  {pendingAction.confirmTitle}
                </h3>
                <p className="text-sm text-neutral-400 mt-1 leading-relaxed">
                  {pendingAction.confirmDescription}
                </p>
              </div>
            </div>

            <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setPendingAction(null)}
                className="flex-1 py-3 px-4 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-sm font-semibold transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirm()}
                className={`flex-1 py-3 px-4 rounded-xl border text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60 ${pendingAction.confirmButtonClasses}`}
              >
                {busy ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Executing…
                  </>
                ) : (
                  <>
                    {pendingAction.icon}
                    {pendingAction.confirmButtonLabel}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export default SystemControlPanel;