import { Settings } from './types';
import { CURRENT_SETTINGS_VERSION, DEFAULT_SETTINGS } from './settings';

/**
 * Stored model IDs are rewritten to their current equivalents.
 *
 * Order matters: the narrower pattern in each family must come first, or the
 * general rule swallows it (`gemini-2.5-flash-lite` would become
 * `gemini-3.8-flash` rather than `gemini-3.5-flash-lite`).
 *
 * Ollama models are deliberately absent — those tags name models the user has
 * actually pulled to disk, and rewriting one points at something that isn't
 * there.
 */
const MODEL_MIGRATIONS: [RegExp, string][] = [
	// Anthropic. Only Sonnet 5.5 and Haiku 5.5 are offered, so Opus lands on Sonnet 5.5.
	[/^claude-(3-5-haiku|3-haiku|haiku-)/, 'claude-haiku-5-5'],
	[/^claude-/, 'claude-sonnet-5-5'],

	// OpenAI. Small/cheap tiers land on the mini model, everything else on Luna.
	[/^(gpt-.*-(mini|nano)|gpt-.*-(mini|nano)-.*|o\d-mini)/, 'gpt-5.4-mini'],
	[/^(gpt-|o\d)/, 'gpt-6-luna'],

	// Gemini. Lite tier keeps its tier.
	[/^gemini-.*(lite|flash-8b)/, 'gemini-3.5-flash-lite'],
	[/^gemini-/, 'gemini-3.8-flash'],
];

/** Embedding models are versioned separately from chat models. */
const EMBEDDING_MIGRATIONS: [RegExp, string][] = [
	// text-embedding-004 was shut down 2026-01-14. The @768 variant keeps the
	// same vector width, so stored embeddings stay valid.
	[/^text-embedding-004$/, 'gemini-embedding-001@768'],
	[/^embedding-001$/, 'gemini-embedding-001@768'],
];

const CHAT_MODEL_KEYS = [
	'claudeModel',
	'openaiModel',
	'geminiModel',
] as const;

/**
 * v9: each listed model replaced by its successor. Exact IDs only, so a model
 * typed in by hand stays, and each move is at the same price or lower.
 * `gemini-3.5-flash-lite` is left alone: it is a deliberate cost choice.
 */
const V9_SUCCESSORS: [typeof CHAT_MODEL_KEYS[number], string, string][] = [
	['claudeModel', 'claude-sonnet-5', 'claude-sonnet-5-5'],
	['claudeModel', 'claude-haiku-4-5', 'claude-haiku-5-5'],
	['geminiModel', 'gemini-3.6-flash', 'gemini-3.8-flash'],
];

/** Smart Search was removed in 0.7.0; its stored settings are dropped. */
const REMOVED_SMART_SEARCH_KEYS = [
	'useSeparateSmartSearchModel',
	'smartSearchProvider',
	'smartSearchClaudeModel',
	'smartSearchOpenaiModel',
	'smartSearchGeminiModel',
	'smartSearchOllamaModel',
	'smartSearchEffort',
] as const;

function migrateId(value: string, rules: [RegExp, string][]): string {
	for (const [pattern, replacement] of rules) {
		if (pattern.test(value)) return replacement;
	}
	return value;
}

/**
 * Stored settings over the defaults. Agents may add to the graph by default
 * only on a new install: one that stored settings before the choice existed
 * never made it, so it stays off there.
 */
export function withDefaults(stored?: Partial<Settings> | null): Settings {
	return { ...DEFAULT_SETTINGS, ...(stored ? { mcpGraphWrites: false } : {}), ...stored };
}

export interface MigrationResult {
	settings: Settings;
	changed: boolean;
	notes: string[];
}

/**
 * Bring persisted settings up to the current version.
 *
 * `loadSettings` merges stored settings over DEFAULT_SETTINGS, which means a
 * `settingsVersion` absent from disk is filled in from the defaults and looks
 * current. The stored version must therefore be read from the raw data and
 * passed in, not taken off the merged object.
 */
export function migrateSettings(settings: Settings, storedVersion: number): MigrationResult {
	const notes: string[] = [];
	const next = { ...settings };

	// v1: extractionMode was renamed.
	const mode = next.extractionMode as string;
	if (mode === 'simple') {
		next.extractionMode = 'standard';
		notes.push('extractionMode: simple → standard');
	} else if (mode === 'advanced' || mode === 'maximum') {
		next.extractionMode = 'thorough';
		notes.push(`extractionMode: ${mode} → thorough`);
	}

	// v2: July 2026 model IDs. Version-gated so a later deliberate choice of an
	// older model is not clobbered on every load.
	if (storedVersion < 2) {
		for (const key of CHAT_MODEL_KEYS) {
			const before = next[key];
			if (!before) continue;
			const after = migrateId(before, MODEL_MIGRATIONS);
			if (after !== before) {
				next[key] = after;
				notes.push(`${key}: ${before} → ${after}`);
			}
		}

		const beforeEmbedding = next.embeddingModel;
		if (beforeEmbedding) {
			const afterEmbedding = migrateId(beforeEmbedding, EMBEDDING_MIGRATIONS);
			if (afterEmbedding !== beforeEmbedding) {
				next.embeddingModel = afterEmbedding;
				notes.push(`embeddingModel: ${beforeEmbedding} → ${afterEmbedding}`);
			}
		}
	}

	// v3: the single shared API key becomes a per-provider map, so a
	// cross-provider Smart Search stopped sending the wrong one. The old value is
	// attributed to the provider it was actually entered for.
	if (storedVersion < 3) {
		const keys = { ...(next.apiKeys ?? {}) };
		if (next.apiKey && !keys[next.apiProvider]) {
			keys[next.apiProvider] = next.apiKey;
			notes.push(`apiKeys.${next.apiProvider}: seeded from the shared key`);
		}
		next.apiKeys = keys;
	}

	// v4 added the vault write-back settings. No step here on purpose: they are
	// purely additive, so loadSettings' merge over DEFAULT_SETTINGS fills them in
	// with the off-by-default values. The version still moves, which is what
	// records that an older install was seen.
	// v5 likewise adds analysis exclusions through DEFAULT_SETTINGS, preserving
	// the existing graph and hashes without re-analysis or cleanup.

	// v6: GPT-6 Luna replaces GPT-5.6 Luna. Only that exact ID moves: the mini
	// tier is a deliberate cost choice and stays put.
	if (storedVersion < 6 && next.openaiModel === 'gpt-5.6-luna') {
		next.openaiModel = 'gpt-6-luna';
		notes.push('openaiModel: gpt-5.6-luna → gpt-6-luna');
	}

	// v6: Smart Search is gone. Not version-gated: deleting keys that are
	// already absent is a no-op, and a settings file restored from an older
	// backup should still come out clean.
	const raw = next as unknown as Record<string, unknown>;
	for (const key of REMOVED_SMART_SEARCH_KEYS) {
		if (key in raw) {
			delete raw[key];
			notes.push(`${key}: removed (Smart Search was replaced by Advanced search)`);
		}
	}

	// v7 adds mcpGraphWrites (see withDefaults) and the release-notes settings
	// through DEFAULT_SETTINGS, like v4 and v5. An empty lastSeenVersion is how an
	// install that predates release notes is recognized.

	// v8 adds literature controls only; credentials never enter data.json.
	next.literatureContactEmail = typeof next.literatureContactEmail === 'string' ? next.literatureContactEmail.trim() : '';
	next.literaturePageSize = [10, 20, 50].includes(next.literaturePageSize) ? next.literaturePageSize : 20;

	// v9: Claude Sonnet 5.5, Claude Haiku 5.5 and Gemini 3.8 Flash replace the
	// models they succeed. Version-gated, like v2, so choosing an older model
	// again later is respected.
	if (storedVersion < 9) {
		for (const [key, from, to] of V9_SUCCESSORS) {
			if (next[key] === from) {
				next[key] = to;
				notes.push(`${key}: ${from} → ${to}`);
			}
		}
	}

	next.settingsVersion = CURRENT_SETTINGS_VERSION;

	const changed = notes.length > 0 || storedVersion !== CURRENT_SETTINGS_VERSION;
	return { settings: next, changed, notes };
}
