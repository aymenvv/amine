import { createRequire } from 'node:module';
const core = createRequire(import.meta.url)('../../core.cjs');
export default async () => { await core.ready(); const r = await core.runSheets(); console.log('sheets', JSON.stringify(r)); };
export const config = { schedule: '*/5 * * * *' };
