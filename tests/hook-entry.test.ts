import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

// Follows static value imports and re-exports. Type-only imports and dynamic
// `await import()` calls are skipped because neither loads at startup.
function staticImportGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!file.endsWith('.ts')) continue;
    const source = readFileSync(join(srcDir, file), 'utf8');
    for (const match of source.matchAll(/^(?:import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
      if (match[1]) continue;
      const specifier = match[2]!;
      pending.push(specifier.startsWith('./') ? specifier.slice(2) : specifier);
    }
  }
  return seen;
}

const heavy = ['playwright', 'ui-capture.ts', 'api.ts', 'runtime.ts', 'store.ts', 'daemon.ts', 'install.ts',
  'vite-install.ts', 'backfill.ts', 'hooks.ts', 'chokidar', 'diff'];

for (const entry of ['hook.ts', 'cli.ts']) {
  test(`${entry} loads only the light hook path at startup`, () => {
    const graph = staticImportGraph(entry);
    assert.ok(graph.has('daemon-client.ts'));
    assert.ok(graph.has('adapters.ts'));
    for (const name of heavy) assert.equal(graph.has(name), false, `${entry} statically imports ${name}`);
    for (const name of graph) {
      assert.ok(name.endsWith('.ts') || name.startsWith('node:'), `${entry} statically imports package ${name}`);
    }
  });
}

test('the import-graph walker sees real heavy imports', () => {
  const graph = staticImportGraph('daemon.ts');
  assert.ok(graph.has('runtime.ts'));
  assert.ok(graph.has('daemon-client.ts'));
});
