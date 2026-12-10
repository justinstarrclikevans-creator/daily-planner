#!/usr/bin/env node
'use strict';

/**
 * Remio Vault CLI.
 *
 *   node remio-cli.js sync
 *   node remio-cli.js stats
 *   node remio-cli.js clip <url> [note...]
 *   node remio-cli.js search <query...>
 *   node remio-cli.js ask <question...>
 *   node remio-cli.js email <query...>   (live read-only Gmail across all accounts + indexed threads)
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const vault = require('./remio-vault');

const USAGE = `Usage:
  node remio-cli.js sync
  node remio-cli.js stats
  node remio-cli.js clip <url> [note...]
  node remio-cli.js search <query...>
  node remio-cli.js ask <question...>
  node remio-cli.js email <query...>    Ask about email threads (live Gmail, all accounts)`;

function printSources(sources) {
    if (!sources.length) return;
    console.log('\nSources:');
    for (const s of sources) {
        const meta = [s.sourceType, s.account, s.date].filter(Boolean).join(' · ');
        console.log(`  [${s.n}] ${s.title}${meta ? ` (${meta})` : ''} — ${s.pathOrUrl}`);
    }
}

function oneLine(text, max = 220) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

async function main() {
    const [cmd, ...rest] = process.argv.slice(2);
    const arg = rest.join(' ').trim();

    switch ((cmd || '').toLowerCase()) {
        case 'sync': {
            const res = await vault.runRemioSync();
            console.log(JSON.stringify(res, null, 2));
            return;
        }
        case 'stats': {
            console.log(JSON.stringify(vault.getVaultStats(), null, 2));
            return;
        }
        case 'clip': {
            const [url, ...noteParts] = rest;
            if (!url) throw new Error('clip requires a URL.');
            const res = await vault.clipUrlToVault(url, { note: noteParts.join(' ').trim() });
            console.log(`📎 Clipped "${res.title}" (${res.wordCount} words, ${res.chunks} chunks)`);
            console.log(`   ${res.url}`);
            console.log(`   → ${res.filePath}`);
            return;
        }
        case 'search': {
            if (!arg) throw new Error('search requires a query.');
            const hits = vault.searchVault(arg, { limit: 10 });
            if (!hits.length) {
                console.log('No matches.');
                return;
            }
            hits.forEach((h, i) => {
                console.log(`[${i + 1}] ${h.title} (${h.sourceType}${h.heading ? ` · ${h.heading}` : ''})`);
                console.log(`    ${h.pathOrUrl}`);
                console.log(`    ${oneLine(h.content)}`);
            });
            return;
        }
        case 'ask': {
            if (!arg) throw new Error('ask requires a question.');
            const { answer, sources } = await vault.askVault(arg);
            console.log(answer);
            printSources(sources);
            return;
        }
        case 'email': {
            if (!arg) throw new Error('email requires a query.');
            const { answer, sources } = await vault.askVault(arg, { preferEmail: true });
            console.log(answer);
            printSources(sources);
            return;
        }
        default:
            console.log(USAGE);
            process.exitCode = cmd ? 1 : 0;
    }
}

main()
    .then(() => process.exit(process.exitCode || 0))
    .catch((e) => {
        console.error(`Error: ${e.message || e}`);
        process.exit(1);
    });
