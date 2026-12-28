import { Settings } from './types';
import { DEFAULT_EFFORT } from './extraction/providers/effort';
import { DEFAULT_GRAPH_DISPLAY } from './graph/display';

/**
 * Bumped whenever a migration step is added. See src/settings-migration.ts.
 * 1 = pre-versioning (extractionMode rename only)
 * 2 = July 2026 model IDs + effort levels
 * 3 = per-provider API keys
 * 4 = vault write-back settings (additive: defaults fill themselves in)
 * 5 = analysis exclusions (additive)
 * 6 = Smart Search removed (its keys deleted); gpt-5.6-luna -> gpt-6-luna;
 *     agent access settings (additive)
 * 7 = agents adding extractions to the graph; release notes after updates
 *     (both additive)
 * 8 = literature search controls (additive; credentials stay outside settings)
 */
export const CURRENT_SETTINGS_VERSION = 9;

// The model catalog and the provider/model/key resolver now live with the
// provider adapters. Re-exported here so existing importers keep working.
export {
	MODEL_OPTIONS,
	resolveModelConfig,
} from './extraction/providers/models';

export const DEFAULT_SETTINGS: Settings = {
	literatureContactEmail: '',
	literaturePageSize: 20,
	apiProvider: 'claude',
	apiKey: '',
	apiKeys: {},
	claudeModel: 'claude-sonnet-5-5',
	openaiModel: 'gpt-6-luna',
	geminiModel: 'gemini-3.8-flash',
	deepseekModel: 'deepseek-flash',
	ollamaModel: 'gpt-oss:20b',
	ollamaHost: 'http://localhost:11434',
	localApiStyle: 'ollama',
	extractionMode: 'standard',
	extractionEffort: DEFAULT_EFFORT,
	autoAnalyzeOnSave: false,
	reviewAfterVaultAnalysis: false,
	autoCorrectRelationships: false,
	excludedPatterns: [],
	respectObsidianExcludedFiles: false,
	// View settings
	openGraphInMain: false,
	graphMinDegree: 0,
	graphShowNotes: true,
	graphDisplay: DEFAULT_GRAPH_DISPLAY,
	// Embedding-based resolution (opt-in)
	enableEmbeddings: false,
	embeddingProvider: 'openai',
	embeddingApiKey: '',
	embeddingModel: 'text-embedding-3-small',
	embeddingHost: '',
	embeddingLocalApiStyle: 'ollama',
	resolutionThresholdHigh: 0.90,
	resolutionThresholdLow: 0.80,
	enableLLMVerification: true,
	// Vault write-back (opt-in)
	enableEntityNotes: false,
	entityFolder: 'Entities',
	writeRelationshipsSection: true,
	enableRelatedWriteback: false,
	relatedPropertyName: 'related',
	// Agent access (off by default)
	mcpEnabled: false,
	mcpPort: 27180,
	mcpGraphWrites: true,
	mcpDreaming: false,
	dreamModel: 'terra',
	codexPath: '',
	mcpPdfConversion: false,
	mcpNodePath: 'node',
	mcpToken: '',
	showReleaseNotes: true,
	lastSeenVersion: '',
	settingsVersion: CURRENT_SETTINGS_VERSION,
};

// Default embedding dimensions (OpenAI text-embedding-3-small)
export const DEFAULT_EMBEDDING_DIMENSIONS = 1536;

// Embedding model options per provider
export const EMBEDDING_MODEL_OPTIONS = {
	openai: [
		{ id: 'text-embedding-3-small', name: 'text-embedding-3-small (1536 dims)', dimensions: 1536 },
		{ id: 'text-embedding-3-large', name: 'text-embedding-3-large (3072 dims)', dimensions: 3072 },
		{ id: 'text-embedding-ada-002', name: 'text-embedding-ada-002 (1536 dims)', dimensions: 1536 },
	],
	gemini: [
		// text-embedding-004 was shut down 2026-01-14. The @768 variant is the
		// default because it matches the old vector width — so a migrated
		// install keeps its stored embeddings — and because 3072 dims is 12 KB
		// per node, which is 60 MB for a 5,000-node vault inside a synced
		// .obsidian folder.
		{
			id: 'gemini-embedding-001@768',
			name: 'gemini-embedding-001 (768 dims)',
			dimensions: 768,
			apiModel: 'gemini-embedding-001',
			outputDimensionality: 768,
		},
		{
			id: 'gemini-embedding-001@1536',
			name: 'gemini-embedding-001 (1536 dims)',
			dimensions: 1536,
			apiModel: 'gemini-embedding-001',
			outputDimensionality: 1536,
		},
		{
			id: 'gemini-embedding-001',
			name: 'gemini-embedding-001 (3072 dims, largest)',
			dimensions: 3072,
			apiModel: 'gemini-embedding-001',
		},
	],
	ollama: [
		{ id: 'nomic-embed-text', name: 'nomic-embed-text (768 dims)', dimensions: 768 },
		{ id: 'mxbai-embed-large', name: 'mxbai-embed-large (1024 dims)', dimensions: 1024 },
		{ id: 'all-minilm', name: 'all-minilm (384 dims)', dimensions: 384 },
	],
};

interface EmbeddingModelOption {
	id: string;
	name: string;
	dimensions: number;
	/** Wire model name, when it differs from the catalogue id. */
	apiModel?: string;
	/** Matryoshka truncation length, when narrower than the model's native width. */
	outputDimensionality?: number;
}

function findEmbeddingModel(provider: string, model: string): EmbeddingModelOption | undefined {
	const providerOptions = EMBEDDING_MODEL_OPTIONS[
		provider as keyof typeof EMBEDDING_MODEL_OPTIONS
	] as EmbeddingModelOption[] | undefined;
	return providerOptions?.find(m => m.id === model);
}

/**
 * Get embedding dimensions for a given provider and model.
 */
export function getEmbeddingDimensions(provider: string, model: string): number {
	return findEmbeddingModel(provider, model)?.dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
}

/**
 * Catalogue ids can encode a truncation width (`gemini-embedding-001@768`),
 * which is not a model name the API knows. Resolve to what goes on the wire.
 */
export function getEmbeddingRequestConfig(
	provider: string,
	model: string
): { apiModel: string; outputDimensionality?: number } {
	const option = findEmbeddingModel(provider, model);
	return {
		apiModel: option?.apiModel ?? model,
		outputDimensionality: option?.outputDimensionality,
	};
}
