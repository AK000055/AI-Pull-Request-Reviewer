import { Router } from 'express';
import {
  createHealthController,
  type HealthControllerDependencies,
} from '../controllers/health.controller.js';

export function createHealthRouter(deps: HealthControllerDependencies): Router {
  const router = Router();
  const controller = createHealthController(deps);

  router.get('/live', controller.live);
  router.get('/ready', controller.ready);

  return router;
}
