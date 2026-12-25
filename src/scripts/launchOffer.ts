import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { moveLaunchOffer } from '../services/offers.js';
import { refuseStaff } from '../services/staffAccounts.js';
import { day } from '../lib/dates.js';

/** Once, when promos moved from the website's code to the API: `npm run launch-offer` lists what it would do, `-- --save` does it. */
const save = process.argv.includes('--save');
await mongoose.connect(env.MONGODB_URI);
try {
  const r = await moveLaunchOffer(save, async (w) => refuseStaff({ id: w.account ?? undefined, email: w.email ?? undefined }).then(() => false, () => true));
  console.log(`Launch offer: ${r.offer}`);
  for (const p of r.people) console.log(`  ${p.who}: ${p.source}, ${day(p.engagedAt)}, held until ${day(p.heldUntil)}`);
  console.log(`${r.people.length} ${save ? 'now hold it' : 'would hold it'}. Left out: ${r.already} already hold it, ${r.notNew} existing clients, ${r.team} team accounts.`);
  if (!save) console.log('Nothing was changed. Add --save to do it.');
} finally { await mongoose.disconnect(); }
