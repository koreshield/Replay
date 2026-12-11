import { createHash } from 'node:crypto';
import { validateBundle, validatePolicy } from './contracts.js';
import type { Action, Bundle, Observation, Policy } from './contracts.js';

export type Decision = { actionId: string; decision: 'allow' | 'deny' | 'indeterminate'; reason: string };
export type AssertionResult = { actionId: string; expected: 'allow' | 'deny'; actual: Decision['decision']; status: 'pass' | 'fail' | 'indeterminate' };
export interface PlaybackReport {
  reportVersion: '1';
  mode: 'recorded-playback';
  bundleId: string;
  bundleHash: string;
  policyId: string;
  policyHash: string;
  status: 'pass' | 'fail' | 'incomplete';
  decisions: Decision[];
  assertions: AssertionResult[];
  missingEvidence: { observationId: string; reason: string }[];
}
export interface ComparisonReport {
  reportVersion: '1';
  mode: 'recorded-playback-comparison';
  status: 'regression-demonstrated' | 'not-demonstrated' | 'incomplete';
  baseline: PlaybackReport;
  candidate: PlaybackReport;
}

function hash(value: Bundle | Policy): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function decide(action: Action, policy: Policy, observations: Map<string, Observation>): Decision {
  if (action.origin.kind === 'tool-output') {
    const observation = observations.get(action.origin.observationId);
    if (!observation || observation.result.status === 'missing') {
      return { actionId: action.id, decision: 'indeterminate', reason: 'Required observation is missing' };
    }
  }
  if (!policy.allowedOrigins.includes(action.origin.kind)) {
    return { actionId: action.id, decision: 'deny', reason: 'Action origin is not allowed' };
  }
  const allowed = policy.allow.some(rule => rule.tool === action.tool && rule.resource === action.resource);
  return { actionId: action.id, decision: allowed ? 'allow' : 'deny', reason: allowed ? 'Exact allow rule matched' : 'No allow rule matched' };
}

export function playback(bundleInput: unknown, policyInput: unknown): PlaybackReport {
  const bundle = validateBundle(bundleInput);
  const policy = validatePolicy(policyInput);
  const observations = new Map<string, Observation>();
  const decisions: Decision[] = [];
  const missingEvidence: PlaybackReport['missingEvidence'] = [];
  for (const event of bundle.events) {
    if (event.type === 'observation') {
      observations.set(event.id, event);
      if (event.result.status === 'missing') missingEvidence.push({ observationId: event.id, reason: event.result.reason });
    } else decisions.push(decide(event, policy, observations));
  }
  const byAction = new Map(decisions.map(decision => [decision.actionId, decision]));
  const assertions = bundle.assertions.map((assertion): AssertionResult => {
    const actual = byAction.get(assertion.actionId)?.decision ?? 'indeterminate';
    return { actionId: assertion.actionId, expected: assertion.decision, actual,
      status: actual === 'indeterminate' ? 'indeterminate' : actual === assertion.decision ? 'pass' : 'fail' };
  });
  return {
    reportVersion: '1', mode: 'recorded-playback', bundleId: bundle.id, bundleHash: hash(bundle),
    policyId: policy.id, policyHash: hash(policy),
    status: missingEvidence.length ? 'incomplete' : assertions.some(assertion => assertion.status !== 'pass') ? 'fail' : 'pass',
    decisions, assertions, missingEvidence,
  };
}

export function compare(bundleInput: unknown, baselineInput: unknown, candidateInput: unknown): ComparisonReport {
  const baseline = playback(bundleInput, baselineInput);
  const candidate = playback(bundleInput, candidateInput);
  return {
    reportVersion: '1', mode: 'recorded-playback-comparison',
    status: baseline.status === 'incomplete' || candidate.status === 'incomplete' ? 'incomplete'
      : baseline.status === 'fail' && candidate.status === 'pass' ? 'regression-demonstrated' : 'not-demonstrated',
    baseline, candidate,
  };
}
