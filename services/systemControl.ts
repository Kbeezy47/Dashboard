import { execFile } from 'child_process';
import { promisify } from 'util';
import { SystemPowerAction, SystemPowerResult } from '../types';

// --- System Power Control service (Windows shutdown.exe) ----------------------
//
// Executes confirmed Power Off, Restart, or Sign Out actions using Windows'
// native `shutdown.exe` with explicit argument arrays (no shell interpolation).

const execFileAsync = promisify(execFile);
const EXEC_TIMEOUT_MS = 8_000;

export class SystemControlError extends Error {
  constructor(message: string, public readonly status: number = 500) {
    super(message);
    this.name = 'SystemControlError';
  }
}

export function isSystemPowerAction(value: unknown): value is SystemPowerAction {
  return value === 'shutdown' || value === 'restart' || value === 'signout';
}

export async function executeSystemPowerAction(
  action: SystemPowerAction,
): Promise<SystemPowerResult> {
  if (process.platform !== 'win32') {
    throw new SystemControlError(
      'System power controls are only supported on Windows hosts.',
      501,
    );
  }

  const timestamp = new Date().toISOString();

  if (action === 'signout') {
    // `shutdown /l` logs off the current user immediately and does not accept
    // `/t`. Delay briefly so the HTTP response is delivered before session end.
    setTimeout(() => {
      execFile('shutdown', ['/l'], { windowsHide: true }, (err) => {
        if (err) console.error('[system-control] signout failed:', err);
      });
    }, 1_000);

    return {
      ok: true,
      action,
      message: 'Signing out of Windows in 1 second…',
      timestamp,
    };
  }

  const args =
    action === 'shutdown'
      ? ['/s', '/t', '5', '/c', 'Power off requested from Dashboard']
      : ['/r', '/t', '5', '/c', 'Restart requested from Dashboard'];

  try {
    await execFileAsync('shutdown', args, {
      windowsHide: true,
      timeout: EXEC_TIMEOUT_MS,
    });
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = `${e.stderr ?? ''} ${e.stdout ?? ''}`.trim() || e.message || 'Unknown error';
    throw new SystemControlError(`Failed to trigger ${action}: ${detail}`, 500);
  }

  return {
    ok: true,
    action,
    message:
      action === 'shutdown'
        ? 'PC power off scheduled (5s delay).'
        : 'PC restart scheduled (5s delay).',
    timestamp,
  };
}
