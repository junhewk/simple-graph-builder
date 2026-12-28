import { Plugin, TFile, TFolder, debounce, Menu, Notice, WorkspaceLeaf } from 'obsidian';
import { Settings, RelationshipCorrection } from './types';
import { migrateSettings, withDefaults } from './settings-migration';
import { SettingsTab } from './ui/settings-tab';
import { GraphView, GRAPH_VIEW_TYPE } from './ui/graph-view';
import { NeighborhoodView, NEIGHBORHOOD_VIEW_TYPE } from './ui/neighborhood-view';
import { GraphCache } from './graph/cache';
import { rebuildNoteLayer } from './graph/merge';
import { analyzeCurrentNote, removeCurrentNoteFromGraph, clearAllGraphData, autoAnalyzeFile } from './commands/analyze';
import { openSearchModal } from './commands/search';
import { WriteGuard } from './sync';
import { getAnalysisEligibility, reportAnalysisUnavailable } from './analysis/exclusions';
import { ConfirmModal } from './ui/confirm-modal';
import { openNextRelationshipReview, undoRelationshipReview } from './ui/relationship-review-modal';
import { BackgroundRelationshipReview } from './analysis/background-relationship-review';
import { writeLinksForVault, removeWrittenLinks, isWritebackRunning, cancelWriteback } from './sync/batch';
import { QueryEngine } from './query/engine';
import { ObsidianVaultSource } from './query/obsidian-source';
import { HashRenameQueue, healHashRecords } from './graph/hashes';
import { readData, updateData } from './data-store';
import { DreamWorker } from './dreaming/worker';
import { McpController } from './mcp/controller';
import { showReleaseNotesIfUpdated } from './ui/release-notes-modal';
import { ImportRegistry } from './import/registry';
import { ImportModal } from './ui/import-modal';
import { LiteratureView, LITERATURE_VIEW_TYPE } from './ui/literature-view';
import { LiteratureService } from './literature/service';
import { LiteratureCredentialStore } from './literature/credentials';
import { SettingsSecrets, getSecretStore } from './secrets';
import { findLiteratureLabel } from './literature/labels';
import type { LiteratureGraphContext } from './literature/types';
import { isPdfFile, PdfArticleConverter } from './pdf/converter';
import { undoMerge } from './ui/entity-merge-modal';
import { GraphChanges, GraphChange } from './graph/changes';

export default class SimpleGraphBuilderPlugin extends Plugin {
	readonly graphChanges = new GraphChanges();
	settings: Settings;
	graphCache: GraphCache;
	/** Search and lookup over graph + vault, shared by the search modal and MCP. */
	queryEngine: QueryEngine;
	/** The vault side of the query engine; also decides which notes agents may see. */
	querySource: ObsidianVaultSource;
	/** Agent access: the local MCP server. */
	mcp: McpController;
	dreaming: DreamWorker;
	pdfConverter: PdfArticleConverter;
	/** Where API keys and the agent token are kept: secret storage, or data.json on older Obsidian. */
	secrets: SettingsSecrets = new SettingsSecrets(null);
	/** Exclusion settings the query index was built under. */
	private indexedExclusions = '';
	/** No settings were stored before this load: nothing to announce. */
	private freshInstall = false;
	/** med-lit projects imported into the vault, and the files each one owns. */
	imports: ImportRegistry;
	literature: LiteratureService;
	literatureCredentials: LiteratureCredentialStore;
	/** Marks vault writes the plugin made, so they don't look like user edits. */
	writeGuard = new WriteGuard();
	private statusBarItem: HTMLElement | null = null;
	private backgroundRelationshipReview?: BackgroundRelationshipReview;
	/** Hash records follow note renames, batched into one data.json write per burst. */
	private hashRenames = new HashRenameQueue(this);

	// Debounced auto-analyze to avoid multiple calls on rapid saves
	private debouncedAutoAnalyze = debounce(
		(file: TFile) => autoAnalyzeFile(this, file),
		2000, // Wait 2 seconds after last save before analyzing
		true
	);

	// A folder rename arrives as one event per file; rebuild the note layer once.
	private debouncedNoteLayerRebuild = debounce(
		() => {
			rebuildNoteLayer(this.graphCache, this.app);
			this.graphChanged();
			void this.graphCache.flush();
		},
		1000,
		true
	);

	async onload() {
		await this.loadSettings();
		this.graphCache = new GraphCache(this);
		await this.graphCache.ensureLoaded();
		this.imports = new ImportRegistry(this.graphCache.getImports());
		this.querySource = new ObsidianVaultSource(this);
		this.queryEngine = new QueryEngine(this.graphCache, this.querySource);
		this.indexedExclusions = exclusionKey(this.settings);
		this.pdfConverter = new PdfArticleConverter(this.app.vault);
		this.mcp = new McpController(this);
		this.dreaming = new DreamWorker(this);
		this.literature = new LiteratureService();
		this.literatureCredentials = new LiteratureCredentialStore(this.app);
		this.registerView(LITERATURE_VIEW_TYPE, leaf => new LiteratureView(leaf, this));

		// Register graph view
		this.registerView(GRAPH_VIEW_TYPE, (leaf) => new GraphView(leaf, this));

		// Register neighborhood view
		this.registerView(NEIGHBORHOOD_VIEW_TYPE, (leaf) => new NeighborhoodView(leaf, this));

		// Register auto-analysis on file modify. The plugin's own write-back edits
		// notes, so its writes are filtered out here -- otherwise every `related:`
		// property it wrote would schedule an analysis of the note it just wrote.
		this.registerEvent(
			this.app.vault.on('modify', (file) => {
				if (!(file instanceof TFile) || file.extension !== 'md') return;
				if (this.writeGuard.isOwnWrite(file.path)) return;
				if (!this.settings.autoAnalyzeOnSave) return;
				const eligibility = getAnalysisEligibility(this, file);
				if (eligibility.status === 'unavailable') reportAnalysisUnavailable(this, eligibility.reason);
				if (eligibility.status !== 'allowed') return;
				this.debouncedAutoAnalyze(file);
			})
		);

		// Add commands
		this.addCommand({
			id: 'analyze-current-note',
			name: 'Analyze current note',
			callback: () => analyzeCurrentNote(this),
		});

		this.addCommand({
			id: 'review-graph-relationships',
			name: 'Review graph relationships',
			callback: () => void openNextRelationshipReview(this),
		});

		this.addCommand({
			id: 'undo-last-relationship-correction',
			name: 'Undo last relationship correction',
			callback: () => void undoRelationshipReview(this),
		});
		for (const [id, name, action] of [
			['review-selected-entity-relationships', 'Review relationships of selected entity', (view: GraphView) => view.reviewSelectedRelationships()],
			['merge-selected-entity', 'Merge selected entity into…', (view: GraphView) => view.startEntityMerge()],
		] as const) this.addCommand({ id, name, checkCallback: checking => {
			const view = this.selectedGraphView();
			if (!view?.hasEntitySelection) return false;
			if (!checking) action(view);
			return true;
		} });
		this.addCommand({ id: 'undo-last-merge', name: 'Undo last merge', checkCallback: checking => {
			if (!this.selectedGraphView()?.hasMergeUndoSelection) return false;
			if (!checking) void undoMerge(this);
			return true;
		} });

		this.addCommand({
			id: 'search-related-notes',
			name: 'Search graph and notes',
			callback: () => void openSearchModal(this),
		});

		this.addCommand({
			id: 'convert-pdf-to-markdown',
			name: 'Convert PDF to Markdown',
			checkCallback: checking => {
				const file = this.app.workspace.getActiveFile();
				if (!isPdfFile(file)) return false;
				if (!checking) void this.convertPdf(file);
				return true;
			},
		});
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
			if (isPdfFile(file)) menu.addItem(item => item.setTitle('Convert PDF to Markdown')
				.setIcon('file-text').onClick(() => void this.convertPdf(file)));
		}));

		this.addCommand({
			id: 'open-graph-view',
			name: 'Open graph view',
			callback: () => void this.activateGraphView(),
		});

		this.addCommand({
			id: 'find-more-literature',
			name: findLiteratureLabel(),
			checkCallback: checking => {
				const view = this.app.workspace.getActiveViewOfType(GraphView);
				if (!view?.hasLiteratureSelection) return false;
				if (!checking) view.findMoreLiterature();
				return true;
			},
		});

		this.addCommand({
			id: 'remove-note-from-graph',
			name: 'Remove current note from graph',
			callback: () => removeCurrentNoteFromGraph(this),
		});

		this.addCommand({
			id: 'clear-graph',
			name: 'Clear all graph data',
			callback: () => clearAllGraphData(this),
		});

		this.addCommand({
			id: 'open-neighborhood-view',
			name: 'Open note neighborhood panel',
			callback: () => void this.activateNeighborhoodView(),
		});

		this.addCommand({
			id: 'rebuild-note-layer',
			name: 'Rebuild note layer',
			callback: () => this.repairNoteLayer(true),
		});

		this.addCommand({
			id: 'import-med-lit-project',
			name: 'Import or update med-lit project',
			callback: () => new ImportModal(this.app, this).open(),
		});

		this.addCommand({
			id: 'write-vault-links',
			name: 'Write graph links into notes',
			callback: () => {
				if (isWritebackRunning()) {
					cancelWriteback();
					return;
				}
				void writeLinksForVault(this);
			},
		});

		this.addCommand({
			id: 'remove-written-links',
			name: 'Remove graph links from notes',
			callback: () => {
				// Vault-wide and not obviously reversible, so it asks first here too
				// — the settings button is not the only way in.
				const key = this.settings.relatedPropertyName || 'related';
				void new ConfirmModal(
					this.app,
					`Remove the plugin's entity links from the "${key}" property of every note?\n\n` +
					'Links you wrote yourself are kept, your prose is untouched, and the entity notes stay where they are.',
					async () => { await removeWrittenLinks(this); }
				).open();
			},
		});

		// Add settings tab
		this.addSettingTab(new SettingsTab(this.app, this));

		// Add ribbon icon with menu
		this.addRibbonIcon('waypoints', 'Simple graph builder', (evt) => {
			const menu = new Menu();

			menu.addItem((item) =>
				item
					.setTitle('Analyze current note')
					.setIcon('sparkles')
					.onClick(() => void analyzeCurrentNote(this))
			);

			menu.addItem((item) =>
				item
					.setTitle('Open graph view')
					.setIcon('git-fork')
					.onClick(() => void this.activateGraphView())
			);

			menu.showAtMouseEvent(evt);
		});

		// Add status bar item
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar();

		// The note layer needs metadataCache.resolvedLinks, which is not populated
		// at plugin load. Only runs when there is something to do.
		this.app.workspace.onLayoutReady(() => {
			this.repairNoteLayer(false);
			// Restored graph leaves wait here before their first canvas render.
			this.graphChanges.completeStartup();
			// Store hash records written under NFD paths, or in both forms, by
			// another device or version once, in NFC. Lookups already compare in
			// NFC, so nothing waits on this; it keeps startup to one read less.
			void healHashRecords(this).catch(error => console.error('Simple Graph Builder: could not normalize analysis records', error));
			this.registerIndexEvents();
			this.backgroundRelationshipReview = new BackgroundRelationshipReview(this);
			this.backgroundRelationshipReview.updateSettings();
			if (this.settings.mcpEnabled) void this.mcp.start();
			this.dreaming.update();
			void showReleaseNotesIfUpdated(this, this.freshInstall);
		});
	}

	private async convertPdf(file: TFile): Promise<void> {
		try {
			const result = await this.pdfConverter.convert(file);
			const missing = result.pagesWithoutText.length;
			const warning = missing ? ` No extractable text on ${missing} of ${result.pages} pages.` : '';
			new Notice(`Created ${result.note.name}.${warning}`);
			await this.app.workspace.getLeaf('tab').openFile(result.note).catch(() => {
				new Notice('The note was saved. Open it from the file explorer.');
			});
		} catch (error) {
			new Notice(`Could not convert PDF. ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * Keep the query index and the graph's provenance in step with the vault.
	 * Registered after layout-ready so the startup flood of create events is
	 * skipped (the index is built from a full scan instead) and so
	 * resolvedLinks is populated. Unlike auto-analyze, these ignore writeGuard:
	 * the plugin's own writes are real content changes the index must see.
	 */
	private registerIndexEvents(): void {
		this.registerEvent(this.app.metadataCache.on('changed', (file) => {
			if (file.extension !== 'md') return;
			this.querySource.invalidate();
			this.queryEngine.onNoteChanged(file.path);
		}));
		this.registerEvent(this.app.metadataCache.on('resolved', () => {
			this.queryEngine.onLinksChanged();
		}));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
			this.querySource.invalidate();
			if (file instanceof TFolder) {
				this.queryEngine.onLinksChanged();
				return;
			}
			if (!(file instanceof TFile) || file.extension !== 'md') return;
			this.queryEngine.onNoteRenamed(oldPath, file.path);
			void this.followRename(oldPath, file.path);
		}));
		this.registerEvent(this.app.vault.on('delete', (file) => {
			this.querySource.invalidate();
			if (file instanceof TFile && file.extension === 'md') this.queryEngine.onNoteDeleted(file.path);
		}));
	}

	/** Move provenance and the analysis hash to a renamed note's new path. */
	private async followRename(oldPath: string, newPath: string): Promise<void> {
		const moved = this.graphCache.renameSourceNote(oldPath, newPath);
		if (this.imports.renamePath(oldPath, newPath)) this.graphCache.setImports(this.imports.toRecord());
		if (moved.nodes || moved.edges) this.debouncedNoteLayerRebuild();
		try {
			await this.hashRenames.follow(oldPath, newPath);
		} catch (error) {
			console.error(`Simple Graph Builder: could not move the analysis record of ${oldPath}`, error);
		}
	}


	/**
	 * Build (or repair) the NOTE node layer from data already in the graph.
	 *
	 * Runs automatically once per load so that graphs damaged by the old
	 * entity-level wikilink pass recover without the user re-analyzing their
	 * vault: `ensureLoaded` strips the junk edges, and this puts the note-to-note
	 * links back using Obsidian's own link index. No LLM calls, no file reads.
	 *
	 * `verbose` distinguishes the manual command, which should always say what it
	 * did, from the automatic pass, which stays quiet unless it changed something.
	 */
	repairNoteLayer(verbose: boolean): void {
		const pruned = this.graphCache.getPrunedLegacyEdgeCount();
		const merged = this.graphCache.getMergedDuplicateCount();
		const { noteNodesAdded, edgesAdded } = rebuildNoteLayer(this.graphCache, this.app);

		if (pruned > 0 || merged > 0) {
			const parts: string[] = [];
			if (pruned > 0) parts.push(`removed ${pruned.toLocaleString()} redundant link edges`);
			if (merged > 0) parts.push(`merged ${merged.toLocaleString()} duplicate entities`);
			if (noteNodesAdded > 0) parts.push(`added ${noteNodesAdded} note nodes`);
			new Notice(`Graph repaired: ${parts.join(', ')}.`);
		} else if (verbose) {
			new Notice(
				noteNodesAdded || edgesAdded
					? `Note layer rebuilt: ${noteNodesAdded} note nodes, ${edgesAdded} edges added.`
					: 'Note layer is already up to date.'
			);
		}

		if (noteNodesAdded || edgesAdded || pruned || merged) {
			void this.graphCache.flush();
		}
		this.graphChanged();
	}

	/** data.json changed outside this Obsidian window, usually because a sync brought another device's. */
	async onExternalSettingsChange(): Promise<void> {
		if (await this.graphCache?.reloadIfReplaced()) this.graphReloaded();
	}

	/** The cache was loaded from disk again: rebuild what is derived from it. */
	graphReloaded(conflict = false): void {
		this.imports = new ImportRegistry(this.graphCache.getImports());
		rebuildNoteLayer(this.graphCache, this.app);
		this.graphChanged();
		if (conflict) new Notice('Another device changed the graph while this one had unsaved changes. The other device\'s graph was kept. This device\'s version is under Settings → Simple Graph Builder → Data management → Graph copies.', 15000);
	}

	/** Every graph mutation publishes here, independently of whether a view is open. */
	graphChanged(change: GraphChange = {}): void {
		this.updateStatusBar();
		this.graphChanges.emit(change);
	}

	/**
	 * Update the status bar with current graph stats.
	 */
	updateStatusBar(): void {
		if (!this.statusBarItem) return;

		const stats = this.graphCache.getStats();
		if (stats.nodes === 0) {
			this.statusBarItem.setText('Graph: empty');
		} else {
			this.statusBarItem.setText(`Graph: ${stats.nodes} nodes, ${stats.edges} edges`);

			// Build detailed tooltip
			const labelDetails = Object.entries(stats.labels)
				.sort((a, b) => b[1] - a[1])
				.map(([label, count]) => `  ${label}: ${count}`)
				.join('\n');

			this.statusBarItem.setAttr('aria-label',
				`Knowledge Graph\nNodes: ${stats.nodes}\nEdges: ${stats.edges}\n\nBy label:\n${labelDetails}`
			);
		}
	}

	async activateGraphView() {
		const { workspace } = this.app;

		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(GRAPH_VIEW_TYPE)[0] ?? null;
		const existing = leaf !== null;
		if (!leaf) {
			leaf = this.settings.openGraphInMain
				? workspace.getLeaf(true)
				: workspace.getRightLeaf(false);

			if (leaf) {
				await leaf.setViewState({ type: GRAPH_VIEW_TYPE, active: true });
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
			// A new view rendered itself on open; refreshing it again here
			// laid the whole graph out twice on every first open
			const view = leaf.view;
			if (existing && view instanceof GraphView) {
				await view.refresh();
			}
		}
	}

	async activateNeighborhoodView() {
		const { workspace } = this.app;

		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(NEIGHBORHOOD_VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (leaf) {
				await leaf.setViewState({ type: NEIGHBORHOOD_VIEW_TYPE, active: true });
			}
		}

		if (leaf) {
			await workspace.revealLeaf(leaf);
			const view = leaf.view;
			if (view instanceof NeighborhoodView) {
				view.refresh();
			}
		}
	}

	/**
	 * Open the search modal with a pre-filled query.
	 */
	openSearchWithQuery(query: string): void {
		openSearchModal(this, query);
	}

	private selectedGraphView(): GraphView | undefined {
		return this.app.workspace.getActiveViewOfType(GraphView) ?? this.app.workspace.getLeavesOfType(GRAPH_VIEW_TYPE)
			.map(leaf => leaf.view).find((view): view is GraphView => view instanceof GraphView && view.hasEntitySelection);
	}

	async refreshEntityViews(from: string, to: string): Promise<void> {
		this.graphChanged({ merge: { from, to } });
	}

	async prepareEntityMerge(): Promise<void> {
		const current = this.selectedGraphView();
		for (const leaf of this.app.workspace.getLeavesOfType(GRAPH_VIEW_TYPE)) {
			if (leaf.view instanceof GraphView) leaf.view.freezeMergeLayout();
		}
		await current?.persistMergeLayout();
	}

	refreshRelationshipViews(correction?: RelationshipCorrection): void {
		this.graphChanged({ correction });
	}

	onunload(): void {
		this.backgroundRelationshipReview?.dispose();
		this.dreaming?.dispose();
		this.literature?.dispose();
		this.literatureCredentials?.clearSession();
		// Flush any pending graph changes
		void this.graphCache.flush();
		void this.mcp?.stop();
	}

	async activateLiteratureView(context: LiteratureGraphContext): Promise<void> {
		const workspace = this.app.workspace;
		let leaf = workspace.getLeavesOfType(LITERATURE_VIEW_TYPE)[0];
		if (!leaf) {
			leaf = workspace.getLeaf('tab');
			await leaf.setViewState({ type: LITERATURE_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
		if (leaf.view instanceof LiteratureView) leaf.view.setContext(context);
	}

	async loadSettings() {
		const data = await readData(this);
		this.freshInstall = !data?.settings;

		// Read the stored version before merging: Object.assign fills a missing
		// settingsVersion in from DEFAULT_SETTINGS, which would make an
		// un-migrated install look current.
		const storedVersion = (data?.settings as Partial<Settings> | undefined)?.settingsVersion ?? 0;

		this.settings = withDefaults(data?.settings);

		const { settings, changed, notes } = migrateSettings(this.settings, storedVersion);
		this.settings = settings;

		this.secrets = new SettingsSecrets(getSecretStore(this.app));
		const movedKeys = this.secrets.load(this.settings);
		if (movedKeys) notes.push(`${movedKeys} API key(s) moved from data.json to secret storage`);

		if (changed || movedKeys) {
			if (notes.length) {
				console.debug('[simple-graph-builder] Migrated settings:', notes.join('; '));
			}
			await this.saveSettings();
		}
		if (movedKeys && !this.freshInstall) {
			new Notice('Simple Graph Builder now keeps API keys in Obsidian secret storage on this device, not in the vault. If you sync this vault, enter them once on each other device.', 15000);
		}
	}

	/** The settings as data.json holds them: without the keys secret storage keeps. */
	settingsForDisk(): Settings {
		return this.secrets.forDisk(this.settings);
	}

	async saveSettings() {
		this.secrets.save(this.settings);
		// Only the settings key: the graph and hash records are other writers'.
		await updateData(this, data => {
			data.settings = this.settingsForDisk();
		});
		this.backgroundRelationshipReview?.updateSettings();

		// Exclusions decide what search and agents may see; re-index under the new rules.
		if (this.queryEngine) {
			const exclusions = exclusionKey(this.settings);
			if (exclusions !== this.indexedExclusions) {
				this.indexedExclusions = exclusions;
				this.querySource.invalidate();
				this.queryEngine.invalidate();
			}
		}
	}
}

function exclusionKey(settings: Settings): string {
	return JSON.stringify([settings.excludedPatterns, settings.respectObsidianExcludedFiles]);
}
