import { createRequire } from 'node:module';
const core = createRequire(import.meta.url)('../../core.cjs');
export default async () => { await core.ready(); console.log('carriers updated', await core.pollCarriers()); };
export const config = { schedule: '*/10 * * * *' };
