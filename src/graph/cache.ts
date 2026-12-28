import { synthesisOf } from './synthesis';
import { Notice } from 'obsidian';
import { GraphData, HashData, OntologyNode, OntologyEdge, GRAPH_SCHEMA_VERSION, NOTE_ID_PREFIX, isLegacyGraphData, isLegacyWikilinkEdge, isNoteLayerEdge, isNoteNode, noteNodeIds, ResolutionCache, EmbeddingIndex, labelToEntityType, normalizeKey, normalizeUnicode } from '../types';
import { DEFAULT_EMBEDDING_DIMENSIONS, getEmbeddingDimensions } from '../settings';
import { readData, updateData } from '../data-store';
import { loadEmbeddingsBinary, saveEmbeddingsBinary, cosineSimilarity } from '../extraction/llm-client';
import type SimpleGraphBuilderPlugin from '../main';
import type { ImportManifest } from '../import/types';
import { edgeMedLit, nodeMedLit } from '../import/node-props';
import { mergeRelationshipEvidence } from './relationship-evidence';
import { updateNoteHash } from './hashes';
import { newGraphStamp, writeBackup } from './backup';
import type { PluginData, RelationshipCorrection, RelationshipReviewState } from '../types';
import type { EntityMergeUndo } from './entity-merge';
import { describeJournal, renameInJournal, type DreamJournal, type DreamState } from './dream-journal';

const SAVE_DEBOUNCE_MS = 1000;

function edgeNoteKeys(edge: OntologyEdge): string[] {
	const primary = edge.sourceNote ? [normalizeUnicode(edge.sourceNote)] : [];
	if (!edge.noteEvidence?.length) return primary;
	for (const evidence of edge.noteEvidence) {
		const note = normalizeUnicode(evidence.note);
		if (!primary.includes(note)) primary.push(note);
	}
	return primary;
}

/**
 * Canonical alias list: NFC, no duplicates, never repeating the display name.
 */
function dedupeAliases(aliases: unknown[], name: string): string[] {
	const seen = new Set<string>([normalizeKey(name)]);
	const out: string[] = [];

	for (const alias of aliases) {
		if (typeof alias !== 'string') continue;
		const canonical = normalizeUnicode(alias).trim();
		const key = normalizeKey(canonical);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		out.push(canonical);
	}

	return out;
}

/**
 * Fold a duplicate node's provenance into the node that survives.
 *
 * The duplicate's own name becomes an alias: it was a real spelling of the
 * entity, and keeping it means a search for that form still resolves.
 */
function mergeNodeInto(survivor: OntologyNode, duplicate: OntologyNode): void {
	const notes = new Set([...survivor.sourceNotes, ...duplicate.sourceNotes].map(normalizeUnicode));
	survivor.sourceNotes = [...notes];

	const aliases: unknown[] = [
		...(Array.isArray(survivor.properties.aliases) ? survivor.properties.aliases : []),
		...(Array.isArray(duplicate.properties.aliases) ? duplicate.properties.aliases : []),
		duplicate.properties.name,
	];
	const deduped = dedupeAliases(aliases, survivor.properties.name);
	if (deduped.length > 0) survivor.properties.aliases = deduped;

	// Prefer whichever description actually says something
	const theirs = duplicate.properties.description;
	const ours = survivor.properties.description;
	if (typeof theirs === 'string' && theirs.length > (typeof ours === 'string' ? ours.length : 0)) {
		survivor.properties.description = normalizeUnicode(theirs);
	}

	survivor.createdAt = Math.min(survivor.createdAt ?? Infinity, duplicate.createdAt ?? Infinity) || undefined;
	survivor.updatedAt = Math.max(survivor.updatedAt ?? 0, duplicate.updatedAt ?? 0) || undefined;
}

/**
 * GraphCache provides O(1) lookups via Maps and debounced persistence.
 * Updated for ontology model (v2) with flexible node labels and fixed relationship types.
 */
/** Two, so that a save never writes over the one in use. */
const JOURNAL_FILES = ['dreaming-a.json', 'dreaming-b.json'];

export class GraphCache {
	private plugin: SimpleGraphBuilderPlugin;
	private loaded = false;
	private dirty = false;
	private saveTimeout: number | null = null;

	// Raw data
	private nodes: OntologyNode[] = [];
	private edges: OntologyEdge[] = [];
	private relationshipCorrections = new Map<string, RelationshipCorrection[]>();
	private relationshipReview: RelationshipReviewState = {};
	private entityMergeUndo?: EntityMergeUndo;
	private dreamState: DreamState = { version: 1 };
	/** Counts changes to the journal, and those its file holds. */
	private journalChanges = 0;
	private journalSaved = 0;
	/** The file data.json names, and one written but not named yet. */
	private journalFile?: string;
	private flushing: Promise<unknown> = Promise.resolve();
	private version = GRAPH_SCHEMA_VERSION;
	private prunedLegacyEdgeCount = 0;
	private mergedDuplicateCount = 0;

	// Indexes for O(1) lookups
	private nodeById: Map<string, OntologyNode> = new Map();
	private nodesByEntityType: Map<string, OntologyNode[]> = new Map();
	private nodesByLabel: Map<string, OntologyNode[]> = new Map(); // Legacy
	private nodesBySourceNote: Map<string, OntologyNode[]> = new Map();
	// Entities only. NOTE nodes are named after the note's basename, so letting
	// them in here made `Transformer.md` shadow the entity "Transformer" and
	// extraction then merged new relationships into the note node, which
	// flush() drops.
	private nodeByName: Map<string, OntologyNode> = new Map(); // normalizeKey(name) -> node
	private nodeByAlias: Map<string, OntologyNode> = new Map(); // normalizeKey(alias) -> node
	private edgeById: Map<string, OntologyEdge> = new Map();
	private edgesBySource: Map<string, OntologyEdge[]> = new Map();
	private edgesByTarget: Map<string, OntologyEdge[]> = new Map();
	private edgesBySourceNote: Map<string, OntologyEdge[]> = new Map();

	// Bumped on every index change so derived views (the query engine) can
	// tell when their snapshot is stale without diffing the graph.
	private revision = 0;

	// Resolution cache (persistent across sessions)
	private resolutionCache: Map<string, string> = new Map(); // normalizeKey(token) -> node ID
	private resolutionCacheDirty = false;

	// Embeddings (lazy loaded from binary file)
	private embeddings: Map<string, Float32Array> = new Map(); // node ID -> embedding
	private embeddingsLoaded = false;
	private embeddingsDirty = false;
	private embeddingIndex: EmbeddingIndex | null = null;

	// med-lit import manifests. Saved through this cache's flush so the one
	// load-modify-save of data.json cannot race a second writer.
	private imports: Record<string, ImportManifest> = {};
	private importsDirty = false;

	/** `graph.stamp` of the data.json this cache was loaded from or last wrote. */
	private stamp?: string;

	constructor(plugin: SimpleGraphBuilderPlugin) {
		this.plugin = plugin;
	}

	/**
	 * Ensure graph is loaded into memory. Idempotent.
	 * Handles v1 -> v2 migration by clearing data.
	 */
	async ensureLoaded(): Promise<void> {
		if (this.loaded) return;

		const data = await readData(this.plugin);
		this.entityMergeUndo = data?.entityMergeUndo?.version === 1 ? data.entityMergeUndo : undefined;
		this.dreamState = data?.dreaming?.version === 1 ? data.dreaming : { version: 1 };
		this.journalFile = this.dreamState.undo?.file;
		this.journalSaved = this.journalChanges;
		const graph = data?.graph;
		this.stamp = graph?.stamp;

		if (graph) {
			// Check for legacy v1 data
			if (isLegacyGraphData(graph)) {
				console.debug('Detected legacy v1 graph data. Clearing for v2 schema.');
				this.nodes = [];
				this.edges = [];
				this.version = GRAPH_SCHEMA_VERSION;
				// Clear hashes to allow re-analysis
				if (data.hashes) {
					data.hashes.hashes = [];
				}
				this.dirty = true;
			} else {
				this.nodes = graph.nodes || [];
				this.edges = graph.edges || [];
				this.version = graph.version || GRAPH_SCHEMA_VERSION;
				this.relationshipReview = graph.relationshipReview ?? {};
				for (const correction of graph.relationshipCorrections ?? []) {
					const note = normalizeUnicode(correction.evidence.note);
					correction.evidence.note = note;
					const list = this.relationshipCorrections.get(note);
					if (list) list.push(correction);
					else this.relationshipCorrections.set(note, [correction]);
				}
			}
		} else {
			this.nodes = [];
			this.edges = [];
			this.version = GRAPH_SCHEMA_VERSION;
		}

		// Migrate v2 -> v3 schema (populate entityType and relationship)
		this.migrateToV3();

		// Repair graphs damaged by the old entity-level wikilink pass
		this.pruneLegacyWikilinkEdges();

		// Drop the note layer written by earlier versions; it is rebuilt in memory
		// once Obsidian's link index is ready.
		this.pruneDerivedNoteLayer();

		// Load resolution cache
		if (data?.resolutionCache) {
			for (const [token, nodeId] of Object.entries(data.resolutionCache)) {
				this.resolutionCache.set(token, nodeId);
			}
		}

		// Load embedding index (embeddings are loaded lazily)
		this.embeddingIndex = data?.embeddingIndex || null;

		this.imports = data?.imports ?? {};

		// Fold NFD/NFC duplicates together. Runs after the embedding index is in
		// place so its node ids can be remapped alongside everything else.
		this.normalizeIdentities();

		this.rebuildIndexes();
		this.loaded = true;
	}

	/**
	 * Check if legacy data was detected and cleared.
	 */
	wasLegacyDataCleared(): boolean {
		return this.dirty && this.nodes.length === 0;
	}

	/**
	 * Migrate v2 data to v3 schema:
	 * - Nodes: populate entityType from label
	 * - Edges: populate relationship from type
	 */
	private migrateToV3(): void {
		let migrated = false;

		// Migrate nodes: populate entityType from label if missing
		for (const node of this.nodes) {
			if (!node.entityType && node.label) {
				node.entityType = labelToEntityType(node.label);
				migrated = true;
			} else if (!node.entityType) {
				node.entityType = 'CONCEPT';
				migrated = true;
			}
		}

		// Migrate edges: populate relationship from type if missing
		// Legacy type to verb mapping (inline to avoid deprecated imports)
		const legacyTypeToVerb: Record<string, string> = {
			'HAS_PART': 'contains',
			'LEADS_TO': 'leads to',
			'ACTED_ON': 'acts on',
			'CITES': 'cites',
			'RELATED_TO': 'relates to',
		};
		for (const edge of this.edges) {
			if (!edge.relationship && edge.type) {
				const edgeType = edge.type;
				const verb = legacyTypeToVerb[edgeType];
				if (verb) {
					edge.relationship = verb;
				} else {
					edge.relationship = String(edgeType).toLowerCase().replace(/_/g, ' ');
				}
				migrated = true;
			} else if (!edge.relationship) {
				edge.relationship = 'relates to';
				migrated = true;
			}
		}

		if (migrated) {
			console.debug('Migrated graph data from v2 to v3 schema');
			this.dirty = true;
		}

		// Record that the migration ran. Without this the stored version keeps
		// reporting whatever it was written as — real v3 graphs in the wild still
		// claim `version: 1` — which makes it useless as a migration gate.
		if (this.version !== GRAPH_SCHEMA_VERSION) {
			this.version = GRAPH_SCHEMA_VERSION;
			this.dirty = true;
		}
	}

	/**
	 * Strip edges left behind by the old entity-level wikilink pass.
	 *
	 * That pass connected every entity in a note to every entity in each linked
	 * note, so a 141-note vault ended up with 188,097 junk edges out of 191,436
	 * and a 115 MB data.json. The note layer replaces them with one `links to`
	 * edge per note pair, but the damage is already persisted, so it has to be
	 * cleaned up on load rather than only fixed going forward.
	 *
	 * Deliberately a single bulk filter rather than a loop over removeEdge():
	 * removeEdge does an indexOf + splice, so removing 188k edges one at a time
	 * is ~10^10 operations and would hang Obsidian at startup. Callers run
	 * rebuildIndexes() afterwards, which repairs every index in one pass.
	 */
	private pruneLegacyWikilinkEdges(): void {
		const before = this.edges.length;
		this.edges = this.edges.filter(e => !isLegacyWikilinkEdge(e));
		this.prunedLegacyEdgeCount = before - this.edges.length;

		if (this.prunedLegacyEdgeCount > 0) {
			console.debug(`Removed ${this.prunedLegacyEdgeCount} redundant wikilink edges`);
			this.dirty = true;
		}
	}

	/**
	 * How many legacy wikilink edges the last load removed. Lets the plugin tell
	 * the user why their graph suddenly got smaller.
	 */
	getPrunedLegacyEdgeCount(): number {
		return this.prunedLegacyEdgeCount;
	}

	/**
	 * Drop the NOTE nodes and note-layer edges a previous version persisted.
	 *
	 * Nothing is lost: `repairNoteLayer` reconstructs the layer from
	 * `node.sourceNotes` and Obsidian's `resolvedLinks` on every load anyway, so
	 * what was on disk was a second copy of data the plugin already had. Files
	 * written by this version arrive without a note layer and this is a no-op,
	 * which is why it only marks the graph dirty when it actually removed
	 * something -- an already-slim data.json is never rewritten.
	 *
	 * Bulk filters for the same reason as pruneLegacyWikilinkEdges: removing tens
	 * of thousands of edges through removeEdge() is quadratic and hangs startup.
	 */
	private pruneDerivedNoteLayer(): void {
		const edgesBefore = this.edges.length;
		const nodesBefore = this.nodes.length;

		// Decided by entity type, not by the `note:` id prefix: a v2 graph can
		// hold a real entity whose id starts with `note:` (see isNoteLayerEdge).
		const noteIds = noteNodeIds(this.nodes);
		this.edges = this.edges.filter(e => !isNoteLayerEdge(e, noteIds));
		this.nodes = this.nodes.filter(n => !isNoteNode(n));

		const removed = (edgesBefore - this.edges.length) + (nodesBefore - this.nodes.length);
		if (removed > 0) {
			console.debug(`Dropped ${removed} derived note-layer elements from storage`);
			this.dirty = true;
		}
	}

	/**
	 * How many duplicate nodes the last load merged while normalizing Unicode.
	 */
	getMergedDuplicateCount(): number {
		return this.mergedDuplicateCount;
	}

	/**
	 * Fold nodes whose ids differ only by Unicode normal form.
	 *
	 * Node ids were built with `toLowerCase()` alone, which does nothing for
	 * Hangul. Composed (NFC) and decomposed (NFD) spellings of the same Korean
	 * word render identically but produce different ids, so one concept could
	 * become two unconnected nodes. macOS supplies NFD in file paths, so vaults
	 * mixing typed text with path-derived names accumulated these silently.
	 *
	 * Ids are re-keyed with normalizeKey (which is also what generateNodeId now
	 * uses), colliding nodes are merged, and every reference is rewritten:
	 * edge endpoints, edge ids, the resolution cache, and the embedding index.
	 * Does nothing when the graph is already canonical, so it costs one pass per
	 * load and never marks a clean graph dirty.
	 */
	private normalizeIdentities(): void {
		const remap = new Map<string, string>();
		const survivors = new Map<string, OntologyNode>();
		const kept: OntologyNode[] = [];
		this.mergedDuplicateCount = 0;
		let changed = false;

		for (const node of this.nodes) {
			const canonicalId = normalizeKey(node.id);
			remap.set(node.id, canonicalId);

			const existing = survivors.get(canonicalId);
			if (!existing) {
				if (node.id !== canonicalId) changed = true;
				node.id = canonicalId;
				changed = this.canonicalizeNodeText(node) || changed;
				survivors.set(canonicalId, node);
				kept.push(node);
				continue;
			}

			// Duplicate: fold this node's provenance into the survivor
			mergeNodeInto(existing, node);
			this.mergedDuplicateCount++;
			changed = true;
		}

		if (!changed) return;

		this.nodes = kept;

		// Rewrite edges onto the surviving ids, dropping self-loops created by a
		// merge and any duplicates that collapse onto the same id
		const seenEdges = new Map<string, OntologyEdge>();
		const rewritten: OntologyEdge[] = [];
		for (const edge of this.edges) {
			const source = remap.get(edge.source) ?? normalizeKey(edge.source);
			const target = remap.get(edge.target) ?? normalizeKey(edge.target);
			if (source === target) continue;

			edge.source = source;
			edge.target = target;
			edge.relationship = normalizeUnicode(edge.relationship ?? 'relates to');
			edge.id = `${source}->${target}:${normalizeKey(edge.relationship)}`;

			const existing = seenEdges.get(edge.id);
			if (existing) {
				mergeRelationshipEvidence(existing, edge);
				continue;
			}
			seenEdges.set(edge.id, edge);
			rewritten.push(edge);
		}
		this.edges = rewritten;
		for (const list of this.relationshipCorrections.values()) {
			for (const correction of list) {
				for (const claim of [correction.original, correction.replacement]) {
					if (!claim) continue;
					claim.source = remap.get(claim.source) ?? normalizeKey(claim.source);
					claim.target = remap.get(claim.target) ?? normalizeKey(claim.target);
				}
			}
		}

		// Resolution cache: canonical tokens, canonical targets
		const resolution = new Map<string, string>();
		for (const [token, nodeId] of this.resolutionCache) {
			const mapped = remap.get(nodeId) ?? normalizeKey(nodeId);
			if (survivors.has(mapped)) resolution.set(normalizeKey(token), mapped);
		}
		this.resolutionCache = resolution;
		this.resolutionCacheDirty = true;

		// Embedding index: same order and length, so the binary stays aligned
		if (this.embeddingIndex) {
			this.embeddingIndex.nodeIds = this.embeddingIndex.nodeIds.map(
				id => remap.get(id) ?? normalizeKey(id)
			);
		}
		for (const [id, vector] of [...this.embeddings]) {
			const mapped = remap.get(id) ?? normalizeKey(id);
			if (mapped === id) continue;
			this.embeddings.delete(id);
			this.embeddings.set(mapped, vector);
		}

		console.debug(
			`Normalized graph identities: merged ${this.mergedDuplicateCount} duplicate nodes`
		);
		this.dirty = true;
	}

	/**
	 * Put a node's own text into canonical form. Returns true if it changed.
	 */
	private canonicalizeNodeText(node: OntologyNode): boolean {
		let changed = false;

		const name = normalizeUnicode(node.properties.name ?? '');
		if (name !== node.properties.name) {
			node.properties.name = name;
			changed = true;
		}

		const aliases = node.properties.aliases;
		if (Array.isArray(aliases)) {
			const canonical = dedupeAliases(aliases, name);
			if (canonical.length !== aliases.length || canonical.some((a, i) => a !== aliases[i])) {
				node.properties.aliases = canonical;
				changed = true;
			}
		}

		const sourceNotes = node.sourceNotes.map(normalizeUnicode);
		if (sourceNotes.some((p, i) => p !== node.sourceNotes[i])) {
			node.sourceNotes = sourceNotes;
			changed = true;
		}

		return changed;
	}

	/**
	 * Rebuild all indexes from raw arrays.
	 */
	private rebuildIndexes(): void {
		this.nodeById.clear();
		this.nodesByEntityType.clear();
		this.nodesByLabel.clear();
		this.nodesBySourceNote.clear();
		this.nodeByName.clear();
		this.nodeByAlias.clear();
		this.edgeById.clear();
		this.edgesBySource.clear();
		this.edgesByTarget.clear();
		this.edgesBySourceNote.clear();
		this.revision++;

		for (const node of this.nodes) {
			this.indexNode(node);
		}

		for (const edge of this.edges) {
			this.indexEdge(edge);
		}
	}

	/**
	 * Add node to a map index, creating the array if needed.
	 */
	private addToMapIndex(map: Map<string, OntologyNode[]>, key: string, node: OntologyNode): void {
		const arr = map.get(key);
		if (arr) {
			arr.push(node);
		} else {
			map.set(key, [node]);
		}
	}

	/**
	 * Add a node to all indexes.
	 */
	private indexNode(node: OntologyNode): void {
		this.revision++;
		this.nodeById.set(node.id, node);

		// Index by entity type
		const entityType = node.entityType || 'CONCEPT';
		this.addToMapIndex(this.nodesByEntityType, entityType, node);

		// Index by label (legacy support)
		const label = node.label || entityType;
		this.addToMapIndex(this.nodesByLabel, label, node);

		// Index by source notes
		for (const notePath of node.sourceNotes) {
			this.addToMapIndex(this.nodesBySourceNote, notePath, node);
		}

		if (isNoteNode(node)) return;

		// Index by name (lowercase for case-insensitive lookup)
		this.nodeByName.set(normalizeKey(node.properties.name), node);

		// Index by aliases
		const aliases = node.properties.aliases;
		if (aliases && Array.isArray(aliases)) {
			for (const alias of aliases) {
				if (typeof alias === 'string') {
					this.nodeByAlias.set(normalizeKey(alias), node);
				}
			}
		}
	}

	/**
	 * Remove a node from all indexes.
	 */
	private unindexNode(node: OntologyNode): void {
		this.revision++;
		this.nodeById.delete(node.id);

		// Only drop keys this node owns: another entity may hold the same
		// spelling, and removing its entry would make it unfindable by name.
		const nameKey = normalizeKey(node.properties.name);
		if (this.nodeByName.get(nameKey) === node) this.nodeByName.delete(nameKey);

		// Remove from alias index
		const aliases = node.properties.aliases;
		if (aliases && Array.isArray(aliases)) {
			for (const alias of aliases) {
				if (typeof alias === 'string') {
					const aliasKey = normalizeKey(alias);
					if (this.nodeByAlias.get(aliasKey) === node) this.nodeByAlias.delete(aliasKey);
				}
			}
		}

		// Remove from entity type index
		const entityType = node.entityType || 'CONCEPT';
		const entityTypeArr = this.nodesByEntityType.get(entityType);
		if (entityTypeArr) {
			const idx = entityTypeArr.indexOf(node);
			if (idx >= 0) entityTypeArr.splice(idx, 1);
		}

		// Remove from label index (legacy support)
		const label = node.label || entityType;
		const labelArr = this.nodesByLabel.get(label);
		if (labelArr) {
			const idx = labelArr.indexOf(node);
			if (idx >= 0) labelArr.splice(idx, 1);
		}

		// Remove from source note indexes
		for (const notePath of node.sourceNotes) {
			const noteArr = this.nodesBySourceNote.get(notePath);
			if (noteArr) {
				const idx = noteArr.indexOf(node);
				if (idx >= 0) noteArr.splice(idx, 1);
			}
		}
	}

	/**
	 * Add edge to a map index, creating the array if needed.
	 */
	private addEdgeToMapIndex(map: Map<string, OntologyEdge[]>, key: string, edge: OntologyEdge): void {
		const arr = map.get(key);
		if (arr) {
			arr.push(edge);
		} else {
			map.set(key, [edge]);
		}
	}

	/**
	 * Add an edge to all indexes.
	 */
	private indexEdge(edge: OntologyEdge): void {
		this.revision++;
		this.edgeById.set(edge.id, edge);
		this.addEdgeToMapIndex(this.edgesBySource, edge.source, edge);
		this.addEdgeToMapIndex(this.edgesByTarget, edge.target, edge);

		for (const note of edgeNoteKeys(edge)) {
			this.addEdgeToMapIndex(this.edgesBySourceNote, note, edge);
		}
	}

	/**
	 * Remove an edge from all indexes.
	 */
	private unindexEdge(edge: OntologyEdge): void {
		this.revision++;
		this.edgeById.delete(edge.id);

		const sourceArr = this.edgesBySource.get(edge.source);
		if (sourceArr) {
			const idx = sourceArr.indexOf(edge);
			if (idx >= 0) sourceArr.splice(idx, 1);
		}

		const targetArr = this.edgesByTarget.get(edge.target);
		if (targetArr) {
			const idx = targetArr.indexOf(edge);
			if (idx >= 0) targetArr.splice(idx, 1);
		}

		for (const note of edgeNoteKeys(edge)) {
			const noteArr = this.edgesBySourceNote.get(note);
			if (noteArr) {
				const idx = noteArr.indexOf(edge);
				if (idx >= 0) noteArr.splice(idx, 1);
				if (!noteArr.length) this.edgesBySourceNote.delete(note);
			}
		}
	}

	/**
	 * Get the full graph data (for Cytoscape, etc.)
	 */
	/**
	 * Monotonic counter that changes whenever any node or edge index changes.
	 */
	getRevision(): number {
		return this.revision;
	}

	getGraphData(): GraphData {
		return {
			nodes: [...this.nodes],
			edges: [...this.edges],
			version: this.version,
		};
	}

	/** Drop the derived layer before rebuilding it after a reversible entity edit. */
	resetNoteLayer(): void {
		const ids = noteNodeIds(this.nodes);
		this.nodes = this.nodes.filter(node => !isNoteNode(node));
		this.edges = this.edges.filter(edge => !isNoteLayerEdge(edge, ids));
		this.rebuildIndexes();
	}

	// --- Node operations (O(1) lookups) ---

	getNodeById(id: string): OntologyNode | undefined {
		return this.nodeById.get(id);
	}

	getNodesByEntityType(entityType: string): OntologyNode[] {
		return this.nodesByEntityType.get(entityType) || [];
	}

	getNodesByLabel(label: string): OntologyNode[] {
		return this.nodesByLabel.get(label) || [];
	}

	getNodesBySourceNote(notePath: string): OntologyNode[] {
		return this.nodesBySourceNote.get(notePath) || [];
	}

	getNodeByName(name: string): OntologyNode | undefined {
		return this.nodeByName.get(normalizeKey(name));
	}

	/**
	 * Get node by alias (O(1) lookup).
	 */
	getNodeByAlias(alias: string): OntologyNode | undefined {
		return this.nodeByAlias.get(normalizeKey(alias));
	}

	/**
	 * Get node by name or alias (O(1) lookup).
	 * Checks exact name first, then aliases.
	 */
	getNodeByNameOrAlias(nameOrAlias: string): OntologyNode | undefined {
		const lower = normalizeKey(nameOrAlias);
		return this.nodeByName.get(lower) || this.nodeByAlias.get(lower);
	}

	/**
	 * Add an alias to an existing node.
	 */
	addAliasToNode(nodeId: string, alias: string): boolean {
		const node = this.nodeById.get(nodeId);
		if (!node || isNoteNode(node)) return false;

		const lowerAlias = normalizeKey(alias);

		// Don't add if it's the same as the node's name
		if (lowerAlias === normalizeKey(node.properties.name)) return false;

		// Don't add if alias already exists on this node
		const existingAliases = node.properties.aliases || [];
		if (existingAliases.some(a => normalizeKey(a) === lowerAlias)) return false;

		// Don't add if alias belongs to another node
		const existingNode = this.nodeByAlias.get(lowerAlias) || this.nodeByName.get(lowerAlias);
		if (existingNode && existingNode.id !== nodeId) return false;

		// Add alias
		if (!node.properties.aliases) {
			node.properties.aliases = [];
		}
		node.properties.aliases.push(alias);
		this.nodeByAlias.set(lowerAlias, node);
		node.updatedAt = Date.now();
		this.revision++;

		this.markDirty();
		return true;
	}

	/**
	 * Take an alias back off a node. Only removes it from this node, and only
	 * the index entry this node owns.
	 */
	removeAliasFromNode(nodeId: string, alias: string): boolean {
		const node = this.nodeById.get(nodeId);
		if (!node || !Array.isArray(node.properties.aliases)) return false;

		const key = normalizeKey(alias);
		const kept = node.properties.aliases.filter(a => normalizeKey(a) !== key);
		if (kept.length === node.properties.aliases.length) return false;

		this.editNode(node, n => {
			if (kept.length > 0) n.properties.aliases = kept;
			else delete n.properties.aliases;
		});
		return true;
	}

	/**
	 * Change a node in place and keep every index right.
	 *
	 * updateNode() re-indexes from the node's *current* fields, so a caller that
	 * has already shrunk `sourceNotes` leaves the removed paths pointing at the
	 * node. Here the old entries come out before the change goes in.
	 */
	editNode(node: OntologyNode, change: (node: OntologyNode) => void): void {
		const live = this.nodeById.get(node.id);
		if (!live) return;
		this.unindexNode(live);
		change(live);
		live.updatedAt = Date.now();
		this.indexNode(live);
		if (!isNoteNode(live)) this.markDirty();
	}

	/** The same for an edge: its evidence note is an index key. */
	editEdge(edge: OntologyEdge, change: (edge: OntologyEdge) => void): void {
		const live = this.edgeById.get(edge.id);
		if (!live) return;
		this.unindexEdge(live);
		change(live);
		this.indexEdge(live);
		if (!this.isDerivedEdge(live)) this.markDirty();
	}

	// --- med-lit imports ---

	getImports(): Record<string, ImportManifest> {
		return this.imports;
	}

	setImports(imports: Record<string, ImportManifest>): void {
		this.imports = imports;
		this.importsDirty = true;
		this.scheduleSave();
	}

	getAllNodes(): OntologyNode[] {
		return [...this.nodes];
	}

	/**
	 * Get all unique entity types in the graph.
	 */
	getAllEntityTypes(): string[] {
		return Array.from(this.nodesByEntityType.keys());
	}

	/**
	 * Get all unique labels in the graph (legacy support).
	 */
	getAllLabels(): string[] {
		return Array.from(this.nodesByLabel.keys());
	}

	/**
	 * Get all unique node names (for LLM context).
	 */
	getExistingNodeNames(): string[] {
		return this.nodes.map(n => n.properties.name);
	}

	addNode(node: OntologyNode): void {
		if (this.nodeById.has(node.id)) {
			// Update existing - remove from indexes first
			const existing = this.nodeById.get(node.id)!;
			this.unindexNode(existing);
			const idx = this.nodes.indexOf(existing);
			if (idx >= 0) this.nodes.splice(idx, 1);
		}

		this.nodes.push(node);
		this.indexNode(node);
		// NOTE nodes are derived and never serialized, so adding one is not a
		// reason to rewrite data.json.
		if (!isNoteNode(node)) this.markDirty();
	}

	/**
	 * Update an existing node (re-indexes it).
	 */
	updateNode(node: OntologyNode): void {
		if (!this.nodeById.has(node.id)) {
			// Node doesn't exist, add it
			this.addNode(node);
			return;
		}

		const existing = this.nodeById.get(node.id)!;
		this.unindexNode(existing);

		// Update in place
		Object.assign(existing, node);

		this.indexNode(existing);
		this.markDirty();
	}

	removeNode(id: string): boolean {
		const node = this.nodeById.get(id);
		if (!node) return false;

		// Remove from array
		const idx = this.nodes.indexOf(node);
		if (idx >= 0) this.nodes.splice(idx, 1);

		// Remove from indexes
		this.unindexNode(node);

		// Remove connected edges
		this.removeEdgesByNode(id);

		this.markDirty();
		return true;
	}

	/**
	 * Follow a note rename: provenance (sourceNotes, edge evidence) and entity
	 * note paths move to the new path. Without this they point at a file that
	 * no longer exists, and anything that checks the path -- the query engine
	 * serves nothing whose source it cannot see -- loses those entities.
	 *
	 * The old path's NOTE node is dropped; rebuildNoteLayer adds the new one.
	 */
	renameSourceNote(oldPath: string, newPath: string): { nodes: number; edges: number } {
		const from = normalizeUnicode(oldPath);
		const to = normalizeUnicode(newPath);
		let nodes = 0;
		let edges = 0;
		if (from === to) return { nodes, edges };

		const affected = new Set([...this.getNodesBySourceNote(from), ...this.getNodesBySourceNote(oldPath)]);
		for (const node of affected) {
			if (isNoteNode(node)) continue;
			this.unindexNode(node);
			node.sourceNotes = [...new Set(node.sourceNotes.map(p => (normalizeUnicode(p) === from ? to : p)))];
			this.indexNode(node);
			nodes++;
		}

		for (const node of this.nodes) {
			const entityNotePath = node.properties.entityNotePath;
			if (typeof entityNotePath === 'string' && normalizeUnicode(entityNotePath) === from) {
				node.properties.entityNotePath = to;
				nodes++;
			}
			const synthesis = synthesisOf(node);
			if (synthesis && from in synthesis.notes) {
				synthesis.notes[to] = synthesis.notes[from];
				delete synthesis.notes[from];
				for (const { sources } of synthesis.claims) for (const source of sources) if (source.note === from) source.note = to;
				nodes++;
			}
			// An imported entity's wiki page moves with the file, like an entity note.
			for (const provenance of Object.values(nodeMedLit(node))) {
				if (!Array.isArray(provenance.pages)) continue;
				const pages = provenance.pages.map(p => (normalizeUnicode(p) === from ? to : p));
				if (pages.some((p, i) => p !== provenance.pages[i])) {
					provenance.pages = pages;
					nodes++;
				}
			}
		}

		// Imported relationships keep every article that supports them.
		for (const edge of this.edges) {
			for (const provenance of Object.values(edgeMedLit(edge))) {
				if (provenance.fallbackNote && normalizeUnicode(provenance.fallbackNote) === from) {
					provenance.fallbackNote = to;
					edges++;
				}
				if (!Array.isArray(provenance.evidence)) continue;
				for (const item of provenance.evidence) {
					if (normalizeUnicode(item.note) === from) {
						item.note = to;
						edges++;
					}
				}
			}
		}

		const evidence = new Set([...this.getEdgesBySourceNote(from), ...this.getEdgesBySourceNote(oldPath)]);
		for (const edge of evidence) {
			if (this.isDerivedEdge(edge)) continue;
			this.unindexEdge(edge);
			if (edge.sourceNote && normalizeUnicode(edge.sourceNote) === from) edge.sourceNote = to;
			for (const item of edge.noteEvidence ?? []) {
				if (normalizeUnicode(item.note) === from) item.note = to;
			}
			this.indexEdge(edge);
			edges++;
		}
		const { undo } = this.dreamState;
		if (undo) {
			// Followed when the journal is next used: a moved folder renames many notes at once.
			this.dreamState = { ...this.dreamState, undo: { ...undo, renames: [...(undo.renames ?? []), [from, to]] } };
			this.markDirty();
		}
		const corrections = this.getRelationshipCorrections(from);
		if (corrections.length) {
			this.setRelationshipCorrections(from, []);
			this.setRelationshipCorrections(to, corrections.map(item => ({ ...item, evidence: { ...item.evidence, note: to } })));
		}
		if (this.relationshipReview.flags?.some(flag => flag.note === from)) {
			const flags = this.relationshipReview.flags.map(flag => flag.note === from ? { ...flag, note: to } : flag);
			this.setRelationshipReview({ ...this.relationshipReview, flags });
		}

		const staleNoteNode = this.nodeById.get(`${NOTE_ID_PREFIX}${normalizeKey(from)}`);
		if (staleNoteNode) this.removeNode(staleNoteNode.id);

		if (nodes || edges) this.markDirty();
		return { nodes, edges };
	}

	// --- Edge operations (O(1) lookups) ---

	getEdgeById(id: string): OntologyEdge | undefined {
		return this.edgeById.get(id);
	}

	getEdgesBySource(sourceId: string): OntologyEdge[] {
		return this.edgesBySource.get(sourceId) || [];
	}

	getEdgesByTarget(targetId: string): OntologyEdge[] {
		return this.edgesByTarget.get(targetId) || [];
	}

	getEdgesBySourceNote(notePath: string): OntologyEdge[] {
		return this.edgesBySourceNote.get(normalizeUnicode(notePath)) || [];
	}

	/** Read a bounded slice for relationship review without copying the graph. */
	getEdgeAt(index: number): OntologyEdge | undefined {
		return this.edges[index];
	}

	getRelationshipCorrections(note: string): readonly RelationshipCorrection[] {
		return this.relationshipCorrections.get(normalizeUnicode(note)) ?? [];
	}

	setRelationshipCorrections(note: string, corrections: RelationshipCorrection[]): void {
		const key = normalizeUnicode(note);
		if (corrections.length) this.relationshipCorrections.set(key, corrections);
		else if (!this.relationshipCorrections.delete(key)) return;
		this.markDirty();
	}

	getLatestRelationshipCorrection(): RelationshipCorrection | undefined {
		let latest: RelationshipCorrection | undefined;
		for (const list of this.relationshipCorrections.values()) {
			for (const correction of list) {
				if (!latest || correction.appliedAt >= latest.appliedAt) latest = correction;
			}
		}
		return latest;
	}

	remapRelationshipCorrections(from: string, to: string): void {
		for (const list of this.relationshipCorrections.values()) {
			for (const correction of list) {
				for (const claim of [correction.original, correction.replacement]) {
					if (!claim) continue;
					if (claim.source === from) claim.source = to;
					if (claim.target === from) claim.target = to;
				}
			}
		}
	}

	getAllRelationshipCorrections(): RelationshipCorrection[] {
		return [...this.relationshipCorrections.values()].flat();
	}

	getDreamState(): Readonly<DreamState> {
		const { journal, undo } = this.dreamState;
		if (journal && undo?.renames?.length) {
			this.dreamState = { ...this.dreamState, journal: renameInJournal(journal, undo.renames), undo: { ...undo, renames: undefined } };
			this.journalChanges++;
			this.markDirty();
		}
		return this.dreamState;
	}

	/** Saved in one step with the graph, so what dreaming did and the record of it never part. */
	setDreamState(state: DreamState, journalChanged = state.journal !== this.dreamState.journal): void {
		this.dreamState = { ...state, undo: state.journal ? { ...state.undo, ...describeJournal(state.journal) } : state.undo };
		if (journalChanged) this.journalChanges++;
		this.markDirty();
	}

	/** Read the journal, if there is one. Call before recording or undoing. Throws when its file is not here. */
	async loadDreamJournal(): Promise<void> {
		const { undo, journal } = this.dreamState;
		if (!undo || journal) return;
		const adapter = this.plugin.app.vault.adapter;
		let found: { token?: string; journal?: DreamJournal } = {};
		try {
			if (undo.file && await adapter.exists(this.besideData(undo.file))) {
				found = JSON.parse(await adapter.read(this.besideData(undo.file))) as typeof found;
			}
		} catch (error) {
			console.error('Simple Graph Builder: could not read the record of dreaming', error);
		}
		// Loaded, saved or replaced by another call meanwhile.
		if (this.dreamState.journal || this.dreamState.undo?.token !== undo.token) return this.loadDreamJournal();
		if (!found.journal || found.token !== undo.token) {
			throw new Error('The record of what dreaming changed is not on this computer. Undo it on the computer that did the dreaming, or restore a graph copy.');
		}
		this.dreamState = { ...this.dreamState, journal: found.journal };
	}

	private besideData(file: string): string {
		return `${this.plugin.manifest.dir ?? `${this.plugin.app.vault.configDir}/plugins/${this.plugin.manifest.id}`}/${file}`;
	}

	/** Write the journal to a file data.json does not name yet. */
	private async writeJournal(): Promise<{ changes: number; file: string; token: string } | undefined> {
		const { journal } = this.getDreamState();
		if (!journal || this.journalChanges === this.journalSaved) return;
		const changes = this.journalChanges, token = newGraphStamp();
		const file = this.journalFile === JOURNAL_FILES[0] ? JOURNAL_FILES[1] : JOURNAL_FILES[0];
		await this.plugin.app.vault.adapter.write(this.besideData(file), JSON.stringify({ token, journal }));
		return { changes, file, token };
	}

	/** Remove journal files data.json does not name. */
	async tidyJournalFiles(): Promise<void> {
		const adapter = this.plugin.app.vault.adapter;
		for (const file of JOURNAL_FILES) {
			if (file !== this.journalFile && await adapter.exists(this.besideData(file))) await adapter.remove(this.besideData(file));
		}
	}

	getEntityMergeUndo(): EntityMergeUndo | undefined { return this.entityMergeUndo; }

	setEntityMergeUndo(undo?: EntityMergeUndo): void {
		this.entityMergeUndo = undo;
		this.markDirty();
	}

	getRelationshipReview(): Readonly<RelationshipReviewState> {
		return this.relationshipReview;
	}

	setRelationshipReview(review: RelationshipReviewState): void {
		this.relationshipReview = review;
		this.markDirty();
	}

	getAllEdges(): OntologyEdge[] {
		return [...this.edges];
	}

	/**
	 * Get all edges connected to a node (both directions).
	 */
	getConnectedEdges(nodeId: string): OntologyEdge[] {
		const sourceEdges = this.edgesBySource.get(nodeId) || [];
		const targetEdges = this.edgesByTarget.get(nodeId) || [];
		return [...sourceEdges, ...targetEdges];
	}

	addEdge(edge: OntologyEdge): void {
		if (this.edgeById.has(edge.id)) return; // Already exists

		this.edges.push(edge);
		this.indexEdge(edge);
		// Same for the note layer: rebuilding it on load must not schedule a save.
		if (!this.isDerivedEdge(edge)) this.markDirty();
	}

	/** True when this edge belongs to the note layer, judged by its source node. */
	private isDerivedEdge(edge: OntologyEdge): boolean {
		const source = this.nodeById.get(edge.source);
		if (source) return isNoteNode(source);
		// Endpoint not in the graph: fall back to the shape of the edge itself.
		return isNoteLayerEdge(edge);
	}

	removeEdge(id: string): boolean {
		const edge = this.edgeById.get(id);
		if (!edge) return false;

		// Remove from array
		const idx = this.edges.indexOf(edge);
		if (idx >= 0) this.edges.splice(idx, 1);

		// Remove from indexes
		this.unindexEdge(edge);

		this.markDirty();
		return true;
	}

	private removeEdgesByNode(nodeId: string): void {
		const toRemove: string[] = [];

		for (const edge of this.edges) {
			if (edge.source === nodeId || edge.target === nodeId) {
				toRemove.push(edge.id);
			}
		}

		for (const id of toRemove) {
			this.removeEdge(id);
		}
	}

	// --- Graph traversal ---

	getConnectedNodes(nodeId: string): OntologyNode[] {
		const connectedIds = new Set<string>();

		for (const edge of this.getEdgesBySource(nodeId)) {
			connectedIds.add(edge.target);
		}
		for (const edge of this.getEdgesByTarget(nodeId)) {
			connectedIds.add(edge.source);
		}

		const result: OntologyNode[] = [];
		for (const id of connectedIds) {
			const node = this.nodeById.get(id);
			if (node) result.push(node);
		}
		return result;
	}

	// --- Resolution Cache ---

	/**
	 * Get the resolved node ID for a token from persistent cache.
	 * Returns undefined if not cached.
	 */
	getResolvedNodeId(token: string): string | undefined {
		return this.resolutionCache.get(normalizeKey(token));
	}

	/**
	 * Cache a resolution decision (token -> node ID).
	 * This persists across sessions.
	 */
	cacheResolution(token: string, nodeId: string): void {
		this.resolutionCache.set(normalizeKey(token), nodeId);
		this.resolutionCacheDirty = true;
		this.scheduleSave();
	}

	/**
	 * Remove a resolution from the cache.
	 */
	uncacheResolution(token: string): void {
		if (this.resolutionCache.delete(normalizeKey(token))) {
			this.resolutionCacheDirty = true;
			this.scheduleSave();
		}
	}

	/**
	 * Clear all resolution cache entries.
	 */
	clearResolutionCache(): void {
		this.resolutionCache.clear();
		this.resolutionCacheDirty = true;
		this.scheduleSave();
	}

	/**
	 * Get the number of entries in the resolution cache.
	 */
	getResolutionCacheSize(): number {
		return this.resolutionCache.size;
	}

	getResolutionEntries(): [string, string][] { return [...this.resolutionCache]; }

	remapResolutions(from: string, to: string): void {
		for (const [token, id] of this.resolutionCache) {
			if (id === from) this.cacheResolution(token, to);
		}
	}

	// --- Embeddings ---

	/**
	 * Load embeddings from binary file if not already loaded.
	 */
	async ensureEmbeddingsLoaded(): Promise<void> {
		if (this.embeddingsLoaded) return;

		// Load embedding index from plugin data
		const data = await readData(this.plugin);
		this.embeddingIndex = data?.embeddingIndex || null;

		if (!this.embeddingIndex || this.embeddingIndex.nodeIds.length === 0) {
			this.embeddingsLoaded = true;
			return;
		}

		// Stored vectors belong to whichever model produced them. Mixing widths
		// is silently destructive — saveEmbeddingsBinary writes through
		// TypedArray.set, which zero-pads a shorter source, and cosineSimilarity
		// throws on any length mismatch — so discard rather than mix.
		//
		// The model name is the reliable signal: it is recorded in the index and
		// works for custom or self-hosted models the dimension catalogue has
		// never heard of. The width check is a backstop for an index written
		// before the model was recorded.
		const settings = this.plugin.settings;
		const storedModel = this.embeddingIndex.model;
		const catalogueDimensions = getEmbeddingDimensions(
			settings.embeddingProvider,
			settings.embeddingModel
		);
		const inCatalogue = settings.embeddingModel
			? catalogueDimensions !== DEFAULT_EMBEDDING_DIMENSIONS ||
				settings.embeddingModel === 'text-embedding-3-small'
			: false;

		const modelChanged = !!storedModel && storedModel !== settings.embeddingModel;
		const widthChanged = inCatalogue && this.embeddingIndex.dimensions !== catalogueDimensions;

		if (modelChanged || widthChanged) {
			console.warn(
				`[simple-graph-builder] Stored embeddings came from "${storedModel ?? 'unknown'}" ` +
					`(${this.embeddingIndex.dimensions} dims) but the configured model is ` +
					`"${settings.embeddingModel}". Discarding the stale index.`
			);
			new Notice(
				'Embedding model changed. Recompute embeddings in settings to re-enable entity resolution.',
				8000
			);
			this.embeddingIndex = null;
			this.embeddings.clear();
			this.embeddingsLoaded = true;
			return;
		}

		// Load embeddings from binary file
		const pluginDir = this.plugin.manifest.dir || '';
		this.embeddings = await loadEmbeddingsBinary(
			this.plugin.app.vault,
			pluginDir,
			this.embeddingIndex.nodeIds,
			this.embeddingIndex.dimensions
		);

		this.embeddingsLoaded = true;
	}

	/**
	 * Save embeddings to binary file.
	 * Note: The embedding index is saved as part of flush(), not here.
	 */
	async saveEmbeddings(): Promise<void> {
		if (!this.embeddingsDirty) return;

		const settings = this.plugin.settings;

		// Build ordered list of node IDs
		const nodeIds = Array.from(this.embeddings.keys());

		// Take the width from the vectors themselves rather than the model
		// catalogue. A custom or self-hosted embedding model is not in the
		// catalogue, and the catalogue's fallback width would be wrong — which
		// saveEmbeddingsBinary now (correctly) refuses to write.
		// for..of rather than values().next().value: the iterator result is typed
		// `any` on TypeScript 4.9 and `Float32Array | undefined` on newer ones, so
		// either a cast or its absence trips a lint rule on one of the two.
		let firstVector: Float32Array | undefined;
		for (const vector of this.embeddings.values()) {
			firstVector = vector;
			break;
		}
		const dimensions =
			firstVector?.length ??
			getEmbeddingDimensions(settings.embeddingProvider, settings.embeddingModel);

		// Update embedding index (will be saved by flush())
		this.embeddingIndex = {
			nodeIds,
			model: settings.embeddingModel,
			dimensions,
			updatedAt: Date.now(),
		};

		// Save binary file only
		const pluginDir = this.plugin.manifest.dir || '';
		await saveEmbeddingsBinary(
			this.plugin.app.vault,
			pluginDir,
			this.embeddings,
			nodeIds,
			dimensions
		);

		this.embeddingsDirty = false;
	}

	/**
	 * Get embedding for a node.
	 */
	getEmbedding(nodeId: string): Float32Array | undefined {
		return this.embeddings.get(nodeId);
	}

	/**
	 * Set embedding for a node.
	 */
	setEmbedding(nodeId: string, embedding: Float32Array): void {
		this.embeddings.set(nodeId, embedding);
		this.embeddingsDirty = true;
	}

	/**
	 * Remove embedding for a node.
	 */
	removeEmbedding(nodeId: string): void {
		if (this.embeddings.delete(nodeId)) {
			this.embeddingsDirty = true;
		}
	}

	/**
	 * Check if a node has an embedding.
	 */
	hasEmbedding(nodeId: string): boolean {
		return this.embeddings.has(nodeId);
	}

	/**
	 * Get all nodes that have embeddings.
	 */
	getNodesWithEmbeddings(): string[] {
		return Array.from(this.embeddings.keys());
	}

	/**
	 * Get count of nodes with embeddings.
	 */
	getEmbeddingsCount(): number {
		return this.embeddings.size;
	}

	/**
	 * Find nodes similar to the given embedding.
	 * Returns nodes with similarity above threshold, sorted by similarity.
	 * Optionally filter by entity type.
	 */
	findSimilarByEmbedding(
		query: Float32Array,
		threshold: number,
		entityType?: string
	): Array<{ node: OntologyNode; similarity: number }> {
		const results: Array<{ node: OntologyNode; similarity: number }> = [];

		for (const [nodeId, embedding] of this.embeddings) {
			const node = this.nodeById.get(nodeId);
			if (!node) continue;
			if (entityType && (node.entityType || node.label) !== entityType) continue;

			const sim = cosineSimilarity(query, embedding);
			if (sim >= threshold) {
				results.push({ node, similarity: sim });
			}
		}

		// Sort by similarity descending
		return results.sort((a, b) => b.similarity - a.similarity);
	}

	/**
	 * Find candidates for entity resolution in a similarity range.
	 * Used for finding ambiguous matches that need LLM verification.
	 */
	findCandidatesInRange(
		query: Float32Array,
		minThreshold: number,
		maxThreshold: number,
		entityType?: string
	): Array<{ node: OntologyNode; similarity: number }> {
		const results: Array<{ node: OntologyNode; similarity: number }> = [];

		for (const [nodeId, embedding] of this.embeddings) {
			const node = this.nodeById.get(nodeId);
			if (!node) continue;
			if (entityType && (node.entityType || node.label) !== entityType) continue;

			const sim = cosineSimilarity(query, embedding);
			if (sim >= minThreshold && sim < maxThreshold) {
				results.push({ node, similarity: sim });
			}
		}

		// Sort by similarity descending
		return results.sort((a, b) => b.similarity - a.similarity);
	}

	// --- Persistence ---

	private markDirty(): void {
		this.dirty = true;
		this.scheduleSave();
	}

	/** Forget everything in memory and load data.json again. */
	async reload(): Promise<void> {
		if (this.saveTimeout) window.clearTimeout(this.saveTimeout);
		this.saveTimeout = null;
		this.dirty = this.resolutionCacheDirty = this.importsDirty = this.embeddingsDirty = this.embeddingsLoaded = false;
		this.relationshipCorrections.clear();
		this.relationshipReview = {};
		this.resolutionCache.clear();
		this.embeddings.clear();
		this.loaded = false;
		await this.ensureLoaded();
	}

	/**
	 * Another device's save arrived. Take it, unless there are unsaved changes
	 * here: the next flush settles that. Returns whether the graph was reloaded.
	 */
	async reloadIfReplaced(): Promise<boolean> {
		if (!this.loaded || this.dirty || this.importsDirty) return false;
		const graph = (await readData(this.plugin))?.graph;
		if (!graph?.nodes?.length || graph.stamp === this.stamp || this.dirty || this.importsDirty) return false;
		await this.reload();
		return true;
	}

	private scheduleSave(): void {
		if (this.saveTimeout) {
			window.clearTimeout(this.saveTimeout);
		}
		this.saveTimeout = window.setTimeout(() => {
			this.flush().catch(error => console.error('Simple Graph Builder: could not save the graph', error));
		}, SAVE_DEBOUNCE_MS);
	}

	/**
	 * Immediately persist changes to disk. `hashes` changes the analysis records in the same write.
	 */
	flush(analysis?: { file: { path: string }; hash: string; at?: number }, hashes?: (data: HashData) => void): Promise<void> {
		const run = () => this.flushNow(analysis, hashes);
		const next = this.flushing.then(run, run);
		this.flushing = next.catch(() => undefined);
		return next;
	}

	private async flushNow(analysis?: { file: { path: string }; hash: string; at?: number }, hashes?: (data: HashData) => void): Promise<void> {
		if (this.saveTimeout && (!analysis || !this.embeddingsDirty)) {
			window.clearTimeout(this.saveTimeout);
			this.saveTimeout = null;
		}

		// A note commit saves the graph and hash. Keep large binary embedding
		// writes on the normal debounce instead of rewriting them per note.
		if (!analysis && this.embeddingsDirty) {
			await this.saveEmbeddings();
		}

		const needsSave = this.dirty || this.resolutionCacheDirty || this.importsDirty || this.embeddingIndex || analysis;
		if (!needsSave) return;

		// Writes only the cache's own keys, onto data.json as it is when this
		// write's turn comes: settings and hash records belong to other writers.
		// The in-memory graph is read at that moment too, so changes made while
		// the write waited go with it, and the dirty flags clear right then.
		const taken = { graph: false, resolutionCache: false, imports: false };
		let lost: PluginData | undefined;
		let stamp: string | undefined;
		let written = await this.writeJournal();
		let again = false;
		const named = this.journalFile;
		const save = () => updateData(this.plugin, data => {
				again = false;
				// Saved by another device, or an older version there, since this
				// graph was loaded. Writing this one would undo that device's work.
				if (this.dirty && data.graph?.nodes?.length && data.graph.stamp !== this.stamp) {
					lost = { ...data, graph: this.graphForDisk(), entityMergeUndo: this.entityMergeUndo };
					return false;
				}
				// The journal moved on while its file was being written.
				if (this.dreamState.journal && this.journalChanges !== (written?.changes ?? this.journalSaved)) {
					again = true;
					return false;
				}
				if (written) {
					this.dreamState = { ...this.dreamState, undo: { ...describeJournal(this.dreamState.journal!), file: written.file, token: written.token } };
				}
				if (this.dirty) {
					data.graph = this.graphForDisk();
					stamp = data.graph.stamp = newGraphStamp();
					data.entityMergeUndo = this.entityMergeUndo;
					data.dreaming = { ...this.dreamState, journal: undefined };
					taken.graph = true;
				}

				if (this.resolutionCacheDirty) {
					// Convert Map to object for JSON storage
					const cacheObj: ResolutionCache = {};
					for (const [token, nodeId] of this.resolutionCache) {
						cacheObj[token] = nodeId;
					}
					data.resolutionCache = cacheObj;
					taken.resolutionCache = true;
				}

				// Include embedding index if present
				if (this.embeddingIndex) {
					data.embeddingIndex = this.embeddingIndex;
				}

				if (this.importsDirty) {
					data.imports = this.imports;
					taken.imports = true;
				}

				if (analysis) {
					if (!data.hashes?.hashes) data.hashes = { hashes: [] };
					updateNoteHash(data.hashes, analysis.file.path, analysis.hash, analysis.at);
				}
				if (hashes && data.hashes?.hashes) hashes(data.hashes);
				if (!taken.graph && !taken.resolutionCache && !taken.imports && !this.embeddingIndex && !analysis) return false;
				this.dirty = false;
				this.resolutionCacheDirty = false;
				this.importsDirty = false;
			});
		try {
			await save();
			while (again) {
				written = await this.writeJournal();
				await save();
			}
		} catch (error) {
			// Not saved: keep what this write took marked for the next one.
			if (taken.graph) this.dirty = true;
			if (taken.resolutionCache) this.resolutionCacheDirty = true;
			if (taken.imports) this.importsDirty = true;
			throw error;
		}
		if (taken.graph) {
			this.stamp = stamp;
			if (written) this.journalSaved = written.changes;
			this.journalFile = this.dreamState.undo ? written?.file ?? this.journalFile : undefined;
			if (named !== this.journalFile) await this.tidyJournalFiles();
		}
		if (lost) {
			const { graph, hashes, resolutionCache, entityMergeUndo, imports } = lost;
			await writeBackup(this.plugin, 'other-device', { graph, hashes, resolutionCache, entityMergeUndo, imports });
			await this.reload();
			this.plugin.graphReloaded(true);
			throw new Error('Another device changed the graph, so this change was not saved. The other device\'s graph is loaded now. Try again.');
		}
	}

	private graphForDisk(): GraphData {
		// The note layer stays in memory but never reaches disk: it is derived
		// from sourceNotes and Obsidian's link index, and rebuilt on load.
		const noteIds = noteNodeIds(this.nodes);
		return {
			nodes: this.nodes.filter(n => !isNoteNode(n)),
			edges: this.edges.filter(e => !isNoteLayerEdge(e, noteIds)),
			version: this.version,
			relationshipCorrections: this.relationshipCorrections.size
				? [...this.relationshipCorrections.values()].flat() : undefined,
			relationshipReview: this.relationshipReview.cursor || this.relationshipReview.flags?.length || this.relationshipReview.lastBackgroundRequestAt
				? this.relationshipReview : undefined,
		};
	}

	/**
	 * Clear all graph data.
	 */
	clear(): void {
		this.nodes = [];
		this.edges = [];
		this.relationshipCorrections.clear();
		this.entityMergeUndo = undefined;
		this.dreamState = { version: 1 };
		this.relationshipReview = { lastBackgroundRequestAt: this.relationshipReview.lastBackgroundRequestAt };
		this.resolutionCache.clear();
		this.embeddings.clear();
		this.embeddingIndex = null;
		this.rebuildIndexes();
		this.dirty = true;
		this.resolutionCacheDirty = true;
		this.embeddingsDirty = true;
		this.scheduleSave();
	}

	/**
	 * Get statistics about the graph.
	 * Returns dynamic entity type-based counts.
	 */
	getStats(): { nodes: number; edges: number; labels: Record<string, number>; entityTypes: Record<string, number> } {
		const entityTypes: Record<string, number> = {};
		for (const [entityType, nodes] of this.nodesByEntityType) {
			entityTypes[entityType] = nodes.length;
		}

		// Legacy labels support
		const labels: Record<string, number> = {};
		for (const [label, nodes] of this.nodesByLabel) {
			labels[label] = nodes.length;
		}

		return {
			nodes: this.nodes.length,
			edges: this.edges.length,
			labels,
			entityTypes,
		};
	}

	/**
	 * Get a summary string for status bar.
	 */
	getStatsSummary(): string {
		const stats = this.getStats();
		// Prefer entity types over legacy labels
		const counts = Object.keys(stats.entityTypes).length > 0 ? stats.entityTypes : stats.labels;
		const typeCounts = Object.entries(counts)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([type, count]) => `${count} ${type}`)
			.join(', ');

		return `${stats.nodes} nodes, ${stats.edges} edges${typeCounts ? ` (${typeCounts})` : ''}`;
	}
}
