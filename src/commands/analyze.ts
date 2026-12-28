import { Notice, MarkdownView, TFile } from 'obsidian';
import SimpleGraphBuilderPlugin from '../main';
import type { OntologyExtractionResult, ResolutionStats, Settings } from '../types';
import { loadHashes, updateHashes, computeNoteHashes, computeHash, hasNoteChangedByHashes, upgradeLegacyHash, updateNoteHash, removeNoteHash, clearHashes, getNoteHash } from '../graph/hashes';
import { mergeExtractionIntoCache, mergeExtractionIntoCacheWithResolution, mergeNoteLayerIntoCache, removeNoteFromCache, commonRelationshipVerbs } from '../graph/merge';
import { stripFrontmatter } from '../sync/note-content';
import { nodesTouchedBy, syncNoteWriteback, deleteEntityNote, clearRelatedProperty } from '../sync';
import { getAnalysisEligibility, reportAnalysisUnavailable } from '../analysis/exclusions';
import { truncateContent } from '../extraction/prompts';
import { extractOntologyChunked, settingsToExtractionOptions, ExtractionError } from '../extraction/llm-client';
import { ConfirmModal } from '../ui/confirm-modal';
import { getExtractionConfigError } from '../extraction/providers/models';
import { reviewNextRelationships } from '../analysis/relationship-review';
import type { RelationshipReview } from '../analysis/relationship-review';

// Vault analysis state (encapsulated to avoid module-level mutable variables)
const vaultAnalysisState = {
	isRunning: false,
	isCancelled: false,
};

/** Without a provider, analysis is still possible in a connected AI app: offer the request to paste there. */
function offerAgentRequest(plugin: SimpleGraphBuilderPlugin, configError: string, request: string): void {
	if (!plugin.mcp?.supported) {
		new Notice(configError);
	} else if (!plugin.settings.mcpEnabled || !plugin.settings.mcpGraphWrites) {
		new Notice('Connect an AI app such as ChatGPT Desktop or Claude Desktop under Settings → Simple Graph Builder → AI apps and let agents add to the graph, or add an API key there.', 10000);
	} else {
		new ConfirmModal(plugin.app, 'Obsidian has no API key to analyze with, but your connected AI app can do it. Copy a request to paste there?', async () => {
			await navigator.clipboard.writeText(request);
			new Notice('Request copied. Paste it in your AI app.');
		}).open();
	}
}

export async function analyzeCurrentNote(plugin: SimpleGraphBuilderPlugin): Promise<void> {
	const activeView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	if (!activeView?.file) {
		new Notice('No active note to analyze');
		return;
	}

	const file = activeView.file;

	const eligibility = getAnalysisEligibility(plugin, file);
	if (eligibility.status !== 'allowed') {
		new Notice(eligibility.reason);
		return;
	}

	const content = await plugin.app.vault.read(file);
	// Frontmatter is neither analyzed nor hashed: it holds tags and the plugin's
	// own `related:` property, not prose the model should read.
	const body = stripFrontmatter(content).body;

	// Check if content is too short
	if (body.trim().length < 50) {
		new Notice('Note is too short to analyze');
		return;
	}

	// Check if note has changed
	const hashes = await loadHashes(plugin);
	const noteHashes = computeNoteHashes(content);

	if (!hasNoteChangedByHashes(hashes, file.path, noteHashes)) {
		// Recognized by its pre-0.6 whole-file hash: record the body hash now, or
		// the next frontmatter edit would make this note look changed.
		if (upgradeLegacyHash(hashes, file.path, noteHashes)) {
			await updateHashes(plugin, h => upgradeLegacyHash(h, file.path, noteHashes));
		}
		new Notice('Note has not changed since last analysis');
		return;
	}

	// Check API configuration
	const configError = getExtractionConfigError(plugin.settings);
	if (configError) {
		offerAgentRequest(plugin, configError, `Analyze the note "${file.path}" in my Obsidian vault "${plugin.app.vault.getName()}" and add it to the graph.`);
		return;
	}

	// Show loading notice (timeout 0 = persistent until hidden)
	const loadingNotice = new Notice(`Analyzing "${file.basename}"...`, 0);

	try {
		// Get existing node names for context (O(1) via cache)
		const existingNodeNames = plugin.graphCache.getExistingNodeNames();

		// Use chunked extraction for better handling of long notes
		const truncatedContent = truncateContent(body);
		const options = settingsToExtractionOptions(plugin.settings);
		const mode = plugin.settings.extractionMode || 'standard';
		const { result, chunkCount } = await extractOntologyChunked(options, truncatedContent, existingNodeNames, mode, commonRelationshipVerbs(plugin.graphCache));

		// Hide loading notice
		loadingNotice.hide();

		const { nodesAdded, nodesMerged, relationshipsAdded, linksAdded, resolutionStats: stats } =
			await applyExtraction(plugin, file, content, result, { replace: truncatedContent === body });

		// Build resolution stats info
		let resolutionInfo = '';
		if (stats) {
			const resolvedParts: string[] = [];
			if (stats.cached > 0) resolvedParts.push(`${stats.cached} cached`);
			if (stats.exact > 0) resolvedParts.push(`${stats.exact} exact`);
			if (stats.alias > 0) resolvedParts.push(`${stats.alias} alias`);
			if (stats.embeddingHigh > 0) resolvedParts.push(`${stats.embeddingHigh} embedding`);
			if (stats.embeddingVerified > 0) resolvedParts.push(`${stats.embeddingVerified} verified`);
			if (resolvedParts.length > 0) {
				resolutionInfo = `\nResolution: ${resolvedParts.join(', ')}`;
			}
		}

		// Build success message
		const parts: string[] = [];
		if (nodesAdded > 0) {
			parts.push(`${nodesAdded} nodes`);
		}
		if (nodesMerged > 0) {
			parts.push(`${nodesMerged} merged`);
		}
		if (relationshipsAdded > 0) {
			parts.push(`${relationshipsAdded} relationships`);
		}
		if (linksAdded > 0) {
			parts.push(`${linksAdded} links`);
		}

		// Also show total extracted (even if merged with existing)
		const totalNodes = result.nodes.length;
		const totalRels = result.relationships.length;
		const chunkInfo = chunkCount > 1 ? ` in ${chunkCount} chunks` : '';

		if (parts.length > 0) {
			new Notice(`Added: ${parts.join(', ')}\n(Extracted: ${totalNodes} nodes, ${totalRels} relationships${chunkInfo})${resolutionInfo}`);
		} else if (totalNodes > 0 || totalRels > 0) {
			new Notice(`Extracted ${totalNodes} nodes, ${totalRels} relationships${chunkInfo} (all merged with existing)${resolutionInfo}`);
		} else {
			new Notice('No entities or relationships found in this note');
		}

		// Update status bar
		plugin.updateStatusBar();
	} catch (error) {
		// Hide loading notice
		loadingNotice.hide();

		console.error('Analysis failed:', error);
		const err = error as Error & ExtractionError;

		if (err.type === 'rate_limit') {
			new Notice('Rate limit exceeded. Please wait a moment and try again.', 5000);
		} else if (err.type === 'config_error') {
			new Notice(err.message, 5000);
		} else if (err.type === 'parse_error') {
			new Notice('Failed to parse the response. Please try again.', 5000);
		} else if (err.type === 'api_error') {
			new Notice(`API error: ${err.message}`, 5000);
		} else {
			new Notice(`Analysis failed: ${err.message}`, 5000);
		}
	}
}

/**
 * Merge one note's extraction into the graph: its entities and relationships,
 * its note layer, and the vault write-back when that is on. The extracted
 * relationships and the matching note hash are persisted together.
 *
 * Shared by the analyze commands and by results agents submit over MCP.
 */
export async function applyExtraction(
	plugin: SimpleGraphBuilderPlugin,
	file: TFile,
	content: string,
	result: OntologyExtractionResult,
	options: { replace: boolean; settings?: Settings },
): Promise<{ nodesAdded: number; nodesMerged: number; relationshipsAdded: number; linksAdded: number; resolutionStats?: ResolutionStats }> {
	const settings = options.settings ?? plugin.settings;
	const path = file.path;
	const bodyHash = computeHash(stripFrontmatter(content).body);
	const extraction = { bodyHash, replace: options.replace };
	const checkCurrent = async () => {
		const latest = await plugin.app.vault.read(file);
		if (file.path !== path || plugin.app.vault.getAbstractFileByPath(path) !== file ||
			computeHash(stripFrontmatter(latest).body) !== bodyHash) {
			throw new Error('The note changed during analysis. Analyze it again to use the latest text.');
		}
	};
	const before = settings.enableEntityNotes ? nodesTouchedBy(plugin, path) : [];
	let nodesAdded: number;
	let nodesMerged = 0;
	let relationshipsAdded: number;
	let resolutionStats: ResolutionStats | undefined;

	// Merge results into graph cache with resolution if embeddings enabled
	if (settings.enableEmbeddings) {
		const mergeResult = await mergeExtractionIntoCacheWithResolution(plugin.graphCache, path, result, settings, extraction, checkCurrent);
		nodesAdded = mergeResult.nodesAdded;
		nodesMerged = mergeResult.nodesMerged;
		relationshipsAdded = mergeResult.relationshipsAdded;
		resolutionStats = mergeResult.resolutionStats;
	} else {
		await checkCurrent();
		const mergeResult = mergeExtractionIntoCache(plugin.graphCache, path, result, extraction);
		nodesAdded = mergeResult.nodesAdded;
		relationshipsAdded = mergeResult.relationshipsAdded;
	}

	// Build the note layer: a NOTE node, its `mentions` edges, and `links to`
	// edges for its [[wikilinks]]
	const linksAdded = mergeNoteLayerIntoCache(plugin.graphCache, plugin.app, file, content);
	plugin.graphChanged();
	await plugin.graphCache.flush({ file, hash: bodyHash });

	// Mirror the result into the vault as real links, when enabled. Ordering
	// against the hash update does not matter: hashes cover the body only, so
	// the frontmatter this writes is invisible to change detection.
	await syncNoteWriteback(plugin, file, before);

	return { nodesAdded, nodesMerged, relationshipsAdded, linksAdded, resolutionStats };
}

/**
 * Remove the current note from the knowledge graph.
 */
export async function removeCurrentNoteFromGraph(plugin: SimpleGraphBuilderPlugin): Promise<void> {
	const activeView = plugin.app.workspace.getActiveViewOfType(MarkdownView);
	if (!activeView?.file) {
		new Notice('No active note');
		return;
	}

	const file = activeView.file;

	if (plugin.imports?.isImported(file.path)) {
		new Notice('This page belongs to an imported med-lit project. Remove the import in settings instead.');
		return;
	}

	// Entities this note was the last source for lose their entity note too, so
	// removing a note from the graph also removes what it put in the vault.
	const orphaned = plugin.graphCache
		.getNodesBySourceNote(file.path)
		.filter(node => node.sourceNotes.length === 1);

	const { nodesRemoved, edgesRemoved } = removeNoteFromCache(plugin.graphCache, file.path);
	plugin.graphChanged();

	if (nodesRemoved > 0 || edgesRemoved > 0) {
		try {
			await clearRelatedProperty(plugin, file);
			for (const node of orphaned) await deleteEntityNote(plugin, node);
		} catch (error) {
			console.error('Simple Graph Builder: could not clean up written links', error);
		}
	}

	// The record goes either way, so the note can be analyzed again. A note
	// whose analysis found nothing has a record but no graph data, and keeping
	// the record would leave it marked analyzed for good.
	const hadRecord = await updateHashes(plugin, hashes => removeNoteHash(hashes, file.path));

	if (nodesRemoved > 0 || edgesRemoved > 0) {
		new Notice(`Removed "${file.basename}" from graph (${nodesRemoved} nodes, ${edgesRemoved} edges)`);
		plugin.updateStatusBar();
	} else if (hadRecord) {
		new Notice(`"${file.basename}" had no graph data, so its analysis record was cleared`);
	} else {
		new Notice(`"${file.basename}" was never analyzed`);
	}
}

/**
 * Clear all graph data and analysis history.
 */
export async function clearAllGraphData(plugin: SimpleGraphBuilderPlugin): Promise<void> {
	plugin.graphCache.clear();
	plugin.graphChanged();
	await plugin.graphCache.flush();
	await clearHashes(plugin);
	new Notice('All graph data cleared');
	plugin.updateStatusBar();
}

/**
 * Analyze a single file (used by vault analysis and auto-analysis).
 * Returns true if analysis was successful, false otherwise.
 *
 * `hashes` is a snapshot to check against. What changes -- a new record, an
 * upgraded legacy one -- goes to data.json through the queue as it happens,
 * and into the snapshot too, so the caller never saves the snapshot itself.
 */
export async function analyzeFile(
	plugin: SimpleGraphBuilderPlugin,
	file: TFile,
	hashes: { hashes: Array<{ path: string; hash: string; analyzedAt: number }> },
	options?: { skipUnchanged?: boolean }
): Promise<{ success: boolean; skipped: boolean; excluded?: boolean; unavailable?: boolean; nodesAdded: number; nodesMerged: number; relationshipsAdded: number; error?: string }> {
	const { skipUnchanged = true } = options ?? {};

	try {
		const eligibility = getAnalysisEligibility(plugin, file);
		if (eligibility.status !== 'allowed') {
			return {
				success: false, skipped: false,
				excluded: eligibility.status === 'excluded',
				unavailable: eligibility.status === 'unavailable',
				nodesAdded: 0, nodesMerged: 0, relationshipsAdded: 0,
				error: eligibility.status === 'unavailable' ? eligibility.reason : undefined,
			};
		}
		const content = await plugin.app.vault.read(file);
		const body = stripFrontmatter(content).body;

		// Check if content is too short
		if (body.trim().length < 50) {
			return { success: false, skipped: true, nodesAdded: 0, nodesMerged: 0, relationshipsAdded: 0 };
		}

		// Check if note has changed
		const noteHashes = computeNoteHashes(content);
		if (skipUnchanged && !hasNoteChangedByHashes(hashes, file.path, noteHashes)) {
			if (upgradeLegacyHash(hashes, file.path, noteHashes)) {
				await updateHashes(plugin, h => upgradeLegacyHash(h, file.path, noteHashes));
			}
			return { success: false, skipped: true, nodesAdded: 0, nodesMerged: 0, relationshipsAdded: 0 };
		}

		// Get existing node names for context
		const existingNodeNames = plugin.graphCache.getExistingNodeNames();

		// Use chunked extraction
		const truncatedContent = truncateContent(body);
		const extractionOptions = settingsToExtractionOptions(plugin.settings);
		const mode = plugin.settings.extractionMode || 'standard';
		const { result } = await extractOntologyChunked(extractionOptions, truncatedContent, existingNodeNames, mode, commonRelationshipVerbs(plugin.graphCache));

		const { nodesAdded, nodesMerged, relationshipsAdded } = await applyExtraction(plugin, file, content, result, { replace: truncatedContent === body });

		// Only this record step waits for the data.json queue, never the model call.
		updateNoteHash(hashes, file.path, noteHashes.body);

		return { success: true, skipped: false, nodesAdded, nodesMerged, relationshipsAdded };
	} catch (error) {
		const err = error as Error & ExtractionError;
		return { success: false, skipped: false, nodesAdded: 0, nodesMerged: 0, relationshipsAdded: 0, error: err.message };
	}
}

/**
 * Check if vault analysis is currently running.
 */
export function isAnalyzingVault(): boolean {
	return vaultAnalysisState.isRunning;
}

/**
 * Cancel the current vault analysis.
 */
export function cancelVaultAnalysis(): void {
	vaultAnalysisState.isCancelled = true;
}

/** What a vault analysis would send, worked out locally before asking. */
export interface VaultAnalysisPlan {
	/** Eligible notes that are new or changed since their last analysis. */
	files: TFile[];
	/** Eligible notes whose text has not changed since. */
	unchangedFiles: TFile[];
	newNotes: number;
	changedNotes: number;
	unchanged: number;
	tooShort: number;
	excluded: number;
	/** Set when exclusions cannot be checked; nothing should run. */
	unavailable?: string;
}

/**
 * Count the notes a vault analysis would send, without calling the provider.
 *
 * Runs only when the user starts a vault analysis, so the vault is still never
 * enumerated just by opening settings. Excluded notes are never read. The
 * result is an estimate: each note is checked again when its turn comes.
 */
export async function planVaultAnalysis(plugin: SimpleGraphBuilderPlugin): Promise<VaultAnalysisPlan> {
	const plan: VaultAnalysisPlan = { files: [], unchangedFiles: [], newNotes: 0, changedNotes: 0, unchanged: 0, tooShort: 0, excluded: 0 };
	const hashes = await loadHashes(plugin);
	for (const file of plugin.app.vault.getMarkdownFiles()) {
		const eligibility = getAnalysisEligibility(plugin, file);
		if (eligibility.status === 'unavailable') return { ...plan, files: [], unchangedFiles: [], unavailable: eligibility.reason };
		if (eligibility.status === 'excluded') {
			plan.excluded++;
			continue;
		}
		const content = await plugin.app.vault.cachedRead(file);
		if (stripFrontmatter(content).body.trim().length < 50) {
			plan.tooShort++;
			continue;
		}
		const isNew = !getNoteHash(hashes, file.path);
		if (!isNew && !hasNoteChangedByHashes(hashes, file.path, computeNoteHashes(content))) {
			plan.unchanged++;
			plan.unchangedFiles.push(file);
			continue;
		}
		if (isNew) plan.newNotes++;
		else plan.changedNotes++;
		plan.files.push(file);
	}
	return plan;
}

/**
 * Analyze all markdown files in the vault, or only those of a plan.
 * Shows progress and handles rate limiting.
 */
export async function analyzeEntireVault(
	plugin: SimpleGraphBuilderPlugin,
	onProgress?: (current: number, total: number, currentFile: string) => void,
	plan?: VaultAnalysisPlan,
	onReview?: (reviews: RelationshipReview[]) => void,
): Promise<{ analyzed: number; skipped: number; excluded: number; errors: number; nodesAdded: number; nodesMerged: number; relationshipsAdded: number }> {
	const totals = { analyzed: 0, skipped: 0, excluded: 0, errors: 0, nodesAdded: 0, nodesMerged: 0, relationshipsAdded: 0 };
	if (vaultAnalysisState.isRunning) {
		new Notice('Vault analysis is already running');
		return totals;
	}

	vaultAnalysisState.isRunning = true;
	vaultAnalysisState.isCancelled = false;
	const review = plugin.settings.reviewAfterVaultAnalysis && !plugin.settings.autoCorrectRelationships ? onReview : undefined;
	const started = Date.now();
	const touched = new Set<string>();
	let progressNotice: Notice | undefined;
	try {
		// Enumeration remains user-triggered, after the settings confirmation.
		// Preflight every candidate before reading any note content.
		const files: TFile[] = [];
		if (plan) {
			// Notes the plan already set aside count toward the summary.
			files.push(...plan.files);
			totals.skipped = plan.unchanged + plan.tooShort;
			totals.excluded = plan.excluded;
		} else {
			for (const file of plugin.app.vault.getMarkdownFiles()) {
				const eligibility = getAnalysisEligibility(plugin, file);
				if (eligibility.status === 'unavailable') {
					new Notice(eligibility.reason);
					totals.errors++;
					return totals;
				}
				if (eligibility.status === 'excluded') totals.excluded++;
				else files.push(file);
			}
		}
		const total = files.length;
		if (!total) {
			new Notice(`No eligible notes to analyze. Excluded: ${totals.excluded}`);
			return totals;
		}

		const configError = getExtractionConfigError(plugin.settings);
		if (configError) {
			offerAgentRequest(plugin, configError, `Analyze every new and changed note in my Obsidian vault "${plugin.app.vault.getName()}" and add them to the graph. Continue until none are left.`);
			return totals;
		}

		const hashes = await loadHashes(plugin);
		progressNotice = new Notice(`Analyzing vault: 0/${total}...`, 0);
		let unavailable = false;
		for (let i = 0; i < files.length; i++) {
			if (vaultAnalysisState.isCancelled) break;
			const file = files[i];
			progressNotice.setMessage(`Analyzing vault: ${i + 1}/${total}\n${file.basename}`);
			onProgress?.(i + 1, total, file.basename);

			// Rechecks exclusions: settings or paths may have changed while queued.
			const result = await analyzeFile(plugin, file, hashes);
			if (result.unavailable) {
				new Notice(result.error ?? 'Analysis exclusions could not be checked');
				totals.errors++;
				unavailable = true;
				break;
			}
			if (result.excluded) totals.excluded++;
			else if (result.success) {
				totals.analyzed++;
				totals.nodesAdded += result.nodesAdded;
				totals.nodesMerged += result.nodesMerged;
				totals.relationshipsAdded += result.relationshipsAdded;
				if (review && touched.size < 24) {
					for (const node of plugin.graphCache.getNodesBySourceNote(file.path)) {
						if (node.entityType !== 'NOTE') touched.add(node.id);
						if (touched.size === 24) break;
					}
				}
			} else if (result.skipped) totals.skipped++;
			else {
				totals.errors++;
				console.error(`Failed to analyze ${file.path}:`, result.error);
			}
			if (result.success && i < files.length - 1) await sleep(500);
		}

		// Each note's record was saved as it finished.
		await plugin.graphCache.flush();
		const cancelled = () => vaultAnalysisState.isCancelled || !plugin.settings.reviewAfterVaultAnalysis || plugin.settings.autoCorrectRelationships;
		if (review && totals.analyzed && !unavailable && !cancelled()) {
			progressNotice.setMessage('Checking up to six existing relationships…');
			try {
				const reviews = await reviewNextRelationships(plugin, { touched, before: started, cancelled });
				if (reviews.length && !cancelled()) review(reviews);
			} catch (error) {
				if (!cancelled()) new Notice(`Could not review relationships. ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const outcome = unavailable ? 'stopped' : vaultAnalysisState.isCancelled ? 'cancelled' : 'complete';
		new Notice(
			`Vault analysis ${outcome}.\n` +
			`Analyzed: ${totals.analyzed}, Skipped: ${totals.skipped}, Excluded: ${totals.excluded}, Errors: ${totals.errors}\n` +
			`Added: ${totals.nodesAdded} nodes, Merged: ${totals.nodesMerged}, Relationships: ${totals.relationshipsAdded}`
		);
		plugin.updateStatusBar();
		return totals;
	} finally {
		progressNotice?.hide();
		vaultAnalysisState.isRunning = false;
		vaultAnalysisState.isCancelled = false;
	}
}

/**
 * Analyze a file if auto-analysis is enabled.
 * Called when a file is modified/created.
 */
export async function autoAnalyzeFile(plugin: SimpleGraphBuilderPlugin, file: TFile): Promise<void> {
	if (!plugin.settings.autoAnalyzeOnSave) {
		return;
	}

	// Check API configuration; silently skip if not configured
	if (getExtractionConfigError(plugin.settings)) {
		return;
	}

	// Don't auto-analyze during vault analysis
	if (vaultAnalysisState.isRunning) {
		return;
	}

	const eligibility = getAnalysisEligibility(plugin, file);
	if (eligibility.status === 'unavailable') reportAnalysisUnavailable(plugin, eligibility.reason);
	if (eligibility.status !== 'allowed') {
		return;
	}

	const hashes = await loadHashes(plugin);
	const loadingNotice = new Notice(`Auto-analyzing "${file.basename}"...`, 0);

	try {
		const result = await analyzeFile(plugin, file, hashes);

		loadingNotice.hide();
		if (result.unavailable && result.error) reportAnalysisUnavailable(plugin, result.error);

		if (result.success) {
			new Notice(`Auto-analyzed "${file.basename}" (+${result.nodesAdded} nodes, +${result.relationshipsAdded} rels)`);
			plugin.updateStatusBar();
		}
		// Silently ignore skipped/errors for auto-analysis
	} catch (error) {
		loadingNotice.hide();
		console.error('Auto-analysis failed:', error);
	}
}

// Helper function
function sleep(ms: number): Promise<void> {
	return new Promise(resolve => window.setTimeout(resolve, ms));
}
