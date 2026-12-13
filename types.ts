export interface SystemMetrics {
  // Box 1: GPU Fan
  gpuFan: number;          // %
  gpuFanRpm: number;       // RPM (0-3200)

  // Box 2: GPU Temp
  gpuTemp: number;         // °C

  // Box 3: GPU Hotspot
  gpuHotspot: number;      // °C

  // Box 4: GPU Memory (Junction Temp)
  gpuMemoryTemp: number;   // °C

  // Box 5: GPU Load
  gpuLoad: number;         // %

  // Box 6: CPU Temp
  cpuTemp: number;         // °C

  // Box 7: CPU Load
  cpuLoad: number;         // %

  // Box 8: Physical Memory
  ramUsedGb: number;       // e.g. 14.8
  ramTotalGb: number;      // e.g. 32.0
  ramPercent: number;      // %

  // System Hardware Metadata
  uptime: string;          // "X days, Y hours, Z minutes"
  uptimeSeconds: number;
  gpuName: string;         // e.g. "NVIDIA GeForce RTX 3080"
  processorName: string;   // e.g. "AMD Ryzen 7 5800X"
  lastUpdated: string;
}

export interface MetricHistoryPoint {
  timestamp: number;
  gpuFan: number;
  gpuTemp: number;
  gpuHotspot: number;
  gpuMemoryTemp: number;
  gpuLoad: number;
  cpuTemp: number;
  cpuLoad: number;
  ramPercent: number;
}

export interface DashboardData {
  metrics: SystemMetrics;
  history: MetricHistoryPoint[];
}

// Normalized PRL pool balance split, in PRL with full 6-decimal precision.
//
// The Kryptex Telegram bot only reports a TOTAL balance plus a rounded integer
// percentage of the payout threshold, so it cannot produce an exact split. The
// pool's own miner stats page does expose exact "Confirmed" and "Pending"
// figures, which is what this contract carries.
export interface PoolBalance {
  confirmed: number;            // Exact confirmed balance, e.g. 0.506946
  unconfirmed: number;          // Exact pending/unconfirmed balance, e.g. 0.312358
  pending: number;              // Alias of `unconfirmed` (the pool calls it "Pending")
  total: number;                // confirmed + unconfirmed, e.g. 0.819304
  threshold: number;            // Payout threshold, e.g. 1.0
  thresholdProgressPct: number; // (confirmed / threshold) * 100, NOT total / threshold
  source: 'kryptex-pool' | 'telegram-estimate' | 'unavailable';
  available: boolean;           // false when neither source produced a split
  lastUpdated: string;          // ISO timestamp of the last successful read
  error?: string;               // Diagnostic message for the last failed read
}

// Mining share counts from the Kryptex pool miner stats page.
export interface MiningShares {
  accepted: number;             // Valid / accepted shares
  stale: number;                // Stale shares
  rejected: number;             // Invalid / rejected shares
  total: number;                // accepted + stale + rejected
  acceptanceRatePct: number;    // (accepted / total) * 100
  source: 'kryptex-pool' | 'unavailable';
  available: boolean;
  lastUpdated: string;
  error?: string;
}

// Mining Stats from KryptexMonitoringBot + Kryptex Pool
export interface MiningStats {
  workerStatus: string;
  currentHashrate: string;
  avgHashrate3H: string;
  totalHashrate30m: string;

  // Wallet balance breakdown (string forms kept for the existing UI)
  balance: string;              // Total balance, e.g. "0.819305"
  balanceCurrency: string;      // Ticker, e.g. "PRL"
  balanceUsd: string;           // Fiat value, e.g. "1.33"
  balanceConfirmed: string;     // Confirmed portion, 6 decimals, e.g. "0.506946"
  balanceUnconfirmed: string;   // Unconfirmed portion, 6 decimals, e.g. "0.312358"
  unconfirmedPercent: number;   // % of the pool balance that is unconfirmed
  payoutThreshold: string;      // Payout threshold, e.g. "1.0"

  // Explicit, numeric balance contract. Always prefer this over deriving a
  // split from the string fields above.
  poolBalance: PoolBalance;

  // Mining share counts (accepted / stale / rejected)
  shares?: MiningShares;

  profit24h: string;
  profit7d?: string;
  profit30d?: string;
  lastUpdated: string;
}

// PRL wallet balance read from the Pearl Explorer Web API.
// This is the on-chain wallet figure, independent of what the mining pool reports.
export interface WalletBalance {
  balance: string;          // Wallet balance, e.g. "1.41"
  currency: string;         // Ticker, e.g. "PRL"
  estimatedUsd?: string;    // Fiat estimate derived from the pool's PRL rate
  available: boolean;       // false when the explorer API could not be reached
  error?: string;           // Diagnostic message for the last failed read
  lastUpdated: string;      // ISO timestamp of the last successful read
  source: string;           // e.g. "Pearl Explorer API"
}

// --- PRL Price Data (CoinGecko) ---

// A single price observation at a point in time.
export interface PricePoint {
  timestamp: number;        // Unix ms timestamp
  price: number;            // Price in USD
  volume?: number;          // Optional 24h volume in USD
}

// Historical price series for the PRL chart.
export interface PriceData {
  prices: PricePoint[];     // Chronological price series
  currentPrice: number;     // Most recent price
  priceChange24h: number;   // Absolute change over the window
  priceChangePercent24h: number; // Percent change over the window
  high24h: number;          // Highest price in the window
  low24h: number;           // Lowest price in the window
  lastUpdated: number;      // Unix ms timestamp of this snapshot
  available: boolean;       // false when the upstream fetch failed
  error?: string;           // Diagnostic message for the last failed fetch
}

// Supported chart timeframes.
export type Timeframe = '1h' | '6h' | '24h' | '7d' | '30d';

// --- GPU Power Control (nvidia-smi) -------------------------------------------

// Configuration for the optional background Auto-Thermal Guard. The guard
// steps the power limit down when the GPU (preferring the Hot Spot sensor) gets
// too hot, and steps it back up once it has cooled by `hysteresisC`.
export interface AutoThermalConfig {
  enabled: boolean;
  maxTempC: number;       // Default: 90 (step down at >= maxTempC)
  hysteresisC: number;    // Default: 5  (step up at <= maxTempC - hysteresisC)
  stepWatts: number;      // Default: 5  (watt adjustment per step)
  minWatts: number;       // Floor for auto-throttling (clamped to hardware min)
  maxWatts: number;       // Ceiling for auto-scaling (clamped to hardware max)
  cooldownSec: number;    // Default: 45 (seconds between automatic adjustments)
}

// Live snapshot returned by GET /api/gpu/power and by both POST endpoints.
export interface GpuPowerStatus {
  supported: boolean;            // false when nvidia-smi is unavailable
  isAdmin: boolean;              // false when the server cannot run `nvidia-smi -pl`
  currentDrawWatts: number | null;
  currentLimitWatts: number;
  defaultLimitWatts: number;
  minLimitWatts: number;
  maxLimitWatts: number;
  coreTempC: number | null;
  hotSpotTempC: number | null;    // From HWiNFO64 Registry VSB (GPU Hot Spot)
  autoThermal: AutoThermalConfig;
  lastAction: string | null;
  lastActionAt: string | null;
}

// --- GPU Clock Offset Control (NVML — MSI Afterburner style) ------------------

export interface GpuClockStatus {
  supported: boolean;
  offsetSupported: boolean;
  isAdmin: boolean;
  pstate: number | null;
  currentGpuClockMHz: number | null;
  baseMaxGpuClockMHz: number;
  gpuOffsetMHz: number;
  minGpuOffsetMHz: number;
  maxGpuOffsetMHz: number;
  currentMemClockMHz: number | null;
  baseMaxMemClockMHz: number;
  memOffsetMHz: number;
  minMemOffsetMHz: number;
  maxMemOffsetMHz: number;
  lastAction: string | null;
  lastActionAt: string | null;
}

// --- System Power Control (Windows shutdown.exe) ------------------------------

export type SystemPowerAction = 'shutdown' | 'restart' | 'signout';

export interface SystemPowerResult {
  ok: boolean;
  action: SystemPowerAction;
  message: string;
  timestamp: string;
}

export interface AppShutdownResult {
  ok: boolean;
  message: string;
  timestamp: string;
}

// --- Coding Agent API Bridge Control ------------------------------------------

export interface BridgeStatus {
  state: 'running' | 'stopped' | 'starting' | 'stopping';
  running: boolean;
  pid: number | null;
  wrapperPid: number | null;
  port: number;
  startedAt: string | null;
  uptimeSeconds: number | null;
  error?: string | null;
}

export interface MinerThermalShutdownEvent {
  triggeredAt: string;
  hotSpotTempC: number;
  thresholdC: number;
  error?: string | null;
}

export interface MinerStatus {
  state: 'running' | 'stopped' | 'starting' | 'stopping';
  running: boolean;
  pid: number | null;
  startedAt: string | null;
  uptimeSeconds: number | null;
  error?: string | null;
  thermalShutdownThresholdC?: number;
  lastThermalShutdown?: MinerThermalShutdownEvent | null;
}

// --- PowerShell Terminal PWA Control ------------------------------------------

export interface TerminalUrls {
  local: string;
  lan: string | null;
  tailscale: string | null;
}

export interface TerminalStatus {
  state: 'running' | 'stopped' | 'starting' | 'stopping';
  running: boolean;
  pid: number | null;
  port: number;
  startedAt: string | null;
  uptimeSeconds: number | null;
  urls: TerminalUrls;
  error?: string | null;
}

// --- Windows Process Explorer -------------------------------------------------

export type ProcessPriority =
  | 'Idle'
  | 'BelowNormal'
  | 'Normal'
  | 'AboveNormal'
  | 'High'
  | 'RealTime'
  | 'Unknown';

export interface ProcessInfo {
  pid: number;
  parentPid: number | null;
  name: string;
  cpuPercent: number;
  cpuTimeSeconds: number;
  memoryMb: number;
  privateMemoryMb: number;
  threads: number;
  handles: number;
  priority: ProcessPriority;
  responding: boolean;
  windowTitle: string | null;
  executablePath: string | null;
  commandLine: string | null;
  startedAt: string | null;
  uptimeSeconds: number | null;
  isProtected: boolean;
  protectedReason: string | null;
}

export interface ProcessListSummary {
  totalProcesses: number;
  totalThreads: number;
  totalHandles: number;
  totalMemoryMb: number;
  totalCpuPercent: number;
  logicalCpus: number;
  notRespondingCount: number;
}

export interface ProcessListResponse {
  processes: ProcessInfo[];
  summary: ProcessListSummary;
  selfPid: number;
  timestamp: string;
}

export interface ProcessKillResult {
  ok: boolean;
  pid: number;
  tree: boolean;
  message: string;
  timestamp: string;
}

export interface ProcessPriorityResult {
  ok: boolean;
  pid: number;
  priority: ProcessPriority;
  message: string;
  timestamp: string;
}
