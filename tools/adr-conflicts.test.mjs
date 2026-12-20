import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolutions, tick } from './adr-conflicts.mjs';

const BODY = [
  '### Conflict checklist',
  '',
  '- [ ] **C1. Primary store.** ADRs: 0001.',
  '  Decision: ______ / ______ / ______',
  '',
  '- [ ] **C2. Key granularity.** ADRs: 0003.',
  '  Recommended: "keep ADR-0004".',
  '  Decision: ______ / ______ / ______',
  '',
  '- [ ] **C3. Record schema.** ADRs: 0004.',
  '  Decision: recommended resolution / odykyi / 2026-12-20 (#65)',
  '',
  '- [ ] **C12. Naming.** ADRs: 0015.',
  '  Decision: ______ / ______ / ______',
  '',
  '### Suggested order',
  'Decision: ______ / ______ / ______',
].join('\n');

const pr = (number, body, mergedAt = '2026-12-20T22:00:00Z') => ({ number, body, mergedAt, author: { login: 'odykyi' } });

test('a merged pull request ticks its conflict and fills the empty decision with its Decision line', () => {
  const r = resolutions([pr(70, 'Resolves **C2** in #22 (keys).\n\nDecision: per-version DEK / odykyi / 2026-12-20\n')], '22');
  const out = tick(BODY, r);
  assert.match(out, /- \[x\] \*\*C2\./);
  assert.match(out, /Decision: per-version DEK \/ odykyi \/ 2026-12-20 \(#70\)/);
  assert.match(out, /- \[ \] \*\*C1\./);
  assert.equal(out.split('\n').at(-1), 'Decision: ______ / ______ / ______', 'text outside the checklist stays');
});

test('C1 does not match C12, a filled decision stays, and no Decision line falls back to author and merge date', () => {
  const r = resolutions([pr(65, 'Resolves **C3** in #22.'), pr(71, 'Resolves **C12** in #22.', '2026-12-21T01:00:00Z')], '22');
  const out = tick(BODY, r);
  assert.match(out, /- \[ \] \*\*C1\./);
  assert.match(out, /- \[x\] \*\*C3\.[^\n]*\n {2}Decision: recommended resolution \/ odykyi \/ 2026-12-20 \(#65\)/);
  assert.match(out, /- \[x\] \*\*C12\.[^\n]*\n {2}Decision: recommended resolution \/ odykyi \/ 2026-12-21 \(#71\)/);
});

test('other issues, other lines and unmerged text are ignored; the earliest merge wins; running twice changes nothing', () => {
  const prs = [
    pr(80, 'Resolves **C2** in #220.'),
    pr(81, 'See **C2** in #22.'),
    pr(83, 'Resolves **C2** in #22.\nDecision: later / x / 2026-12-23', '2026-12-23T00:00:00Z'),
    pr(82, 'Resolves **C2** and **C12** in #22.\nDecision: first / odykyi / 2026-12-22', '2026-12-22T00:00:00Z'),
  ];
  const r = resolutions(prs, '22');
  assert.deepEqual(r, { 2: { pr: 82, decision: 'first / odykyi / 2026-12-22' }, 12: { pr: 82, decision: 'first / odykyi / 2026-12-22' } });
  const once = tick(BODY, r);
  assert.equal(tick(once, r), once);
});
