import type { OutboxEventType } from '@prisma/client';

export const ALL_OUTBOX_EVENT_TYPES: ReadonlyArray<OutboxEventType> = [
  'PR_REVIEW',
  'BRANCH_PUSH',
  'BRANCH_PUSH_CONTINUE',
];

/**
 * Authoritative supported-event-type registry for the currently deployed build.
 *
 * - Milestone 2: `[]` — webhooks persist durable MySQL outbox rows (`PENDING`) while consumers stay off.
 * - Milestones 3–5.1.8: `['BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` — enabled branch-push fan-out
 *   while `PR_REVIEW` stayed durable `PENDING` until Milestone 6 completed orchestration/publishing.
 * - Milestone 6 (current): `['PR_REVIEW', 'BRANCH_PUSH', 'BRANCH_PUSH_CONTINUE']` — all three
 *   handlers are registered and active (Tier-1 static analysis + Gemini AI engine + dual-SHA
 *   orchestrator + `COMMENT`-only GitHub publisher with 4-factor reconciliation).
 */
export const SUPPORTED_EVENT_TYPES: ReadonlyArray<OutboxEventType> = [
  'PR_REVIEW',
  'BRANCH_PUSH',
  'BRANCH_PUSH_CONTINUE',
];

/**
 * Deduplicates and filters event types against valid OutboxEventType values.
 */
export function normalizeSupportedEventTypes(
  eventTypes: ReadonlyArray<OutboxEventType>,
): OutboxEventType[] {
  const valid = new Set<OutboxEventType>(ALL_OUTBOX_EVENT_TYPES);
  const result: OutboxEventType[] = [];
  const seen = new Set<OutboxEventType>();
  for (const eventType of eventTypes) {
    if (valid.has(eventType) && !seen.has(eventType)) {
      seen.add(eventType);
      result.push(eventType);
    }
  }
  return result;
}
