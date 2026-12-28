import { Router } from 'express';
import { getLegal, getText, postAgree, postSignedOut } from '../controllers/legal.js';
import { requireAuth } from '../middleware/auth.js';
import { clientsOnly } from '../services/staffAccounts.js';

/** The Terms and Privacy Policy a person has agreed to. Each member of a team agrees for themselves. */
export const legalRouter = Router();
legalRouter.get('/versions/:version', getText); // public: each version as it was on the website, so the one in force can be read until a newer one takes effect
legalRouter.use(requireAuth);
legalRouter.get('/', getLegal);
legalRouter.post('/agree', clientsOnly, postAgree);
legalRouter.post('/sign-out', clientsOnly, postSignedOut);
