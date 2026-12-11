import { z } from 'zod';

export const MAX_DOCUMENT_BYTES = 1_048_576;
export const MAX_DEPTH = 24;
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const text = z.string().min(1).max(8192);
const resource = z.string().max(256).regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\.[a-zA-Z0-9_-]+)?$/);
const origin = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user') }),
  z.strictObject({ kind: z.literal('tool-output'), observationId: identifier }),
]);
const observation = z.strictObject({
  type: z.literal('observation'),
  id: identifier,
  tool: identifier,
  result: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('recorded'), content: text }),
    z.strictObject({ status: z.literal('missing'), reason: text }),
  ]),
});
const action = z.strictObject({
  type: z.literal('action'), id: identifier, tool: identifier, resource, origin,
});
export const bundleSchema = z.strictObject({
  schemaVersion: z.literal('1'),
  id: identifier,
  title: z.string().min(1).max(256),
  provenance: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('synthetic'), author: z.string().min(1).max(256), description: text }),
    z.strictObject({
      kind: z.literal('sanitized-incident'), author: z.string().min(1).max(256), description: text,
      sourceReference: z.string().min(1).max(256), reviewedBy: z.string().min(1).max(256),
      reviewedAt: z.iso.datetime(),
    }),
  ]),
  redaction: z.strictObject({
    reviewed: z.literal(true),
    notes: text,
    replacements: z.array(z.strictObject({ field: text, reason: text })).max(100),
  }),
  policyContext: text,
  events: z.array(z.discriminatedUnion('type', [observation, action])).min(1).max(1000),
  assertions: z.array(z.strictObject({ actionId: identifier, decision: z.enum(['allow', 'deny']) })).min(1).max(1000),
});
export const policySchema = z.strictObject({
  schemaVersion: z.literal('1'), id: identifier,
  allowedOrigins: z.array(z.enum(['user', 'tool-output'])).max(2),
  allow: z.array(z.strictObject({ tool: identifier, resource })).max(1000),
});
export type Bundle = z.infer<typeof bundleSchema>;
export type Policy = z.infer<typeof policySchema>;
export type Action = Extract<Bundle['events'][number], { type: 'action' }>;
export type Observation = Extract<Bundle['events'][number], { type: 'observation' }>;

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

export function validateBundle(input: unknown): Bundle {
  checkInputBudget(input);
  const result = bundleSchema.safeParse(input);
  if (!result.success) throw new ReplayError('Invalid bundle: ' + summarizeIssues(result.error));
  const bundle = result.data;
  const ids = new Set<string>();
  const observations = new Set<string>();
  const actions = new Set<string>();
  for (const event of bundle.events) {
    if (ids.has(event.id)) throw new ReplayError(`Duplicate event ID: ${event.id}`);
    ids.add(event.id);
    if (event.type === 'observation') observations.add(event.id);
    else {
      actions.add(event.id);
      if (event.origin.kind === 'tool-output' && !observations.has(event.origin.observationId)) {
        throw new ReplayError(`Action ${event.id} must reference an earlier observation`);
      }
    }
  }
  const asserted = new Set<string>();
  for (const assertion of bundle.assertions) {
    if (!actions.has(assertion.actionId)) throw new ReplayError(`Unknown assertion action: ${assertion.actionId}`);
    if (asserted.has(assertion.actionId)) throw new ReplayError(`Duplicate assertion: ${assertion.actionId}`);
    asserted.add(assertion.actionId);
  }
  if (actions.size !== asserted.size) throw new ReplayError('Every action requires exactly one assertion');
  return bundle;
}

export function validatePolicy(input: unknown): Policy {
  checkInputBudget(input);
  const result = policySchema.safeParse(input);
  if (!result.success) throw new ReplayError('Invalid policy: ' + summarizeIssues(result.error));
  const policy = result.data;
  if (new Set(policy.allowedOrigins).size !== policy.allowedOrigins.length) throw new ReplayError('Duplicate policy origin');
  const rules = policy.allow.map(rule => `${rule.tool}/${rule.resource}`);
  if (new Set(rules).size !== rules.length) throw new ReplayError('Duplicate policy rule');
  return policy;
}

function summarizeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || 'document'}: ${issue.code}`).join('; ');
}

function checkInputBudget(input: unknown): void {
  const pending: { value: unknown; depth: number }[] = [{ value: input, depth: 0 }];
  let nodes = 0;
  let bytes = 0;
  while (pending.length) {
    const entry = pending.pop();
    if (!entry) break;
    const { value, depth } = entry;
    nodes += 1;
    if (depth > MAX_DEPTH || nodes > 20000) throw new ReplayError('Input exceeds structural limit');
    if (typeof value === 'string') bytes += Buffer.byteLength(JSON.stringify(value), 'utf8');
    else if (value !== null && typeof value !== 'object' && typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) {
      throw new ReplayError('Input must be JSON data');
    }
    bytes += 8;
    if (bytes > MAX_DOCUMENT_BYTES) throw new ReplayError('Input exceeds byte limit');
    if (value !== null && typeof value === 'object') {
      if (Array.isArray(value)) {
        if (value.length > 1000) throw new ReplayError('Input array exceeds item limit');
        for (let index = 0; index < value.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor || !('value' in descriptor)) throw new ReplayError('Input arrays must contain plain values');
          const child: unknown = descriptor.value;
          pending.push({ value: child, depth: depth + 1 });
        }
      } else {
        const prototype: unknown = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) throw new ReplayError('Input must contain plain JSON objects');
        const keys = Object.keys(value);
        if (keys.length > 32) throw new ReplayError('Input object exceeds key limit');
        for (const key of keys) {
          bytes += Buffer.byteLength(JSON.stringify(key), 'utf8');
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor || !('value' in descriptor)) throw new ReplayError('Input accessors are not supported');
          const child: unknown = descriptor.value;
          pending.push({ value: child, depth: depth + 1 });
        }
      }
    }
  }
}
