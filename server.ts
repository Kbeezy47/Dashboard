import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import os from 'os';
import { readFile } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createServer as createViteServer } from 'vite';
import si from 'systeminformation';
import { initTelegram, client, parseTelegramBalance, TelegramBalance } from "./services/telegramClient";
import { NewMessage } from "telegram/events";
import { MiningStats, MiningShares, WalletBalance, PoolBalance, PriceData, PricePoint, AutoThermalConfig } from './types';
import {
  initGpuPower,
  getStatus as getGpuPowerStatus,
  setPowerLimitWatts,
  updateAutoThermal,
  GpuPowerError,
} from './services/gpuPower';
import {
  initGpuClocks,
  getGpuClockStatus,
  setGpuClockOffset,
  resetGpuClockOffset,
  setMemoryClockOffset,
  resetMemoryClockOffset,
  resetAllClockOffsets,
  GpuClockError,
} from './services/gpuClocks';
import {
  getBridgeStatus,
  startBridge,
  stopBridge,
} from './services/bridgeControl';
import {
  getTerminalStatus,
  startTerminal,
  stopTerminal,
} from './services/terminalControl';
import {
  executeSystemPowerAction,
  isSystemPowerAction,
  SystemControlError,
} from './services/systemControl';
import {
  fetchKryptexPoolStats,
  normalizePoolBalance,
  normalizeMiningShares,
  DEFAULT_PAYOUT_THRESHOLD,
  PoolSplit,
  PoolShares,
} from './services/poolBalance';
import {
  listProcesses,
  killProcessByPid,
  setProcessPriority,
  isValidProcessPriority,
  ProcessExplorerError,
} from './services/processExplorer';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import {
  getMinerStatus,
  startMiner,
  stopMiner,
  initMinerThermalGuard,
  checkMinerThermalSafety,
  MINER_THERMAL_SHUTDOWN_TEMP_C,
} from './services/minerControl';

// --- PRL Price Data (CoinGecko) ---
const COINGECKO_API = 'https://api.coingecko.com/api/v3';
// CoinGecko ID for Pearl (PRL) — the Pearl Research token, NOT "Perle".
// CoinGecko lists it under the slug "pearl-2" (rank ~134).
// Override with PRL_COINGECKO_ID if it ever changes.
const PRL_COINGECKO_ID = process.env.PRL_COINGECKO_ID || 'pearl-2';
const PRICE_CACHE_MS = 60_000; // Cache price data for 60 seconds

// Cache is keyed by timeframe: a 24h fetch only covers one day, so it cannot
// be sliced to serve a 7d request.
const priceCache = new Map<string, { data: PriceData; time: number }>();

// Returns non-internal IPv4 addresses so the startup log can show the URLs
// other devices on the LAN should use.
function getLanAddresses(): string[] {
  const interfaces = os.networkInterfaces();
  const addresses: string[] = [];
  for (const list of Object.values(interfaces)) {
    if (!list) continue;
    for (const iface of list) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push(iface.address);
      }
    }
  }
  return addresses;
}

const execFileAsync = promisify(execFile);
const app = express();
const PORT = 3000;

// --- Security: Validate required environment variables ---
// API_ID and API_HASH are required. TELEGRAM_SESSION is optional so the
// first-run interactive login (which prints the session string) still works.
const requiredEnv = ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH'];
for (const key of requiredEnv) {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`);
    process.exit(1);
  }
}
if (!process.env.TELEGRAM_SESSION) {
  console.warn('Warning: TELEGRAM_SESSION is not set. Telegram will prompt for interactive login.');
}

// --- Security: No reverse proxy in local-only mode ---
// Caddy/Tailscale handled external access previously. Running locally without
// a proxy means we should NOT trust X-Forwarded-* headers from clients: keep
// req.ip (and therefore rate limiting) keyed to the real socket address. The
// GPU power gate below is the one deliberate exception — it reads
// X-Forwarded-For directly but validates every hop against a strict allowlist.
app.set('trust proxy', false);

// --- Security: HTTP security headers ---
app.use(helmet({
  contentSecurityPolicy: false, // Vite dev server needs this disabled
  hsts: { maxAge: 31536000, includeSubDomains: true },
}));

// --- Security: Rate limiting on API routes ---
// The dashboard polls /api/dashboard every 1s (~60 req/min) plus the miner,
// wallet and price endpoints, so the window has to be sized for that traffic.
// A 15-minute/100-request window would trip after ~80 seconds and surface as a
// full-screen "Hardware API Connection Error" in the UI.
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 300, // allow up to 300 requests/minute
  message: { error: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', apiLimiter);

app.use(express.json());

const VSB_KEY = 'HKCU\\Software\\HWiNFO64\\VSB';
const GPU_FAN_MAX_RPM = 3200;

// Telegram mining bot configuration
const BOT_USERNAME = "KryptexMonitoringBot";

// Set TELEGRAM_DEBUG=1 to dump every raw bot message to the console. Useful
// when the bot changes its wording and the regexes stop matching.
const TELEGRAM_DEBUG = process.env.TELEGRAM_DEBUG === '1';

// --- PRL pool balance state ---------------------------------------------------
//
// The exact confirmed / unconfirmed split comes from the Kryptex pool page. The
// Telegram bot only supplies a TOTAL balance plus a rounded threshold
// percentage, so its split is kept purely as a fallback estimate.
const POOL_BALANCE_POLL_MS = 60_000;
const POOL_SPLIT_MAX_AGE_MS = 10 * 60_000;

// Live hashrate is a single line written by the miner, e.g. "93.23 TH/s".
// It is only shown while this exact executable is running; otherwise the
// reading is forced to 0 so a stale file does not look like live hashrate.
const HASHRATE_FILE = path.join(process.cwd(), 'hashrate.txt');
const HASHRATE_POLL_MS = 5_000;
const MINER_EXE = process.env.MINER_EXE || '';
const HASHRATE_OFFLINE = '0 TH/s';

let telegramEstimate: TelegramBalance | null = null;
let telegramThreshold = DEFAULT_PAYOUT_THRESHOLD;
let lastExactSplit: PoolSplit | null = null;
let lastExactAt = 0;
let lastPoolShares: PoolShares | null = null;
let lastSharesAt = 0;

let poolBalance: PoolBalance = normalizePoolBalance(
  null,
  DEFAULT_PAYOUT_THRESHOLD,
  'unavailable',
  'Never',
  'Pool balance has not been queried yet',
);

let miningShares: MiningShares = normalizeMiningShares(
  null,
  'unavailable',
  'Never',
  'Mining shares have not been queried yet',
);

// Structured state holding parsed mining values
const miningData: MiningStats = {
  workerStatus: "offline",
  currentHashrate: "0 TH/s",
  avgHashrate3H: "0 TH/s",
  totalHashrate30m: "0 TH/s",
  balance: "0",
  balanceCurrency: "PRL",
  balanceUsd: "0",
  balanceConfirmed: "0.000000",
  balanceUnconfirmed: "0.000000",
  unconfirmedPercent: 0,
  payoutThreshold: String(DEFAULT_PAYOUT_THRESHOLD),
  poolBalance,
  shares: miningShares,
  profit24h: "0",
  lastUpdated: "Never",
};

// Formats a crypto amount, optionally locking to a specific decimal count
function formatCryptoAmount(value: number, fixedDecimals?: number): string {
  if (!Number.isFinite(value)) return "0";

  if (fixedDecimals !== undefined) {
    return value.toFixed(fixedDecimals);
  }

  const trimmed = value
    .toFixed(8)
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
  return trimmed === "" || trimmed === "-0" ? "0" : trimmed;
}

// Rebuilds the normalized balance contract from the best available source.
// An exact pool split always wins over the rounded Telegram estimate.
function applyPoolBalance(): void {
  const exact = lastExactSplit && Date.now() - lastExactAt < POOL_SPLIT_MAX_AGE_MS
    ? lastExactSplit
    : null;

  if (exact) {
    poolBalance = normalizePoolBalance(
      exact,
      telegramThreshold,
      'kryptex-pool',
      new Date(lastExactAt).toISOString(),
    );
  } else if (
    telegramEstimate?.confirmed !== undefined &&
    telegramEstimate.unconfirmed !== undefined
  ) {
    poolBalance = normalizePoolBalance(
      {
        confirmed: telegramEstimate.confirmed,
        unconfirmed: telegramEstimate.unconfirmed,
        total: telegramEstimate.total ?? telegramEstimate.confirmed + telegramEstimate.unconfirmed,
      },
      telegramThreshold,
      'telegram-estimate',
      new Date().toISOString(),
      'Exact pool split unavailable; using the rounded Telegram percentage estimate',
    );
  } else {
    poolBalance = normalizePoolBalance(
      null,
      telegramThreshold,
      'unavailable',
      new Date().toISOString(),
      'No exact pool split and no Telegram balance data available',
    );
  }

  miningData.poolBalance = poolBalance;
  applyBalanceSplit();
}

// Mirrors the normalized contract into the legacy string fields used by the UI.
// Both confirmed and unconfirmed are locked to the pool's 6-decimal precision;
// the total is NEVER copied wholesale into unconfirmed.
function applyBalanceSplit(): void {
  const { confirmed, unconfirmed, total, threshold, available } = poolBalance;

  miningData.balanceConfirmed = confirmed.toFixed(6);
  miningData.balanceUnconfirmed = unconfirmed.toFixed(6);
  miningData.unconfirmedPercent = total > 0
    ? Number(((unconfirmed / total) * 100).toFixed(2))
    : 0;
  miningData.payoutThreshold = String(threshold);

  // If Telegram never delivered a total, fall back to the pool's own total so
  // the "Total Balance" card is not stuck at 0.
  if (available && (!Number.isFinite(parseFloat(miningData.balance)) || parseFloat(miningData.balance) === 0)) {
    miningData.balance = total.toFixed(6);
  }
}

// Refreshes the exact split from the Kryptex pool. Called on a timer and at
// startup; failures leave the previous exact split (or the Telegram fallback)
// in place instead of dumping the total into unconfirmed.
function applyMiningShares(): void {
  const fresh = lastPoolShares && Date.now() - lastSharesAt < POOL_SPLIT_MAX_AGE_MS
    ? lastPoolShares
    : null;

  if (fresh) {
    miningShares = normalizeMiningShares(
      fresh,
      'kryptex-pool',
      new Date(lastSharesAt).toISOString(),
    );
  } else {
    miningShares = normalizeMiningShares(
      null,
      'unavailable',
      new Date().toISOString(),
      'Kryptex pool share counts unavailable',
    );
  }

  miningData.shares = miningShares;
}

async function refreshPoolBalance(): Promise<void> {
  if (!WALLET_ADDRESS) {
    applyPoolBalance();
    applyMiningShares();
    return;
  }
  try {
    const { split, shares } = await fetchKryptexPoolStats(WALLET_ADDRESS);
    if (split) {
      lastExactSplit = split;
      lastExactAt = Date.now();
    } else {
      console.warn('[pool] falling back to the Telegram balance estimate');
    }
    if (shares) {
      lastPoolShares = shares;
      lastSharesAt = Date.now();
    } else {
      console.warn('[pool] mining share counts unavailable');
    }
  } catch (err) {
    console.error('[pool] failed to refresh pool stats:', err);
  }
  applyPoolBalance();
  applyMiningShares();
}

// True only when the Kryptex miner process is the executable at MINER_EXE.
async function isMinerRunning(): Promise<boolean> {
  if (!MINER_EXE) return false;
  const command = [
    `$p = '${MINER_EXE}'`,
    "$hit = Get-CimInstance Win32_Process -Filter \"Name = 'krig-miner.exe'\" |",
    "  Where-Object { $_.ExecutablePath -and ($_.ExecutablePath -ieq $p) }",
    "if ($hit) { 'yes' } else { 'no' }",
  ].join('\n');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, timeout: 8_000 },
  );
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? '';
  return line.trim().toLowerCase() === 'yes';
}

// Reads the current hashrate from hashrate.txt while the miner is running.
// If krig-miner.exe is not running, the reading is 0. A missing or empty file
// while the miner is up leaves the previous value in place.
async function refreshHashrateFromFile(): Promise<void> {
  let running = false;
  try {
    running = await isMinerRunning();
  } catch (err) {
    console.error('[hashrate] failed to check krig-miner.exe:', err);
  }

  if (!running) {
    miningData.currentHashrate = HASHRATE_OFFLINE;
    miningData.lastUpdated = new Date().toLocaleTimeString();
    return;
  }

  try {
    const raw = (await readFile(HASHRATE_FILE, 'utf8')).trim();
    if (!raw) return;
    miningData.currentHashrate = raw;
    miningData.lastUpdated = new Date().toLocaleTimeString();
  } catch (err) {
    console.error('[hashrate] failed to read hashrate.txt:', err);
  }
}

// Regex parsers for bot outputs.
// Returns true when at least one field was recognised so the caller can log
// messages that match no known format (the bot's wording changes over time).
function parseBotMessage(text: string): boolean {
  let matched = false;

  // 1. Parse Workers response
  if (text.includes("Average hashrate") || text.includes("Total hashrate")) {
    // Matches line: "<WorkerName>: <status>, <hashrate>." (e.g., "SSD1: active, 113.91 TH/s.")
    const workerMatch = text.match(/:\s*([a-zA-Z]+),\s*([\d\.]+\s*[A-Za-z\/]+)/);
    if (workerMatch) {
      miningData.workerStatus = workerMatch[1].trim();
    }

    const avgMatch = text.match(/Average hashrate\s*\([^\)]+\):\s*([\d\.]+\s*[A-Za-z\/]+)/i);
    if (avgMatch) miningData.avgHashrate3H = avgMatch[1].trim();

    const totalMatch = text.match(/Total hashrate\s*\([^\)]+\):\s*([\d\.]+\s*[A-Za-z\/]+)/i);
    if (totalMatch) miningData.totalHashrate30m = totalMatch[1].trim();

    miningData.lastUpdated = new Date().toLocaleTimeString();
    matched = true;
  }

  // 2. Parse Wallets response via the dedicated Telegram parser.
  // "Balance: 0.819305 PRL (1.33 USD)." is the TOTAL, not the unconfirmed
  // balance. "Balance / threshold: 0.819305 / 1.0 PRL (49%)." carries the
  // rounded confirmed/threshold percentage used only for the fallback split.
  const wallet = parseTelegramBalance(text);
  if (wallet) {
    if (wallet.total !== undefined) miningData.balance = formatCryptoAmount(wallet.total, 6);
    if (wallet.currency) miningData.balanceCurrency = wallet.currency;
    if (wallet.usd) miningData.balanceUsd = wallet.usd;
    if (wallet.threshold !== undefined) telegramThreshold = wallet.threshold;
    if (wallet.profit24h) miningData.profit24h = wallet.profit24h;
    if (wallet.profit7d) miningData.profit7d = wallet.profit7d;
    if (wallet.profit30d) miningData.profit30d = wallet.profit30d;

    telegramEstimate = wallet;
    // Recompute locally (no network): a cached exact pool split still wins.
    applyPoolBalance();
    matched = true;
  }

  if (matched) {
    miningData.lastUpdated = new Date().toLocaleTimeString();
  }

  return matched;
}

interface HistoryPoint {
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

interface HwinfoSensor {
  label: string;
  sensor: string;
  valueRaw: number;
}

const historyBuffer: HistoryPoint[] = [];
const MAX_HISTORY = 30;

let cachedSensors: Map<string, HwinfoSensor> | null = null;

async function startServer() {
  // Initialize your existing Express/Bun server logic here...

  // Prime GPU power state (admin check, hardware limits, persisted config)
  // and start the Auto-Thermal loop before any network-backed work.
  await initGpuPower();
  await initGpuClocks();
  initMinerThermalGuard(() => refreshHashrateFromFile());

  // Local file, so this is ready before the network-backed wallet and pool
  // fetches (and before Telegram, which may block on an interactive login).
  await refreshHashrateFromFile();
  setInterval(refreshHashrateFromFile, HASHRATE_POLL_MS);

  // Prime the wallet cache before the (potentially blocking) Telegram auth and
  // keep it warm on a slow timer. The wallet is read from the Pearl Explorer
  // Web API, so it stays available even if the Telegram session never comes up.
  await refreshWalletBalance();
  setInterval(refreshWalletBalance, WALLET_POLL_MS);

  // Prime the exact pool balance split from the Kryptex miner stats page. This
  // is independent of Telegram, so the confirmed/unconfirmed figures are exact
  // even when the bot session is unavailable.
  await refreshPoolBalance();
  setInterval(refreshPoolBalance, POOL_BALANCE_POLL_MS);

  // Initialize Telegram User Client. A failed/blocked auth must not take the
  // whole dashboard down: the exact pool balance and hardware endpoints are
  // independent of Telegram and must keep serving data.
  try {
    await initTelegram();
  } catch (err) {
    console.error('[telegram] initialization failed; bot data unavailable:', err);
  }

  // Event listener for incoming replies from KryptexMonitoringBot
  client.addEventHandler((event: any) => {
    const rawText = event.message?.message;
    if (!rawText) return;

    if (TELEGRAM_DEBUG) {
      console.log(`[telegram] message from ${BOT_USERNAME}:\n${rawText}\n---`);
    }

    try {
      const matched = parseBotMessage(rawText);
      if (!matched) {
        console.warn(`[telegram] unrecognised bot message:\n${rawText}\n---`);
      }
    } catch (err) {
      console.error("Error parsing Telegram message:", err, "\nRaw Text:\n", rawText);
    }
  }, new NewMessage({ chats: [BOT_USERNAME] }));

  // Polling loop: Alternates commands every 10 seconds
  let step = 0;
  setInterval(async () => {
    try {
      if (step % 2 === 0) {
        await client.sendMessage(BOT_USERNAME, { message: "🔨 Workers" });
      } else {
        await client.sendMessage(BOT_USERNAME, { message: "💰 Wallets" });
      }
      step++;
    } catch (err) {
      console.error("Failed to send command to Telegram bot:", err);
    }
  }, 10000);
}

function formatUptime(seconds: number): string {
  const totalSeconds = Math.floor(seconds);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${days} days, ${hours} hours, ${minutes} minutes`;
}

function parseHardwareName(sensor: string): string {
  // "CPU [#0]: AMD Ryzen 7 5700X3D: Enhanced" → "AMD Ryzen 7 5700X3D"
  // "dGPU [#0]: NVIDIA GeForce RTX 5060 Ti: GIGABYTE..." → "NVIDIA GeForce RTX 5060 Ti"
  const afterPrefix = sensor.replace(/^(?:CPU|dGPU)\s*\[#\d+\]:\s*/i, '');
  const parts = afterPrefix.split(':');
  return (parts[0] || afterPrefix).trim();
}

function parseRegQueryOutput(stdout: string): Map<string, HwinfoSensor> {
  const values = new Map<string, string>();

  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s+(\S+)\s+REG_SZ\s+(.*)$/);
    if (!match) continue;
    values.set(match[1], match[2].trim());
  }

  const indices = new Set<number>();
  for (const key of values.keys()) {
    const m = key.match(/^Label(\d+)$/);
    if (m) indices.add(Number(m[1]));
  }

  const sensors = new Map<string, HwinfoSensor>();
  for (const i of indices) {
    const label = values.get(`Label${i}`);
    if (!label) continue;
    const raw = values.get(`ValueRaw${i}`);
    const valueRaw = raw !== undefined ? Number(raw.replace(/,/g, '')) : NaN;
    if (Number.isNaN(valueRaw)) continue;
    sensors.set(label, {
      label,
      sensor: values.get(`Sensor${i}`) || '',
      valueRaw,
    });
  }

  return sensors;
}

async function readHwinfoRegistry(): Promise<Map<string, HwinfoSensor>> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', VSB_KEY], {
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    const sensors = parseRegQueryOutput(stdout);
    if (sensors.size === 0) {
      throw new Error('HWiNFO VSB registry key has no sensor values');
    }
    cachedSensors = sensors;
    return sensors;
  } catch (err) {
    if (cachedSensors && cachedSensors.size > 0) {
      return cachedSensors;
    }
    throw err;
  }
}

function requireSensor(sensors: Map<string, HwinfoSensor>, label: string): HwinfoSensor {
  const sensor = sensors.get(label);
  if (!sensor) {
    throw new Error(`Missing HWiNFO sensor: ${label}`);
  }
  return sensor;
}

async function collectMetrics() {
  const sensors = await readHwinfoRegistry();

  const cpuLoadSensor = requireSensor(sensors, 'Total CPU Usage');
  const cpuTempSensor = requireSensor(sensors, 'CPU (Tctl/Tdie)');
  const gpuTempSensor = requireSensor(sensors, 'GPU Temperature');
  const gpuMemSensor = requireSensor(sensors, 'GPU Memory Junction Temperature');
  const gpuHotspotSensor = requireSensor(sensors, 'GPU Hot Spot Temperature');
  const gpuFanSensor = requireSensor(sensors, 'GPU Fan1');
  const gpuLoadSensor = requireSensor(sensors, 'GPU Core Load');

  const gpuFanRpm = Math.round(gpuFanSensor.valueRaw);
  const gpuFan = Math.round(Math.min(100, Math.max(0, (gpuFanRpm / GPU_FAN_MAX_RPM) * 100)));
  const gpuTemp = +gpuTempSensor.valueRaw.toFixed(1);
  const gpuHotspot = +gpuHotspotSensor.valueRaw.toFixed(1);
  if (gpuHotspot > MINER_THERMAL_SHUTDOWN_TEMP_C) {
    void checkMinerThermalSafety(gpuHotspot);
  }
  const gpuMemoryTemp = +gpuMemSensor.valueRaw.toFixed(1);
  const gpuLoad = Math.round(gpuLoadSensor.valueRaw);
  const cpuTemp = +cpuTempSensor.valueRaw.toFixed(1);
  const cpuLoad = Math.round(cpuLoadSensor.valueRaw);

  const [mem, time] = await Promise.all([si.mem(), si.time()]);
  const ramTotalGb = +(mem.total / 1024 ** 3).toFixed(1);
  const ramUsedGb = +(mem.active / 1024 ** 3).toFixed(1);
  const ramPercent = Math.round((mem.active / mem.total) * 100);
  const uptimeSeconds = Math.floor(time.uptime);

  const processorName = parseHardwareName(cpuTempSensor.sensor || cpuLoadSensor.sensor);
  const gpuName = parseHardwareName(gpuTempSensor.sensor);

  const metrics = {
    gpuFan,
    gpuFanRpm,
    gpuTemp,
    gpuHotspot,
    gpuMemoryTemp,
    gpuLoad,
    cpuTemp,
    cpuLoad,
    ramUsedGb,
    ramTotalGb,
    ramPercent,
    uptime: formatUptime(uptimeSeconds),
    uptimeSeconds,
    gpuName,
    processorName,
    lastUpdated: new Date().toISOString(),
  };

  const point: HistoryPoint = {
    timestamp: Date.now(),
    gpuFan,
    gpuTemp,
    gpuHotspot,
    gpuMemoryTemp,
    gpuLoad,
    cpuTemp,
    cpuLoad,
    ramPercent,
  };
  historyBuffer.push(point);
  if (historyBuffer.length > MAX_HISTORY) {
    historyBuffer.shift();
  }

  return { metrics, history: [...historyBuffer] };
}

// --- PRL wallet balance (Pearl Explorer) ---
// The balance is read straight from the explorer over HTTP, so no local Python
// runtime or prlctl subprocess is required.
//
// The explorer is a Next.js app that exposes NO public JSON API: /api/address/*
// returns 404. The balance is therefore read from the address page, which
// embeds an "addressInfo" object in its React Server Component (RSC) payload.

const WALLET_ADDRESS = process.env.PRL_WALLET_ADDRESS || '';
const WALLET_API_URL = `https://explorer.pearlresearch.ai/api/address/${WALLET_ADDRESS}?network=mainnet`;
const WALLET_PAGE_URL = `https://explorer.pearlresearch.ai/address/${WALLET_ADDRESS}?network=mainnet`;
const WALLET_POLL_MS = 60_000;
const WALLET_TIMEOUT_MS = 15_000;

const EXPLORER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  'Accept-Encoding': 'gzip, deflate',
};

const walletData: WalletBalance = {
  balance: '0',
  currency: 'PRL',
  available: false,
  error: 'Wallet has not been queried yet',
  lastUpdated: 'Never',
  source: 'Pearl Explorer API',
};

// Returns the freshest positive PRL/USD spot price cached from CoinGecko.
function getCachedPrlUsdRate(): number | null {
  const preferred = priceCache.get('24h');
  if (preferred && preferred.data.available && preferred.data.currentPrice > 0) {
    return preferred.data.currentPrice;
  }
  let newest: { price: number; time: number } | null = null;
  for (const entry of priceCache.values()) {
    if (entry.data.available && entry.data.currentPrice > 0) {
      if (!newest || entry.time > newest.time) {
        newest = { price: entry.data.currentPrice, time: entry.time };
      }
    }
  }
  return newest ? newest.price : null;
}

// Derives a USD estimate for a PRL amount, preferring the live CoinGecko spot
// price and falling back to the rate implied by the Kryptex bot's own
// balance/USD pair.
function estimateWalletUsd(amount: number): string | undefined {
  const spotRate = getCachedPrlUsdRate();
  if (spotRate !== null) {
    return (amount * spotRate).toFixed(2);
  }

  const telegramBalance = parseFloat(miningData.balance);
  const telegramUsd = parseFloat(miningData.balanceUsd);

  if (
    !Number.isFinite(telegramBalance) ||
    !Number.isFinite(telegramUsd) ||
    telegramBalance <= 0 ||
    telegramUsd <= 0
  ) {
    return undefined;
  }

  return (amount * (telegramUsd / telegramBalance)).toFixed(2);
}

// Reads the wallet balance from the explorer, trying the cheapest source first.
// Throws when every strategy fails so the caller can mark the wallet offline.
async function fetchExplorerBalance(): Promise<number> {
  const failures: string[] = [];

  // 1. Public JSON API (esplora-style). Currently 404s, but kept so the code
  //    starts working automatically if the explorer ever exposes it.
  try {
    const res = await fetch(WALLET_API_URL, {
      headers: EXPLORER_HEADERS,
      signal: AbortSignal.timeout(WALLET_TIMEOUT_MS),
    });

    if (res.ok) {
      const data = (await res.json()) as any;

      if (data.chain_stats) {
        const funded = data.chain_stats.funded_txo_sum ?? 0;
        const spent = data.chain_stats.spent_txo_sum ?? 0;
        return (funded - spent) / 100_000_000;
      }

      if (data.balance !== undefined) {
        const bal = parseFloat(data.balance);
        if (Number.isFinite(bal)) return bal > 1_000_000 ? bal / 100_000_000 : bal;
      }
    } else {
      failures.push(`JSON API returned HTTP ${res.status}`);
    }
  } catch (err) {
    failures.push(`JSON API failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. React Server Component payload of the address page. Much smaller than the
  //    full HTML document and carries the same "addressInfo" object.
  try {
    const res = await fetch(WALLET_PAGE_URL, {
      headers: { ...EXPLORER_HEADERS, RSC: '1' },
      signal: AbortSignal.timeout(WALLET_TIMEOUT_MS),
    });

    if (res.ok) {
      const text = await res.text();
      const match = text.match(/"addressInfo":\s*(\{[^{}]*\})/);
      if (match) {
        const info = JSON.parse(match[1]) as { balance?: number | string };
        const value =
          typeof info.balance === 'string' ? parseFloat(info.balance) : Number(info.balance);
        if (Number.isFinite(value)) return value;
      }
      failures.push('RSC payload did not contain addressInfo');
    } else {
      failures.push(`Address page returned HTTP ${res.status}`);
    }
  } catch (err) {
    failures.push(`RSC fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Last resort: scrape the rendered HTML for the balance figure.
  try {
    const res = await fetch(WALLET_PAGE_URL, {
      headers: EXPLORER_HEADERS,
      signal: AbortSignal.timeout(WALLET_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new Error(`Explorer page returned HTTP ${res.status}`);
    }

    const html = await res.text();
    const match =
      html.match(/"balance":\s*([\d.]+)/) ??
      html.match(/Balance<\/h3><p[^>]*>([\d.]+)/i);

    if (match) {
      const value = parseFloat(match[1]);
      if (Number.isFinite(value)) return value;
    }

    failures.push('HTML did not contain a balance figure');
  } catch (err) {
    failures.push(`HTML fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  throw new Error(`Unable to read wallet balance (${failures.join('; ')})`);
}

// The explorer call is a network round trip, so the balance is refreshed on a
// timer and cached instead of being queried on every incoming HTTP request.
async function refreshWalletBalance(): Promise<void> {
  if (!WALLET_ADDRESS) {
    walletData.available = false;
    walletData.error = 'PRL_WALLET_ADDRESS is not configured';
    return;
  }
  try {
    const balanceVal = await fetchExplorerBalance();

    walletData.balance = balanceVal.toFixed(2);
    walletData.estimatedUsd = estimateWalletUsd(balanceVal);
    walletData.available = true;
    walletData.source = 'Pearl Explorer API';
    walletData.error = undefined;
    walletData.lastUpdated = new Date().toISOString();
  } catch (err) {
    walletData.available = false;
    walletData.error = err instanceof Error ? err.message : String(err);
    console.error('Failed to query Pearl Explorer:', walletData.error);
  }
}

// --- PRL Price Data (CoinGecko) ---

// Maps a UI timeframe to the CoinGecko `days` parameter. CoinGecko returns
// 5-minute granularity for <=1 day and hourly/daily for longer windows.
function timeframeToDays(timeframe: string): string {
  switch (timeframe) {
    case '1h':
      return '1';
    case '6h':
      return '1';
    case '24h':
      return '1';
    case '7d':
      return '7';
    case '30d':
      return '30';
    default:
      return '1';
  }
}

// Trims the CoinGecko series down to the requested lookback window.
function sliceToTimeframe(prices: PricePoint[], timeframe: string): PricePoint[] {
  const now = Date.now();
  const windowMs: Record<string, number> = {
    '1h': 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '24h': 24 * 60 * 60 * 1000,
    '7d': 7 * 24 * 60 * 60 * 1000,
    '30d': 30 * 24 * 60 * 60 * 1000,
  };
  const cutoff = now - (windowMs[timeframe] ?? windowMs['24h']);
  const filtered = prices.filter((p) => p.timestamp >= cutoff);
  return filtered.length >= 2 ? filtered : prices;
}

// Fetches the PRL market chart from CoinGecko and normalizes it into PriceData.
async function fetchPriceData(timeframe: string): Promise<PriceData> {
  const days = timeframeToDays(timeframe);
  const url =
    `${COINGECKO_API}/coins/${PRL_COINGECKO_ID}/market_chart` +
    `?vs_currency=usd&days=${days}`;

  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`CoinGecko responded ${response.status}: ${response.statusText}`);
  }

  const payload = (await response.json()) as {
    prices?: [number, number][];
    total_volumes?: [number, number][];
  };

  const rawPrices = payload.prices ?? [];
  if (rawPrices.length === 0) {
    throw new Error('CoinGecko returned no price points for PRL');
  }

  // Align volumes to price timestamps when the API supplies them.
  const volumes = payload.total_volumes ?? [];
  const volumeByTime = new Map<number, number>();
  for (const [ts, vol] of volumes) {
    volumeByTime.set(ts, vol);
  }

  const prices: PricePoint[] = rawPrices.map(([timestamp, price]) => ({
    timestamp,
    price,
    volume: volumeByTime.get(timestamp),
  }));

  const windowed = sliceToTimeframe(prices, timeframe);
  const values = windowed.map((p) => p.price);
  const currentPrice = values[values.length - 1];
  const firstPrice = values[0];

  return {
    prices: windowed,
    currentPrice,
    priceChange24h: currentPrice - firstPrice,
    priceChangePercent24h: firstPrice !== 0 ? ((currentPrice - firstPrice) / firstPrice) * 100 : 0,
    high24h: Math.max(...values),
    low24h: Math.min(...values),
    lastUpdated: Date.now(),
    available: true,
  };
}

// Serves cached price data, refreshing at most once per PRICE_CACHE_MS per timeframe.
async function getPriceData(timeframe: string): Promise<PriceData> {
  const now = Date.now();
  const cached = priceCache.get(timeframe);
  if (cached && now - cached.time < PRICE_CACHE_MS) {
    return cached.data;
  }

  try {
    const data = await fetchPriceData(timeframe);
    priceCache.set(timeframe, { data, time: now });
    return data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Fall back to a stale entry for this timeframe if we have one.
    if (cached) {
      return { ...cached.data, error: message };
    }
    return {
      prices: [],
      currentPrice: 0,
      priceChange24h: 0,
      priceChangePercent24h: 0,
      high24h: 0,
      low24h: 0,
      lastUpdated: now,
      available: false,
      error: message,
    };
  }
}

// --- API Routes ---
app.get('/health', (_req: Request, res: Response) => {
  res.json({ status: 'healthy' });
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'healthy' });
});

app.get('/api', (_req: Request, res: Response) => {
  res.json({ message: 'Hardware Monitor Dashboard API is running' });
});

app.get('/api/dashboard', async (_req: Request, res: Response) => {
  try {
    const data = await collectMetrics();
    res.json(data);
  } catch (err) {
    console.error('Failed to read hardware metrics:', err);
    res.status(503).json({
      error: 'HWiNFO Shared Memory (VSB) data is unavailable. Ensure HWiNFO is running with Shared Memory enabled.',
    });
  }
});

app.get('/api/stats', async (_req: Request, res: Response) => {
  try {
    const data = await collectMetrics();
    res.json(data);
  } catch (err) {
    console.error('Failed to read hardware metrics:', err);
    res.status(503).json({
      error: 'HWiNFO Shared Memory (VSB) data is unavailable. Ensure HWiNFO is running with Shared Memory enabled.',
    });
  }
});

// Mining stats from KryptexMonitoringBot. `poolBalance` is the explicit,
// normalized confirmed/unconfirmed contract (exact values from the pool page,
// falling back to the rounded Telegram estimate).
app.get('/api/miner', (_req: Request, res: Response) => {
  res.json({ ...miningData, poolBalance, shares: miningShares });
});

app.get('/api/miner/shares', (_req: Request, res: Response) => {
  res.json(miningShares);
});

// Clean, explicit PRL pool balance contract:
//   confirmed, unconfirmed/pending, total, threshold, thresholdProgressPct
app.get('/api/pool-balance', (_req: Request, res: Response) => {
  res.json(poolBalance);
});

// PRL wallet balance read from the Pearl Explorer Web API
app.get('/api/wallet', (_req: Request, res: Response) => {
  if (walletData.available) {
    const bal = parseFloat(walletData.balance);
    if (Number.isFinite(bal)) {
      walletData.estimatedUsd = estimateWalletUsd(bal);
    }
  }
  res.json(walletData);
});

// PRL price history from CoinGecko.
// Query params:
//   timeframe - one of 1h | 6h | 24h | 7d | 30d (default 24h)
app.get('/api/prl-price', async (req: Request, res: Response) => {
  const raw = req.query.timeframe;
  const timeframe = typeof raw === 'string' ? raw : '24h';
  const allowed = ['1h', '6h', '24h', '7d', '30d'];
  const safeTimeframe = allowed.includes(timeframe) ? timeframe : '24h';

  try {
    const data = await getPriceData(safeTimeframe);
    res.json(data);
  } catch (err) {
    console.error('Failed to fetch PRL price data:', err);
    res.status(503).json({
      prices: [],
      currentPrice: 0,
      priceChange24h: 0,
      priceChangePercent24h: 0,
      high24h: 0,
      low24h: 0,
      lastUpdated: Date.now(),
      available: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// --- GPU Power Control (nvidia-smi) -------------------------------------------
// POST routes mutate hardware state, so they are gated to trusted networks:
// loopback, the private LAN (192.168.* / 10.*) and Tailscale's 100.64.0.0/10
// CGNAT range. The dashboard binds to 0.0.0.0 and is also reachable through
// the optional Caddy/Tailscale reverse proxy (which adds basicauth), so a
// request can arrive either directly from a LAN/Tailscale client or from Caddy
// on loopback with the real client IP in X-Forwarded-For. Set
// GPU_POWER_ALLOW_REMOTE=1 to disable this gate on a fully trusted network.

// Normalises an address for comparison: trims/lowercases, unwraps bracketed
// IPv6, strips the IPv4-mapped IPv6 "::ffff:" prefix, and drops a trailing
// ":port" from plain IPv4. e.g. "[::ffff:127.0.0.1]:51234" -> "127.0.0.1".
function normalizeIp(raw: string): string {
  let ip = raw.trim().toLowerCase();

  // "[::1]:1234" / "[::ffff:127.0.0.1]" -> "::1" / "::ffff:127.0.0.1"
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end !== -1) ip = ip.slice(1, end);
  }

  // IPv4-mapped IPv6 -> plain IPv4 (::ffff:127.0.0.1, ::ffff:10.0.0.5,
  // ::ffff:100.64.0.1, ...). This is the only v6 form we otherwise accept.
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice('::ffff:'.length);
  }

  // Drop a trailing port from a plain IPv4 "host:port" (never IPv6, which has
  // more than one colon).
  if ((ip.match(/:/g) || []).length === 1) {
    const [host, port] = ip.split(':');
    if (port && /^\d+$/.test(port)) ip = host;
  }

  return ip;
}

// True when a single, already-normalised address is on a trusted network.
function isAllowedIp(ip: string): boolean {
  if (!ip) return false;

  // Loopback: ::1, localhost and the whole 127.0.0.0/8 block.
  if (ip === '::1' || ip === 'localhost' || ip.startsWith('127.')) return true;

  // Private LAN + Tailscale are IPv4 ranges, so require a dotted-quad.
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return false;
  const octets = parts.map(Number);
  if (octets.some((o) => o > 255)) return false;
  const [a, b] = octets;

  if (a === 192 && b === 168) return true;           // 192.168.0.0/16
  if (a === 10) return true;                          // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale 100.64.0.0/10

  return false;
}

// Collects every address that describes the request's origin and requires all
// of them to be trusted:
//   * the socket peer (req.ip is this too, because `trust proxy` is false), and
//   * every hop in X-Forwarded-For, which Caddy sets to the real client IP.
// Reading X-Forwarded-For here (instead of enabling `trust proxy`) keeps the
// rate limiter keyed to the real socket. Requiring *all* addresses to be
// trusted stops a public client being smuggled through Caddy or spoofing
// X-Forwarded-For, while still allowing direct LAN/Tailscale clients and
// Caddy-proxied clients (loopback socket + LAN/Tailscale forwarded IP).
function isLocalRequest(req: Request): boolean {
  const socketIp = req.socket.remoteAddress || '';

  const xff = req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(xff) ? xff : [xff ?? ''])
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const candidates = [socketIp, ...forwarded].map(normalizeIp).filter(Boolean);

  return candidates.length > 0 && candidates.every(isAllowedIp);
}

function requireLocal(req: Request, res: Response, next: NextFunction): void {
  if (process.env.GPU_POWER_ALLOW_REMOTE === '1' || isLocalRequest(req)) {
    next();
    return;
  }
  res.status(403).json({ error: 'GPU power control is restricted to local requests.' });
}

function handleGpuPowerError(res: Response, err: unknown): void {
  if (err instanceof GpuPowerError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('GPU power control error:', err);
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
}

// Live power limits, temperatures, admin state and Auto-Thermal config.
app.get('/api/gpu/power', async (_req: Request, res: Response) => {
  try {
    res.json(await getGpuPowerStatus());
  } catch (err) {
    console.error('Failed to read GPU power status:', err);
    res.status(503).json({ error: 'Unable to query GPU power status.' });
  }
});

// Apply a manual power limit (watts). Requires an elevated server.
app.post('/api/gpu/power', requireLocal, async (req: Request, res: Response) => {
  const watts = (req.body as { watts?: unknown } | undefined)?.watts;
  if (typeof watts !== 'number' || !Number.isFinite(watts)) {
    res.status(400).json({ error: 'A finite "watts" value is required.' });
    return;
  }
  try {
    res.json(await setPowerLimitWatts(watts));
  } catch (err) {
    handleGpuPowerError(res, err);
  }
});

// Update (partial) Auto-Thermal Guard config; validated and persisted by the service.
app.post('/api/gpu/auto-thermal', requireLocal, async (req: Request, res: Response) => {
  const config = (req.body ?? {}) as Partial<AutoThermalConfig>;
  try {
    res.json(await updateAutoThermal(config));
  } catch (err) {
    handleGpuPowerError(res, err);
  }
});

// --- GPU & Memory Clock Offset Control (NVML — MSI Afterburner style) ---------
function handleGpuClockError(res: Response, err: unknown): void {
  if (err instanceof GpuClockError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('GPU clock control error:', err);
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
}

app.get('/api/gpu/clocks', async (_req: Request, res: Response) => {
  try {
    res.json(await getGpuClockStatus());
  } catch (err) {
    console.error('Failed to read GPU clock status:', err);
    res.status(503).json({ error: 'Unable to query GPU clock status.' });
  }
});

app.post('/api/gpu/clocks/gpu', requireLocal, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { offsetMHz?: unknown };
  if (typeof body.offsetMHz !== 'number' || !Number.isFinite(body.offsetMHz)) {
    res.status(400).json({ error: 'A finite "offsetMHz" value is required.' });
    return;
  }
  try {
    res.json(await setGpuClockOffset(body.offsetMHz));
  } catch (err) {
    handleGpuClockError(res, err);
  }
});

app.post('/api/gpu/clocks/gpu/reset', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await resetGpuClockOffset());
  } catch (err) {
    handleGpuClockError(res, err);
  }
});

app.post('/api/gpu/clocks/memory', requireLocal, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { offsetMHz?: unknown };
  if (typeof body.offsetMHz !== 'number' || !Number.isFinite(body.offsetMHz)) {
    res.status(400).json({ error: 'A finite "offsetMHz" value is required.' });
    return;
  }
  try {
    res.json(await setMemoryClockOffset(body.offsetMHz));
  } catch (err) {
    handleGpuClockError(res, err);
  }
});

app.post('/api/gpu/clocks/memory/reset', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await resetMemoryClockOffset());
  } catch (err) {
    handleGpuClockError(res, err);
  }
});

app.post('/api/gpu/clocks/reset', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await resetAllClockOffsets());
  } catch (err) {
    handleGpuClockError(res, err);
  }
});

// --- System Power Control (Power Off / Restart / Sign Out) --------------------
app.post('/api/system/power', requireLocal, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { action?: unknown; confirm?: unknown };
  if (body.confirm !== true) {
    res.status(400).json({ error: 'Explicit confirmation ("confirm": true) is required.' });
    return;
  }
  if (!isSystemPowerAction(body.action)) {
    res.status(400).json({ error: 'Invalid system action. Must be "shutdown", "restart", or "signout".' });
    return;
  }
  try {
    res.json(await executeSystemPowerAction(body.action));
  } catch (err) {
    if (err instanceof SystemControlError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error('System power control error:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// --- App Kill Switch (gracefully terminates the dashboard server process) -----
let requestAppShutdown: (() => Promise<void>) | null = null;

app.post('/api/system/kill-app', requireLocal, (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { confirm?: unknown };
  if (body.confirm !== true) {
    res.status(400).json({ error: 'Explicit confirmation ("confirm": true) is required.' });
    return;
  }
  res.json({
    ok: true,
    message: 'Dashboard server is shutting down…',
    timestamp: new Date().toISOString(),
  });
  setTimeout(() => {
    if (requestAppShutdown) {
      void requestAppShutdown();
    } else {
      process.exit(0);
    }
  }, 350);
});

// --- Coding Agent API Bridge Control (start_bridge.ps1 / agent_bridge.py) -----
app.get('/api/bridge/status', async (_req: Request, res: Response) => {
  try {
    res.json(await getBridgeStatus());
  } catch (err) {
    console.error('Failed to query API bridge status:', err);
    res.status(503).json({
      error: err instanceof Error ? err.message : 'Unable to query API bridge status.',
    });
  }
});

app.post('/api/bridge/start', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await startBridge());
  } catch (err) {
    console.error('Failed to start API bridge:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to start API bridge.',
    });
  }
});

app.post('/api/bridge/stop', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await stopBridge());
  } catch (err) {
    console.error('Failed to stop API bridge:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to stop API bridge.',
    });
  }
});

// --- PowerShell Terminal PWA Control (powershell-terminal-pwa/server.js) ------
app.get('/api/terminal/status', async (_req: Request, res: Response) => {
  try {
    res.json(await getTerminalStatus());
  } catch (err) {
    console.error('Failed to query PowerShell Terminal status:', err);
    res.status(503).json({
      error: err instanceof Error ? err.message : 'Unable to query PowerShell Terminal status.',
    });
  }
});

app.post('/api/terminal/start', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await startTerminal());
  } catch (err) {
    console.error('Failed to start PowerShell Terminal PWA:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to start PowerShell Terminal PWA.',
    });
  }
});

app.post('/api/terminal/stop', requireLocal, async (_req: Request, res: Response) => {
  try {
    res.json(await stopTerminal());
  } catch (err) {
    console.error('Failed to stop PowerShell Terminal PWA:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to stop PowerShell Terminal PWA.',
    });
  }
});

// --- Miner Start/Stop Control (krig-miner.exe via miner_parser.ps1) -----------
app.get('/api/miner/status', async (_req: Request, res: Response) => {
  try {
    res.json(await getMinerStatus());
  } catch (err) {
    console.error('Failed to query miner status:', err);
    res.status(503).json({
      error: err instanceof Error ? err.message : 'Unable to query miner status.',
    });
  }
});

app.post('/api/miner/start', requireLocal, async (_req: Request, res: Response) => {
  try {
    const status = await startMiner();
    await refreshHashrateFromFile();
    res.json(status);
  } catch (err) {
    console.error('Failed to start miner:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to start miner.',
    });
  }
});

app.post('/api/miner/stop', requireLocal, async (_req: Request, res: Response) => {
  try {
    const status = await stopMiner();
    await refreshHashrateFromFile();
    res.json(status);
  } catch (err) {
    console.error('Failed to stop miner:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to stop miner.',
    });
  }
});

// --- Windows Process Explorer (list, kill, tree-kill, priority) ---------------
function handleProcessExplorerError(res: Response, err: unknown): void {
  if (err instanceof ProcessExplorerError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('Process explorer error:', err);
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
}

app.get('/api/processes', async (req: Request, res: Response) => {
  const force = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    res.json(await listProcesses(force));
  } catch (err) {
    handleProcessExplorerError(res, err);
  }
});

app.post('/api/processes/:pid/kill', requireLocal, async (req: Request, res: Response) => {
  const pid = Number(req.params.pid);
  const body = (req.body ?? {}) as { confirm?: unknown; tree?: unknown };
  if (body.confirm !== true) {
    res.status(400).json({ error: 'Explicit confirmation ("confirm": true) is required.' });
    return;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    res.status(400).json({ error: 'A valid positive integer PID is required.' });
    return;
  }
  try {
    res.json(await killProcessByPid(pid, { tree: body.tree === true }));
  } catch (err) {
    handleProcessExplorerError(res, err);
  }
});

app.post('/api/processes/:pid/priority', requireLocal, async (req: Request, res: Response) => {
  const pid = Number(req.params.pid);
  const body = (req.body ?? {}) as { priority?: unknown };
  if (!Number.isInteger(pid) || pid <= 0) {
    res.status(400).json({ error: 'A valid positive integer PID is required.' });
    return;
  }
  if (!isValidProcessPriority(body.priority)) {
    res.status(400).json({
      error: 'Invalid priority. Must be one of: Idle, BelowNormal, Normal, AboveNormal, High.',
    });
    return;
  }
  try {
    res.json(await setProcessPriority(pid, body.priority));
  } catch (err) {
    handleProcessExplorerError(res, err);
  }
});

// 1. Ensure ViteDevServer is imported at the top of your file
import { ViteDevServer } from 'vite'; 
// (assuming your createViteServer import is already there)

// ...

// --- Vite / Static Handling ---
async function setupViteOrStatic() {
  // 2. Explicitly type the variable
  let vite: ViteDevServer | undefined; 

  if (process.env.NODE_ENV !== 'production') {
    vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Bind to 0.0.0.0 so the dashboard is reachable from other devices on the
  // local network (phone, laptop, etc.) without Tailscale. Access is still
  // confined to the LAN — nothing is exposed to the public internet.
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\nHardware Monitor running (no Tailscale/Caddy needed):`);
    console.log(`  Local:   http://127.0.0.1:${PORT}`);
    for (const ip of getLanAddresses()) {
      console.log(`  Network: http://${ip}:${PORT}`);
    }
    console.log('');
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nClosing server and releasing port...');

    setTimeout(() => {
      console.log('Force exiting.');
      process.exit(0);
    }, 1500).unref();

    if (vite) {
      await vite.close().catch(() => undefined);
    }

    server.close(() => {
      console.log('Port released. Exiting.');
      process.exit(0);
    });
  };

  requestAppShutdown = shutdown;
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer();
setupViteOrStatic();