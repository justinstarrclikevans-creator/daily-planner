#!/usr/bin/env node
'use strict';

/**
 * PerfAI Security CLI (defensive, read-only).
 *
 *   node perfai-cli.js scan  [--repo=all|turn90|synapse|todo|843fc|training] [--json] [--offline] [--require-live]
 *   node perfai-cli.js gate  [--repo=turn90|synapse|todo]          (fast pre-push release gate)
 *   node perfai-cli.js sweep                                       (same as the daily 6:45 ET daemon cron)
 *   node perfai-cli.js install-hooks
 *   node perfai-cli.js status
 *
 * Exit code 1 when any CRITICAL/HIGH finding exists (scan / gate), 0 otherwise.
 * Always exits explicitly so open pg / Supabase sockets never hang the CLI or a git hook.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });

const USAGE = `Usage:
  node perfai-cli.js scan [--repo=all|turn90|synapse|todo|843fc|training] [--json] [--offline] [--require-live]
  node perfai-cli.js gate [--repo=turn90|synapse|todo]
  node perfai-cli.js sweep
  node perfai-cli.js install-hooks
  node perfai-cli.js status`;

const SEV_ICON = { CRITICAL: '🟥', HIGH: '🟧', MEDIUM: '🟨', LOW: '⬜' };
const STATUS_ICON = { PASS: '✅', WARN: '⚠️ ', FAIL: '❌', SKIP: '⏭️ ' };

function parseArgs(argv) {
    const flags = {};
    const positional = [];
    for (const a of argv) {
        const m = a.match(/^--([\w-]+)(?:=(.*))?$/);
        if (m) flags[m[1]] = m[2] === undefined ? true : m[2];
        else positional.push(a);
    }
    return { cmd: (positional[0] || '').toLowerCase(), flags };
}

function pad(s, n) {
    s = String(s);
    return s.length >= n ? `${s.slice(0, n - 1)}…` : s + ' '.repeat(n - s.length);
}

function printReport(report, { verbose = true } = {}) {
    console.log(`\n🛡️  PerfAI Security — mode=${report.mode} scope=${report.repo} · ${(report.durationMs / 1000).toFixed(1)}s`);
    console.log(`${'─'.repeat(96)}`);
    console.log(`${pad('SUITE', 34)}${pad('STATUS', 8)}${pad('CHECKS', 8)}${pad('FINDINGS', 10)}SUMMARY`);
    for (const s of report.suites) {
        console.log(`${pad(s.suite, 34)}${pad(`${STATUS_ICON[s.status] || ''}${s.status}`, 8)}${pad(s.checksRun, 8)}${pad(s.findings.length, 10)}${s.summary.slice(0, 140)}`);
    }
    console.log(`${'─'.repeat(96)}`);
    const c = report.counts;
    console.log(`CRITICAL ${c.CRITICAL} · HIGH ${c.HIGH} · MEDIUM ${c.MEDIUM} · LOW ${c.LOW}`);

    const findings = report.suites.flatMap((s) => s.findings);
    const shown = verbose ? findings : findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH');
    if (shown.length) {
        console.log('');
        for (const f of shown) {
            console.log(`${SEV_ICON[f.severity]} [${f.severity}] ${f.title}`);
            console.log(`    ${f.target}`);
            if (f.severity === 'CRITICAL' || f.severity === 'HIGH') console.log(`    ↳ Fix: ${f.remediation}`);
        }
    }
    console.log('');
    console.log(report.passed
        ? '✅ PASS — no CRITICAL/HIGH findings.'
        : `❌ FAIL — ${report.blockingCount} CRITICAL/HIGH finding(s).`);
}

async function main() {
    const { cmd, flags } = parseArgs(process.argv.slice(2));
    const perfai = require('./perfai-security');

    switch (cmd) {
        case 'scan': {
            const report = await perfai.runPerfaiScan({
                mode: 'full',
                repo: typeof flags.repo === 'string' ? flags.repo : 'all',
                offline: Boolean(flags.offline),
                requireLive: Boolean(flags['require-live']),
            });
            if (flags.json) console.log(JSON.stringify(report, null, 2));
            else {
                printReport(report);
                console.log(`Report: ${perfai.REPORT_MD}`);
            }
            return report.passed ? 0 : 1;
        }
        case 'gate': {
            const repo = typeof flags.repo === 'string' ? flags.repo : 'all';
            // writeReport:false so pre-push gates never overwrite the full scan/sweep report on disk.
            const report = await perfai.runPerfaiScan({ mode: 'gate', repo, requireLive: Boolean(flags['require-live']), writeReport: false });
            if (flags.json) {
                console.log(JSON.stringify(report, null, 2));
            } else {
                printReport(report, { verbose: false });
            }
            if (!report.passed) {
                console.error(`\n⛔ PerfAI Security blocked this push: ${report.blockingCount} CRITICAL/HIGH issue(s) in --repo=${repo}.`);
                console.error(`   Full report: node perfai-cli.js scan --repo=${repo}  (last full report: ${perfai.REPORT_MD})`);
                console.error('   Emergency override (use sparingly, fix right after): git push --no-verify');
            }
            return report.passed ? 0 : 1;
        }
        case 'sweep': {
            const res = await perfai.runScheduledPerfaiSweep();
            console.log(JSON.stringify(res, null, 2));
            return 0;
        }
        case 'install-hooks': {
            const results = await perfai.installPrePushHooks();
            for (const r of results) {
                console.log(`${r.ok ? '✅' : '⚠️ '} ${pad(r.action, 10)} ${r.hookPath || r.dir}${r.reason ? ` (${r.reason})` : ''} [--repo=${r.repo}]`);
            }
            return results.every((r) => r.ok || r.action === 'skipped') ? 0 : 1;
        }
        case 'status': {
            const report = perfai.getLatestPerfaiReport();
            if (!report) {
                console.log('No PerfAI report yet. Run: node perfai-cli.js scan');
                return 0;
            }
            const when = new Date(report.generatedAt).toLocaleString('en-US', { timeZone: 'America/New_York' });
            console.log(`Latest report: ${when} ET`);
            printReport(report, { verbose: false });
            return 0;
        }
        default:
            console.log(USAGE);
            return cmd ? 1 : 0;
    }
}

main()
    .then((code) => process.exit(code || 0))
    .catch((e) => {
        console.error(`[PerfAI Security] Error: ${e && e.message ? e.message : e}`);
        process.exit(1);
    });
