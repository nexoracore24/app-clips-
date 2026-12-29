import { buildServer } from './api/server.ts';
import { config } from './core/config.ts';
import { closeDb, migrate } from './core/db.ts';
import { handlers, runScheduler } from './core/loop.ts';
import { fetchOffsite } from './core/offsite.ts';
import { runWorker } from './core/queue.ts';
import { loadVault, watchVault } from './core/vault.ts';

const role = process.argv[2] ?? 'all';
if (role === 'traer-copia') { console.log(await fetchOffsite(config.backupDir ?? '/backups')); process.exit(0); }
if (!['all', 'web', 'worker'].includes(role)) { console.error('Uso: node src/main.ts [all|web|worker|traer-copia]'); process.exit(1); }
void config.encryptionKey; // falla al arrancar, no a mitad de una publicación
await migrate(); await loadVault();

const stop = new AbortController(); watchVault(stop.signal);
const running: Promise<unknown>[] = [];
const app = role === 'worker' ? null : await buildServer();
if (app) { await app.listen({ port: config.port, host: '0.0.0.0' }); console.log(`AI MUSIC EMPIRE en ${config.publicUrl}`); }
if (role !== 'web') { running.push(runScheduler(stop.signal), runWorker(handlers, { light: config.workerConcurrency, heavy: config.heavyConcurrency }, stop.signal)); console.log('Planificador y workers en marcha'); }

for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, async () => {
  stop.abort();
  await app?.close();
  await Promise.race([Promise.all(running), new Promise((r) => setTimeout(r, 25_000))]); // lo que quede lo retoma otro worker
  await closeDb();
  process.exit(0);
});
