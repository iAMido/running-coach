/**
 * bun run ui:demo          — dev server on invented data (http://localhost:3210)
 * bun run ui:demo --prod   — the last production build, for speed numbers
 * DEMO_SCENARIO=empty      — a brand-new account
 * DEMO_SCENARIO=tired      — the recovery check disagrees with today's session
 * DEMO_SCENARIO=exhausted  — it disagrees so clearly that the coach skips the session
 */
import { APP_PORT, demoEnv } from './env';

const env = { ...process.env, ...demoEnv };
const prod = process.argv.includes('--prod');
const db = Bun.spawn(['bun', 'scripts/ui-check/mock-db.ts'], { env, stdout: 'inherit', stderr: 'inherit' });
const app = Bun.spawn(['bun', 'run', prod ? 'start' : 'dev', '--port', String(APP_PORT), '--hostname', 'localhost'], { env, stdout: 'inherit', stderr: 'inherit' });
const stop = () => { db.kill(); app.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await app.exited;
db.kill();
