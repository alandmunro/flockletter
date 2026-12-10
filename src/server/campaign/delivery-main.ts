import { loadMarketingLinks } from '../subscribers/marketing-links.js';
import { startPrivateMessenger } from './private-messenger.js';
import { loadSesRuntime } from './ses-runtime.js';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { configurationGaps, loadConfig } from '../config.js';
import { Database } from '../db.js';
import { clerkIdentity, localIdentity } from '../auth.js';
import { deliveryBindings, runDeliveryQueue } from './delivery-runner.js';
import { DeliveryWorker } from './delivery-worker.js';

if (existsSync('.env')) loadEnvFile('.env');
const config = loadConfig();
const marketing = loadMarketingLinks(config.origin);
const ses = loadSesRuntime(process.env);
const bindings = deliveryBindings(process.env);
if (!bindings.length || configurationGaps(config).length)
  throw new Error('Configure the dedicated Flockletter database, identity and synthetic delivery bindings.');
const identity = config.localIdentity ? localIdentity() : clerkIdentity(config);
const db = new Database(config.databaseUrl!,config.databasePoolMax,identity.isPersonalWorkspace);
let messenger: Awaited<ReturnType<typeof startPrivateMessenger>>;
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
try {
  await db.verifyBoundary();
  messenger = await startPrivateMessenger(db, identity.isOwner, ses, process.env, marketing);
  const worker = new DeliveryWorker(db, identity.isOwner, undefined, ses, messenger?.dispatcher, marketing);
  await runDeliveryQueue(bindings, (w, b) => worker.tick(w, b), stop.signal);
} finally {
  await messenger?.close();
  ses?.close?.();
  await db.close();
}
