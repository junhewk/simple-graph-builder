/**
 * Agents adding to the graph: the plugin side of the extraction tools.
 *
 * The agent reads a note and extracts from it with its own model, so the user
 * needs no API key here. This hands the agent the note and the same rules a
 * provider gets, then checks what comes back with the same parser and merges
 * it the way the analyze command does.
 *
 * Off unless the user turns on `mcpGraphWrites`. It changes the graph and, if
 * vault write-back is on, what write-back writes; never a note's text.
 */
import { TFile } from 'obsidian';
import type SimpleGraphBuilderPlugin from '../main';
import { getAnalysisEligibility } from '../analysis/exclusions';
import { Dreamer } from './dreamer';
import { Renewals } from './renewal';
import { applyExtraction, isAnalyzingVault, planVaultAnalysis } from '../commands/analyze';
import { parseExtraction, validateEnvelope } from '../extraction/llm-client';
import { buildAgentExtractionInstructions, truncateContent } from '../extraction/prompts';
import { getExtractionConfigError } from '../extraction/providers/models';
import { backupBeforeReplacing, exclusively } from '../graph/backup';
import { DreamRecorder } from '../graph/dream-journal';
import { mergeEntityPairs } from '../graph/entity-merge';
import { commonRelationshipVerbs } from '../graph/merge';
import { computeNoteHashes, getNoteHash, hasNoteChangedByHashes, loadHashes } from '../graph/hashes';
import { stripFrontmatter } from '../sync/note-content';
import { getNodeEntityType, isNoteNode, normalizeKey } from '../types';
import type { OntologyNode } from '../types';
import type { NotFound } from '../query/types';

/** Same floor as the analyze commands. */
const MIN_BODY_CHARS = 50;
const DEFAULT_MAX_CHARS = 40000;
const EXISTING_ENTITY_LIMIT = 150;
const EXISTING_VERB_LIMIT = 60;
const MAX_MERGES = 200;
const NOT_ALLOWED = 'The user turned this off in the settings of Simple Graph Builder. Nothing was changed.';

export type NoteStatus = 'new' | 'changed' | 'unchanged';

export interface PendingNotes {
	notes: { path: string; status: 'new' | 'changed' }[];
	/** Notes waiting in all, including those past `limit`. */
	pending: number;
	up_to_date: number;
	too_short: number;
	/** Listed notes whose results were refused at least twice since Obsidian started. */
	failed?: { path: string; problem: string }[];
}

export interface ExtractionTask {
	note: string;
	/** Pass back to submit_extraction; refused if the note changed meanwhile. */
	hash: string;
	status: NoteStatus;
	instructions: string;
	text: string;
	truncated: boolean;
	existing_entities: string[];
	existing_entity_count: number;
	existing_relationships: string[];
}

export interface SubmitResult {
	note: string;
	received: { entities: number; relationships: number };
	added: { entities: number; merged_entities: number; relationships: number };
	dropped: { item: string; problem: string }[];
}

export interface EntityListing {
	entities: { id: string; name: string; type: string; notes: number; aliases?: string[]; description?: string }[];
	total: number;
	next_offset?: number;
	/** Ids whose names differ only in case, spaces or punctuation. */
	same_spelling: string[][];
}

export interface MergeResult {
	merged: number;
	undo: string;
}

export class GraphWriter {
	/** Notes whose results were refused, until one is accepted. A note refused twice goes to the end of the list. */
	private readonly refusals = new Map<string, { count: number; problem: string }>();

	readonly dreamer: Dreamer;
	readonly renewals: Renewals;

	constructor(
		private readonly plugin: SimpleGraphBuilderPlugin,
		/** Whether the read-only tools may serve a note; entities only from hidden notes stay hidden. */
		private readonly isVisible: (path: string) => boolean
	) {
		this.dreamer = new Dreamer(plugin, isVisible, () => this.canReplace);
		this.renewals = new Renewals(plugin, () => this.canReplace);
	}

	get enabled(): boolean {
		return this.plugin.settings.mcpGraphWrites;
	}

	/** Dreaming replaces, corrects and merges, so it needs its own permission. */
	get canReplace(): boolean {
		return this.enabled && this.plugin.settings.mcpDreaming;
	}

	private withFailed(result: PendingNotes): PendingNotes {
		const failed = result.notes.flatMap(({ path }) => {
			const refusal = this.refusals.get(path);
			return refusal && refusal.count >= 2 ? [{ path, problem: refusal.problem }] : [];
		});
		return failed.length ? { ...result, failed } : result;
	}

	async pending(options: { limit?: number; folder?: string } = {}): Promise<PendingNotes | NotFound> {
		const prefix = options.folder ? normalizeFolder(options.folder) : '';
		const inFolder = (f: TFile) => !prefix || f.path.normalize('NFC').startsWith(prefix);
		const refused = (f: TFile) => (this.refusals.get(f.path)?.count ?? 0) >= 2;
		const refusedLast = (a: TFile, b: TFile) => Number(refused(a)) - Number(refused(b));
		const limit = clamp(options.limit ?? 20, 1, 200);
		const plan = await planVaultAnalysis(this.plugin);
		if (plan.unavailable) return { error: plan.unavailable };
		const files = plan.files.filter(inFolder).sort(refusedLast);
		const hashes = await loadHashes(this.plugin);
		return this.withFailed({
			notes: files.slice(0, limit).map(f => ({ path: f.path, status: getNoteHash(hashes, f.path) ? 'changed' : 'new' })),
			pending: files.length,
			up_to_date: plan.unchanged,
			too_short: plan.tooShort,
		});
	}

	async task(ref: string, options: { maxChars?: number } = {}): Promise<ExtractionTask | NotFound> {
		const note = await this.readNote(ref);
		if ('error' in note) return note;
		const { file, content, body, hash } = note;

		const hashes = await loadHashes(this.plugin);
		const status: NoteStatus = !getNoteHash(hashes, file.path)
			? 'new'
			: hasNoteChangedByHashes(hashes, file.path, computeNoteHashes(content)) ? 'changed' : 'unchanged';
		const text = truncateContent(body, clamp(options.maxChars ?? DEFAULT_MAX_CHARS, 1000, 200000));
		const existing = this.existingEntityNames();

		return {
			note: file.path,
			hash,
			status,
			instructions: buildAgentExtractionInstructions(body, this.plugin.settings.extractionMode || 'standard'),
			text,
			truncated: text !== body,
			existing_entities: existing.slice(0, EXISTING_ENTITY_LIMIT),
			existing_entity_count: existing.length,
			existing_relationships: commonRelationshipVerbs(this.plugin.graphCache, EXISTING_VERB_LIMIT, this.isVisible),
		};
	}

	submit(ref: string, hash: string, entities: unknown[], relationships: unknown[]): Promise<SubmitResult | NotFound> {
		return this.enqueue(() => this.submitNow(ref, hash, entities, relationships));
	}

	/** One note's merge and write-back finish before the next starts. */
	private enqueue<T>(run: () => Promise<T>): Promise<T> {
		return exclusively(this.plugin, run);
	}

	private refuse(path: string, problem: string): NotFound {
		this.refusals.set(path, { count: (this.refusals.get(path)?.count ?? 0) + 1, problem: problem.slice(0, 300) });
		return { error: problem };
	}

	private async submitNow(ref: string, hash: string, entities: unknown[], relationships: unknown[]): Promise<SubmitResult | NotFound> {
		// The setting may have changed while this waited its turn.
		if (!this.enabled) return { error: NOT_ALLOWED };
		// A vault analysis works through the same pending notes with the
		// configured provider; both would extract and merge the same note.
		if (isAnalyzingVault()) {
			return { error: 'Obsidian is analyzing the vault right now. Try again when it finishes.' };
		}

		const note = await this.readNote(ref);
		if ('error' in note) return note;
		const { file, content } = note;
		if (note.hash !== hash) {
			return { error: `"${file.path}" changed after get_extraction_task. Call get_extraction_task again and extract from the new text.` };
		}

		const payload = {
			entities: entities.map(item => withEmptyDescription(item)),
			relationships: relationships.map(item => withEmptyDescription(item)),
		};
		const envelope = validateEnvelope(payload);
		if (envelope.length) return this.refuse(file.path, envelope.map(v => `${v.path}: ${v.message}`).join('; '));
		const { result, dropped } = parseExtraction(payload);
		const problems = dropped.map(d => ({
			item: `${d.kind}[${d.index}]`,
			problem: d.violations.map(v => `${v.path.replace(/^\$\.\w+\[\d+\]\.?/, '') || 'item'}: ${v.message}`).join('; '),
		}));
		if (entities.length > 0 && result.nodes.length === 0) {
			return this.refuse(file.path, `Nothing saved: every entity broke the rules. ${problems.map(p => `${p.item}: ${p.problem}`).join(' | ')}`);
		}

		// LLM verification of near matches calls the chat provider, which an
		// agent-only setup may not have configured. Embedding matching still runs.
		const settings = {
			...this.plugin.settings,
			enableLLMVerification: this.plugin.settings.enableLLMVerification && !getExtractionConfigError(this.plugin.settings),
		};
		// An agent may have requested a shortened task or submitted only a subset.
		const merged = await applyExtraction(this.plugin, file, content, result, { replace: false, settings });
		this.refusals.delete(file.path);
		return {
			note: file.path,
			received: { entities: entities.length, relationships: relationships.length },
			added: { entities: merged.nodesAdded, merged_entities: merged.nodesMerged, relationships: merged.relationshipsAdded },
			dropped: problems,
		};
	}

	/** Entities by how many notes mention them, for finding one thing under several names. */
	entities(options: { minNotes?: number; limit?: number; offset?: number } = {}): EntityListing {
		const minNotes = clamp(options.minNotes ?? 2, 1, 1000);
		const limit = clamp(options.limit ?? 200, 1, 500);
		const offset = Math.max(0, options.offset ?? 0);
		const all = this.mergeable().map(node => ({ node, notes: node.sourceNotes.filter(p => this.isVisible(p)).length }))
			.sort((a, b) => b.notes - a.notes || a.node.properties.name.localeCompare(b.node.properties.name));
		const listed = all.filter(entry => entry.notes >= minNotes);

		const spellings = new Map<string, string[]>();
		for (const { node } of all) {
			const key = normalizeKey(node.properties.name).replace(/[\s\p{P}\p{S}]+/gu, '');
			if (key) spellings.set(key, [...(spellings.get(key) ?? []), node.id]);
		}
		return {
			entities: listed.slice(offset, offset + limit).map(({ node, notes }) => ({
				id: node.id, name: node.properties.name, type: getNodeEntityType(node), notes,
				...(node.properties.aliases?.length ? { aliases: node.properties.aliases } : {}),
				...(node.properties.description ? { description: node.properties.description } : {}),
			})),
			total: listed.length,
			...(offset + limit < listed.length ? { next_offset: offset + limit } : {}),
			same_spelling: [...spellings.values()].filter(ids => ids.length > 1).slice(0, 100),
		};
	}

	/** Merge entities the agent judged to be the same thing. Undo dreaming takes it back. */
	merge(pairs: unknown[]): Promise<MergeResult | NotFound> {
		return this.enqueue(async () => {
			if (!this.canReplace) return { error: NOT_ALLOWED };
			if (isAnalyzingVault()) return { error: 'Obsidian is analyzing the vault right now. Try again when it finishes.' };
			if (!pairs.length || pairs.length > MAX_MERGES) return { error: `Send 1 to ${MAX_MERGES} merges at a time.` };
			const allowed = new Map(this.mergeable().map(node => [node.id, node]));
			const checked: { sourceId: string; targetId: string }[] = [];
			for (const [index, item] of pairs.entries()) {
				const { merge, into } = (item && typeof item === 'object' ? item : {}) as { merge?: unknown; into?: unknown };
				if (typeof merge !== 'string' || typeof into !== 'string') return { error: `merges[${index}]: "merge" and "into" must be entity ids from list_entities.` };
				const unknown = [merge, into].find(id => !allowed.has(id));
				if (unknown !== undefined) return { error: `merges[${index}]: no entity "${unknown}". Nothing was merged.` };
				checked.push({ sourceId: merge, targetId: into });
			}
			try {
				await this.plugin.graphCache.loadDreamJournal();
				await backupBeforeReplacing(this.plugin);
				await mergeEntityPairs(this.plugin, checked, new DreamRecorder(this.plugin.graphCache).merge(checked));
			} catch (e) {
				return { error: e instanceof Error ? e.message : String(e) };
			}
			this.plugin.graphChanged();
			return { merged: checked.length, undo: 'The user can take back everything dreaming changed with Undo dreaming in the settings of Simple Graph Builder.' };
		});
	}

	/** Entities the agent may see and merge: none that rest on a hidden note. */
	private mergeable(): OntologyNode[] {
		return this.plugin.graphCache.getAllNodes()
			.filter(node => !isNoteNode(node) && node.sourceNotes.length > 0 && node.sourceNotes.every(p => this.isVisible(p)));
	}

	/** A note analysis may read, with its body hash. Refusals read like the query tools' "not found". */
	private async readNote(ref: string): Promise<{ file: TFile; content: string; body: string; hash: string } | NotFound> {
		const file = this.resolve(ref);
		if (!file) return { error: `No note to analyze matches "${ref}". Use a path from notes_to_analyze.` };
		const eligibility = getAnalysisEligibility(this.plugin, file);
		if (eligibility.status === 'unavailable') return { error: eligibility.reason };
		if (eligibility.status === 'excluded') return { error: `No note to analyze matches "${ref}". Use a path from notes_to_analyze.` };

		// A fresh read, not cachedRead: the hash is what decides whether a
		// submission still matches the note.
		const content = await this.plugin.app.vault.read(file);
		const body = stripFrontmatter(content).body;
		if (body.trim().length < MIN_BODY_CHARS) return { error: `"${file.path}" is too short to analyze.` };
		return { file, content, body, hash: computeNoteHashes(content).body };
	}

	private resolve(ref: string): TFile | null {
		const vault = this.plugin.app.vault;
		const path = ref.trim().replace(/^\/+/, '');
		for (const candidate of path.toLowerCase().endsWith('.md') ? [path] : [path, `${path}.md`]) {
			const direct = vault.getAbstractFileByPath(candidate);
			if (direct instanceof TFile) return direct;
			// macOS can hand Obsidian NFD file names; agents send NFC.
			const nfc = candidate.normalize('NFC');
			const match = vault.getMarkdownFiles().find(f => f.path.normalize('NFC') === nfc);
			if (match) return match;
		}
		return null;
	}

	/** Entities the read-only tools would serve, most-mentioned first. */
	private existingEntityNames(): string[] {
		const mergedTarget = this.plugin.graphCache.getEntityMergeUndo()?.targetId;
		return this.plugin.graphCache.getAllNodes()
			.filter(node => !isNoteNode(node))
			.map(node => ({ name: node.properties.name, aliases: node.properties.aliases ?? [], merged: node.id === mergedTarget, notes: node.sourceNotes.filter(p => this.isVisible(p)).length }))
			.filter(entry => entry.notes > 0)
			.sort((a, b) => Number(b.merged) - Number(a.merged) || b.notes - a.notes || a.name.localeCompare(b.name))
			.flatMap(entry => [entry.name, ...entry.aliases]);
	}
}

/**
 * The provider schema requires `description`, so a model says "" when it has
 * nothing to add. Agents may leave it out instead.
 */
function withEmptyDescription(item: unknown): unknown {
	if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
	const record = item as Record<string, unknown>;
	return record.description === undefined ? { ...record, description: '' } : item;
}

function normalizeFolder(folder: string): string {
	const trimmed = folder.normalize('NFC').trim().replace(/^\/+|\/+$/g, '');
	return trimmed ? `${trimmed}/` : '';
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.floor(value)));
}
