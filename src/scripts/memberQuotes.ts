import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { moveMemberRecords } from '../services/memberRecords.js';

/** Work filed under a client's team member instead of the account: `npm run member-quotes` lists it, `-- --save` moves it. */
const save = process.argv.includes('--save');
await mongoose.connect(env.MONGODB_URI);
try {
  const r = await moveMemberRecords(save);
  for (const m of r.moves) console.log(`  ${m.member} → ${m.owner}: ${m.quotes} quotes, ${m.projects} projects, ${m.invoices} invoices, ${m.retainers} retainers, ${m.other} other records`);
  console.log(r.moves.length ? `${r.moves.length} team members${save ? ': moved.' : ' have work to move.'}` : 'Nothing to move.');
  if (r.before.length) console.log(`Left alone, sent before they joined the team: ${r.before.join(', ')}`);
  if (!save) console.log('Nothing was changed. Add --save to do it.');
} finally { await mongoose.disconnect(); }
