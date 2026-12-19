const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const { GoogleGenAI } = require('@google/genai');

const FALLBACK_MODELS = [
    'gemini-helium',
    'gemini-3.8-flash',
    'gemini-flash-latest',
    'gemini-3.5-flash'
];

// ---------------------------------------------------------------------------
// Hard monthly budget safeguard (persistent, auto-rolls over each UTC month)
// ---------------------------------------------------------------------------
const BUDGET_STATE_PATH = path.join(__dirname, 'gemini-budget.json');
const INPUT_USD_PER_MTOK = 0.30;
const OUTPUT_USD_PER_MTOK = 2.50;
const GOOGLE_SEARCH_SURCHARGE_USD = 0.035;
const MIN_CALL_COST_USD = 0.001;

class GeminiBudgetCapError extends Error {
    constructor(message) {
        super(message);
        this.name = 'GeminiBudgetCapError';
        this.isBudgetCap = true;
    }
}

function currentMonthUtc() {
    return new Date().toISOString().slice(0, 7);
}

function getMonthlyBudgetUsd() {
    const parsed = parseFloat(process.env.GEMINI_MONTHLY_BUDGET_USD || '20.00');
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 20;
}

function freshBudgetState() {
    return {
        month: currentMonthUtc(),
        resetAt: new Date().toISOString(),
        monthlyBudgetUsd: getMonthlyBudgetUsd(),
        spentUsd: 0,
        calls: 0,
        byModel: {}
    };
}

function writeBudgetState(state) {
    fs.writeFileSync(BUDGET_STATE_PATH, JSON.stringify(state, null, 2));
}

function readBudgetState() {
    let state = null;
    try {
        state = JSON.parse(fs.readFileSync(BUDGET_STATE_PATH, 'utf8'));
    } catch (_) {
        state = null;
    }
    if (!state || typeof state !== 'object' || state.month !== currentMonthUtc()) {
        state = freshBudgetState();
        writeBudgetState(state);
    }
    state.monthlyBudgetUsd = getMonthlyBudgetUsd();
    state.spentUsd = Number(state.spentUsd) || 0;
    state.calls = Number(state.calls) || 0;
    state.byModel = state.byModel && typeof state.byModel === 'object' ? state.byModel : {};
    return state;
}

function estimateCallCostUsd(res, options) {
    const usage = res && res.usageMetadata;
    let cost;
    if (usage) {
        const promptTokens = Number(usage.promptTokenCount) || 0;
        const candidateTokens = Number(usage.candidatesTokenCount) || 0;
        const thoughtTokens = Number(usage.thoughtsTokenCount) || 0;
        cost = (promptTokens * INPUT_USD_PER_MTOK + (candidateTokens + thoughtTokens) * OUTPUT_USD_PER_MTOK) / 1_000_000;
    } else {
        cost = MIN_CALL_COST_USD;
    }
    const tools = options && options.config && options.config.tools;
    if (Array.isArray(tools) && tools.some((t) => t && t.googleSearch)) {
        cost += GOOGLE_SEARCH_SURCHARGE_USD;
    }
    return cost;
}

function assertWithinMonthlyBudget() {
    const state = readBudgetState();
    const budgetUsd = state.monthlyBudgetUsd;
    if (state.spentUsd >= budgetUsd) {
        const msg = `[Gemini Budget Safeguard] Monthly cap reached ($${state.spentUsd.toFixed(2)} / $${budgetUsd.toFixed(2)})`;
        console.warn(msg);
        throw new GeminiBudgetCapError(msg);
    }
}

function recordSpend(model, costUsd) {
    const state = readBudgetState();
    state.spentUsd = Number((state.spentUsd + costUsd).toFixed(6));
    state.calls += 1;
    const entry = state.byModel[model] || { calls: 0, spentUsd: 0 };
    entry.calls += 1;
    entry.spentUsd = Number(((Number(entry.spentUsd) || 0) + costUsd).toFixed(6));
    state.byModel[model] = entry;
    writeBudgetState(state);
}

function getGeminiMonthlyBudgetStatus() {
    const state = readBudgetState();
    return {
        month: state.month,
        resetAt: state.resetAt,
        monthlyBudgetUsd: state.monthlyBudgetUsd,
        spentUsd: Number(state.spentUsd.toFixed(4)),
        remainingUsd: Number(Math.max(0, state.monthlyBudgetUsd - state.spentUsd).toFixed(4)),
        calls: state.calls,
        capReached: state.spentUsd >= state.monthlyBudgetUsd,
        byModel: state.byModel
    };
}

function resetGeminiMonthlyBudget() {
    const state = freshBudgetState();
    writeBudgetState(state);
    return getGeminiMonthlyBudgetStatus();
}

function getActiveApiKey() {
    const envKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!envKey) {
        throw new Error('Missing GEMINI_API_KEY in mac-daemon/.env');
    }
    return envKey;
}

function isHttpStatus(error, code) {
    return error && (error.status === code || error.code === code ||
        (typeof error.message === 'string' && new RegExp(`\\b${code}\\b`).test(error.message)));
}

async function callGeminiWithRetry(options, retries = 3) {
    const ai = new GoogleGenAI({ apiKey: getActiveApiKey() });

    // Determine model list starting with gemini-helium or requested non-2.x model
    const requestedModel = options.model && !options.model.startsWith('gemini-2.') ? options.model : 'gemini-helium';
    const modelsToTry = [requestedModel, ...FALLBACK_MODELS.filter(m => m !== requestedModel)];

    let lastError = null;
    for (const model of modelsToTry) {
        let attempt = 0;
        while (attempt < retries) {
            try {
                assertWithinMonthlyBudget();
                const res = await ai.models.generateContent({
                    ...options,
                    model: model
                });
                try {
                    recordSpend(model, estimateCallCostUsd(res, options));
                } catch (e) {
                    console.warn('[Gemini Budget Safeguard] Failed to record spend:', e.message);
                }
                return res;
            } catch (error) {
                attempt++;
                lastError = error;

                if (error && error.isBudgetCap) {
                    throw error;
                }

                console.error(`Gemini Error (${model}, attempt ${attempt}/${retries}):`, error.message || error);

                // 401: invalid/revoked key — no model or retry will fix it
                if (isHttpStatus(error, 401)) {
                    console.warn('[Gemini API] 401 Unauthorized — check GEMINI_API_KEY in mac-daemon/.env. Skipping further retries.');
                    throw error;
                }

                // 402 (prepayment credits depleted): do not loop/retry
                if (isHttpStatus(error, 402) || (error.message && error.message.includes('prepayment'))) {
                    console.warn("[Gemini API] Prepayment credits depleted on Google AI Studio. Skipping further model retries.");
                    return null;
                }

                // If 503 (high demand) or 429, try next attempt with backoff
                if (attempt < retries) {
                    await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
                }
            }
        }
        // Try fallback model
        console.log(`Switching to fallback model after exhausting retries on ${model}...`);
    }

    throw lastError;
}

module.exports = {
    callGeminiWithRetry,
    getGeminiMonthlyBudgetStatus,
    resetGeminiMonthlyBudget,
    GeminiBudgetCapError
};
