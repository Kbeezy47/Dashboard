import React, { useState, useEffect, useCallback } from 'react';
import {
  DashboardData,
  MiningStats,
  WalletBalance,
  PriceData,
  Timeframe,
  MinerStatus,
  BridgeStatus,
  TerminalStatus,
} from './types';
import {
  fetchDashboardData,
  fetchMinerData,
  fetchWalletBalance,
  fetchPriceData,
  fetchMinerStatus,
  fetchBridgeStatus,
  fetchTerminalStatus,
} from './services/api';
import Header from './components/Header';
import SystemInfoPanel from './components/SystemInfoPanel';
import GpuClockControl from './components/GpuClockControl';
import GpuPowerControl from './components/GpuPowerControl';
import BridgeControl from './components/BridgeControl';
import TerminalControl from './components/TerminalControl';
import SystemControlPanel from './components/SystemControlPanel';
import MiningStatsPanel from './components/MiningStatsPanel';
import WalletBalancePanel from './components/WalletBalancePanel';
import PriceChart from './components/PriceChart';
import MinerControl from './components/MinerControl';
import ProcessExplorer from './components/ProcessExplorer';
import {
  RefreshCw,
  AlertCircle,
  OctagonX,
  Cpu,
  SlidersHorizontal,
  Pickaxe,
  Wallet,
  LayoutGrid,
  ListTree,
} from 'lucide-react';

type TabId = 'hardware' | 'controls' | 'mining' | 'wallet' | 'processes' | 'all';

const TAB_STORAGE_KEY = 'dashboard-active-tab';

function loadInitialTab(): TabId {
  try {
    const saved = localStorage.getItem(TAB_STORAGE_KEY);
    if (
      saved === 'hardware' ||
      saved === 'controls' ||
      saved === 'mining' ||
      saved === 'wallet' ||
      saved === 'processes'
    ) {
      return saved;
    }
  } catch {
    // Ignore storage errors in private browsing.
  }
  return 'hardware';
}

const App: React.FC = () => {
  const [dashboardData, setDashboardData] = useState<DashboardData | null>(null);
  const [miningData, setMiningData] = useState<MiningStats | null>(null);
  const [minerStatus, setMinerStatus] = useState<MinerStatus | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus | null>(null);
  const [terminalStatus, setTerminalStatus] = useState<TerminalStatus | null>(null);
  const [walletData, setWalletData] = useState<WalletBalance | null>(null);
  const [priceData, setPriceData] = useState<PriceData | null>(null);
  const [priceLoading, setPriceLoading] = useState<boolean>(true);
  const [priceError, setPriceError] = useState<string | null>(null);
  const [timeframe, setTimeframe] = useState<Timeframe>('24h');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [appKilled, setAppKilled] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<TabId>(loadInitialTab);

  const selectTab = (tab: TabId) => {
    setActiveTab(tab);
    try {
      if (tab !== 'all') localStorage.setItem(TAB_STORAGE_KEY, tab);
    } catch {
      // Ignore storage errors.
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const refreshMiningNow = useCallback(async () => {
    try {
      const [stats, status] = await Promise.all([fetchMinerData(), fetchMinerStatus()]);
      setMiningData(stats);
      setMinerStatus(status);
    } catch (err) {
      console.error('Failed to refresh mining data:', err);
    }
  }, []);

  useEffect(() => {
    if (appKilled) return;
    let isMounted = true;

    const fetchData = async () => {
      try {
        const data = await fetchDashboardData();
        if (isMounted) {
          setDashboardData(data);
          setError(null);
        }
      } catch (err) {
        if (isMounted) {
          setError('Failed to fetch hardware data. Please ensure the backend server is running.');
          console.error(err);
        }
      } finally {
        if (isMounted) {
          setLoading(false);
        }
      }
    };

    const fetchMining = async () => {
      try {
        const data = await fetchMinerData();
        if (isMounted) setMiningData(data);
      } catch (err) {
        console.error('Failed to fetch mining stats:', err);
      }
    };

    const fetchStatus = async () => {
      try {
        const status = await fetchMinerStatus();
        if (isMounted) setMinerStatus(status);
      } catch (err) {
        console.error('Failed to fetch miner status:', err);
      }
    };

    const fetchBridge = async () => {
      try {
        const status = await fetchBridgeStatus();
        if (isMounted) setBridgeStatus(status);
      } catch (err) {
        console.error('Failed to fetch API bridge status:', err);
      }
    };

    const fetchTerminal = async () => {
      try {
        const status = await fetchTerminalStatus();
        if (isMounted) setTerminalStatus(status);
      } catch (err) {
        console.error('Failed to fetch PowerShell Terminal status:', err);
      }
    };

    const fetchWallet = async () => {
      try {
        const data = await fetchWalletBalance();
        if (isMounted) setWalletData(data);
      } catch (err) {
        console.error('Failed to fetch local wallet balance:', err);
      }
    };

    const refreshAll = () => {
      fetchData();
      fetchMining();
      fetchStatus();
      fetchBridge();
      fetchTerminal();
      fetchWallet();
    };

    refreshAll();
    const intervalId = setInterval(fetchData, 1000);
    const miningIntervalId = setInterval(() => {
      fetchMining();
      fetchStatus();
      fetchBridge();
      fetchTerminal();
    }, 5000);
    const walletIntervalId = setInterval(fetchWallet, 15000);

    // Refresh immediately when resuming the PWA on iPhone.
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshAll();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      isMounted = false;
      clearInterval(intervalId);
      clearInterval(miningIntervalId);
      clearInterval(walletIntervalId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [appKilled]);

  const loadPriceData = useCallback(async (tf: Timeframe) => {
    setPriceLoading(true);
    try {
      const data = await fetchPriceData(tf);
      setPriceData(data);
      setPriceError(data.available ? null : (data.error ?? 'Price data unavailable'));
    } catch (err) {
      setPriceError(err instanceof Error ? err.message : String(err));
    } finally {
      setPriceLoading(false);
    }
  }, []);

  useEffect(() => {
    if (appKilled) return;
    loadPriceData(timeframe);
    const priceIntervalId = setInterval(() => loadPriceData(timeframe), 60_000);
    return () => clearInterval(priceIntervalId);
  }, [timeframe, loadPriceData, appKilled]);

  const handleMinerStatusChange = (next: MinerStatus) => {
    setMinerStatus(next);
    refreshMiningNow();
  };

  const handleBridgeStatusChange = (next: BridgeStatus) => {
    setBridgeStatus(next);
  };

  const handleTerminalStatusChange = (next: TerminalStatus) => {
    setTerminalStatus(next);
  };

  const handleAppKilled = () => {
    setAppKilled(true);
    setError(null);
  };

  const mobileTabs: { id: Exclude<TabId, 'all'>; label: string; icon: React.ReactNode }[] = [
    { id: 'hardware', label: 'Hardware', icon: <Cpu className="w-5 h-5" /> },
    { id: 'controls', label: 'Controls', icon: <SlidersHorizontal className="w-5 h-5" /> },
    { id: 'mining', label: 'Mining', icon: <Pickaxe className="w-5 h-5" /> },
    { id: 'wallet', label: 'Wallet', icon: <Wallet className="w-5 h-5" /> },
    { id: 'processes', label: 'Processes', icon: <ListTree className="w-5 h-5" /> },
  ];

  const desktopTabs: { id: TabId; label: string; icon: React.ReactNode }[] = [
    { id: 'hardware', label: 'Hardware', icon: <Cpu className="w-4 h-4" /> },
    { id: 'controls', label: 'Controls', icon: <SlidersHorizontal className="w-4 h-4" /> },
    { id: 'mining', label: 'Mining', icon: <Pickaxe className="w-4 h-4" /> },
    { id: 'wallet', label: 'Wallet', icon: <Wallet className="w-4 h-4" /> },
    { id: 'processes', label: 'Processes', icon: <ListTree className="w-4 h-4" /> },
    { id: 'all', label: 'All', icon: <LayoutGrid className="w-4 h-4" /> },
  ];

  // Live PRL/USD spot price from CoinGecko (shared by Mining & Wallet panels).
  const prlPriceUsd =
    priceData?.available && Number.isFinite(priceData.currentPrice) && priceData.currentPrice > 0
      ? priceData.currentPrice
      : null;

  // Mobile always displays a single focused tab (falls back to hardware if desktop selected 'all').
  const mobileActiveTab: Exclude<TabId, 'all'> = activeTab === 'all' ? 'hardware' : activeTab;

  return (
    <div className="min-h-screen bg-[#121212] text-white font-sans antialiased selection:bg-green-500 selection:text-black">
      <Header onAppKilled={handleAppKilled} appKilled={appKilled} />
      <main className="container mx-auto p-4 sm:p-6 lg:p-8 pb-32 md:pb-8 max-w-7xl">
        {/* Desktop tab switcher */}
        {!appKilled && (
          <div className="hidden md:flex items-center gap-2 mb-6">
            {desktopTabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => selectTab(tab.id)}
                  className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors border ${
                    isActive
                      ? 'bg-green-500/15 text-green-400 border-green-500/40'
                      : 'bg-[#18181b] text-neutral-400 border-neutral-800 hover:text-white hover:border-neutral-700'
                  }`}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.id === 'mining' && minerStatus?.running && (
                    <span className="w-2 h-2 rounded-full bg-green-400" />
                  )}
                  {tab.id === 'controls' && bridgeStatus?.running && (
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  )}
                </button>
              );
            })}
          </div>
        )}

        {appKilled ? (
          <div className="bg-rose-950/30 border border-rose-800/70 text-rose-100 p-8 rounded-2xl text-center max-w-lg mx-auto my-14 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-rose-400 flex items-center justify-center mx-auto">
              <OctagonX className="w-6 h-6" />
            </div>
            <div>
              <h2 className="font-bold text-xl text-white">Dashboard Shut Down</h2>
              <p className="text-sm text-neutral-400 mt-1.5 leading-relaxed">
                The backend server has been terminated via the Kill Switch. Relaunch it on your PC
                when you&apos;re ready to reconnect.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setAppKilled(false);
                setLoading(true);
                setError(null);
              }}
              className="inline-flex items-center gap-2 px-5 py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-sm font-semibold rounded-xl transition-colors border border-neutral-700"
            >
              <RefreshCw className="w-4 h-4" />
              Reconnect
            </button>
          </div>
        ) : loading ? (
          <div className="flex flex-col justify-center items-center h-80 space-y-4">
            <RefreshCw className="w-8 h-8 text-green-400 animate-spin" />
            <p className="text-base text-neutral-400 font-mono">Initializing Hardware Telemetry...</p>
          </div>
        ) : error ? (
          <div className="bg-red-950/40 border border-red-800 text-red-200 p-6 rounded-xl text-center max-w-xl mx-auto my-12">
            <AlertCircle className="w-10 h-10 text-red-400 mx-auto mb-3" />
            <p className="font-bold text-lg mb-1">Hardware API Connection Error</p>
            <p className="text-sm text-red-300/80 mb-4">{error}</p>
            <button
              onClick={() => {
                setLoading(true);
                setError(null);
                fetchDashboardData()
                  .then((data) => setDashboardData(data))
                  .catch((err) => setError(String(err)))
                  .finally(() => setLoading(false));
              }}
              className="px-4 py-2 bg-red-900/60 hover:bg-red-800 text-white text-xs font-semibold rounded-lg transition-colors border border-red-700/60"
            >
              Retry Connection
            </button>
          </div>
        ) : dashboardData ? (
          <div className="space-y-8">
            <div className={activeTab === 'all' || mobileActiveTab === 'hardware' ? 'block' : 'hidden'}>
              <SystemInfoPanel data={dashboardData} />
            </div>

            <div className={activeTab === 'all' || mobileActiveTab === 'controls' ? 'space-y-6' : 'hidden'}>
              <GpuClockControl />
              <GpuPowerControl />
              <BridgeControl status={bridgeStatus} onStatusChange={handleBridgeStatusChange} />
              <TerminalControl status={terminalStatus} onStatusChange={handleTerminalStatusChange} />
              <SystemControlPanel onAppKilled={handleAppKilled} />
            </div>

            <div className={activeTab === 'all' || mobileActiveTab === 'mining' ? 'space-y-6' : 'hidden'}>
              <MinerControl status={minerStatus} onStatusChange={handleMinerStatusChange} />
              <MiningStatsPanel data={miningData} prlPriceUsd={prlPriceUsd} />
            </div>

            <div className={activeTab === 'all' || mobileActiveTab === 'wallet' ? 'space-y-8' : 'hidden'}>
              <WalletBalancePanel wallet={walletData} mining={miningData} prlPriceUsd={prlPriceUsd} />
              <PriceChart
                data={priceData}
                loading={priceLoading}
                error={priceError}
                onTimeframeChange={setTimeframe}
              />
            </div>

            <div className={activeTab === 'all' || mobileActiveTab === 'processes' ? 'block' : 'hidden'}>
              <ProcessExplorer active={!appKilled && (activeTab === 'all' || mobileActiveTab === 'processes')} />
            </div>
          </div>
        ) : null}
      </main>

      {/* Mobile bottom tab bar */}
      {!appKilled && (
        <nav
          aria-label="Primary navigation"
          className="md:hidden fixed bottom-0 inset-x-0 z-50 bg-[#121212]/95 backdrop-blur-md border-t border-neutral-800/90 shadow-[0_-8px_24px_rgba(0,0,0,0.45)]"
          style={{
            paddingBottom: 'max(env(safe-area-inset-bottom), 12px)',
            paddingLeft: 'max(env(safe-area-inset-left), 12px)',
            paddingRight: 'max(env(safe-area-inset-right), 12px)',
          }}
        >
          <div className="grid grid-cols-5 h-16">
            {mobileTabs.map((tab) => {
              const isActive = mobileActiveTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => selectTab(tab.id)}
                  className={`relative flex flex-col items-center justify-center gap-1 transition-colors active:scale-95 ${
                    isActive ? 'text-green-400' : 'text-neutral-400 active:text-neutral-200'
                  }`}
                >
                  {isActive && (
                    <span className="absolute top-0 inset-x-2.5 h-0.5 rounded-b-full bg-green-400" />
                  )}
                  <span
                    className={`relative flex items-center justify-center px-3 py-1 rounded-full transition-colors ${
                      isActive ? 'bg-green-500/15' : 'bg-transparent'
                    }`}
                  >
                    {tab.icon}
                    {tab.id === 'mining' && minerStatus?.running && (
                      <span className="absolute top-0.5 right-1.5 w-2 h-2 rounded-full bg-green-400 ring-2 ring-[#121212]" />
                    )}
                    {tab.id === 'controls' && bridgeStatus?.running && (
                      <span className="absolute top-0.5 right-1.5 w-2 h-2 rounded-full bg-emerald-400 ring-2 ring-[#121212]" />
                    )}
                  </span>
                  <span className="text-[11px] font-semibold leading-tight tracking-normal">
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
};

export default App;