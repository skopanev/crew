#!/usr/bin/env node
// Trusted workflow hooks read the stop decision. This never grants a Task.
import path from 'node:path';
import {workflowDecision} from '../../lane-launcher/pressure-invocation.mjs';
import {transferManual} from '../../lane-launcher/manual-continuation.mjs';
import {policy, stop} from '../../lane-launcher/host-pressure.mjs';

let result = 'HOLD';
try {
  const root = path.dirname(path.dirname(process.env.MEDULLA_RUN_DIR));
  policy(root);
  if (workflowDecision(root, process.env) === 'CONTINUE') {
    try {
      transferManual(root, process.env);
      result = 'CONTINUE';
    } catch { result = stop(root); }
  }
} catch {}
console.log(result);
