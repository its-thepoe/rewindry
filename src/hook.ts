// The `rewindry hook <provider> <HookName>` command. Agents run this after every
// turn, so it must stay small: only the payload adapter and the daemon client.
// tests/hook-entry.test.ts bounds this import graph.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { normalizeHook, type Provider } from './adapters.ts';
import { daemonSocketPath, sendHookEvent, userDataDir } from './daemon-client.ts';

type HookIo = { out: (line: string) => void };

function option(args: string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}`);
  return value;
}

export async function runHook(rest: string[], io: HookIo): Promise<number> {
  try {
    const root = option(rest, '--root', process.cwd());
    const dataDir = option(rest, '--data-dir', userDataDir());
    const provider = rest[0] as Provider;
    const hookName = rest[1];
    const explicitJson = rest.find((arg) => arg.startsWith('{'));
    let raw = explicitJson ?? '';
    if (!raw) {
      for await (const chunk of process.stdin) {
        raw += String(chunk);
        if (Buffer.byteLength(raw) > 64 * 1024) throw new Error('Hook payload is too large');
      }
    }
    const workspaceId = createHash('sha256').update(realpathSync(root)).digest('hex');
    const normalized = normalizeHook(provider, hookName ?? '', JSON.parse(raw), workspaceId);
    if (normalized) await sendHookEvent(daemonSocketPath(dataDir), normalized);
  } catch { /* Hooks must never interrupt the host agent. */ }
  if (rest[0] === 'codex-cli' && rest[1] === 'Stop') io.out('{}');
  return 0;
}
