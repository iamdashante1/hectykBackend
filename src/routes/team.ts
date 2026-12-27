import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireRole } from '../middleware/auth.js';
import * as c from '../controllers/team.js';
import * as org from '../controllers/organization.js';
import { getMyData } from '../controllers/legal.js';
import { clientsOnly } from '../services/staffAccounts.js';
import { getMyOffer } from '../controllers/offers.js';
import { getStaffOnboarding } from '../controllers/projects.js';
import { whenOn } from '../services/flags.js';

// Per person, and for each thing on its own: a password or a code can't be found by guessing.
const tryLimit = () => rateLimit({
  windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'Too many tries. Wait 15 minutes and try again.' } },
});

// Each one is an email to them.
const codeLimit = rateLimit({
  windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'We’ve sent you a few codes already. Wait 15 minutes and try again.' } },
});

const exportLimit = rateLimit({
  windowMs: 24 * 60 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, skipFailedRequests: true, keyGenerator: (req) => req.principal!.clerkUserId,
  message: { error: { code: 'rate_limited', message: 'You’ve downloaded this a few times today. Try again tomorrow.' } },
});

export const meRouter = Router();
meRouter.use(requireAuth);
meRouter.get('/', c.getMe);
meRouter.get('/offer', getMyOffer); // the promo discount they hold, or could use now
meRouter.get('/export', clientsOnly, exportLimit, getMyData); // a copy of their data (services/dataExport.ts)
// Delete my account: 30 days to change your mind (services/closure.ts). The only routes a closing account can still use.
meRouter.get('/closure', c.getClosure);
meRouter.post('/closure/code', codeLimit, c.postClosureCode);
meRouter.post('/closure', tryLimit(), c.postClosure);
meRouter.delete('/closure', c.deleteClosure);

export const teamRouter = Router();
teamRouter.use(requireAuth);
teamRouter.get('/', c.getTeam);
teamRouter.get('/activity', c.getTeamActivity);
teamRouter.post('/invites', whenOn('team-invites'), c.postTeamInvites);
teamRouter.delete('/invites/:id', c.deleteTeamInvitesById);
teamRouter.post('/invites/:id/resend', c.postTeamInvitesResend);
teamRouter.post('/invites/:id/accept', c.postInviteAccept); // the invited person, matched by their account email
teamRouter.post('/invites/:id/decline', c.postInviteDecline);
teamRouter.patch('/members/:memberId', c.patchTeamMembersByMemberId);
teamRouter.post('/transfer/code', codeLimit, c.postTransferCode);
teamRouter.post('/transfer', tryLimit(), c.postTeamTransfer);
teamRouter.delete('/members/:memberId', c.deleteTeamMembersByMemberId);
teamRouter.post('/leave', c.postTeamLeave);
teamRouter.post('/organizations', org.postOrganizations); // start another one
teamRouter.patch('/organization', org.patchOrganization); // the profile of the one that is open
teamRouter.delete('/organization', org.deleteOrganization); // only an empty one
teamRouter.post('/organization/logo/sign', whenOn('uploads'), org.postLogoSign);
teamRouter.put('/organization/logo', org.putLogo);
teamRouter.delete('/organization/logo', org.deleteLogo);
teamRouter.post('/departments', org.postDepartment);
teamRouter.patch('/departments/:id', org.patchDepartment);
teamRouter.delete('/departments/:id', org.deleteDepartment);

// ---- staff: who our clients are, and what is waiting for the team ----
export const staffRouter = Router();
staffRouter.use(requireAuth, requireRole('admin', 'team'));
staffRouter.get('/clients', c.getStaffClients);
staffRouter.get('/clients/:clerkUserId/team', c.getStaffClientTeam);
staffRouter.get('/clients/:clerkUserId/activity', c.getStaffClientActivity);
staffRouter.post('/people', c.postStaffPeople);
staffRouter.get('/queues', c.getStaffQueues);
staffRouter.get('/onboarding/:clerkUserId', getStaffOnboarding); // a client's onboarding, read-only
