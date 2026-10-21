import core from './lib/core.mjs';
export default async () => { await core.ready(); console.log('carriers updated', await core.pollCarriers()); };
export const config = { schedule: '*/10 * * * *' };
