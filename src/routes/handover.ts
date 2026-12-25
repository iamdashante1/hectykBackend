import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/handover.js';

export const handoverRouter = Router();
handoverRouter.use(requireAuth);
handoverRouter.get('/', c.getHandover);
handoverRouter.get('/:projectId', c.getByProjectId);
handoverRouter.put('/:projectId', requireRole('admin', 'team'), c.putByProjectId);
handoverRouter.patch('/:projectId/checklist/:index', c.patchByProjectIdChecklistByIndex);
