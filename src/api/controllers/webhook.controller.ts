import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { validateGitHubWebhookHeaders } from '../../modules/github/webhook-signature.js';
import { parseAndValidateWebhookPayload } from '../../modules/github/webhook-events.js';
import type { WebhookAcceptanceService } from '../../modules/github/webhook-acceptance.service.js';

export interface WebhookControllerDependencies {
  webhookSecret: string | undefined;
  reviewDraftPrs: boolean;
  acceptanceService: Pick<WebhookAcceptanceService, 'acceptEvent'>;
  logger?: Logger;
}

/**
 * Handles verified GitHub webhook deliveries without inline GitHub API calls,
 * static analysis, LLM inference, or logging of raw request bodies.
 */
export function createWebhookController(deps: WebhookControllerDependencies): {
  ingest: RequestHandler;
} {
  const ingest: RequestHandler = async (req, res, next) => {
    try {
      const verifiedHeaders = validateGitHubWebhookHeaders(
        {
          eventHeader: req.headers['x-github-event'],
          deliveryHeader: req.headers['x-github-delivery'],
          signatureHeader: req.headers['x-hub-signature-256'],
        },
        req.body,
        deps.webhookSecret,
      );

      // Buffer guarantee already enforced by verifyGitHubWebhookSignature
      const parsedEvent = parseAndValidateWebhookPayload({
        eventName: verifiedHeaders.eventName,
        deliveryId: verifiedHeaders.deliveryId,
        rawBody: req.body as Buffer,
        reviewDraftPrs: deps.reviewDraftPrs,
      });

      const outcome = await deps.acceptanceService.acceptEvent(parsedEvent);
      const outcomeStatus =
        typeof outcome.body['status'] === 'string' ? outcome.body['status'] : undefined;
      deps.logger?.info(
        {
          requestId: req.id,
          correlationId: verifiedHeaders.deliveryId,
          deliveryId: verifiedHeaders.deliveryId,
          eventName: verifiedHeaders.eventName,
          httpStatus: outcome.httpStatus,
          ...(outcomeStatus !== undefined ? { status: outcomeStatus } : {}),
        },
        'Processed verified GitHub webhook delivery',
      );
      res.status(outcome.httpStatus).json(outcome.body);
    } catch (err) {
      next(err);
    }
  };

  return { ingest };
}
