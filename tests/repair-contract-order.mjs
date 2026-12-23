// Offline tests for canonical key ordering in repairContract without changing contractDigest.
import assert from 'node:assert/strict';
import {contractDigest} from '../lane-launcher/joppa-common.mjs';
import {repairContract} from '../lane-launcher/repair-delivery.mjs';

const policy = {attemptField: 'repair_attempt', redData: {hold: 'LANDER_RED'}};

const sortedNode = {
  address: 'task:example1',
  kind: 'task',
  current_revision: 5,
  document: {
    parent: 'ac:example1',
    links: [{kind: 'implements', target: 'test:example1'}],
    data: {
      body: 'Implement example contract.',
      delivery: {branch: 'ticket-1', head: 'a'.repeat(40), state: 'repair', target: 'main'},
      hold: 'LANDER_RED',
      implements: ['test:example1'],
      priority: 'p1',
      repair_attempt: {count: 1},
      repository: 'sample',
      tester: {
        attempt: 1,
        key: 'b'.repeat(64),
        lease: {expires_at: '2026-01-01T00:00:00Z', machine: 'box', route: 'local'},
        reason: 'GATE_FAIL',
        result_sha256: 'c'.repeat(64),
        state: 'failed',
      },
      title: 'Example task',
    },
  },
};

const reorderedNode = {
  ...sortedNode,
  document: {
    ...sortedNode.document,
    data: {
      title: 'Example task',
      tester: {
        reason: 'GATE_FAIL',
        state: 'failed',
        result_sha256: 'c'.repeat(64),
        lease: {route: 'local', machine: 'box', expires_at: '2026-01-01T00:00:00Z'},
        key: 'b'.repeat(64),
        attempt: 1,
      },
      repository: 'sample',
      repair_attempt: {count: 2},
      priority: 'p0',
      implements: ['test:example1'],
      hold: 'LANDER_RED',
      delivery: {branch: 'ticket-1', head: 'a'.repeat(40), state: 'pending', target: 'main'},
      body: 'Implement example contract.',
    },
  },
};

// 1. Alphabetical Joppa-shaped data keeps the exact same digest as contractDigest (rebuild-archive compatibility).
const stripped = {...sortedNode.document.data};
delete stripped.delivery;
delete stripped.priority;
delete stripped.repair_attempt;
delete stripped.hold;
const legacySorted = contractDigest({...sortedNode, document: {...sortedNode.document, data: stripped}});
assert.equal(repairContract(sortedNode, policy), legacySorted);

// 2. Identical data with different top-level and nested object key order produces the same repairContract digest.
assert.equal(repairContract(reorderedNode, policy), repairContract(sortedNode, policy));
assert.equal(repairContract(reorderedNode, policy, true), repairContract(sortedNode, policy, true));

// 3. Reordered objects inside arrays also match, while array order changes still differ.
const nestedA = {
  ...sortedNode,
  document: {...sortedNode.document, data: {...sortedNode.document.data, meta: [{a: 1, b: 2}, {c: 3, d: 4}]}},
};
const nestedB = {
  ...sortedNode,
  document: {...sortedNode.document, data: {...sortedNode.document.data, meta: [{b: 2, a: 1}, {d: 4, c: 3}]}},
};
const nestedReorderedArray = {
  ...sortedNode,
  document: {...sortedNode.document, data: {...sortedNode.document.data, meta: [{c: 3, d: 4}, {a: 1, b: 2}]}},
};
assert.equal(repairContract(nestedA, policy), repairContract(nestedB, policy));
assert.notEqual(repairContract(nestedA, policy), repairContract(nestedReorderedArray, policy));

// 4. Changed value (nested or top-level) still produces a different digest and is refused.
const changedNested = {
  ...reorderedNode,
  document: {
    ...reorderedNode.document,
    data: {...reorderedNode.document.data, tester: {...reorderedNode.document.data.tester, state: 'passed'}},
  },
};
const changedBody = {
  ...reorderedNode,
  document: {...reorderedNode.document, data: {...reorderedNode.document.data, body: 'Changed contract.'}},
};
assert.notEqual(repairContract(changedNested, policy), repairContract(sortedNode, policy));
assert.notEqual(repairContract(changedBody, policy), repairContract(sortedNode, policy));

console.log('PASS repair-contract-order (Joppa-sorted digest preserved, reordered nested keys match, changed values rejected)');
