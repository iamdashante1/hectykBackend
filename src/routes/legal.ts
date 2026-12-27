import { Router } from 'express';
import { getLegal, postAgree, postSignedOut } from '../controllers/legal.js';
import { requireAuth } from '../middleware/auth.js';
import { clientsOnly } from '../services/staffAccounts.js';

/** The Terms and Privacy Policy a person has agreed to. Each member of a team agrees for themselves. */
export const legalRouter = Router();
legalRouter.use(requireAuth);
legalRouter.get('/', getLegal);
legalRouter.post('/agree', clientsOnly, postAgree);
legalRouter.post('/sign-out', clientsOnly, postSignedOut);
