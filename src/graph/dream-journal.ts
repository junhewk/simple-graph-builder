/**
 * What dreaming changed, kept so that all of it can be taken back at once.
 *
 * For each record touched, the journal holds how it was before dreaming and how
 * dreaming left it. Undo puts back the first where the second still stands.
 * Where the user, or an analysis they ran, changed the record since, only
 * dreaming's part is taken out and theirs stays.
 *
 * It is several times the size of the changes, so it has a file of its own that
 * is read only when needed. data.json names that file, and a save writes a new
 * one before naming it, so graph and journal always agree, even when Obsidian is
 * closed in the middle of a run.
 */
import { TFile } from 'obsidian';
import type SimpleGraphBuilderPlugin from '../main';
import type { HashData, NoteHash, OntologyEdge, OntologyNode, RelationshipCorrection, RelationshipEvidence } from '../types';
import { isNoteLayerEdge, isNoteNode, normalizeUnicode } from '../types';
import { edgeMedLit } from '../import/node-props';
import { deleteEntityNote, nodesTouchedBy, syncNoteWriteback, upsertEntityNotes } from '../sync';
import type { GraphCache } from './cache';
import { layoutPath, type EntityMergeUndo } from './entity-merge';
import { getNoteHash, loadHashes, notePathKey, removeNoteHash, updateNoteHash } from './hashes';
import { rebuildNoteLayer } from './merge';
import { parsePositions, serializePositions } from './positions';
import { noteRelationshipEvidence, relationshipId, setNoteRelationshipEvidence } from './relationship-evidence';
import { synthesisOf, type Synthesis } from './synthesis';

interface Entry<T> { before?: T; after?: T; at: number }
type Entries<T> = Record<string, Entry<T>>;

export interface DreamJournal {
	startedAt: number;
	/** The synthesis each entity had before; null for none. */
	syntheses: Record<string, Synthesis | null>;
	nodes: Entries<OntologyNode>;
	edges: Entries<OntologyEdge>;
	corrections: Entries<RelationshipCorrection[]>;
	resolutions: Entries<string>;
	embeddings: Entries<number[]>;
	/** Entity notes a merge rewrote or removed. */
	files: Entries<string>;
	positions: Entries<{ x: number; y: number }>;
	merged: { from: string; into: string }[];
	corrected: number;
	/** The analysis record of each note extracted afresh. */
	renewed: Entries<NoteHash>;
}

/** What data.json knows of the journal. */
export interface DreamUndoInfo {
	startedAt: number;
	notes: number;
	compared: number;
	merged: number;
	corrected: number;
	/** The file, and what it must hold to be the right one. */
	file?: string;
	token?: string;
	/** Notes renamed since it was written. */
	renames?: [string, string][];
}

export function describeJournal(journal: DreamJournal): DreamUndoInfo {
	return {
		startedAt: journal.startedAt, notes: Object.keys(journal.renewed).length, compared: Object.keys(journal.syntheses).length,
		merged: journal.merged.length, corrected: journal.corrected,
	};
}

/** Saved in data.json beside the graph, without the journal itself. */
export interface DreamState {
	version: 1;
	/** Only once loaded; `undo` tells whether there is one. */
	journal?: DreamJournal;
	undo?: DreamUndoInfo;
	/** Entities and notes whose answer could not be used, and for which text. */
	tries?: Record<string, { task: string; count: number; problem: string }>;
	/** Pairs of entities found to be different things, or parted again by Undo. */
	apart?: string[];
	/** Other names a model gave for names in another script, to find the same thing in two languages. */
	names?: Record<string, string[]>;
	/** When the last pass had nothing left to do. */
	finishedAt?: number;
}

/** How often something whose answer could not be used is asked again. */
export const MAX_DREAM_TRIES = 2;

export function setDreamTry(cache: GraphCache, id: string, value?: { task: string; count: number; problem: string }): void {
	const state = cache.getDreamState(), tries = { ...state.tries };
	if (value) tries[id] = value;
	else delete tries[id];
	cache.setDreamState({ ...state, tries });
}

const copy = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)) as T);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const has = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

export const pairKey = (a: string, b: string): string => (a < b ? [a, b] : [b, a]).join('\u0000');

function newJournal(): DreamJournal {
	return {
		startedAt: Date.now(), syntheses: {}, nodes: {}, edges: {}, corrections: {}, resolutions: {},
		embeddings: {}, files: {}, positions: {}, merged: [], corrected: 0, renewed: {},
	};
}

/** Theirs where they changed something after `after`; otherwise what was before. */
function threeWay<T>(before: T | undefined, after: T | undefined, current: T | undefined): T | undefined {
	return same(current, after) ? before : current;
}

/** Members added since stay, and members removed since stay out. */
function mergeLists<T>(before: readonly T[], after: readonly T[], current: readonly T[], key: (item: T) => string): T[] {
	const index = (list: readonly T[]) => new Map(list.map(item => [key(item), item]));
	const [b, a, c] = [index(before), index(after), index(current)];
	return [...new Set([...b.keys(), ...c.keys()])].flatMap(id => {
		const item = threeWay(b.get(id), a.get(id), c.get(id));
		return item === undefined ? [] : [item];
	});
}

function mergeProperties<P extends object>(before: P, after: P, current: P, skip: readonly string[]): P {
	const [b, a, c] = [before, after, current] as Record<string, unknown>[];
	const result: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(b), ...Object.keys(c)])) {
		if (skip.includes(key)) continue;
		const value = threeWay(b[key], a[key], c[key]);
		if (value !== undefined) result[key] = value;
	}
	return result as P;
}

/** Compared without the synthesis, which has its own record, the time of the last edit, and where its note was put. */
const plainNode = (node?: OntologyNode): OntologyNode | undefined => {
	if (!node) return;
	const properties = { ...node.properties };
	delete properties.synthesis;
	delete properties.entityNotePath;
	return { ...node, properties, updatedAt: 0 };
};

function mergeNode(before: OntologyNode | undefined, after: OntologyNode | undefined, current: OntologyNode | undefined): OntologyNode | undefined {
	if (same(plainNode(current), plainNode(after))) {
		const path = current?.properties.entityNotePath;
		return before && path && !before.properties.entityNotePath ? { ...before, properties: { ...before.properties, entityNotePath: path } } : before;
	}
	if (!before && after && current) {
		// Dreaming made it and the user added to it: theirs stays.
		const added = current.sourceNotes.filter(note => !after.sourceNotes.includes(note));
		return added.length ? { ...current, sourceNotes: added } : current;
	}
	if (!before || (after && !current)) return current;
	const path = (note: string) => normalizeUnicode(note);
	if (!current) return before;
	if (!after) return { ...before, sourceNotes: [...new Set([...before.sourceNotes, ...current.sourceNotes])] };
	const aliases = mergeLists(before.properties.aliases ?? [], after.properties.aliases ?? [], current.properties.aliases ?? [], alias => alias);
	return {
		...mergeProperties(before, after, current, ['properties', 'sourceNotes']),
		sourceNotes: mergeLists(before.sourceNotes, after.sourceNotes, current.sourceNotes, path),
		properties: {
			...mergeProperties(before.properties, after.properties, current.properties, ['aliases']),
			...(aliases.length || before.properties.aliases ? { aliases } : {}),
		},
	};
}

const evidenceKey = (item: RelationshipEvidence): string => `${notePathKey(item.note)}\u0000${item.correctionId ?? ''}`;

function mergeEdge(before: OntologyEdge | undefined, after: OntologyEdge | undefined, current: OntologyEdge | undefined): OntologyEdge | undefined {
	if (same(current, after)) return before;
	const base = current ?? before;
	if (!base) return;
	const evidence = (edge?: OntologyEdge) => (edge ? noteRelationshipEvidence(edge) : []);
	const kept = mergeLists(evidence(before), evidence(after), evidence(current), evidenceKey);
	const merged = copy(base);
	if (before && after && current) merged.properties = mergeProperties(before.properties, after.properties, current.properties, []);
	if (!kept.length && !Object.keys(edgeMedLit(merged)).length) return;
	setNoteRelationshipEvidence(merged, copy(kept));
	return merged;
}

const mergeCorrections = (before?: RelationshipCorrection[], after?: RelationshipCorrection[], current?: RelationshipCorrection[]) => {
	const list = mergeLists(before ?? [], after ?? [], current ?? [], item => item.id);
	return list.length ? list : undefined;
};

type Merge<T> = (before?: T, after?: T, current?: T) => T | undefined;

function touch<T>(records: Entries<T>, key: string, before: T | undefined, after: T | undefined, merge: Merge<T> = threeWay): void {
	const old = has(records, key) ? records[key] : undefined;
	// Changed by someone else since dreaming last touched it: that is now part of what to go back to.
	const start = !old ? before : same(old.after, before) ? old.before : merge(old.before, old.after, before);
	records[key] = { before: copy(start), after: copy(after), at: old?.at ?? Date.now() };
}

/** Records changes to one graph as dreaming makes them. */
export class DreamRecorder {
	constructor(private readonly cache: GraphCache) {}

	private update(change: (journal: DreamJournal) => void): void {
		const state = this.cache.getDreamState();
		if (state.undo && !state.journal) throw new Error('The record of dreaming is not loaded.');
		const journal = state.journal ?? newJournal();
		change(journal);
		this.cache.setDreamState({ ...state, journal }, true);
	}

	synthesis(id: string, change: () => void): void {
		const node = this.cache.getNodeById(id);
		const before = node && synthesisOf(node);
		this.update(journal => { if (!has(journal.syntheses, id)) journal.syntheses[id] = copy(before) ?? null; });
		change();
	}

	/** `change` corrects one relationship between two entities, taken from one note. */
	relationship<T>(source: string, target: string, note: string, change: () => T): T {
		const edges = () => new Map(this.cache.getConnectedEdges(source)
			.filter(edge => (edge.source === target || edge.target === target) && !isNoteLayerEdge(edge)).map(edge => [edge.id, copy(edge)]));
		const corrections = () => copy([...this.cache.getRelationshipCorrections(note)]);
		const before = edges(), listed = corrections();
		const result = change();
		const after = edges();
		this.update(journal => {
			for (const id of new Set([...before.keys(), ...after.keys()])) {
				if (!same(before.get(id), after.get(id))) touch(journal.edges, id, before.get(id), after.get(id), mergeEdge);
			}
			touch(journal.corrections, note, listed.length ? listed : undefined, corrections(), mergeCorrections);
			journal.corrected++;
		});
		return result;
	}

	/** `change` puts a new extraction of `note` in place of the old one. `names` are the entities it names. */
	extraction(note: string, names: readonly string[], hash: { before?: NoteHash; after: NoteHash }, change: () => void): void {
		const { cache } = this;
		const ids = new Set<string>();
		const nodes = () => {
			for (const node of cache.getNodesBySourceNote(note)) if (!isNoteNode(node)) ids.add(node.id);
			for (const name of names) ids.add(cache.getNodeByNameOrAlias(name)?.id ?? '');
			return new Map([...ids].map(id => [id, copy(cache.getNodeById(id))]));
		};
		const edges = () => new Map([...ids].flatMap(id => cache.getConnectedEdges(id)).filter(edge => !isNoteLayerEdge(edge)).map(edge => [edge.id, copy(edge)]));
		const corrections = () => { const list = cache.getRelationshipCorrections(note); return list.length ? copy([...list]) : undefined; };
		const oldNodes = nodes(), oldEdges = edges(), oldCorrections = corrections();
		change();
		const newNodes = nodes(), newEdges = edges();
		this.update(journal => {
			for (const id of newNodes.keys()) {
				if (!same(oldNodes.get(id), newNodes.get(id))) touch(journal.nodes, id, oldNodes.get(id), newNodes.get(id), mergeNode);
			}
			for (const id of new Set([...oldEdges.keys(), ...newEdges.keys()])) {
				if (!same(oldEdges.get(id), newEdges.get(id))) touch(journal.edges, id, oldEdges.get(id), newEdges.get(id), mergeEdge);
			}
			if (!same(oldCorrections, corrections())) touch(journal.corrections, note, oldCorrections, corrections(), mergeCorrections);
			touch(journal.renewed, note, hash.before, hash.after);
		});
	}

	/** Takes the record a merge keeps of itself. It may be given twice, the second time complete. */
	merge(pairs: { sourceId: string; targetId: string }[]): (undo: EntityMergeUndo) => void {
		const start = copy(this.cache.getDreamState().journal);
		return undo => {
			const journal = copy(start) ?? newJournal();
			for (const { key, before, after } of undo.nodes) touch(journal.nodes, key, before, after, mergeNode);
			for (const { key, before, after } of undo.edges) touch(journal.edges, key, before, after, mergeEdge);
			for (const { key, before, after } of undo.corrections) touch(journal.corrections, key, before, after, mergeCorrections);
			for (const { key, before, after } of undo.resolutions) touch(journal.resolutions, key, before, after);
			for (const { key, before, after } of undo.embeddings) touch(journal.embeddings, key, before, after);
			for (const { path, before, after } of undo.notes) touch(journal.files, path, before ?? undefined, after ?? undefined);
			for (const { key, before, after } of undo.positions) touch(journal.positions, key, before, after);
			for (const { sourceId, targetId } of pairs) journal.merged.push({ from: sourceId, into: targetId });
			this.cache.setDreamState({ ...this.cache.getDreamState(), journal });
		};
	}
}

/** Follow note renames, in their order: the journal names notes by path, as keys and as values. */
export function renameInJournal(journal: DreamJournal, renames: readonly [string, string][]): DreamJournal {
	const names = new Map<string, string>();
	for (const [from, to] of renames) {
		for (const [first, last] of names) if (last === from) names.set(first, to);
		if (!names.has(from)) names.set(from, to);
	}
	const follow = (text: string) => names.get(text) ?? names.get(normalizeUnicode(text)) ?? text;
	const walk = (value: unknown): unknown => {
		if (typeof value === 'string') return follow(value);
		if (Array.isArray(value)) return value.map(walk);
		if (!value || typeof value !== 'object') return value;
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [follow(key), walk(item)]));
	};
	return walk(journal) as DreamJournal;
}

export interface DreamUndone { notes: number; syntheses: number; corrections: number; merges: number; keptFiles: string[] }

/**
 * Take back everything dreaming changed. The user's own corrections, merges,
 * analyses and edits made meanwhile stay.
 */
export async function undoDreaming(plugin: SimpleGraphBuilderPlugin): Promise<DreamUndone | undefined> {
	const cache = plugin.graphCache;
	await cache.loadDreamJournal();
	if (!cache.getDreamState().journal) return;
	await plugin.prepareEntityMerge?.();
	await cache.ensureEmbeddingsLoaded();
	const hashes = await loadHashes(plugin);
	const adapter = plugin.app.vault.adapter, layout = layoutPath(plugin);
	const positions = parsePositions(await adapter.exists(layout) ? await adapter.read(layout) : null);
	const texts = new Map<string, string | null>();
	for (const path of Object.keys(cache.getDreamState().journal?.files ?? {})) {
		const file = plugin.app.vault.getAbstractFileByPath(path);
		texts.set(path, file instanceof TFile ? await plugin.app.vault.read(file) : null);
	}

	// The graph itself goes back in one step, with nothing awaited in it.
	const state = cache.getDreamState(), journal = state.journal;
	if (!journal) return;
	// What dreaming recorded for a note it extracted is not an analysis by the user.
	const ours = new Map(Object.entries(journal.renewed).filter(([note, { after }]) => same(getNoteHash(hashes, note), after)).map(([note, { before }]) => [note, before]));
	const analyzed = analyzedNotes({ hashes: hashes.hashes.flatMap(item => (ours.has(item.path) ? ours.get(item.path) ?? [] : item)) });
	const again = new Set(Object.keys(journal.renewed).filter(note => !ours.has(note) && analyzed.has(note)));
	const renewedFiles = !plugin.settings.enableEntityNotes ? [] : Object.keys(journal.renewed).flatMap(path => {
		const file = plugin.app.vault.getMarkdownFiles().find(item => normalizeUnicode(item.path) === path);
		return file ? [{ file, before: nodesTouchedBy(plugin, file.path) }] : [];
	});
	const inVault = (note: string) => plugin.app.vault.getAbstractFileByPath(note) instanceof TFile ||
		plugin.app.vault.getAbstractFileByPath(note.normalize('NFD')) instanceof TFile;
	// The user merged the surviving entity further: that merge stands, and so does the one under it.
	const standing = new Set(journal.merged.filter(({ into }) => journal.nodes[into]?.after && !cache.getNodeById(into)).map(({ from }) => from));
	const touches = (edge?: OntologyEdge) => !!edge && (standing.has(edge.source) || standing.has(edge.target));

	// A correction the user made on top of dreaming's keeps the ground it stands on.
	const users = cache.getAllRelationshipCorrections().filter(item => item.by !== 'agent');
	const kept = new Set<string>(), keptIds = new Set<string>();
	for (const [note, entry] of Object.entries(journal.corrections)) {
		const old = new Set((entry.before ?? []).map(item => item.id));
		for (const item of entry.after ?? []) {
			if (item.by !== 'agent' || old.has(item.id) || !item.replacement) continue;
			const replaced = relationshipId(item.replacement);
			if (!users.some(user => notePathKey(user.evidence.note) === notePathKey(note) && relationshipId(user.original) === replaced)) continue;
			kept.add(`${relationshipId(item.original)}\u0000${notePathKey(note)}`);
			keptIds.add(item.id);
		}
	}

	const nodes = Object.entries(journal.nodes).filter(([id]) => !standing.has(id)).map(([id, { before, after }]) => {
		const current = cache.getNodeById(id);
		const node = copy(mergeNode(before, after, current));
		if (!node || !again.size) return { id, current, node };
		// The user has analyzed the note again since, and it did not name this entity.
		const sources = node.sourceNotes.filter(note => !again.has(normalizeUnicode(note)) || !!current?.sourceNotes.includes(note));
		if (sources.length === node.sourceNotes.length) return { id, current, node };
		return { id, current, node: sources.length ? { ...node, sourceNotes: sources } : undefined };
	});
	const edges = Object.entries(journal.edges).filter(([, { before, after }]) => !touches(before) && !touches(after)).map(([id, { before, after, at }]) => {
		const current = cache.getEdgeById(id);
		const edge = copy(mergeEdge(before, after, current));
		if (!edge) return { id, current, edge };
		const now = new Set((current ? noteRelationshipEvidence(current) : []).map(item => JSON.stringify(item)));
		const evidence = noteRelationshipEvidence(edge);
		const valid = evidence.filter(item => {
			if (now.has(JSON.stringify(item))) return true;
			const note = notePathKey(item.note);
			if (kept.has(`${relationshipId(edge)}\u0000${note}`) || !inVault(note)) return false;
			// A later analysis of the note has already said what it holds.
			const last = analyzed.get(note);
			return !last || last.at <= at || (item.bodyHash !== undefined && item.bodyHash === last.hash);
		});
		if (valid.length === evidence.length) return { id, current, edge };
		if (!valid.length && !Object.keys(edgeMedLit(edge)).length) return { id, current, edge: undefined };
		setNoteRelationshipEvidence(edge, valid);
		return { id, current, edge };
	});
	const corrections = Object.entries(journal.corrections).map(([note, { before, after }]) => {
		const current = cache.getRelationshipCorrections(note);
		const ours = mergeCorrections(before, after, [...current]) ?? [];
		return { note, list: copy([...ours, ...current.filter(item => keptIds.has(item.id))]) };
	});

	// An entity dreaming made stays as long as something of the user's hangs on it.
	const undone = new Set(edges.map(({ id }) => id)), needed = new Set<string>();
	for (const edge of [...cache.getAllEdges().filter(item => !undone.has(item.id)), ...edges.flatMap(item => item.edge ?? [])]) {
		if (!isNoteLayerEdge(edge)) needed.add(edge.source).add(edge.target);
	}
	const keepNeeded = ({ id, current, node }: typeof nodes[number]) => ({ id, current, node: node ?? (needed.has(id) ? current : undefined) });

	const touched = new Set<string>();
	for (const { edge, id } of edges) {
		const old = journal.edges[id];
		for (const item of [edge, old.before, old.after]) if (item) touched.add(item.source);
		cache.removeEdge(id);
	}
	for (const { id, current, node } of nodes.map(keepNeeded)) {
		touched.add(id);
		if (node === current) continue;
		// Removing an entity takes its other relations along; replacing it in place does not.
		if (node) cache.addNode(node);
		else cache.removeNode(id);
	}
	let syntheses = 0;
	for (const [id, before] of Object.entries(journal.syntheses)) {
		const node = cache.getNodeById(id);
		if (!node) continue;
		syntheses++;
		const { updatedAt } = node;
		cache.editNode(node, live => {
			if (before) live.properties.synthesis = copy(before);
			else delete live.properties.synthesis;
		});
		if (updatedAt === undefined) delete node.updatedAt;
		else node.updatedAt = updatedAt;
	}
	for (const { edge } of edges) if (edge && cache.getNodeById(edge.source) && cache.getNodeById(edge.target)) cache.addEdge(edge);
	for (const { note, list } of corrections) cache.setRelationshipCorrections(note, list);
	for (const [token, { before, after }] of Object.entries(journal.resolutions)) {
		if (cache.getResolvedNodeId(token) !== after || (before && !cache.getNodeById(before))) continue;
		if (before) cache.cacheResolution(token, before);
		else cache.uncacheResolution(token);
	}
	for (const [id, { before, after }] of Object.entries(journal.embeddings)) {
		const current = cache.getEmbedding(id);
		if (!same(current && Array.from(current), after) || !cache.getNodeById(id)) continue;
		if (before) cache.setEmbedding(id, new Float32Array(before));
		else cache.removeEmbedding(id);
	}
	const parted = journal.merged.filter(({ from }) => !standing.has(from));
	cache.setDreamState({
		version: 1,
		...(state.names ? { names: state.names } : {}),
		// Not to be merged again the next time dreaming runs.
		apart: [...new Set([...(state.apart ?? []), ...parted.map(({ from, into }) => pairKey(from, into))])],
	});
	cache.resetNoteLayer();
	rebuildNoteLayer(cache, plugin.app);
	await cache.flush(undefined, data => {
		for (const [note, before] of ours) {
			if (!same(getNoteHash(data, note), journal.renewed[note].after)) continue;
			if (before) updateNoteHash(data, note, before.hash, before.analyzedAt);
			else removeNoteHash(data, note);
		}
	});

	for (const [id, { before, after }] of Object.entries(journal.positions)) {
		if (!same(positions.get(id), after)) continue;
		if (before) positions.set(id, before);
		else positions.delete(id);
	}
	if (Object.keys(journal.positions).length) await adapter.write(layout, serializePositions(positions));
	const keptFiles = await restoreFiles(plugin, journal, texts);
	if (plugin.settings.enableEntityNotes) {
		await upsertEntityNotes(plugin, [...touched].flatMap(id => {
			const node = cache.getNodeById(id);
			const path = node?.properties.entityNotePath;
			// What was just restored byte for byte is already right.
			return node && !isNoteNode(node) && !(typeof path === 'string' && has(journal.files, path) && !keptFiles.includes(path)) ? [node] : [];
		}));
	}
	for (const { file, before } of renewedFiles) await syncNoteWriteback(plugin, file, before);
	// Notes of entities dreaming made, and then merged into another, came back with the files above.
	for (const [id, { before }] of Object.entries(journal.nodes)) {
		if (before || cache.getNodeById(id)) continue;
		for (const path of Object.keys(journal.files)) {
			await deleteEntityNote(plugin, { id, entityType: 'CONCEPT', properties: { name: '', entityNotePath: path }, sourceNotes: [] }, { keepEdited: true });
		}
	}
	return { notes: Object.keys(journal.renewed).length, syntheses, corrections: journal.corrected, merges: parted.length, keptFiles };
}

async function restoreFiles(plugin: SimpleGraphBuilderPlugin, journal: DreamJournal, texts: ReadonlyMap<string, string | null>): Promise<string[]> {
	const kept: string[] = [];
	for (const [path, { before, after }] of Object.entries(journal.files)) {
		if ((texts.get(path) ?? undefined) !== after) { kept.push(path); continue; }
		await plugin.writeGuard.guard(path, async () => {
			const file = plugin.app.vault.getAbstractFileByPath(path);
			if (before === undefined) { if (file instanceof TFile) await plugin.app.fileManager.trashFile(file); }
			else if (file instanceof TFile) await plugin.app.vault.process(file, text => (text === after ? before : text));
			else await plugin.app.vault.create(path, before);
		});
	}
	return kept;
}

function analyzedNotes(hashes: HashData): Map<string, { hash: string; at: number }> {
	return new Map(hashes.hashes.map(item => [notePathKey(item.path), { hash: item.hash, at: item.analyzedAt ?? 0 }]));
}
