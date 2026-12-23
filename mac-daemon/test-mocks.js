'use strict';

/**
 * Shared in-memory mocks for mac-daemon unit tests (no network, no live Supabase / Slack / Trello).
 *  - createMockSupabase(): chainable PostgREST-ish query builder over in-memory tables, with an ops log.
 *  - createMockSlack(): records chat.postMessage / chat.update / filesUploadV2 calls.
 *  - stubModule(relPath, exports): pre-populate require.cache so later require()s get the stub.
 */

const path = require('path');
const crypto = require('crypto');

// Keep test runs out of the live supervision log (data/approval-decisions.jsonl).
if (!process.env.APPROVAL_AUDIT_DIR) {
    process.env.APPROVAL_AUDIT_DIR = require('fs').mkdtempSync(path.join(require('os').tmpdir(), 'approval-audit-'));
}

function getPath(row, col) {
    const m = /^([a-z_]+)->>([A-Za-z0-9_]+)$/.exec(col);
    if (m) {
        const v = (row[m[1]] || {})[m[2]];
        return v === undefined || v === null ? null : String(v);
    }
    return row[col];
}

function createMockSupabase(initial = {}) {
    const tables = {};
    for (const [name, rows] of Object.entries(initial)) tables[name] = rows.map((r) => JSON.parse(JSON.stringify(r)));
    const ops = [];

    function from(table) {
        if (!tables[table]) tables[table] = [];
        const state = { table, action: 'select', filters: [], payload: null, limitN: null, order: null, returning: false, single: false };
        const builder = {
            select() {
                if (state.action === 'select') state.action = 'select';
                else state.returning = true;
                return builder;
            },
            insert(rows) {
                state.action = 'insert';
                state.payload = Array.isArray(rows) ? rows : [rows];
                return builder;
            },
            update(patch) {
                state.action = 'update';
                state.payload = patch;
                return builder;
            },
            eq(col, val) {
                state.filters.push((r) => {
                    const v = getPath(r, col);
                    return col.includes('->>') ? v === (val === null ? null : String(val)) : v === val;
                });
                return builder;
            },
            neq(col, val) {
                state.filters.push((r) => getPath(r, col) !== val);
                return builder;
            },
            in(col, vals) {
                state.filters.push((r) => vals.includes(getPath(r, col)));
                return builder;
            },
            not(col, op, val) {
                const list = String(val).replace(/^\(|\)$/g, '').split(',');
                state.filters.push((r) => !list.includes(getPath(r, col)));
                return builder;
            },
            gte(col, val) {
                state.filters.push((r) => getPath(r, col) !== undefined && getPath(r, col) !== null && String(getPath(r, col)) >= String(val));
                return builder;
            },
            lt(col, val) {
                state.filters.push((r) => getPath(r, col) !== undefined && getPath(r, col) !== null && String(getPath(r, col)) < String(val));
                return builder;
            },
            contains(col, obj) {
                state.filters.push((r) => Object.entries(obj).every(([k, v]) => (r[col] || {})[k] === v));
                return builder;
            },
            order(col, { ascending = true } = {}) {
                state.order = { col, ascending };
                return builder;
            },
            limit(n) {
                state.limitN = n;
                return builder;
            },
            maybeSingle() {
                state.single = true;
                return builder;
            },
            single() {
                state.single = true;
                return builder;
            },
            then(resolve, reject) {
                try {
                    resolve(run());
                } catch (e) {
                    reject(e);
                }
            },
        };
        function matching() {
            let rows = tables[table].filter((r) => state.filters.every((f) => f(r)));
            if (state.order) {
                const { col, ascending } = state.order;
                rows = rows.slice().sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (ascending ? 1 : -1));
            }
            if (state.limitN != null) rows = rows.slice(0, state.limitN);
            return rows;
        }
        function run() {
            const clone = (x) => JSON.parse(JSON.stringify(x));
            if (state.action === 'insert') {
                const rows = state.payload.map((r) => ({ id: r.id || crypto.randomUUID(), ...clone(r) }));
                tables[table].push(...rows);
                ops.push({ table, action: 'insert', rows: clone(rows) });
                return { data: clone(rows), error: null };
            }
            if (state.action === 'update') {
                const rows = matching();
                for (const r of rows) Object.assign(r, clone(state.payload));
                ops.push({ table, action: 'update', ids: rows.map((r) => r.id), patch: clone(state.payload) });
                return { data: clone(rows), error: null };
            }
            const rows = matching();
            if (state.single) return { data: rows[0] ? clone(rows[0]) : null, error: null };
            return { data: clone(rows), error: null };
        }
        return builder;
    }

    return {
        from,
        tables,
        ops,
        channel: () => ({ on() { return this; }, subscribe() { return this; } }),
    };
}

function createMockSlack() {
    const calls = [];
    let n = 0;
    const ts = () => `1766000000.${String(++n).padStart(6, '0')}`;
    return {
        calls,
        chat: {
            postMessage: async (args) => {
                calls.push({ method: 'chat.postMessage', ...args });
                return { ok: true, ts: ts(), channel: args.channel };
            },
            update: async (args) => {
                calls.push({ method: 'chat.update', ...args });
                return { ok: true, ts: args.ts, channel: args.channel };
            },
        },
        filesUploadV2: async (args) => {
            calls.push({ method: 'filesUploadV2', ...args });
            return { ok: true };
        },
        conversations: { open: async () => ({ channel: { id: 'D_TEST' } }) },
    };
}

function stubModule(relPath, exportsObj, baseDir = __dirname) {
    const resolved = relPath.startsWith('.') ? require.resolve(path.join(baseDir, relPath)) : require.resolve(relPath, { paths: [baseDir] });
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj, children: [], paths: [] };
    return resolved;
}

/** Minimal assertion helpers with a pass/fail tally. */
function createHarness(name) {
    const results = [];
    return {
        results,
        check(label, cond, detail = '') {
            results.push({ label, ok: Boolean(cond), detail });
            console.log(`${cond ? '  ✅ PASS' : '  ❌ FAIL'} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
        },
        async test(label, fn) {
            console.log(`\n▶ ${label}`);
            try {
                await fn();
            } catch (e) {
                results.push({ label: `${label} (threw)`, ok: false, detail: e.stack || e.message });
                console.log(`  ❌ FAIL ${label} threw: ${e.stack || e.message}`);
            }
        },
        finish() {
            const failed = results.filter((r) => !r.ok);
            console.log(`\n${name}: ${results.length - failed.length}/${results.length} assertions passed${failed.length ? ` · ${failed.length} FAILED` : ''}`);
            process.exitCode = failed.length ? 1 : 0;
            return failed.length === 0;
        },
    };
}

module.exports = { createMockSupabase, createMockSlack, stubModule, createHarness };
