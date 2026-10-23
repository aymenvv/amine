import core from './lib/core.mjs';
export default async () => { await core.ready(); console.log('backup', JSON.stringify(await core.runBackup())); };
export const config = { schedule: '0 2 * * *' };
