import { Router } from 'express';
import * as c from '../controllers/webhooks.js';

// Mounted BEFORE express.json(): signature verification needs the exact raw bytes.
export const webhooksRouter = Router();
webhooksRouter.post('/clerk', c.postClerk);
webhooksRouter.post('/resend', c.postResend); // what became of the emails we sent
