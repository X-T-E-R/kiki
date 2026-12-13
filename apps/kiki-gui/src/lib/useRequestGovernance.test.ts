import { expect, it } from 'vitest';
import { sessionGovernanceQueue } from './useRequestGovernance';

it('uses the longest session wait for main but never borrows a sibling or owner wait for a branch', () => {
  const row = { sessionId: 's', modelId: 'm', providerId: 'p', purpose: 'chat', blockingRules: ['limit'] };
  const waiting = [
    { ...row, attemptId: '1', waitedMs: 900 },
    { ...row, attemptId: '2', waitedMs: 800, agentId: 'sibling' },
    { ...row, attemptId: '3', waitedMs: 1200, agentId: 'branch', sessionId: 'other' },
    { ...row, attemptId: '4', waitedMs: 300, agentId: 'branch' },
    { ...row, attemptId: '5', waitedMs: 100, agentId: 'branch' },
  ];
  expect(sessionGovernanceQueue(waiting, 's', 'main')?.waitedMs).toBe(900);
  expect(sessionGovernanceQueue(waiting, 's', 'branch')?.waitedMs).toBe(300);
  expect(sessionGovernanceQueue(waiting, 's', 'absent')).toBeUndefined();
});
