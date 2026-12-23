import { Router } from 'express';
import { HttpError } from '../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { cloudinaryConfigured } from '../services/cloudinary.js';
import * as c from '../controllers/files.js';
import { whenOn } from '../services/flags.js';

export const filesRouter = Router();
filesRouter.use(requireAuth, (_req, _res, next) => next(cloudinaryConfigured ? undefined : new HttpError(503, 'not_configured', 'File storage is not available yet')));
filesRouter.post('/sign', whenOn('uploads'), c.postSign); // only here, so an upload already on its way can finish
filesRouter.post('/', c.postFiles);
filesRouter.get('/', c.getFiles);
filesRouter.get('/:id/download', c.getByIdDownload);
filesRouter.delete('/:id', c.deleteById);
filesRouter.post('/:id/share', requireRole('admin', 'team'), c.postByIdShare);
filesRouter.post('/:id/announce', requireRole('admin', 'team'), c.postByIdAnnounce);
