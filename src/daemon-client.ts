// Daemon client helpers. Kept free of runtime, store and capture imports so the
// hook command can load this file without paying for the daemon itself.
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ScreenHistoryStatus } from './coverage.ts';
import type { AgentEvent } from './turn-manager.ts';

export const MAX_MESSAGE_BYTES = 64 * 1024;

export type DaemonStatus = {
  workspaceId: string;
  root: string;
  pid: number;
  startedAt: string;
  sourceCapture: 'active' | 'degraded' | 'paused_storage_full';
  agentBoundaryCapture: 'unverified';
  visualCapture: 'configured_unverified' | 'unavailable';
  checkpointCount: number;
  sourceStorageBytes: number;
  sourceBudgetBytes: number;
  observedWrites: number;
  diagnostics: string[];
  // Present only when a preview is configured; older daemons omit it.
  screenHistory?: ScreenHistoryStatus;
  // Problems with rewindry.capture.json (invalid, or overriding local profiles), for doctor.
  captureSettingsWarnings?: string[];
};

export type Request = { action: 'status'; workspaceId?: string } | { action: 'event'; event: AgentEvent };
export type Response = { ok: true; status?: DaemonStatus; accepted?: boolean } | { ok: false; error: string };

export function userDataDir(): string {
  return join(homedir(), 'Library', 'Application Support', 'Rewindry');
}

export function daemonSocketPath(dataDir = userDataDir()): string {
  const fallback = join(dataDir, 'daemon.sock');
  const metadata = join(dataDir, 'daemon.json');
  if (!existsSync(metadata)) return fallback;
  try {
    const value = JSON.parse(readFileSync(metadata, 'utf8')) as { socketPath?: unknown };
    if (typeof value.socketPath !== 'string' || dirname(resolve(value.socketPath)) !== resolve(dataDir)) return fallback;
    return value.socketPath;
  } catch { return fallback; }
}

export function queryDaemon(socketPath: string, request: Request, timeoutMs = 500): Promise<Response> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = '';
    const timeout = setTimeout(() => socket.destroy(new Error('Daemon timed out')), timeoutMs);
    socket.once('error', reject);
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > MAX_MESSAGE_BYTES) socket.destroy(new Error('Response too large'));
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timeout);
        socket.end();
        try { resolve(JSON.parse(buffer.slice(0, newline)) as Response); }
        catch (error) { reject(error); }
      }
    });
    socket.once('close', () => {
      clearTimeout(timeout);
      reject(new Error('Daemon closed without a response'));
    });
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
  });
}

export async function sendHookEvent(socketPath: string, event: AgentEvent, timeoutMs = 150): Promise<boolean> {
  try {
    const response = await queryDaemon(socketPath, { action: 'event', event }, timeoutMs);
    return response.ok && response.accepted === true;
  } catch {
    return false;
  }
}
