/**
 * Extracting a note afresh and putting the result in the place of an old one.
 *
 * Before 0.11.0 notes were extracted under looser rules, and a third of those
 * relations are not in the text. Editing them one by one cannot mend that, so
 * the whole note is read again, a few parts at a time, and what the old
 * extraction left goes in one step. The user's own corrections stay.
 */
import { TFile } from 'obsidian';
import type SimpleGraphBuilderPlugin from '../main';
import { getAnalysisEligibility } from '../analysis/exclusions';
import { isAnalyzingVault } from '../commands/analyze';
import { parseExtraction } from '../extraction/llm-client';
import { chunkContent } from '../extraction/prompts';
import { backupBeforeReplacing, exclusively } from '../graph/backup';
import { DreamRecorder, MAX_DREAM_TRIES, setDreamTry } from '../graph/dream-journal';
import { computeNoteHashes, getNoteHash, loadHashes } from '../graph/hashes';
import { dropStaleEntitySources, mergeExtractionIntoCache, mergeNoteLayerIntoCache, notesWithOldExtraction } from '../graph/merge';
import { noteRelationshipEvidence } from '../graph/relationship-evidence';
import { nodesTouchedBy, stripFrontmatter, syncNoteWriteback } from '../sync';
import { isNoteLayerEdge, isNoteNode, normalizeKey, normalizeUnicode } from '../types';
import type { Extract } from './questions';

const PARTS_PER_QUESTION = 4;
const PART_CHARS = 1500;
const MAX_PART_CHARS = 2 * PART_CHARS;
/** Encoded data that a clipper left in the text. */
const ENCODED = /[A-Za-z0-9+/=_-]{300,}/g;
const MIN_BODY_CHARS = 50;
const MAX_KNOWN = 60;
/** With fewer old relations than this, a small new result says nothing. */
const FEW = 8;
const FOUND_FEW = 'Found only';

export interface OldNote { file: TFile; path: string; hash: string; body: string; editedAt: number }
type Claim = Pick<Extract['relationships'][number], 'source' | 'relationship' | 'target'>;
/** What one question covers. */
export interface NotePart { texts: string[]; known: string[]; earlier: Claim[] }

/** Cut text without blank lines, such as a web page saved in one line, at a line, a sentence or a word. */
function cut(text: string): string[] {
	const pieces: string[] = [];
	while (text.length > MAX_PART_CHARS) {
		const head = text.slice(0, PART_CHARS), half = PART_CHARS / 2;
		const end = [head.lastIndexOf('\n'), Math.max(...['. ', '? ', '! ', '。'].map(mark => head.lastIndexOf(mark))) + 1, head.lastIndexOf(' ')].find(at => at > half) ?? PART_CHARS;
		pieces.push(text.slice(0, end));
		text = text.slice(end);
	}
	return [...pieces, text];
}

const chunksOf = (note: OldNote): string[] =>
	chunkContent(note.body.replace(ENCODED, ' ')).flatMap(cut).map(text => text.trim()).filter(Boolean);

export class Renewer {
	constructor(private readonly plugin: SimpleGraphBuilderPlugin, private readonly allowed: () => boolean, private readonly perQuestion = PARTS_PER_QUESTION) {}

	/** Notes whose relations in the graph come from an old extraction. */
	async due(): Promise<OldNote[]> {
		const old = notesWithOldExtraction(this.plugin.graphCache);
		if (!old.size) return [];
		const notes: OldNote[] = [];
		for (const file of this.plugin.app.vault.getMarkdownFiles()) {
			if (!old.has(normalizeUnicode(file.path))) continue;
			const note = await this.read(file);
			if (note) notes.push(note);
		}
		return notes.sort((a, b) => a.path.localeCompare(b.path));
	}

	/** Those still to do, and those left with their old results because the new ones were refused too often. */
	async open(): Promise<{ open: OldNote[]; failed: { path: string; problem: string }[] }> {
		const open: OldNote[] = [], failed: { path: string; problem: string }[] = [];
		for (const note of await this.due()) {
			const tried = this.plugin.graphCache.getDreamState().tries?.[note.path];
			if (tried?.task === note.hash && tried.count >= MAX_DREAM_TRIES) failed.push({ path: note.path, problem: tried.problem });
			else open.push(note);
		}
		return { open, failed };
	}

	/** Remember a refused result, or forget earlier ones now that one was saved. */
	async settle({ path, hash }: OldNote, saved: { saved: true } | { problem: string }): Promise<void> {
		const cache = this.plugin.graphCache, tried = cache.getDreamState().tries?.[path];
		if ('problem' in saved) {
			console.debug(`Simple Graph Builder: kept the old results of ${path}`, saved.problem);
			setDreamTry(cache, path, { task: hash, count: tried?.task === hash ? tried.count + 1 : 1, problem: saved.problem });
		} else if (tried) setDreamTry(cache, path);
		await cache.flush();
	}

	private async read(file: TFile): Promise<OldNote | undefined> {
		const path = normalizeUnicode(file.path);
		if (getAnalysisEligibility(this.plugin, file).status !== 'allowed' || !this.plugin.querySource.isVisible(path)) return;
		const content = await this.plugin.app.vault.read(file);
		const { body } = stripFrontmatter(content), hash = computeNoteHashes(content).body;
		if (body.trim().length < MIN_BODY_CHARS) return;
		// A correction belongs to the text it was made on. On a changed note it would be lost, and that is the user's to start.
		if (this.plugin.graphCache.getRelationshipCorrections(path).some(item => item.by !== 'agent' && item.evidence.bodyHash !== hash)) return;
		return { file, path, hash, body, editedAt: file.stat?.mtime ?? 0 };
	}

	/** How many questions a note takes. */
	questions(note: OldNote): number { return Math.ceil(chunksOf(note).length / this.perQuestion); }

	parts(note: OldNote): NotePart[] {
		const chunks = chunksOf(note);
		const cache = this.plugin.graphCache;
		const others = cache.getAllNodes().filter(node => !isNoteNode(node) && node.properties.name.length > 1 &&
			node.sourceNotes.some(path => normalizeUnicode(path) !== note.path && this.plugin.querySource.isVisible(path)))
			.sort((a, b) => b.sourceNotes.length - a.sourceNotes.length);
		const earlier = this.earlier(note.path);
		return Array.from({ length: this.questions(note) }, (_, index) => {
			const texts = chunks.slice(index * this.perQuestion, (index + 1) * this.perQuestion);
			const text = normalizeKey(texts.join('\n'));
			const has = (name: string) => text.includes(normalizeKey(name));
			return {
				texts,
				known: others.filter(node => [node.properties.name, ...(node.properties.aliases ?? [])].some(has)).slice(0, MAX_KNOWN).map(node => node.properties.name),
				earlier: earlier.filter(({ source, target }) => has(source) || has(target)),
			};
		});
	}

	private earlier(path: string): Claim[] {
		const cache = this.plugin.graphCache;
		const name = (id: string) => cache.getNodeById(id)?.properties.name ?? id;
		return cache.getEdgesBySourceNote(path).filter(edge => !isNoteLayerEdge(edge) && noteRelationshipEvidence(edge).some(item => item.note === path && !item.correctionId))
			.map(edge => ({ source: name(edge.source), relationship: edge.relationship, target: name(edge.target) }));
	}

	/** Put the new result in place of the old. Returns why not, or undefined when the note simply stays due. */
	replace(note: OldNote, found: Extract): Promise<{ saved: true } | { problem: string } | undefined> {
		const { result } = parseExtraction({ ...found });
		const { graphCache: cache, app } = this.plugin;
		return exclusively(this.plugin, async () => {
			if (!this.allowed() || isAnalyzingVault()) return;
			const before = this.earlier(note.path).length, now = result.relationships.length;
			// A second reading that finds as little settles it: the note says little, and the old result said more than it does.
			const tried = cache.getDreamState().tries?.[note.path];
			const settled = tried?.task === note.hash && tried.problem.startsWith(FOUND_FEW);
			if (!result.nodes.length || (!settled && ((before && !now) || (before >= FEW && now < before / 4)))) {
				return { problem: `${FOUND_FEW} ${now} relation${now === 1 ? '' : 's'} where there were ${before}.` };
			}
			await backupBeforeReplacing(this.plugin);
			const oldHash = getNoteHash(await loadHashes(this.plugin), note.path);
			const { file } = note;
			const current = app.vault.getAbstractFileByPath(file.path) === file ? await this.read(file) : undefined;
			if (!this.allowed() || current?.hash !== note.hash || !notesWithOldExtraction(cache).has(note.path)) return;

			const touched = this.plugin.settings.enableEntityNotes ? nodesTouchedBy(this.plugin, file.path) : [];
			const at = Date.now();
			new DreamRecorder(cache).extraction(note.path, result.nodes.map(node => node.properties.name),
				{ before: oldHash, after: { path: note.path, hash: note.hash, analyzedAt: at } }, () => {
					const { ids } = mergeExtractionIntoCache(cache, note.path, result, { bodyHash: note.hash, replace: true, keepChecked: true });
					dropStaleEntitySources(cache, note.path, ids);
					for (const node of result.nodes) {
						const live = cache.getNodeByNameOrAlias(node.properties.name), { description } = node.properties;
						// Described by the old extraction of this note alone.
						if (live && description && live.sourceNotes.length === 1 && live.properties.description !== description) {
							cache.editNode(live, item => { item.properties.description = description; });
						}
					}
				});
			mergeNoteLayerIntoCache(cache, app, file, note.body);
			await cache.flush({ file: { path: note.path }, hash: note.hash, at });
			await syncNoteWriteback(this.plugin, file, touched);
			this.plugin.graphChanged();
			return { saved: true };
		});
	}
}
