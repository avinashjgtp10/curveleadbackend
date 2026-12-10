// Releases unused call authorizations and flags calls that never reported an end. Runs every minute.
const runVoiceCallingSweep = async () => {
  try {
    const out = await require('../services/voiceCalling').services().calls.expireStale();
    if (out.expired || out.stuck) console.log(JSON.stringify({ evt: 'voice.sweep', ...out }));
  } catch (e) { console.error('Voice sweep failed:', e.message); }
};
// Checks the platform Telnyx balance and emails super admins when it is low (see services/voiceCalling/platformBalance.js).
const runPlatformBalanceCheck = async () => {
  try {
    if (!require('../services/voiceCalling/config').validateVoiceConfig().ok) return; // calling not set up here
    await require('../services/voiceCalling').services().platformBalance.refresh();
  } catch (e) { console.error('Voice platform balance check failed:', e.message); }
};
module.exports = { runVoiceCallingSweep, runPlatformBalanceCheck };
