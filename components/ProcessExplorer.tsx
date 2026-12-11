import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  ProcessInfo,
  ProcessListResponse,
  ProcessPriority,
} from '../types';
import {
  fetchProcesses,
  killProcess,
  updateProcessPriority,
} from '../services/api';
import {
  ListTree,
  Search,
  RefreshCw,
  Pause,
  Play,
  Skull,
  Shield,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Copy,
  Check,
  Layers,
  X,
  Cpu,
  MemoryStick,
  Activity,
  Loader2,
  Terminal,
  GitBranch,
} from 'lucide-react';

interface ProcessExplorerProps {
  active: boolean;
}

type SortKey = 'cpuPercent' | 'memoryMb' | 'name' | 'pid' | 'threads' | 'priority';
type SortDir = 'asc' | 'desc';
type FilterMode = 'all' | 'apps' | 'high-cpu' | 'high-mem' | 'not-responding';

const PRIORITY_OPTIONS: ProcessPriority[] = [
  'Idle',
  'BelowNormal',
  'Normal',
  'AboveNormal',
  'High',
];

const PRIORITY_RANK: Record<ProcessPriority, number> = {
  Unknown: 0,
  Idle: 1,
  BelowNormal: 2,
  Normal: 3,
  AboveNormal: 4,
  High: 5,
  RealTime: 6,
};

function formatMemory(mb: number): string {
  if (!Number.isFinite(mb)) return '--';
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '--';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatCpuTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface ProcessGroup {
  name: string;
  items: ProcessInfo[];
  cpuPercent: number;
  memoryMb: number;
  threads: number;
  handles: number;
  hasNotResponding: boolean;
  allProtected: boolean;
}

const ProcessExplorer: React.FC<ProcessExplorerProps> = ({ active }) => {
  const [data, setData] = useState<ProcessListResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [search, setSearch] = useState<string>('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [sortKey, setSortKey] = useState<SortKey>('cpuPercent');
  const [sortDir, setSortDir] = useState<SortDir>('desc');
  const [groupByName, setGroupByName] = useState<boolean>(false);
  const [paused, setPaused] = useState<boolean>(false);
  const [pollIntervalMs, setPollIntervalMs] = useState<number>(5000);

  const [expandedPid, setExpandedPid] = useState<number | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Kill confirmation modal state
  const [killTarget, setKillTarget] = useState<ProcessInfo | null>(null);
  const [killTree, setKillTree] = useState<boolean>(false);
  const [killing, setKilling] = useState<boolean>(false);
  const [priorityBusyPid, setPriorityBusyPid] = useState<number | null>(null);

  const loadProcesses = useCallback(async (force = false) => {
    try {
      if (force) setRefreshing(true);
      const res = await fetchProcesses(force);
      setData(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load processes');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    loadProcesses(false);
    if (paused) return;
    const id = setInterval(() => {
      loadProcesses(false);
    }, pollIntervalMs);
    return () => clearInterval(id);
  }, [active, paused, pollIntervalMs, loadProcesses]);

  // Escape closes the kill confirmation modal
  useEffect(() => {
    if (!killTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !killing) {
        setKillTarget(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [killTarget, killing]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' || key === 'pid' ? 'asc' : 'desc');
    }
  };

  const renderSortIcon = (key: SortKey) => {
    if (sortKey !== key) return <ArrowUpDown className="w-3.5 h-3.5 text-neutral-600" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-green-400" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-green-400" />
    );
  };

  const processesByPid = useMemo(() => {
    const map = new Map<number, ProcessInfo>();
    for (const p of data?.processes ?? []) {
      map.set(p.pid, p);
    }
    return map;
  }, [data]);

  const childrenByPid = useMemo(() => {
    const map = new Map<number, ProcessInfo[]>();
    for (const p of data?.processes ?? []) {
      if (p.parentPid !== null && p.parentPid !== p.pid) {
        const list = map.get(p.parentPid);
        if (list) list.push(p);
        else map.set(p.parentPid, [p]);
      }
    }
    return map;
  }, [data]);

  const filteredProcesses = useMemo(() => {
    const all = data?.processes ?? [];
    const q = search.trim().toLowerCase();

    const filtered = all.filter((p) => {
      if (filter === 'apps' && !p.windowTitle) return false;
      if (filter === 'high-cpu' && p.cpuPercent < 1) return false;
      if (filter === 'high-mem' && p.memoryMb < 200) return false;
      if (filter === 'not-responding' && p.responding) return false;

      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        String(p.pid).includes(q) ||
        (p.windowTitle?.toLowerCase().includes(q) ?? false) ||
        (p.executablePath?.toLowerCase().includes(q) ?? false) ||
        (p.commandLine?.toLowerCase().includes(q) ?? false)
      );
    });

    const dir = sortDir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'pid':
          cmp = a.pid - b.pid;
          break;
        case 'cpuPercent':
          cmp = a.cpuPercent - b.cpuPercent || a.memoryMb - b.memoryMb;
          break;
        case 'memoryMb':
          cmp = a.memoryMb - b.memoryMb || a.cpuPercent - b.cpuPercent;
          break;
        case 'threads':
          cmp = a.threads - b.threads;
          break;
        case 'priority':
          cmp = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
          break;
      }
      return cmp * dir;
    });
  }, [data, search, filter, sortKey, sortDir]);

  const groupedProcesses = useMemo<ProcessGroup[]>(() => {
    if (!groupByName) return [];
    const groups = new Map<string, ProcessGroup>();
    for (const p of filteredProcesses) {
      const key = p.name.toLowerCase();
      let g = groups.get(key);
      if (!g) {
        g = {
          name: p.name,
          items: [],
          cpuPercent: 0,
          memoryMb: 0,
          threads: 0,
          handles: 0,
          hasNotResponding: false,
          allProtected: true,
        };
        groups.set(key, g);
      }
      g.items.push(p);
      g.cpuPercent = Number((g.cpuPercent + p.cpuPercent).toFixed(1));
      g.memoryMb = Number((g.memoryMb + p.memoryMb).toFixed(1));
      g.threads += p.threads;
      g.handles += p.handles;
      if (!p.responding) g.hasNotResponding = true;
      if (!p.isProtected) g.allProtected = false;
    }

    const dir = sortDir === 'asc' ? 1 : -1;
    return Array.from(groups.values()).sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'cpuPercent':
          cmp = a.cpuPercent - b.cpuPercent || a.memoryMb - b.memoryMb;
          break;
        case 'memoryMb':
          cmp = a.memoryMb - b.memoryMb || a.cpuPercent - b.cpuPercent;
          break;
        case 'threads':
          cmp = a.threads - b.threads;
          break;
        default:
          cmp = a.memoryMb - b.memoryMb;
          break;
      }
      return cmp * dir;
    });
  }, [filteredProcesses, groupByName, sortKey, sortDir]);

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // Clipboard unavailable in insecure context
    }
  };

  const openKillModal = (proc: ProcessInfo) => {
    setKillTarget(proc);
    setKillTree(false);
  };

  const handleConfirmKill = async () => {
    if (!killTarget || killing) return;
    setKilling(true);
    setFeedback(null);
    try {
      const res = await killProcess(killTarget.pid, killTree);
      setFeedback({ type: 'ok', text: res.message });
      if (expandedPid === killTarget.pid) setExpandedPid(null);
      setKillTarget(null);
      await loadProcesses(true);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to terminate process',
      });
      setKillTarget(null);
    } finally {
      setKilling(false);
    }
  };

  const handlePriorityChange = async (pid: number, priority: ProcessPriority) => {
    setPriorityBusyPid(pid);
    setFeedback(null);
    try {
      const res = await updateProcessPriority(pid, priority);
      setFeedback({ type: 'ok', text: res.message });
      await loadProcesses(true);
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Failed to update priority',
      });
    } finally {
      setPriorityBusyPid(null);
    }
  };

  const toggleGroupExpand = (name: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const renderProcessDetails = (proc: ProcessInfo) => {
    const parent = proc.parentPid !== null ? processesByPid.get(proc.parentPid) : undefined;
    const children = childrenByPid.get(proc.pid) ?? [];

    return (
      <div className="bg-neutral-950/90 border-t border-neutral-800/80 px-4 py-4 space-y-4 text-xs">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-lg p-2.5">
            <div className="text-neutral-500 mb-0.5">Private RAM</div>
            <div className="text-neutral-200 font-semibold">{formatMemory(proc.privateMemoryMb)}</div>
          </div>
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-lg p-2.5">
            <div className="text-neutral-500 mb-0.5">Total CPU Time</div>
            <div className="text-neutral-200 font-semibold">{formatCpuTime(proc.cpuTimeSeconds)}</div>
          </div>
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-lg p-2.5">
            <div className="text-neutral-500 mb-0.5">Handles / Threads</div>
            <div className="text-neutral-200 font-semibold">
              {proc.handles.toLocaleString()} / {proc.threads}
            </div>
          </div>
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-lg p-2.5">
            <div className="text-neutral-500 mb-0.5">Uptime</div>
            <div className="text-neutral-200 font-semibold">{formatDuration(proc.uptimeSeconds)}</div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {/* Executable Path */}
          <div className="bg-neutral-900/60 border border-neutral-800 rounded-lg p-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-neutral-400 font-semibold uppercase tracking-wide text-[10px]">
                Executable Path
              </span>
              {proc.executablePath && (
                <button
                  type="button"
                  onClick={() => handleCopy(`path-${proc.pid}`, proc.executablePath!)}
                  className="inline-flex items-center gap-1 text-neutral-400 hover:text-white transition-colors"
                >
                  {copiedKey === `path-${proc.pid}` ? (
                    <>
                      <Check className="w-3 h-3 text-green-400" />
                      <span className="text-green-400">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              )}
            </div>
            <p className="font-mono text-neutral-300 break-all">
              {proc.executablePath || 'Unavailable (system or elevated process)'}
            </p>
          </div>

          {/* Command Line */}
          <div className="bg-neutral-900/60 border border-neutral-800 rounded-lg p-3">
            <div className="flex items-center justify-between mb-1">
              <span className="text-neutral-400 font-semibold uppercase tracking-wide text-[10px] flex items-center gap-1">
                <Terminal className="w-3 h-3" />
                Command Line
              </span>
              {proc.commandLine && (
                <button
                  type="button"
                  onClick={() => handleCopy(`cmd-${proc.pid}`, proc.commandLine!)}
                  className="inline-flex items-center gap-1 text-neutral-400 hover:text-white transition-colors"
                >
                  {copiedKey === `cmd-${proc.pid}` ? (
                    <>
                      <Check className="w-3 h-3 text-green-400" />
                      <span className="text-green-400">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              )}
            </div>
            <p className="font-mono text-neutral-300 break-all max-h-20 overflow-y-auto">
              {proc.commandLine || 'Unavailable'}
            </p>
          </div>
        </div>

        {/* Parent, Children & Priority Control */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 border-t border-neutral-800/70">
          <div className="flex flex-wrap items-center gap-3 text-neutral-400 font-mono">
            <span className="inline-flex items-center gap-1.5">
              <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
              Parent:{' '}
              <span className="text-neutral-200">
                {parent ? `${parent.name} (${parent.pid})` : proc.parentPid ?? 'None'}
              </span>
            </span>
            <span>
              Children: <span className="text-neutral-200">{children.length}</span>
            </span>
            {proc.windowTitle && (
              <span className="truncate max-w-xs" title={proc.windowTitle}>
                Window: <span className="text-neutral-200">{proc.windowTitle}</span>
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-neutral-400 font-medium">Priority:</span>
            <select
              value={PRIORITY_OPTIONS.includes(proc.priority) ? proc.priority : 'Normal'}
              disabled={proc.isProtected || priorityBusyPid === proc.pid}
              onChange={(e) => handlePriorityChange(proc.pid, e.target.value as ProcessPriority)}
              className="bg-neutral-900 border border-neutral-700 rounded-md px-2 py-1 text-xs text-neutral-200 focus:outline-none focus:border-green-500 disabled:opacity-50"
            >
              {PRIORITY_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
            {priorityBusyPid === proc.pid && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-green-400" />
            )}

            {!proc.isProtected && (
              <button
                type="button"
                onClick={() => openKillModal(proc)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-red-950/60 hover:bg-red-900/80 border border-red-700/70 text-red-200 font-semibold transition-colors"
              >
                <Skull className="w-3.5 h-3.5" />
                End Process
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderProcessRow = (proc: ProcessInfo, indented = false) => {
    const isExpanded = expandedPid === proc.pid;
    const cpuColor =
      proc.cpuPercent >= 25
        ? 'text-red-400'
        : proc.cpuPercent >= 5
          ? 'text-amber-400'
          : proc.cpuPercent > 0
            ? 'text-green-400'
            : 'text-neutral-500';
    const memColor =
      proc.memoryMb >= 1024
        ? 'text-amber-400'
        : proc.memoryMb >= 300
          ? 'text-cyan-400'
          : 'text-neutral-300';

    return (
      <React.Fragment key={proc.pid}>
        <div
          onClick={() => setExpandedPid(isExpanded ? null : proc.pid)}
          className={`grid grid-cols-12 items-center gap-2 px-4 py-2.5 text-sm cursor-pointer transition-colors border-t border-neutral-800/70 ${
            isExpanded ? 'bg-neutral-800/60' : 'hover:bg-neutral-800/40'
          } ${indented ? 'pl-8 bg-neutral-950/40' : ''}`}
        >
          {/* Name & Window Title */}
          <div className="col-span-5 sm:col-span-4 flex items-center gap-2 min-w-0">
            {isExpanded ? (
              <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-neutral-500 shrink-0" />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-medium text-neutral-100 truncate">{proc.name}</span>
                {proc.isProtected && (
                  <span
                    title={proc.protectedReason ?? 'Protected process'}
                    className="inline-flex items-center text-sky-400 shrink-0"
                  >
                    <Shield className="w-3.5 h-3.5" />
                  </span>
                )}
                {!proc.responding && (
                  <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-red-500/20 text-red-300 border border-red-500/30 shrink-0">
                    Not Responding
                  </span>
                )}
              </div>
              {proc.windowTitle && (
                <div className="text-[11px] text-neutral-500 truncate">{proc.windowTitle}</div>
              )}
            </div>
          </div>

          {/* PID */}
          <div className="col-span-2 sm:col-span-1 font-mono text-xs text-neutral-400 text-right">
            {proc.pid}
          </div>

          {/* CPU % */}
          <div className={`col-span-2 sm:col-span-2 font-mono text-xs font-semibold text-right ${cpuColor}`}>
            {proc.cpuPercent.toFixed(1)}%
          </div>

          {/* Memory */}
          <div className={`col-span-2 sm:col-span-2 font-mono text-xs font-semibold text-right ${memColor}`}>
            {formatMemory(proc.memoryMb)}
          </div>

          {/* Threads (desktop) */}
          <div className="hidden sm:block sm:col-span-1 font-mono text-xs text-neutral-400 text-right">
            {proc.threads}
          </div>

          {/* Priority (desktop) */}
          <div className="hidden sm:block sm:col-span-1 font-mono text-[11px] text-neutral-400 text-right">
            {proc.priority === 'Unknown' ? '--' : proc.priority}
          </div>

          {/* Action */}
          <div className="col-span-1 flex justify-end" onClick={(e) => e.stopPropagation()}>
            {proc.isProtected ? (
              <span
                title={proc.protectedReason ?? 'Protected'}
                className="p-1.5 text-neutral-600 cursor-not-allowed"
              >
                <Shield className="w-4 h-4" />
              </span>
            ) : (
              <button
                type="button"
                title={`End ${proc.name} (PID ${proc.pid})`}
                onClick={() => openKillModal(proc)}
                className="p-1.5 rounded-lg text-neutral-400 hover:text-red-400 hover:bg-red-500/15 transition-colors"
              >
                <Skull className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
        {isExpanded && renderProcessDetails(proc)}
      </React.Fragment>
    );
  };

  const summary = data?.summary;

  return (
    <div className="space-y-5">
      {/* Header & Summary Bar */}
      <div className="bg-neutral-900/60 border border-neutral-800 rounded-xl p-4 sm:p-5 backdrop-blur flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-green-500/15 border border-green-500/30 flex items-center justify-center text-green-400 shrink-0">
            <ListTree className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-white tracking-wide">
              Process Explorer
            </h2>
            <p className="text-xs text-neutral-400">
              Inspect running Windows processes, adjust priority, or terminate tasks and process trees
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setGroupByName((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              groupByName
                ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40'
                : 'bg-neutral-900 text-neutral-300 border-neutral-700 hover:text-white'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            Group
          </button>

          <button
            type="button"
            onClick={() => setPaused((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${
              paused
                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                : 'bg-neutral-900 text-neutral-300 border-neutral-700 hover:text-white'
            }`}
          >
            {paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
            {paused ? 'Paused' : 'Live'}
          </button>

          <select
            value={pollIntervalMs}
            onChange={(e) => setPollIntervalMs(Number(e.target.value))}
            disabled={paused}
            aria-label="Refresh interval"
            className="bg-neutral-900 border border-neutral-700 rounded-lg px-2.5 py-1.5 text-xs font-mono text-neutral-300 focus:outline-none focus:border-green-500 disabled:opacity-50"
          >
            <option value={3000}>3s</option>
            <option value={5000}>5s</option>
            <option value={10000}>10s</option>
          </select>

          <button
            type="button"
            onClick={() => loadProcesses(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-neutral-900 hover:bg-neutral-800 text-neutral-200 border border-neutral-700 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Summary Metric Strip */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="bg-neutral-900/70 border border-neutral-800 rounded-xl p-3.5">
            <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
              <Activity className="w-3.5 h-3.5 text-green-400" />
              Processes
            </div>
            <div className="text-xl font-bold font-mono text-white">
              {summary.totalProcesses}
              <span className="text-xs font-normal text-neutral-500 ml-1.5">
                ({filteredProcesses.length} shown)
              </span>
            </div>
          </div>

          <div className="bg-neutral-900/70 border border-neutral-800 rounded-xl p-3.5">
            <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
              <Cpu className="w-3.5 h-3.5 text-cyan-400" />
              Process CPU ({summary.logicalCpus} threads)
            </div>
            <div className="text-xl font-bold font-mono text-cyan-400">
              {summary.totalCpuPercent.toFixed(1)}%
            </div>
          </div>

          <div className="bg-neutral-900/70 border border-neutral-800 rounded-xl p-3.5">
            <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
              <MemoryStick className="w-3.5 h-3.5 text-purple-400" />
              Working Set Total
            </div>
            <div className="text-xl font-bold font-mono text-purple-400">
              {formatMemory(summary.totalMemoryMb)}
            </div>
          </div>

          <div className="bg-neutral-900/70 border border-neutral-800 rounded-xl p-3.5">
            <div className="flex items-center gap-2 text-xs text-neutral-400 mb-1">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
              Threads / Handles
            </div>
            <div className="text-base sm:text-lg font-bold font-mono text-neutral-200">
              {summary.totalThreads.toLocaleString()}
              <span className="text-neutral-500 font-normal"> / </span>
              {summary.totalHandles.toLocaleString()}
            </div>
          </div>
        </div>
      )}

      {/* Feedback / Error banners */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border flex items-center justify-between gap-3 text-sm ${
            feedback.type === 'ok'
              ? 'bg-green-950/40 border-green-800/70 text-green-200'
              : 'bg-red-950/40 border-red-800/70 text-red-200'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 text-green-400 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-neutral-400 hover:text-white"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {error && (
        <div className="bg-red-950/40 border border-red-800/70 text-red-200 p-4 rounded-xl flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold mb-0.5">Unable to load process list</p>
            <p className="text-red-300/80 font-mono text-xs">{error}</p>
          </div>
        </div>
      )}

      {/* Search & Quick Filters */}
      <div className="flex flex-col md:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-neutral-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by name, PID, window title, path, or command line..."
            className="w-full pl-10 pr-9 py-2.5 bg-neutral-900/90 border border-neutral-800 rounded-xl text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-green-500/60"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 bg-neutral-900/90 border border-neutral-800 rounded-xl p-1">
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'apps', label: 'Apps' },
              { id: 'high-cpu', label: 'High CPU' },
              { id: 'high-mem', label: 'High RAM' },
              {
                id: 'not-responding',
                label: `Unresponsive${summary?.notRespondingCount ? ` (${summary.notRespondingCount})` : ''}`,
              },
            ] as { id: FilterMode; label: string }[]
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                filter === f.id
                  ? 'bg-green-500/20 text-green-400 border border-green-500/30'
                  : 'text-neutral-400 hover:text-white hover:bg-neutral-800'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Process Table */}
      <div className="bg-neutral-900/80 border border-neutral-800 rounded-xl overflow-hidden shadow-lg">
        {/* Table Header */}
        <div className="grid grid-cols-12 items-center gap-2 px-4 py-3 bg-neutral-950/80 text-xs font-semibold uppercase tracking-wider text-neutral-400 select-none">
          <button
            type="button"
            onClick={() => toggleSort('name')}
            className="col-span-5 sm:col-span-4 flex items-center gap-1.5 hover:text-white text-left"
          >
            Process {renderSortIcon('name')}
          </button>
          <button
            type="button"
            onClick={() => toggleSort('pid')}
            className="col-span-2 sm:col-span-1 flex items-center justify-end gap-1 hover:text-white"
          >
            PID {renderSortIcon('pid')}
          </button>
          <button
            type="button"
            onClick={() => toggleSort('cpuPercent')}
            className="col-span-2 sm:col-span-2 flex items-center justify-end gap-1 hover:text-white"
          >
            CPU {renderSortIcon('cpuPercent')}
          </button>
          <button
            type="button"
            onClick={() => toggleSort('memoryMb')}
            className="col-span-2 sm:col-span-2 flex items-center justify-end gap-1 hover:text-white"
          >
            RAM {renderSortIcon('memoryMb')}
          </button>
          <button
            type="button"
            onClick={() => toggleSort('threads')}
            className="hidden sm:flex sm:col-span-1 items-center justify-end gap-1 hover:text-white"
          >
            Thr {renderSortIcon('threads')}
          </button>
          <button
            type="button"
            onClick={() => toggleSort('priority')}
            className="hidden sm:flex sm:col-span-1 items-center justify-end gap-1 hover:text-white"
          >
            Prio {renderSortIcon('priority')}
          </button>
          <div className="col-span-1 text-right">Kill</div>
        </div>

        {/* Rows */}
        <div className="max-h-[620px] overflow-y-auto">
          {loading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-neutral-400">
              <Loader2 className="w-6 h-6 animate-spin text-green-400" />
              <span className="text-sm font-mono">Scanning running processes...</span>
            </div>
          ) : filteredProcesses.length === 0 ? (
            <div className="py-16 text-center text-neutral-500 text-sm">
              No processes match the current filter.
            </div>
          ) : groupByName ? (
            groupedProcesses.map((group) => {
              const isOpen = expandedGroups.has(group.name);
              return (
                <React.Fragment key={group.name}>
                  <div
                    onClick={() => toggleGroupExpand(group.name)}
                    className="grid grid-cols-12 items-center gap-2 px-4 py-2.5 text-sm cursor-pointer hover:bg-neutral-800/40 border-t border-neutral-800/70"
                  >
                    <div className="col-span-5 sm:col-span-4 flex items-center gap-2 min-w-0">
                      {isOpen ? (
                        <ChevronDown className="w-4 h-4 text-neutral-400 shrink-0" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-neutral-500 shrink-0" />
                      )}
                      <span className="font-semibold text-white truncate">{group.name}</span>
                      <span className="px-1.5 py-0.5 text-[11px] font-mono rounded bg-neutral-800 text-neutral-300 shrink-0">
                        {group.items.length}
                      </span>
                      {group.hasNotResponding && (
                        <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-red-500/20 text-red-300 border border-red-500/30 shrink-0">
                          Hang
                        </span>
                      )}
                    </div>
                    <div className="col-span-2 sm:col-span-1 font-mono text-xs text-neutral-500 text-right">
                      —
                    </div>
                    <div className="col-span-2 sm:col-span-2 font-mono text-xs font-semibold text-right text-cyan-400">
                      {group.cpuPercent.toFixed(1)}%
                    </div>
                    <div className="col-span-2 sm:col-span-2 font-mono text-xs font-semibold text-right text-neutral-200">
                      {formatMemory(group.memoryMb)}
                    </div>
                    <div className="hidden sm:block sm:col-span-1 font-mono text-xs text-neutral-400 text-right">
                      {group.threads}
                    </div>
                    <div className="hidden sm:block sm:col-span-1 font-mono text-xs text-neutral-500 text-right">
                      —
                    </div>
                    <div className="col-span-1 flex justify-end">
                      {group.allProtected && <Shield className="w-4 h-4 text-sky-500/70" />}
                    </div>
                  </div>
                  {isOpen && group.items.map((proc) => renderProcessRow(proc, true))}
                </React.Fragment>
              );
            })
          ) : (
            filteredProcesses.map((proc) => renderProcessRow(proc))
          )}
        </div>

        {/* Footer */}
        {data && (
          <div className="px-4 py-2.5 bg-neutral-950/70 border-t border-neutral-800 flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500 font-mono">
            <span>Click any row to inspect path, command line, children &amp; priority</span>
            <span>Updated {new Date(data.timestamp).toLocaleTimeString()}</span>
          </div>
        )}
      </div>

      {/* Kill Confirmation Modal */}
      {killTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
          onClick={() => !killing && setKillTarget(null)}
        >
          <div
            className="w-full max-w-md bg-[#18181b] border border-red-800/70 rounded-2xl p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-xl bg-red-500/15 border border-red-500/40 text-red-400 flex items-center justify-center shrink-0">
                <Skull className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <h3 className="text-lg font-bold text-white">End Process?</h3>
                <p className="text-sm text-neutral-300 mt-0.5 break-all">
                  <span className="font-semibold text-white">{killTarget.name}</span>{' '}
                  <span className="font-mono text-neutral-400">(PID {killTarget.pid})</span>
                </p>
              </div>
            </div>

            <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-3 text-xs font-mono space-y-1 text-neutral-300">
              <div>
                <span className="text-neutral-500">Memory:</span> {formatMemory(killTarget.memoryMb)} •{' '}
                <span className="text-neutral-500">CPU:</span> {killTarget.cpuPercent.toFixed(1)}%
              </div>
              {killTarget.executablePath && (
                <div className="truncate text-neutral-400" title={killTarget.executablePath}>
                  {killTarget.executablePath}
                </div>
              )}
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-xl bg-neutral-900/70 border border-neutral-800 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={killTree}
                onChange={(e) => setKillTree(e.target.checked)}
                className="mt-0.5 accent-red-500"
              />
              <div className="text-xs">
                <div className="font-semibold text-neutral-200">End entire process tree</div>
                <div className="text-neutral-400">
                  Also terminates all child processes spawned by PID {killTarget.pid}
                  {(childrenByPid.get(killTarget.pid)?.length ?? 0) > 0
                    ? ` (${childrenByPid.get(killTarget.pid)!.length} direct child${
                        childrenByPid.get(killTarget.pid)!.length === 1 ? '' : 'ren'
                      })`
                    : ''}
                  .
                </div>
              </div>
            </label>

            <p className="text-xs text-neutral-400">
              Force-terminating a process closes it immediately; any unsaved work in that program will be lost.
            </p>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={killing}
                onClick={() => setKillTarget(null)}
                className="px-4 py-2 rounded-xl text-sm font-semibold bg-neutral-800 hover:bg-neutral-700 text-neutral-200 border border-neutral-700 transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={killing}
                onClick={handleConfirmKill}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold bg-red-600 hover:bg-red-500 text-white border border-red-500 transition-colors disabled:opacity-50"
              >
                {killing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Terminating...
                  </>
                ) : (
                  <>
                    <Skull className="w-4 h-4" />
                    {killTree ? 'End Process Tree' : 'End Process'}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProcessExplorer;
