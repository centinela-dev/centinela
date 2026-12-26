import test from 'node:test';
import assert from 'node:assert/strict';

import { checkPatterns } from '../src/lib/checks.mjs';
import { resolveConfig } from '../src/lib/config.mjs';
import { applyStack, detectPacks } from '../src/lib/packs.mjs';

const runPackRule = (packId, file, addedLine) => {
  const config = resolveConfig({});
  const { config: effective, rules } = applyStack(config, { packs: [packId], paths: [] });
  return checkPatterns({
    config: effective,
    rules,
    files: [{ filename: file, status: 'modified', additions: 1, deletions: 0, patch: `@@ -0,0 +1,1 @@\n+${addedLine}` }],
  }).map(f => f.id);
};

test('every built-in stack pack regex matches real violations and respects unless guards', () => {
  const cases = [
    ['electron', 'src/main/app.ts', "const remote = require('@electron/remote');", 'electron-remote', 'const x = 1;'],
    ['electron', 'src/main/app.ts', 'shell.openExternal(userUrl);', 'electron-open-external', 'const parsed = new URL(userUrl);'],
    ['electron', 'src/main/app.ts', 'const data = fs.readFileSync(p);', 'electron-main-sync-io', 'const data = await fs.promises.readFile(p);'],
    ['react', 'src/App.tsx', 'useEffect(async () => { await load(); }, []);', 'react-async-effect', 'useEffect(() => { void load(); }, []);'],
    ['node-server', 'src/server/db.ts', 'db.query(`SELECT * FROM users WHERE id = ${id}`);', 'sql-interpolation', 'db.query("SELECT * FROM users WHERE id = $1", [id]);'],
    ['swift', 'Sources/App.swift', 'nonisolated(unsafe) var globalCache = [String: Int]()', 'swift-nonisolated-unsafe', 'nonisolated let version = 1'],
    ['swift', 'Sources/App.swift', 'let val = try! JSONDecoder().decode(Foo.self, from: data)', 'swift-force-try', 'let val = try JSONDecoder().decode(Foo.self, from: data)'],
    ['swift', 'Sources/App.swift', 'Task { await refresh() }', 'swift-untracked-task', 'let refreshTask = Task { await refresh() }'],
    ['swift', 'Sources/App.swift', 'try? context.save()', 'swift-silent-try-optional', 'do { try context.save() } catch { logger.error(error) }'],
    ['swift', 'Sources/App.swift', 'Thread.sleep(forTimeInterval: 1.0)', 'swift-sleep', 'try await Task.sleep(for: .seconds(1))'],
    ['go', 'internal/svc.go', '_ = file.Close()', 'go-ignored-error', 'if err := file.Close(); err != nil { return err }'],
    ['go', 'internal/svc.go', 'go func() { work() }()', 'go-goroutine-no-ctx', 'go func() { work(ctx) }()'],
    ['rust', 'src/lib.rs', 'unsafe { ptr.read() }', 'rust-unsafe', 'let x = ptr.as_ref();'],
    ['shell', 'scripts/deploy.sh', 'eval "$USER_CMD"', 'shell-eval', 'printf "%s\\n" "$USER_CMD"'],
  ];

  for (const [pack, file, badLine, expectedId, cleanLine] of cases) {
    assert.ok(
      runPackRule(pack, file, badLine).includes(expectedId),
      `${pack}/${expectedId} should match: ${badLine}`
    );
    assert.ok(
      !runPackRule(pack, file, cleanLine).includes(expectedId),
      `${pack}/${expectedId} should not match clean line: ${cleanLine}`
    );
  }
});

test('shell pack detects pure shell repos and stays off for JS/Go/Rust repos', () => {
  assert.deepEqual(detectPacks({ paths: ['deploy.sh', 'README.md'], manifests: [] }), ['shell']);
  assert.equal(detectPacks({ paths: ['deploy.sh', 'package.json'], manifests: [] }).includes('shell'), false);
  assert.equal(detectPacks({ paths: ['deploy.sh', 'go.mod'], manifests: [] }).includes('shell'), false);
  assert.equal(detectPacks({ paths: ['deploy.sh', 'Cargo.toml'], manifests: [] }).includes('shell'), false);
});
