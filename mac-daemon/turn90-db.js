'use strict';

/**
 * Shared Turn90 evaluation DB access (Supabase Postgres, schema first_shift).
 * Enabled only when TURN90_DATABASE_URL is set; callers fall back to local SQLite otherwise.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

let pool = null;

function isPostgresEnabled() {
    return Boolean(process.env.TURN90_DATABASE_URL);
}

function getPool() {
    if (!isPostgresEnabled()) throw new Error('[Turn90 DB] TURN90_DATABASE_URL is not set');
    if (!pool) {
        const { Pool } = require('pg');
        pool = new Pool({
            connectionString: process.env.TURN90_DATABASE_URL,
            ssl: { rejectUnauthorized: false },
            max: 3,
            idleTimeoutMillis: 15000,
        });
        pool.on('error', (err) => console.error('[Turn90 DB] idle client error:', err.message));
    }
    return pool;
}

/** Run a parameterized query; returns the result rows array. */
async function queryTurn90(sql, params = []) {
    const res = await getPool().query(sql, params);
    return res.rows;
}

/** Close the pool (for one-off scripts / tests). */
async function closeTurn90Pool() {
    if (pool) {
        const p = pool;
        pool = null;
        await p.end();
    }
}

module.exports = { queryTurn90, isPostgresEnabled, closeTurn90Pool };
