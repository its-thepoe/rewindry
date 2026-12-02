import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { identity, localPreview } from './capture.ts';

// Several Vite (or other) previews can be up for one project. Each process registers itself; capture probes
// until it finds one that answers with the expected app id, instead of trusting a single stale port.

export const PREVIEW_SERVERS_FILE = 'preview-servers.json';
const MAX_SERVERS = 8;

export type RegisteredPreview = {
  url: string;
  appId: string;
  serverId?: string;
  lastSeenAt: string;
};

type Registry = { schemaVersion: 1; servers: RegisteredPreview[] };

function registryPath(root: string): string {
  return join(root, '.rewindry', PREVIEW_SERVERS_FILE);
}

function isLocalHttp(url: string): boolean {
  try {
    localPreview(url);
    return true;
  } catch {
    return false;
  }
}

function readRegistry(root: string): Registry {
  const path = registryPath(root);
  if (!existsSync(path)) return { schemaVersion: 1, servers: [] };
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Registry>;
    if (value.schemaVersion !== 1 || !Array.isArray(value.servers)) return { schemaVersion: 1, servers: [] };
    const servers = value.servers.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const url = typeof entry.url === 'string' ? entry.url : '';
      const appId = typeof entry.appId === 'string' ? entry.appId : '';
      const lastSeenAt = typeof entry.lastSeenAt === 'string' ? entry.lastSeenAt : '';
      if (!url || !appId || !lastSeenAt || !isLocalHttp(url)) return [];
      return [{
        url,
        appId,
        lastSeenAt,
        ...(typeof entry.serverId === 'string' ? { serverId: entry.serverId } : {}),
      }];
    });
    return { schemaVersion: 1, servers };
  } catch {
    return { schemaVersion: 1, servers: [] };
  }
}

function writeRegistry(root: string, registry: Registry): void {
  const path = registryPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${PREVIEW_SERVERS_FILE}.${randomUUID()}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(registry, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temporary, path);
}

// Called by a live preview process (Vite plugin or hand-rolled middleware) whenever it starts or is probed.
export function registerPreviewServer(root: string, server: { url: string; appId: string; serverId?: string }): void {
  if (!server.appId.trim() || !isLocalHttp(server.url)) return;
  const url = new URL(server.url);
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  const normalized = url.toString();
  const now = new Date().toISOString();
  const current = readRegistry(root);
  const rest = current.servers.filter((entry) => entry.url !== normalized);
  const next: RegisteredPreview = {
    url: normalized,
    appId: server.appId,
    lastSeenAt: now,
    ...(server.serverId ? { serverId: server.serverId } : {}),
  };
  writeRegistry(root, { schemaVersion: 1, servers: [next, ...rest].slice(0, MAX_SERVERS) });
}

export function listRegisteredPreviewServers(root: string): RegisteredPreview[] {
  return [...readRegistry(root).servers].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}

export function configuredPreview(root: string): { url: string; appId: string } | undefined {
  const path = join(root, '.rewindry', 'config.json');
  if (!existsSync(path)) return undefined;
  try {
    const config = JSON.parse(readFileSync(path, 'utf8')) as { preview?: { url?: unknown; appId?: unknown } };
    if (typeof config.preview?.url !== 'string' || typeof config.preview.appId !== 'string' || !config.preview.appId) {
      return undefined;
    }
    if (!isLocalHttp(config.preview.url)) return undefined;
    return { url: config.preview.url, appId: config.preview.appId };
  } catch {
    return undefined;
  }
}

// Preferred first (config), then every registered server for that app, newest activity first. Deduped by URL.
export function previewCandidates(root: string, appId?: string): { url: string; appId: string }[] {
  const seen = new Set<string>();
  const out: { url: string; appId: string }[] = [];
  const push = (url: string, id: string) => {
    if (appId && id !== appId) return;
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ url, appId: id });
  };
  const configured = configuredPreview(root);
  if (configured) push(configured.url, configured.appId);
  for (const server of listRegisteredPreviewServers(root)) push(server.url, server.appId);
  return out;
}

export async function resolveLivePreview(
  root: string,
  appId?: string,
): Promise<{ url: string; appId: string; serverId: string; generation: number } | undefined> {
  for (const candidate of previewCandidates(root, appId)) {
    try {
      const found = await identity(localPreview(candidate.url));
      if (appId && found.appId !== appId) continue;
      if (!appId && found.appId !== candidate.appId) continue;
      return { url: candidate.url, appId: found.appId, serverId: found.serverId, generation: found.generation };
    } catch {
      /* try the next registered preview */
    }
  }
  return undefined;
}

export function multiplePreviewWarning(root: string): string | undefined {
  const configured = configuredPreview(root);
  const appId = configured?.appId;
  const liveish = listRegisteredPreviewServers(root).filter((server) => !appId || server.appId === appId);
  if (liveish.length < 2) return undefined;
  const ports = liveish.map((server) => {
    try { return new URL(server.url).port || '(default)'; } catch { return server.url; }
  });
  return `Multiple previews registered for this project (${ports.join(', ')}); capture uses the first one that answers.`;
}
