'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const FALLBACK_DIRS = [
    '/Users/justinevans/.local/share/daily-planner/uploads',
    '/Users/justinevans/Desktop/Turn90/pipelines/supervision-report',
];

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
    Atomics.wait(sleepBuf, 0, 0, ms);
}

function isDatalessError(err) {
    return Boolean(err && (err.errno === -11 || /system error -11/i.test(String(err.message || ''))));
}

function materializeIcloudFile(filePath, timeoutMs = 15000) {
    try {
        execFileSync('/usr/bin/brctl', ['download', filePath], { timeout: timeoutMs, stdio: 'ignore' });
    } catch {
        // Best-effort trigger; caller retries read/append
    }
}

function readFileSafe(filePath, encoding = null) {
    const opts = encoding || undefined;
    try {
        return fs.readFileSync(filePath, opts);
    } catch (err) {
        if (!isDatalessError(err)) throw err;
        materializeIcloudFile(filePath);
        let lastErr = err;
        for (let i = 0; i < 40; i++) {
            sleepSync(300);
            try {
                return fs.readFileSync(filePath, opts);
            } catch (e) {
                if (!isDatalessError(e)) throw e;
                lastErr = e;
            }
        }
        const base = path.basename(filePath);
        for (const dir of FALLBACK_DIRS) {
            const candidate = path.join(dir, base);
            if (candidate !== filePath && fs.existsSync(candidate)) {
                return fs.readFileSync(candidate, opts);
            }
        }
        throw lastErr;
    }
}

function appendFileSafe(filePath, content) {
    try {
        fs.appendFileSync(filePath, content);
        return;
    } catch (err) {
        if (!isDatalessError(err)) throw err;
        materializeIcloudFile(filePath);
        let lastErr = err;
        for (let i = 0; i < 30; i++) {
            sleepSync(300);
            try {
                fs.appendFileSync(filePath, content);
                return;
            } catch (e) {
                if (!isDatalessError(e)) throw e;
                lastErr = e;
            }
        }
        throw lastErr;
    }
}

module.exports = {
    isDatalessError,
    materializeIcloudFile,
    readFileSafe,
    appendFileSafe,
};
