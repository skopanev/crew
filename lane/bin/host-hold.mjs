#!/usr/bin/env node
// Trusted workflow hooks read the stop decision. This never grants a Task.
import path from 'node:path';
import {workflowDecision} from '../../lane-launcher/pressure-invocation.mjs';
import {policy} from '../../lane-launcher/host-pressure.mjs';

let result = 'HOLD';
try {
  const root = path.dirname(path.dirname(process.env.MEDULLA_RUN_DIR));
  policy(root);
  result = workflowDecision(root, process.env);
} catch {}
console.log(result);
