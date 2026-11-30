#!/usr/bin/env node
'use strict';

const https  = require('https');
const http   = require('http');
const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const url    = require('url');

const VERSION = '1.0.1';
const SNAP_DIR = '.http-snaps';

// ─── ANSI helpers ─────────────────────────────────────────────────────────────
const isTTY = process.stdout.isTTY;
const c = (code, t) => isTTY ? `\x1b[${code}m${t}\x1b[0m` : t;
const bold   = t => c('1',  t);
const dim    = t => c('2',  t);
const red    = t => c('31', t);
const green  = t => c('32', t);
const yellow = t => c('33', t);
const cyan   = t => c('36', t);

// ─── HTTP fetch ───────────────────────────────────────────────────────────────
function fetch(rawUrl, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed  = new url.URL(rawUrl);
    const lib     = parsed.protocol === 'https:' ? https : http;
    const headers = { 'User-Agent': `http-snap/${VERSION}`, ...(opts.headers || {}) };

    const req = lib.get({ hostname: parsed.hostname, path: parsed.pathname + parsed.search,
      port: parsed.port, headers }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timed out')); });
  });
}

// ─── Structure extraction ─────────────────────────────────────────────────────
// Recursively extracts the *shape* of a JSON value, ignoring actual values.
// Objects → { key: shape }, Arrays → [ itemShape ], Primitives → 'string' | 'number' | 'boolean' | 'null'
function extractShape(value, depth = 0) {
  if (value === null)          return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0)    return '[]';
    return [extractShape(value[0], depth + 1)];
  }
  if (typeof value === 'object') {
    if (depth > 8) return '{...}';
    const shape = {};
    for (const [k, v] of Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      shape[k] = extractShape(v, depth + 1);
    return shape;
  }
  return typeof value;  // 'string' | 'number' | 'boolean'
}

// ─── Structural diff ──────────────────────────────────────────────────────────
// Returns flat list of change objects: { path, type: 'added'|'removed'|'changed', from?, to? }
function diffShapes(oldShape, newShape, currentPath = '') {
  const changes = [];

  const pathStr = p => p || '(root)';

  if (typeof oldShape !== typeof newShape ||
      Array.isArray(oldShape) !== Array.isArray(newShape)) {
    changes.push({ path: pathStr(currentPath), type: 'changed', from: JSON.stringify(oldShape), to: JSON.stringify(newShape) });
    return changes;
  }

  if (typeof oldShape !== 'object' || oldShape === null) {
    if (oldShape !== newShape)
      changes.push({ path: pathStr(currentPath), type: 'changed', from: oldShape, to: newShape });
    return changes;
  }

  if (Array.isArray(oldShape)) {
    if (oldShape.length > 0 && newShape.length > 0)
      changes.push(...diffShapes(oldShape[0], newShape[0], `${currentPath}[]`));
    else if (oldShape.length !== newShape.length)
      changes.push({ path: pathStr(currentPath), type: 'changed', from: `array[${oldShape.length}]`, to: `array[${newShape.length}]` });
    return changes;
  }

  const oldKeys = new Set(Object.keys(oldShape));
  const newKeys = new Set(Object.keys(newShape));

  for (const k of oldKeys)
    if (!newKeys.has(k))
      changes.push({ path: pathStr(`${currentPath}.${k}`), type: 'removed', from: JSON.stringify(oldShape[k]) });

  for (const k of newKeys)
    if (!oldKeys.has(k))
      changes.push({ path: pathStr(`${currentPath}.${k}`), type: 'added', to: JSON.stringify(newShape[k]) });

  for (const k of oldKeys)
    if (newKeys.has(k))
      changes.push(...diffShapes(oldShape[k], newShape[k], `${currentPath}.${k}`));

  return changes;
}

// ─── Snapshot storage ─────────────────────────────────────────────────────────
function snapDir() {
  return path.join(process.cwd(), SNAP_DIR);
}

function snapPath(name) {
  return path.join(snapDir(), `${name}.json`);
}

function ensureSnapDir() {
  if (!fs.existsSync(snapDir())) fs.mkdirSync(snapDir(), { recursive: true });
}

function loadSnap(name) {
  const p = snapPath(name);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveSnap(name, data) {
  ensureSnapDir();
  fs.writeFileSync(snapPath(name), JSON.stringify(data, null, 2));
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function printChanges(changes) {
  for (const ch of changes) {
    if (ch.type === 'added')
      console.log(`  ${green('+')} ${bold(ch.path)}  ${dim('→')} ${green(ch.to)}`);
    else if (ch.type === 'removed')
      console.log(`  ${red('-')} ${bold(ch.path)}  ${dim('was')} ${red(ch.from)}`);
    else
      console.log(`  ${yellow('~')} ${bold(ch.path)}  ${dim(ch.from + ' → ' + ch.to)}`);
  }
}

async function resolveAndFetch(rawUrl) {
  try {
    const { status, body } = await fetch(rawUrl);
    return { status, body, parsed: JSON.parse(body) };
  } catch (e) {
    return { error: e.message };
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────
const args     = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--header']);
const flags    = new Set(args.filter(a => a.startsWith('-')));
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('-')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else positional.push(args[i]);
}
const [cmd, name, target] = positional;

const strict   = flags.has('--strict');
const headersArg = flags.has('--header') ? args[args.indexOf('--header') + 1] : null;
const headers  = headersArg ? Object.fromEntries([headersArg.split(': ')]) : {};

function showHelp() {
  console.log(`
${bold('http-snap')} — Snapshot HTTP API responses and detect structural changes

${bold('USAGE')}
  http-snap save  <name> <url>   Save a snapshot of the response structure
  http-snap check <name> <url>   Compare current response to saved snapshot
  http-snap diff  <name> <url>   Show structural diff (same as check, verbose)
  http-snap list                 List all saved snapshots
  http-snap show  <name>         Show saved snapshot structure

${bold('OPTIONS')}
  --strict           Exit code 1 if any structural changes found  ${dim('(CI mode)')}
  --header "K: V"    Add a request header  ${dim('(e.g. Authorization: Bearer token)')}
  --version          Show version
  --help             Show this help

${bold('EXAMPLES')}
  http-snap save  users-api  https://jsonplaceholder.typicode.com/users/1
  http-snap check users-api  https://jsonplaceholder.typicode.com/users/1
  http-snap check users-api  https://my-staging-api.com/users/1 --strict

${bold('SNAPSHOTS')}
  Saved in ${cyan('.http-snaps/')} in the current directory.
  Commit this folder to detect API changes across your team.
`);
}

async function main() {
  if (flags.has('--version') || flags.has('-v')) {
    console.log(`http-snap v${VERSION}`);
    return;
  }

  if (flags.has('--help') || flags.has('-h') || !cmd) {
    showHelp();
    return;
  }

  // ── list ──────────────────────────────────────────────────────────────────
  if (cmd === 'list') {
    if (!fs.existsSync(snapDir())) {
      console.log(dim('\nNo snapshots saved yet. Run `http-snap save <name> <url>` first.\n'));
      return;
    }
    const files = fs.readdirSync(snapDir()).filter(f => f.endsWith('.json'));
    if (!files.length) {
      console.log(dim('\nNo snapshots found.\n'));
      return;
    }
    console.log(`\n${bold('Saved snapshots')} (${snapDir()}):\n`);
    for (const f of files) {
      const snap = JSON.parse(fs.readFileSync(path.join(snapDir(), f), 'utf8'));
      const age  = Math.round((Date.now() - new Date(snap.savedAt)) / 86400000);
      console.log(`  ${cyan(f.replace('.json', '').padEnd(20))} ${dim(snap.url)}  ${dim(`(${age}d ago, HTTP ${snap.status})`)}`);
    }
    console.log();
    return;
  }

  // ── show ──────────────────────────────────────────────────────────────────
  if (cmd === 'show') {
    if (!name) { console.error('Usage: http-snap show <name>'); process.exit(1); }
    const snap = loadSnap(name);
    if (!snap) { console.error(red(`No snapshot named "${name}". Run \`http-snap list\` to see all.`)); process.exit(1); }
    console.log(`\n${bold(name)}  ${dim(snap.url)}  ${dim('saved ' + snap.savedAt)}\n`);
    console.log(JSON.stringify(snap.shape, null, 2));
    console.log();
    return;
  }

  // ── save / check / diff ───────────────────────────────────────────────────
  if (!['save', 'check', 'diff'].includes(cmd)) {
    console.error(red(`Unknown command: ${cmd}`));
    showHelp();
    process.exit(1);
  }

  if (!name || !target) {
    console.error(red(`Usage: http-snap ${cmd} <name> <url>`));
    process.exit(1);
  }

  console.log(dim(`\nFetching ${target} …`));
  const result = await resolveAndFetch(target);

  if (result.error) {
    console.error(red(`\nFetch failed: ${result.error}\n`));
    process.exit(1);
  }

  const { status, parsed } = result;
  const shape = extractShape(parsed);

  // ── save ──────────────────────────────────────────────────────────────────
  if (cmd === 'save') {
    const snap = { name, url: target, status, savedAt: new Date().toISOString(), shape };
    saveSnap(name, snap);
    console.log(green(`\n✓ Snapshot "${name}" saved`));
    console.log(dim(`  ${snapPath(name)}`));
    console.log(dim(`  HTTP ${status} · ${Object.keys(typeof shape === 'object' ? shape : {}).length} top-level key(s)\n`));
    return;
  }

  // ── check / diff ──────────────────────────────────────────────────────────
  const snap = loadSnap(name);
  if (!snap) {
    console.error(red(`\nNo snapshot named "${name}". Run \`http-snap save ${name} <url>\` first.\n`));
    process.exit(1);
  }

  const changes = diffShapes(snap.shape, shape);

  console.log(`\n${bold('http-snap')} — Structural diff for "${cyan(name)}"`);
  console.log(dim(`  Snapshot: ${snap.url}  (saved ${snap.savedAt})`));
  console.log(dim(`  Current:  ${target}\n`));

  if (changes.length === 0) {
    console.log(green('✓ No structural changes detected.\n'));
    return;
  }

  console.log(yellow(`⚠  ${changes.length} structural change(s) found:\n`));
  printChanges(changes);
  console.log();

  if (strict) {
    console.log(red('Exiting with code 1 (--strict mode)\n'));
    process.exit(1);
  }
}

main().catch(e => {
  console.error(red(`\nUnexpected error: ${e.message}\n`));
  process.exit(1);
});
