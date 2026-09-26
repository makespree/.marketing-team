#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readFile, writeFile, mkdir, access, cp, lstat, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { adapt, firebaseConfig, validateConfig, fingerprint } from './scripts/project.mjs';
const kit = dirname(fileURLToPath(import.meta.url)), command = process.argv[2] ?? 'help';
const flags = process.argv.slice(3), exists = path => access(path).then(() => true, () => false);
const exited = child => child.exitCode !== null || child.signalCode !== null;
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
function run(bin, args, env = process.env) { return new Promise((resolve, reject) => { const child = spawn(bin, args, { cwd: kit, env, stdio: 'inherit', shell: false }); child.on('error', reject); child.on('exit', code => code === 0 ? resolve() : reject(Error(`${bin} exited ${code}`))); }); }
function options() { const result = {}; for (let i = 0; i < flags.length; i += 2) { const key = { '--name': 'name', '--port-base': 'portBase' }[flags[i]]; if (!key || flags[i + 1] === undefined) throw Error('Use --name NAME or --port-base NUMBER.'); result[key] = flags[i + 1]; } return result; }
async function current() { const config = validateConfig(JSON.parse(await readFile(join(kit, 'project.json'), 'utf8'))); if (config.sourceBinding !== fingerprint(resolve(kit, '..'))) throw Error('This folder was copied to a new project. Run node marketing/cli.mjs adapt first.'); return config; }
async function install() {
  // Secure an optional, project-local connector credential if one exists.
  const keyPath = join(kit, '.local', 'hermoso', 'api-key');
  try {
    const stat = await lstat(keyPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Hermoso key must be a regular file.');
    if (process.platform !== 'win32') await chmod(keyPath, 0o600);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await run(npm, [await exists(join(kit, 'package-lock.json')) ? 'ci' : 'install', '--ignore-scripts', '--workspaces=false', '--no-audit', '--no-fund'], { ...process.env, npm_config_cache: join(kit, '.cache', 'npm') }); }
async function available(port) { await new Promise((resolve, reject) => { const server = createServer(); server.once('error', () => reject(Error(`Port ${port} is busy. No existing service was stopped. Set unused ports in project.json.`))); server.listen(port, '127.0.0.1', () => server.close(resolve)); }); }
async function waitFor(url, children) { for (let i = 0; i < 180; i++) { if (children.some(exited)) throw Error('A marketing service stopped during startup.'); try { if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return; } catch {} await new Promise(r => setTimeout(r, 500)); } throw Error(`Service did not become ready: ${url}`); }
try {
  if (command === 'adapt' || command === 'init') {
    const result = await adapt(kit, options()); await firebaseConfig(kit, result.config);
    console.log(`${result.changed ? 'Adapted' : 'Already configured'}: ${result.config.name}\nWorkspace: ${result.config.workspaceId}\nRead marketing/workspace/NEXT_PROMPT.md for the content-research command.\nStart: node marketing/cli.mjs start`);
  } else if (['skills-sync', 'prepare-content', 'skills-publish'].includes(command)) {
    await current();
    await run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json']);
    await run(process.execPath, ['scripts/skills-publish.mjs']);
    if (command !== 'skills-publish') await run(process.execPath, ['scripts/skills-sync.mjs']);
  } else if (['deliver', 'deliver-selected'].includes(command)) {
    const config = await current();
    if (!config.cloud) throw Error('Cloud is not configured. No hosted upload is possible.');
    if (!flags[0] || flags[0].startsWith('--')) throw Error('Usage: node marketing/cli.mjs deliver <manifest.json> [--post-id UUID --expected-version N]');
    const manifest = resolve(flags[0]);
    // deliver archives the workspace; deliver-selected uploads only manifest media.
    // Both verify the final private review card; neither publishes.
    await run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json']);
    if (command === 'deliver') {
      await run(process.execPath, ['scripts/skills-publish.mjs']);
      await run(process.execPath, ['scripts/media-cloud.mjs', 'sync']);
    }
    await run(process.execPath, ['scripts/submit-cloud.mjs', manifest, ...flags.slice(1)]);
  } else if (command === 'install') await install();
  else if (command === 'start') {
    const config = await current();
    if (!await exists(join(kit, 'node_modules', 'vite'))) await install();
    await firebaseConfig(kit, config);
    for (const port of Object.values(config.local.ports)) await available(port);
    await run(npm, ['run', 'build']);
    const localDir = join(kit, '.local', config.workspaceId); await mkdir(localDir, { recursive: true });
    const env = { ...process.env, MARKETING_ENV: 'local', GCLOUD_PROJECT: config.local.projectId, FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${config.local.ports.auth}`, FIRESTORE_EMULATOR_HOST: `127.0.0.1:${config.local.ports.firestore}`, FIREBASE_STORAGE_EMULATOR_HOST: `127.0.0.1:${config.local.ports.storage}`, STORAGE_EMULATOR_HOST: `http://127.0.0.1:${config.local.ports.storage}`, FIREBASE_CLI_DISABLE_UPDATE_CHECK: '1', NO_UPDATE_NOTIFIER: '1', FIREBASE_EMULATORS_PATH: join(kit, '.cache', 'firebase', 'emulators') };
    delete env.FIREBASE_CONFIG;
    // Never reuse an old workspace's emulator snapshot after adapting a copy.
    const snapshot = join(localDir, 'emulators');
    const children = [];
    const launch = (args, childEnv = env) => { const child = spawn(process.execPath, args, { cwd: kit, env: childEnv, stdio: 'inherit' }); children.push(child); return child; };
    let stopping = false;
    const stop = () => { if (stopping) return; stopping = true; for (const child of children) if (!exited(child)) child.kill('SIGINT'); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try {
      const emulators = launch(['node_modules/firebase-tools/lib/bin/firebase.js', 'emulators:start', '--config', 'firebase.local.json', '--project', config.local.projectId, '--only', 'auth,firestore,storage', `--export-on-exit=${snapshot}`, ...(await exists(join(snapshot, 'firebase-export-metadata.json')) ? [`--import=${snapshot}`] : [])]);
      await waitFor(`http://127.0.0.1:${config.local.ports.hub}/emulators`, children);
      // Hub readiness alone is insufficient: wait for all three service entries.
      for (let i = 0; i < 180; i++) { const r = await fetch(`http://127.0.0.1:${config.local.ports.hub}/emulators`); const data = await r.json(); if (data.auth && data.firestore && data.storage) break; if (i === 179 || exited(emulators)) throw Error('Firebase emulators did not become ready.'); await new Promise(r => setTimeout(r, 500)); }
      launch(['lib/server/local.js']); await waitFor(`http://127.0.0.1:${config.local.ports.api}/health`, children);
      await run(process.execPath, ['scripts/reviewer.mjs'], env);
      launch(['node_modules/vite/bin/vite.js']); await waitFor(`http://127.0.0.1:${config.local.ports.web}/`, children);
      console.log(`\n${config.name} marketing studio: http://127.0.0.1:${config.local.ports.web}/\nPublishing remains disabled. Ctrl+C saves the local emulator snapshot.\n`);
      await Promise.race(children.map(child => new Promise(resolve => child.once('exit', resolve))));
    } finally { stop(); await Promise.all(children.map(child => exited(child) ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve)))); }
  } else if (command === 'export') {
    if (flags.length !== 1) throw Error('Usage: node marketing/cli.mjs export /path/to/new-project/marketing');
    const target = resolve(flags[0]);
    if (target === kit || target.startsWith(kit + '/')) throw Error('Export outside this marketing folder.');
    if (await exists(target)) throw Error('Export destination must not exist; no files overwritten.');
    await mkdir(target, { recursive: true });
    for (const name of ['firebase.cloud.example.json','UPSTREAM.json','cli.mjs','package.json','package-lock.json','tsconfig.json','tsconfig.server.json','vite.config.ts','index.html','firestore.rules','storage.rules','README.md','AGENTS.md','TEAM_PROMPT.md','PUBLISHING_RUNBOOK.md','HERMOSO.md','.gitignore','server','web','scripts','skills','tests']) if (await exists(join(kit, name))) await cp(join(kit, name), join(target, name), { recursive: true });
    console.log(`Clean kit exported to ${target}. No old branding, content, credentials or local data copied. Run its cli.mjs adapt.`);
  } else console.log('Portable Marketing Studio\n  node marketing/cli.mjs adapt [--name "Product"] [--port-base 32000]\n  node marketing/cli.mjs start\n  node marketing/cli.mjs export /path/to/new-project/marketing\n  node marketing/cli.mjs install\n  node marketing/cli.mjs skills-publish\n  node marketing/cli.mjs prepare-content\n  node marketing/cli.mjs deliver-selected <manifest.json>\n  node marketing/cli.mjs deliver <manifest.json>');
} catch (error) { console.error(error.message); process.exitCode = 1; }
