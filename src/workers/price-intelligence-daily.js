import 'dotenv/config';
import { createSupabase } from '../services/supabase.js';
import { runDailyPriceIntelligence } from '../routes/priceIntelligence.js';

const supabase = createSupabase({ supabaseUrl: process.env.SUPABASE_URL, supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY, nodeEnv: process.env.NODE_ENV || 'production' });
if (!supabase) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');

const memberships = await supabase.from('company_members').select('user_id').eq('status','active').in('role',['COMPANY_OWNER','COMPANY_ADMIN','COMPANY_DIRECTOR']);
if (memberships.error) throw memberships.error;
const owners = [...new Set((memberships.data || []).map(x => x.user_id))];
let succeeded = 0;
const failures = [];
for (const userId of owners) {
  try {
    const result = await runDailyPriceIntelligence(supabase, { id: userId });
    succeeded += 1;
    process.stdout.write(`Price intelligence snapshot ${result.snapshotDate}: ${result.rowsSaved} rows for owner ${userId.slice(0,8)}…\n`);
  } catch (error) {
    failures.push({ userId, message: error?.message || 'Unknown failure' });
    process.stderr.write(`Price intelligence daily run failed for owner ${userId.slice(0,8)}…: ${error?.message || 'Unknown failure'}\n`);
  }
}
process.stdout.write(`Daily price intelligence completed: ${succeeded} succeeded, ${failures.length} failed.\n`);
if (failures.length) process.exitCode = 1;
