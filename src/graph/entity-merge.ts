/** Manual merge journal. Only changed records are saved; later edits are never overwritten by Undo. */
import { TFile } from 'obsidian';
import type SimpleGraphBuilderPlugin from '../main';
import type { GraphCache } from './cache';
import type { OntologyNode, OntologyEdge, RelationshipCorrection } from '../types';
import { getNodeEntityType, isNoteNode, isNoteLayerEdge, normalizeKey } from '../types';
import { EntityResolver } from './resolver';
import { generateEdgeId, rebuildNoteLayer } from './merge';
import { deleteEntityNote, upsertEntityNotes } from '../sync';
import { parsePositions, serializePositions } from './positions';

interface Change<T> { key: string; before?: T; after?: T }
interface NoteChange { path: string; before: string | null; after: string | null }
export interface EntityMergeUndo {
	version: 1;
	sourceId: string;
	targetId: string;
	sourceName: string;
	targetName: string;
	/** A refused Undo stays unavailable, including after restart. A new merge replaces it. */
	unavailableReason?: string;
	nodes: Change<OntologyNode>[];
	edges: Change<OntologyEdge>[];
	corrections: Change<RelationshipCorrection[]>[];
	resolutions: Change<string>[];
	embeddings: Change<number[]>[];
	notes: NoteChange[];
	positions: Change<{ x: number; y: number }>[];
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function changes<T>(before: Map<string, T>, after: Map<string, T>): Change<T>[] {
	return [...new Set([...before.keys(), ...after.keys()])].flatMap(key => same(before.get(key), after.get(key))
		? [] : [{ key, before: before.get(key), after: after.get(key) }]);
}

function snapshot(cache: GraphCache) {
	const corrections = new Map<string, RelationshipCorrection[]>();
	for (const item of copy(cache.getAllRelationshipCorrections())) {
		const list = corrections.get(item.evidence.note) ?? [];
		list.push(item);
		corrections.set(item.evidence.note, list);
	}
	return {
		nodes: new Map(copy(cache.getAllNodes().filter(node => !isNoteNode(node))).map(node => [node.id, node])),
		edges: new Map(copy(cache.getAllEdges().filter(edge => !isNoteLayerEdge(edge))).map(edge => [edge.id, edge])),
		corrections,
		resolutions: new Map(cache.getResolutionEntries()),
		embeddings: new Map(cache.getNodesWithEmbeddings().map(id => [id, Array.from(cache.getEmbedding(id)!)])),
	};
}

export function previewEntityMerge(cache: GraphCache, sourceId: string, targetId: string): { moved: number; duplicates: number; selfLoops: number } {
	const sourceEdges = [...new Map(cache.getConnectedEdges(sourceId).filter(edge => !isNoteLayerEdge(edge)).map(edge => [edge.id, edge])).values()];
	const seen = new Set(cache.getAllEdges().filter(edge => edge.source !== sourceId && edge.target !== sourceId)
		.map(edge => generateEdgeId(edge.source, edge.target, edge.relationship)));
	let duplicates = 0, selfLoops = 0;
	for (const edge of sourceEdges) {
		const from = edge.source === sourceId ? targetId : edge.source;
		const to = edge.target === sourceId ? targetId : edge.target;
		const key = generateEdgeId(from, to, edge.relationship);
		if (seen.has(key)) duplicates++;
		seen.add(key);
		if (from === to) selfLoops++;
	}
	return { moved: sourceEdges.length, duplicates, selfLoops };
}

/** Suggestions only. Never automatically merge narrower, broader or differently typed concepts. */
export function possibleDuplicates(cache: GraphCache, source: OntologyNode): OntologyNode[] {
	const simplify = (value: string) => normalizeKey(value).replace(/ies\b/g, 'y').replace(/s\b/g, '').replace(/[\s\p{Pd}_]+/gu, '');
	const names = [source.properties.name, ...(source.properties.aliases ?? [])].map(simplify);
	return cache.getAllNodes().filter(node => node.id !== source.id && !isNoteNode(node) &&
		[node.properties.name, ...(node.properties.aliases ?? [])].some(value => {
			const other = simplify(value);
			return names.some(name => name.length >= 3 && other.length >= 3 && (name.includes(other) || other.includes(name)));
		})).sort((a, b) => Number(getNodeEntityType(b) === getNodeEntityType(source)) - Number(getNodeEntityType(a) === getNodeEntityType(source)) ||
		a.properties.name.localeCompare(b.properties.name)).slice(0, 8);
}

function layoutPath(plugin: SimpleGraphBuilderPlugin): string {
	return `${plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`}/graph-layout.json`;
}

async function noteText(plugin: SimpleGraphBuilderPlugin, path: string): Promise<string | null> {
	const file = plugin.app.vault.getAbstractFileByPath(path);
	return file instanceof TFile ? plugin.app.vault.read(file) : null;
}

const busy = new WeakSet<SimpleGraphBuilderPlugin>();

export async function mergeEntity(plugin: SimpleGraphBuilderPlugin, sourceId: string, targetId: string): Promise<EntityMergeUndo> {
	if (busy.has(plugin)) throw new Error('An entity merge or Undo is already running.');
	busy.add(plugin);
	try { return await performMerge(plugin, sourceId, targetId); }
	finally { busy.delete(plugin); }
}

async function performMerge(plugin: SimpleGraphBuilderPlugin, sourceId: string, targetId: string): Promise<EntityMergeUndo> {
	const cache = plugin.graphCache;
	await plugin.prepareEntityMerge?.();
	await cache.ensureEmbeddingsLoaded();
	const source = cache.getNodeById(sourceId), target = cache.getNodeById(targetId);
	if (!source || !target || sourceId === targetId || isNoteNode(source) || isNoteNode(target)) throw new Error('Choose two different entities.');
	const notes = new Map<string, string | null>();
	const remember = async (path: string) => { if (!notes.has(path)) notes.set(path, await noteText(plugin, path)); };
	// Incoming entities' managed relationship links must follow the survivor too.
	const writeIds = new Set([targetId, ...cache.getEdgesByTarget(sourceId).map(edge => edge.source)]);
	if (plugin.settings.enableEntityNotes && typeof source.properties.entityNotePath === 'string') await remember(source.properties.entityNotePath);
	// No asynchronous work between the snapshot and the graph mutation.
	const before = snapshot(cache);
	if (!new EntityResolver(cache, plugin.settings).mergeEntities(sourceId, targetId)) throw new Error('These entities can no longer be merged.');
	const after = snapshot(cache);
	const undo: EntityMergeUndo = {
		version: 1, sourceId, targetId, sourceName: source.properties.name, targetName: target.properties.name,
		nodes: changes(before.nodes, after.nodes), edges: changes(before.edges, after.edges),
		corrections: changes(before.corrections, after.corrections), resolutions: changes(before.resolutions, after.resolutions),
		embeddings: changes(before.embeddings, after.embeddings), notes: [], positions: [],
	};
	// Retain the journal even if a write-back fails partway through.
	cache.setEntityMergeUndo(undo);
	try {
		if (plugin.settings.enableEntityNotes) {
			await deleteEntityNote(plugin, source);
			await upsertEntityNotes(plugin, [...writeIds].flatMap(id => {
				const node = cache.getNodeById(id);
				return node && !isNoteNode(node) ? [node] : [];
			}), { beforeWrite: remember });
		}
	} finally {
		// Path assignment can update neighbors as well as the survivor.
		const final = snapshot(cache);
		const assigned = new Set([...writeIds, ...[...writeIds].flatMap(id => cache.getEdgesBySource(id).map(edge => edge.target))]);
		for (const id of assigned) {
			const old = before.nodes.get(id), node = final.nodes.get(id);
			if (!old || !node || old.properties.entityNotePath === node.properties.entityNotePath) continue;
			const existing = undo.nodes.find(change => change.key === id);
			if (existing) existing.after = node;
			else undo.nodes.push({ key: id, before: old, after: node });
		}
		for (const [path, content] of notes) {
			const current = await noteText(plugin, path);
			if (content !== current) undo.notes.push({ path, before: content, after: current });
		}
		const path = layoutPath(plugin), adapter = plugin.app.vault.adapter;
		const positions = parsePositions(await adapter.exists(path) ? await adapter.read(path) : null);
		const oldPositions = new Map(positions);
		if (!positions.has(targetId) && positions.has(sourceId)) positions.set(targetId, positions.get(sourceId)!);
		positions.delete(sourceId);
		undo.positions = changes(oldPositions, positions);
		if (undo.positions.length) await adapter.write(path, serializePositions(positions));
		cache.resetNoteLayer();
		rebuildNoteLayer(cache, plugin.app);
		cache.setEntityMergeUndo(undo);
		await cache.flush();
	}
	return undo;
}

export async function undoEntityMerge(plugin: SimpleGraphBuilderPlugin): Promise<EntityMergeUndo | undefined> {
	if (busy.has(plugin)) throw new Error('An entity merge or Undo is already running.');
	busy.add(plugin);
	try { return await performUndo(plugin); }
	finally { busy.delete(plugin); }
}

async function performUndo(plugin: SimpleGraphBuilderPlugin): Promise<EntityMergeUndo | undefined> {
	const cache = plugin.graphCache, undo = cache.getEntityMergeUndo();
	if (!undo) return;
	if (undo.unavailableReason) throw new Error(undo.unavailableReason);
	const refuse = async (reason: string): Promise<never> => {
		cache.setEntityMergeUndo({ ...undo, unavailableReason: reason });
		await cache.flush();
		throw new Error(reason);
	};
	await plugin.prepareEntityMerge?.();
	await cache.ensureEmbeddingsLoaded();
	const current = snapshot(cache);
	for (const key of ['nodes', 'edges', 'corrections', 'resolutions', 'embeddings'] as const) {
		for (const change of undo[key]) {
			if (!same(current[key].get(change.key), change.after)) return refuse('The merged entities changed after this merge. Undo would overwrite later work.');
		}
	}
	// Reject new relationships too, rather than leaving a dangling endpoint.
	const known = new Set(undo.edges.flatMap(change => change.after ? [change.key] : []));
	const beforeEdges = new Set(undo.edges.flatMap(change => change.before ? [change.key] : []));
	for (const edge of current.edges.values()) {
		if ((edge.source === undo.sourceId || edge.target === undo.sourceId) && !known.has(edge.id) && !beforeEdges.has(edge.id)) {
			return refuse('New relationships use the merged entity. Undo would overwrite later work.');
		}
	}
	for (const note of undo.notes) {
		if (await noteText(plugin, note.path) !== note.after) return refuse(`“${note.path}” changed after the merge. Undo would overwrite that edit.`);
	}
	// Validate all notes before touching any, then restore the exact original bytes.
	for (const note of undo.notes) {
		await plugin.writeGuard.guard(note.path, async () => {
			const file = plugin.app.vault.getAbstractFileByPath(note.path);
			if (note.before === null) { if (file instanceof TFile) await plugin.app.fileManager.trashFile(file); }
			else if (file instanceof TFile) await plugin.app.vault.process(file, () => note.before!);
			else await plugin.app.vault.create(note.path, note.before);
		});
	}
	for (const change of undo.edges) cache.removeEdge(change.key);
	for (const change of undo.nodes) {
		if (change.before) cache.addNode(copy(change.before));
		else cache.removeNode(change.key);
	}
	for (const change of undo.edges) if (change.before) cache.addEdge(copy(change.before));
	for (const change of undo.corrections) cache.setRelationshipCorrections(change.key, copy(change.before ?? []));
	for (const change of undo.resolutions) {
		if (change.before) cache.cacheResolution(change.key, change.before);
		else cache.uncacheResolution(change.key);
	}
	for (const change of undo.embeddings) {
		if (change.before) cache.setEmbedding(change.key, new Float32Array(change.before));
		else cache.removeEmbedding(change.key);
	}
	const path = layoutPath(plugin), adapter = plugin.app.vault.adapter;
	const positions = parsePositions(await adapter.exists(path) ? await adapter.read(path) : null);
	for (const change of undo.positions) {
		if (change.before) positions.set(change.key, change.before);
		else positions.delete(change.key);
	}
	if (undo.positions.length) await adapter.write(path, serializePositions(positions));
	cache.resetNoteLayer();
	rebuildNoteLayer(cache, plugin.app);
	cache.setEntityMergeUndo(undefined);
	await cache.flush();
	return undo;
}
