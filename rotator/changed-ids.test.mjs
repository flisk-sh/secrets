import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changedIds } from './changed-ids.mjs';

const t = (id, extra = {}) => ({ id, enabled: true, repo: `flisk-sh/${id}`, ...extra });

test('a new target and a changed one are run now; an unchanged one waits for its schedule', () => {
  const before = { targets: [t('chat'), t('studio', { zones: ['flisk.si'] })] };
  const after = { targets: [t('chat'), t('studio', { zones: ['flisk.si', 'flisk.sh'] }), t('analytics')] };
  assert.deepEqual(changedIds(before, after), ['studio', 'analytics']);
});

test('github tokens, apps and probe keys count too; switched-off and removed entries do not', () => {
  const before = { githubTokens: [{ id: 'public-github-token', workers: ['a'] }], targets: [t('gone')] };
  const after = {
    githubTokens: [{ id: 'public-github-token', workers: ['a', 'b'] }],
    githubApps: [{ id: 'gel-app', copy_to: ['flisk-sh/x'] }],
    mcpProbeKeys: [{ id: 'gel-probe-keys', servers: [] }],
    targets: [t('off', { enabled: false })],
  };
  assert.deepEqual(changedIds(before, after), ['public-github-token', 'gel-app', 'gel-probe-keys']);
});

test('a first commit (no file before) runs every enabled entry', () => {
  assert.deepEqual(changedIds({}, { targets: [t('a'), t('b')] }), ['a', 'b']);
});
