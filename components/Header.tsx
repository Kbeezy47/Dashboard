import React, { useState, useEffect } from 'react';
import { Activity, OctagonX, AlertTriangle, Loader2 } from 'lucide-react';
import { killDashboardApp } from '../services/api';

interface HeaderProps {
  onAppKilled?: () => void;
  appKilled?: boolean;
}

const Header: React.FC<HeaderProps> = ({ onAppKilled, appKilled = false }) => {
  const [currentTime, setCurrentTime] = useState<string>('');
  const [currentDate, setCurrentDate] = useState<string>('');
  const [confirmKill, setConfirmKill] = useState<boolean>(false);
  const [killing, setKilling] = useState<boolean>(false);
  const [killError, setKillError] = useState<string | null>(null);

  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCurrentTime(
        now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      );
      setCurrentDate(
        now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })
      );
    };

    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (!confirmKill) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !killing) {
        setConfirmKill(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmKill, killing]);

  const handleConfirmKill = async () => {
    if (killing) return;
    setKilling(true);
    setKillError(null);
    try {
      await killDashboardApp();
      setConfirmKill(false);
      onAppKilled?.();
    } catch (err) {
      setKillError(err instanceof Error ? err.message : String(err));
    } finally {
      setKilling(false);
    }
  };

  return (
    <>
      <header className="bg-neutral-950/80 backdrop-blur-md border-b border-neutral-800/80 sticky top-0 z-20">
        <div className="container mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-green-500/10 border border-green-500/20 text-green-400">
                <Activity className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-lg sm:text-xl font-bold text-white tracking-tight flex items-center gap-2">
                  Hardware Monitor
                  <span className="hidden sm:inline-block text-xs font-normal text-neutral-400 border border-neutral-800 rounded px-1.5 py-0.5">
                    SK Neon
                  </span>
                </h1>
                <p className="text-xs text-neutral-400 hidden sm:block">
                  Real-time HWiNFO64 sensor telemetry
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3 sm:gap-5">
              {/* Clock & Date from Rainmeter spec */}
              <div className="text-right font-mono hidden xs:block">
                <div className="text-sm font-semibold text-white tracking-wide">{currentTime}</div>
                <div className="text-xs text-neutral-400">{currentDate}</div>
              </div>

              {/* Live Indicator */}
              <div className="flex items-center gap-2 bg-neutral-900 border border-neutral-800 px-2.5 py-1.5 rounded-full">
                {appKilled ? (
                  <>
                    <span className="inline-flex rounded-full h-2.5 w-2.5 bg-rose-500" />
                    <span className="text-xs font-semibold text-rose-400 uppercase tracking-wider">
                      Stopped
                    </span>
                  </>
                ) : (
                  <>
                    <span className="relative flex h-2.5 w-2.5">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-green-500"></span>
                    </span>
                    <span className="text-xs font-semibold text-green-400 uppercase tracking-wider">
                      Live
                    </span>
                  </>
                )}
              </div>

              {/* Quick Kill Switch */}
              {!appKilled && (
                <button
                  type="button"
                  onClick={() => {
                    setKillError(null);
                    setConfirmKill(true);
                  }}
                  title="Kill Switch — Shut down dashboard app"
                  aria-label="Kill Switch — Shut down dashboard app"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/80 active:scale-95 border border-rose-700/70 text-rose-300 hover:text-rose-100 text-xs font-semibold transition-all"
                >
                  <OctagonX className="w-4 h-4" />
                  <span className="hidden sm:inline">Kill</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Header Kill Switch Confirmation Modal */}
      {confirmKill && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="header-kill-title"
          className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          onClick={() => {
            if (!killing) setConfirmKill(false);
          }}
        >
          <div
            className="w-full max-w-md bg-[#18181b] border border-neutral-700/80 rounded-2xl p-5 shadow-2xl space-y-4 mb-2 sm:mb-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3.5">
              <div className="p-2.5 rounded-xl border shrink-0 bg-rose-500/20 border-rose-500/40 text-rose-400">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 id="header-kill-title" className="text-base font-bold text-white leading-snug">
                  Shut down Dashboard App?
                </h3>
                <p className="text-sm text-neutral-400 mt-1 leading-relaxed">
                  This completely terminates the Dashboard backend server on port 3000. You will
                  need to relaunch it on your PC to reconnect.
                </p>
              </div>
            </div>

            {killError && (
              <div className="text-xs text-red-300 bg-red-950/50 border border-red-800/80 rounded-lg px-3 py-2">
                {killError}
              </div>
            )}

            <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-2">
              <button
                type="button"
                disabled={killing}
                onClick={() => setConfirmKill(false)}
                className="flex-1 py-3 px-4 rounded-xl bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-neutral-200 text-sm font-semibold transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={killing}
                onClick={() => void handleConfirmKill()}
                className="flex-1 py-3 px-4 rounded-xl border bg-rose-600 hover:bg-rose-500 border-rose-500 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
              >
                {killing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Shutting Down…
                  </>
                ) : (
                  <>
                    <OctagonX className="w-4 h-4" />
                    Kill App Now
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

export default Header;