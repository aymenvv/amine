import core from './lib/core.mjs';
export default async () => { await core.ready(); const r = await core.runSheets(); console.log('sheets', JSON.stringify(r)); };
export const config = { schedule: '*/5 * * * *' };
