/**
 * Dreaming as a routine of the app. While it is on and Obsidian is open, this
 * goes over the graph by itself: it extracts afresh the notes that still have
 * old results, merges duplicates, then compares notes. It picks what is due, asks ChatGPT about a
 * little at a time, checks and saves each answer, and takes the next. When to
 * go on, wait or stop is decided here, never by the model.
 *
 * What is finished shows in the graph itself, so after a restart, a limit or a
 * dropped connection it simply goes on with what is still due.
 */
import type SimpleGraphBuilderPlugin from '../main';
import { isAnalyzingVault } from '../commands/analyze';
import { backupBeforeReplacing, exclusively } from '../graph/backup';
import { DreamRecorder, pairKey, undoDreaming, type DreamUndone, MAX_DREAM_TRIES, setDreamTry } from '../graph/dream-journal';
import { mergeEntityPairs } from '../graph/entity-merge';
import { Dreamer, type DreamTask, type DueEntity } from '../mcp/dreamer';
import { loadDesktopNode } from '../mcp/node-env';
import { getNodeEntityType, isNoteLayerEdge, isNoteNode, type OntologyNode } from '../types';
import { CodexError, CodexSession, type ModelSession } from './codex';
import { duplicatePairs, needsOtherNames } from './duplicates';
import { Renewer, type NotePart, type OldNote } from './renew';
import {
	DREAM_SCHEMA, dreamQuestion, EXTRACT_SCHEMA, extractQuestion, INSTRUCTIONS, missedQuestion, readExtract, type Extract, NAMES_SCHEMA, namesQuestion, readNames, PAIR_SCHEMA, pairQuestion, PROOF_SCHEMA, proofQuestion, readDreamAnswers, readPairAnswers, readProofs,
	type PairSide,
} from './questions';

const MINUTE = 60_000;
const STARTUP_DELAY = 20_000;
const BUSY_DELAY = MINUTE;
const IDLE_DELAY = 10 * MINUTE;
/** A note still being written would be asked about again and again. */
const SETTLE = 10 * MINUTE;
/** The rest of the plan is the user's. */
const USAGE_SHARE = 50;
const AT_ONCE = 3;
const ENTITIES_PER_QUESTION = 5;
const CHARS_PER_QUESTION = 100_000;
const PAIRS_PER_QUESTION = 20;
const NAMES_PER_QUESTION = 80;
/** Kept per device: a vault synced to two computers must not be dreamed over twice at once. */
const HERE_KEY = 'simple-graph-builder-dreaming';

export const DREAM_MODELS = { terra: 'GPT Terra', sol: 'GPT Sol' } as const;
export type DreamModel = keyof typeof DREAM_MODELS;

export interface DreamStatus {
	state: 'off' | 'working' | 'waiting' | 'paused' | 'done' | 'problem';
	message: string;
}

/** How far the step under way is, and what it counts. */
export interface DreamProgress { done: number; total: number; of: 'notes' | 'entities' }

export interface DreamWorkerOptions {
	open: () => Promise<ModelSession>;
	atOnce: number;
	usageShare: number;
}

export class DreamWorker {
	private current: DreamStatus = { state: 'off', message: 'Off.' };
	private progress: DreamProgress = { done: 0, total: 0, of: 'entities' };
	private session?: ModelSession;
	private opening?: Promise<ModelSession>;
	private disposed = false;
	private running?: Promise<void>;
	private wake?: () => void;
	private failures = 0;
	private readonly listeners = new Set<() => void>();
	private readonly pairTries = new Map<string, number>();
	private readonly dreamer: Dreamer;
	private readonly renewer: Renewer;
	private readonly options: DreamWorkerOptions;

	constructor(private readonly plugin: SimpleGraphBuilderPlugin, options: Partial<DreamWorkerOptions> = {}) {
		this.dreamer = new Dreamer(plugin, path => plugin.querySource.isVisible(path), () => this.on);
		this.renewer = new Renewer(plugin, () => this.on);
		this.options = {
			atOnce: AT_ONCE, usageShare: USAGE_SHARE,
			open: async () => {
				const node = loadDesktopNode();
				if (!node) throw new CodexError('missing', 'Dreaming runs on a computer only.');
				return CodexSession.open(node, plugin.manifest.version, plugin.settings.codexPath);
			},
			...options,
		};
	}

	/** Whether this computer does the dreaming for the vault. */
	get on(): boolean {
		return !this.disposed && this.plugin.settings.mcpDreaming && this.storage.load();
	}

	get status(): DreamStatus { return this.current; }
	get counts(): DreamProgress { return this.progress; }

	onStatus(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	async turn(on: boolean): Promise<void> {
		this.storage.save(on);
		this.plugin.settings.mcpDreaming = on;
		await this.plugin.saveSettings();
		this.failures = 0;
		this.update(0);
	}

	/** Start or stop, as the settings say. */
	update(delay = STARTUP_DELAY): void {
		if (!this.on) {
			this.stop();
			this.report('off', 'Off.');
			return;
		}
		if (this.running) { this.wake?.(); return; }
		this.report('waiting', 'Starting…');
		this.running = this.loop(delay).finally(() => {
			this.running = undefined;
			// Turned on again while the last question was being answered.
			if (this.on) this.update(0);
		});
	}

	dispose(): void {
		this.disposed = true;
		this.stop();
	}

	/** Stop, take everything back, and stay off: left on, it would do the same again. */
	async undo(): Promise<DreamUndone | undefined> {
		if (isAnalyzingVault()) throw new Error('A vault analysis is running. Try again when it finishes.');
		await this.turn(false);
		await this.running;
		const undone = await exclusively(this.plugin, () => undoDreaming(this.plugin));
		this.plugin.graphChanged();
		return undone;
	}

	private stop(): void {
		this.session?.close();
		this.session = undefined;
		this.wake?.();
	}

	private get storage(): { load(): boolean; save(on: boolean): void } {
		const app = this.plugin.app as { loadLocalStorage?: (key: string) => unknown; saveLocalStorage?: (key: string, value: unknown) => void };
		if (typeof app.loadLocalStorage !== 'function') return { load: () => true, save: () => undefined };
		return { load: () => app.loadLocalStorage?.(HERE_KEY) === 'on', save: on => app.saveLocalStorage?.(HERE_KEY, on ? 'on' : null) };
	}

	private report(state: DreamStatus['state'], message: string): void {
		this.current = { state, message };
		for (const listener of this.listeners) listener();
	}

	private sleep(delay: number): Promise<void> {
		return new Promise(resolve => {
			const timer = window.setTimeout(() => this.wake?.(), delay);
			this.wake = () => {
				window.clearTimeout(timer);
				this.wake = undefined;
				resolve();
			};
		});
	}

	private async loop(delay: number): Promise<void> {
		if (delay) await this.sleep(delay);
		while (this.on) {
			let wait: number;
			try {
				wait = await this.pass();
				this.failures = 0;
			} catch (error) {
				wait = this.explain(error);
			}
			if (!wait || !this.on) continue;
			// Nothing to ask for a while: do not leave the program running.
			this.session?.close();
			this.session = undefined;
			await this.sleep(wait);
		}
	}

	private explain(error: unknown): number {
		const message = error instanceof Error ? error.message : String(error);
		const kind = error instanceof CodexError ? error.kind : 'failed';
		if (!this.on) return 0;
		if (kind === 'limit') {
			this.report('paused', 'Paused: your ChatGPT plan has reached its limit. Dreaming tries again every hour.');
			return 60 * MINUTE;
		}
		if (kind === 'missing' || kind === 'signed-out') {
			this.report('problem', message);
			return IDLE_DELAY;
		}
		console.error('Simple Graph Builder: dreaming was interrupted', error);
		const wait = Math.min(30, 2 ** this.failures++) * MINUTE;
		this.report('problem', `Interrupted: ${message} Trying again in ${wait / MINUTE === 1 ? 'a minute' : `${wait / MINUTE} minutes`}.`);
		return wait;
	}

	/** Everything due now. Returns how long to wait before looking again; 0 to look at once. */
	private async pass(): Promise<number> {
		if (isAnalyzingVault()) {
			this.report('waiting', 'Waiting for the vault analysis to finish.');
			return BUSY_DELAY;
		}
		await this.openJournal();
		const old = await this.oldNotes();
		if (old.ready.length) {
			const paused = await this.pausedFor();
			if (paused) return paused;
			const model = await this.model();
			this.report('working', 'Reading notes with old results again.');
			// Everything after this rests on the new results, so finish it first.
			return await this.renew(model, old.ready) ? 0 : BUSY_DELAY;
		}
		const unnamed = this.unnamed();
		if (unnamed.length) {
			const paused = await this.pausedFor();
			if (paused) return paused;
			const model = await this.model();
			this.report('working', 'Looking for the same thing under names in two languages.');
			return await this.each(chunk(unnamed, NAMES_PER_QUESTION), batch => this.findNames(model, batch)) ? 0 : BUSY_DELAY;
		}
		const pairs = this.pairs();
		const { ready, waiting: open } = await this.dueEntities();
		const waiting = open + old.waiting;
		if (!pairs.length && !ready.length) {
			if (!waiting) {
				const state = this.plugin.graphCache.getDreamState();
				if (state.undo && (!state.finishedAt || state.finishedAt < state.undo.startedAt)) {
					this.plugin.graphCache.setDreamState({ ...state, finishedAt: Date.now() });
					await this.plugin.graphCache.flush();
				}
			}
			this.report('done', waiting ? 'Up to date, apart from notes you are editing now.' : 'Up to date.');
			return IDLE_DELAY;
		}

		const paused = await this.pausedFor();
		if (paused) return paused;
		const model = await this.model();
		if (pairs.length) {
			this.report('working', `Checking ${pairs.length.toLocaleString()} similar name${pairs.length === 1 ? '' : 's'}.`);
			const moved = await this.each(chunk(pairs, PAIRS_PER_QUESTION), batch => this.judgePairs(model, batch));
			// Merging changes what is due, so look again first.
			return moved ? 0 : BUSY_DELAY;
		}
		this.report('working', 'Comparing notes.');
		const moved = await this.each(batches(ready), batch => this.compare(model, batch));
		return moved ? 0 : BUSY_DELAY;
	}

	/** A few at a time, stopping at the first failure once the answers under way are in. Returns how many got somewhere. */
	private async each<T>(items: T[], run: (item: T) => Promise<boolean>): Promise<number> {
		let next = 0, moved = 0, failure: unknown;
		await Promise.all(Array.from({ length: Math.min(this.options.atOnce, items.length) }, async () => {
			while (next < items.length && this.on && !failure && !isAnalyzingVault()) {
				const item = items[next++];
				try {
					if (await this.pausedFor()) return;
					if (await run(item)) moved++;
				} catch (error) {
					failure ??= error;
				}
			}
		}));
		if (failure) throw failure;
		return moved;
	}

	private async connect(): Promise<ModelSession> {
		if (this.session) return this.session;
		this.opening ??= this.options.open().finally(() => { this.opening = undefined; });
		const session = await this.opening;
		if (!this.on) {
			session.close();
			throw new CodexError('failed', 'Dreaming was turned off.');
		}
		return (this.session = session);
	}

	private async ask(model: string, question: string, schema: unknown): Promise<string> {
		const session = await this.connect();
		try {
			return await session.ask(model, INSTRUCTIONS, question, schema);
		} catch (error) {
			// The next question starts the program afresh.
			if (this.session === session && !(error instanceof CodexError && error.kind === 'limit')) {
				this.session = undefined;
				session.close();
			}
			throw error;
		}
	}

	private async pausedFor(): Promise<number> {
		const usage = await (await this.connect()).usage();
		if (!usage || usage.used < this.options.usageShare) return 0;
		const until = usage.resetsAt && usage.resetsAt > Date.now() ? usage.resetsAt : undefined;
		this.report('paused', `Paused: ${Math.round(usage.used)}% of your ChatGPT limit is used, and dreaming leaves the rest to you.` +
			(until ? ` It goes on after ${new Date(until).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` : ''));
		return Math.min(60 * MINUTE, until ? until - Date.now() + MINUTE : Infinity);
	}

	private async model(): Promise<string> {
		const wanted = this.plugin.settings.dreamModel;
		const models = await (await this.connect()).models();
		// Listed newest first. The name carries a version that changes; the family stays.
		const found = [wanted, ...(Object.keys(DREAM_MODELS) as DreamModel[])].flatMap(family => models.find(id => id.endsWith(`-${family}`)) ?? [])[0];
		if (!found) throw new CodexError('failed', 'Your ChatGPT plan offers neither GPT Terra nor GPT Sol.');
		return found;
	}

	private async openJournal(): Promise<void> {
		const cache = this.plugin.graphCache;
		try {
			await cache.loadDreamJournal();
		} catch (error) {
			// Another computer dreamed over this vault and kept its record. Go on with a new one here.
			console.warn('Simple Graph Builder: starting a new record of dreaming.', error);
			cache.setDreamState({ ...cache.getDreamState(), undo: undefined });
		}
	}

	private async oldNotes(): Promise<{ ready: OldNote[]; waiting: number }> {
		const { undo } = this.plugin.graphCache.getDreamState();
		const { open } = await this.renewer.open();
		const ready = open.filter(({ editedAt }) => Date.now() - editedAt > SETTLE);
		const done = undo?.notes ?? 0;
		if (ready.length) this.progress = { done, total: done + open.length, of: 'notes' };
		return { ready, waiting: open.length - ready.length };
	}

	/** Extract these notes afresh, in place of their old results. Each is replaced once all its parts are answered. */
	private renew(model: string, notes: OldNote[]): Promise<number> {
		// The parts of a note are worked out when its turn comes, so that it is offered the names earlier ones got.
		const asked = notes.map(note => ({ note, parts: undefined as NotePart[] | undefined, found: [] as Extract[], left: 0, unread: false }));
		const total = notes.map(note => this.renewer.questions(note));
		const steps = asked.flatMap((item, index) => Array.from({ length: total[index] }, (_, part) => ({ item, part, of: total[index] })));
		return this.each(steps, async ({ item, part, of }) => {
			if (!item.parts) {
				item.parts = this.renewer.parts(item.note);
				item.left = of;
			}
			const answer = await this.extract(model, item.parts[part]);
			if (answer) item.found[part] = answer;
			else item.unread = true;
			if (--item.left) return true;
			const saved = item.unread ? { problem: 'An answer could not be read.' } : await this.renewer.replace(item.note, {
				entities: item.found.flatMap(found => found.entities), relationships: item.found.flatMap(found => found.relationships),
			});
			// The note changed, or dreaming was turned off: it stays due.
			if (!saved) return false;
			if ('saved' in saved) this.progress = { ...this.progress, done: this.progress.done + 1 };
			await this.renewer.settle(item.note, saved);
			if (this.on) this.report('working', 'Reading notes with old results again.');
			return true;
		});
	}

	/** One read of the parts, and a second for what the first left out. */
	private async extract(model: string, { texts, known, earlier }: NotePart): Promise<Extract | undefined> {
		const mode = this.plugin.settings.extractionMode || 'standard';
		const read = async (question: string, parts: number) => {
			const answer = await this.ask(model, question, EXTRACT_SCHEMA);
			try {
				return readExtract(parts, answer);
			} catch {
				return;
			}
		};
		const first = await read(extractQuestion(texts, known, mode), texts.length);
		const second = first && await read(missedQuestion(texts, first, earlier, mode), 0);
		return second && { entities: [...first.entities, ...second.entities], relationships: [...first.relationships, ...second.relationships] };
	}

	private visible(node: OntologyNode | undefined): node is OntologyNode {
		return !!node && !isNoteNode(node) && node.sourceNotes.length > 0 && node.sourceNotes.every(path => this.plugin.querySource.isVisible(path));
	}

	private unnamed(): OntologyNode[] {
		const { names = {} } = this.plugin.graphCache.getDreamState();
		return this.plugin.graphCache.getAllNodes()
			.filter(node => this.visible(node) && needsOtherNames(node.properties.name) && !Object.prototype.hasOwnProperty.call(names, node.properties.name));
	}

	private async findNames(model: string, nodes: OntologyNode[]): Promise<boolean> {
		const wanted = nodes.map(node => ({ name: node.properties.name, type: getNodeEntityType(node) }));
		const answer = await this.ask(model, namesQuestion(wanted), NAMES_SCHEMA);
		let found: string[][];
		try {
			found = readNames(wanted.length, answer);
		} catch {
			return false;
		}
		const cache = this.plugin.graphCache;
		if (!this.on) return false;
		const state = cache.getDreamState();
		cache.setDreamState({ ...state, names: { ...state.names, ...Object.fromEntries(wanted.map(({ name }, index) => [name, found[index]])) } });
		await cache.flush();
		return true;
	}

	private pairs(): [OntologyNode, OntologyNode][] {
		const cache = this.plugin.graphCache;
		return duplicatePairs(cache.getAllNodes().filter(node => this.visible(node)), new Set(cache.getDreamState().apart), cache.getDreamState().names)
			.filter(([a, b]) => (this.pairTries.get(pairKey(a.id, b.id)) ?? 0) < MAX_DREAM_TRIES);
	}

	private async judgePairs(model: string, pairs: [OntologyNode, OntologyNode][]): Promise<boolean> {
		const cache = this.plugin.graphCache;
		const nameOf = (id: string) => cache.getNodeById(id)?.properties.name ?? id;
		const side = async (node: OntologyNode): Promise<PairSide> => ({
			name: node.properties.name, type: getNodeEntityType(node), aliases: node.properties.aliases, description: node.properties.description,
			relations: cache.getConnectedEdges(node.id).filter(edge => !isNoteLayerEdge(edge)).slice(0, 6)
				.map(edge => `${nameOf(edge.source)} ${edge.relationship} ${nameOf(edge.target)}`),
			passage: await this.dreamer.passage(node),
		});
		const sides = await Promise.all(pairs.map(async ([a, b]): Promise<[PairSide, PairSide]> => [await side(a), await side(b)]));
		const answer = await this.ask(model, pairQuestion(sides), PAIR_SCHEMA);
		let verdicts = new Map<number, boolean>();
		try {
			verdicts = readPairAnswers(pairs.length, answer);
		} catch {
			// Not JSON: counted as a try below.
		}
		const apart: string[] = [], merges: { sourceId: string; targetId: string }[] = [], used = new Set<string>();
		pairs.forEach(([from, into], index) => {
			const key = pairKey(from.id, into.id), verdict = verdicts.get(index);
			if (verdict === undefined) this.pairTries.set(key, (this.pairTries.get(key) ?? 0) + 1);
			else if (!verdict) apart.push(key);
			// One entity cannot both leave and stay in a step; the next look finds what is left.
			else if (!used.has(from.id) && !merges.some(merge => merge.sourceId === into.id)) {
				merges.push({ sourceId: from.id, targetId: into.id });
				used.add(from.id).add(into.id);
			}
		});
		return exclusively(this.plugin, async () => {
			if (!this.on || isAnalyzingVault()) return false;
			const possible = merges.filter(({ sourceId, targetId }) => this.visible(cache.getNodeById(sourceId)) && this.visible(cache.getNodeById(targetId)));
			const state = cache.getDreamState();
			if (apart.length) cache.setDreamState({ ...state, apart: [...new Set([...(state.apart ?? []), ...apart])] });
			if (possible.length) {
				await backupBeforeReplacing(this.plugin);
				await mergeEntityPairs(this.plugin, possible, new DreamRecorder(cache).merge(possible));
				this.plugin.graphChanged();
			} else await cache.flush();
			return true;
		});
	}

	private async dueEntities(): Promise<{ ready: DueEntity[]; waiting: number }> {
		const { due, done } = await this.dreamer.due();
		const tries = this.plugin.graphCache.getDreamState().tries ?? {};
		const open = due.filter(({ node, task }) => !(tries[node.id]?.task === task && tries[node.id].count >= MAX_DREAM_TRIES));
		const ready = open.filter(({ editedAt }) => Date.now() - editedAt > SETTLE);
		this.progress = { done, total: done + due.length, of: 'entities' };
		return { ready, waiting: open.length - ready.length };
	}

	private async compare(model: string, entities: DueEntity[]): Promise<boolean> {
		const cache = this.plugin.graphCache;
		const tasks: DreamTask[] = [];
		for (const { node, notes } of entities) {
			const task = await this.dreamer.task(node.id, textShare(notes), Infinity);
			if (!('error' in task)) tasks.push(task);
		}
		if (!tasks.length) return false;
		const answer = await this.ask(model, dreamQuestion(tasks), DREAM_SCHEMA);
		let answers: ReturnType<typeof readDreamAnswers> = new Map(), problem = 'No answer for this entity.';
		try {
			answers = readDreamAnswers(tasks, answer);
		} catch {
			problem = 'The answer could not be read.';
		}
		const proven = await this.prove(model, tasks, answers);
		if (!proven) problem = 'The check of its claims could not be read.';
		let moved = false;
		for (const [index, task] of tasks.entries()) {
			const { id } = task.entity, result = proven?.get(index);
			let failed: string | undefined;
			if (!result) failed = problem;
			else {
				const tried = cache.getDreamState().tries?.[id];
				const saved = await this.dreamer.saveValid(id, task.task_id, result.summary, result.claims, result.corrections);
				// The note changed, or dreaming was turned off: it stays due.
				if ('error' in saved) continue;
				if (saved.dropped.length) console.debug(`Simple Graph Builder: left out while dreaming over ${id}`, saved.dropped);
				moved = true;
				this.progress = { ...this.progress, done: this.progress.done + 1 };
				if (tried) setDreamTry(cache, id);
			}
			if (failed) {
				const old = cache.getDreamState().tries?.[id];
				setDreamTry(cache, id, { task: task.task_id, count: old?.task === task.task_id ? old.count + 1 : 1, problem: failed });
				moved = true;
			}
		}
		await cache.flush();
		this.plugin.graphChanged();
		if (this.on) this.report('working', 'Comparing notes.');
		return moved;
	}

	/** The answers with only the claims that also hold when asked about afresh. */
	private async prove(model: string, tasks: DreamTask[], answers: ReturnType<typeof readDreamAnswers>): Promise<ReturnType<typeof readDreamAnswers> | undefined> {
		const checked = await Promise.all([...answers].map(async ([index, answer]) =>
			({ index, answer, ...await this.dreamer.provable(tasks[index].entity.id, answer.summary, answer.claims) })));
		for (const { index, dropped } of checked) if (dropped.length) console.debug(`Simple Graph Builder: left out while dreaming over ${tasks[index].entity.id}`, dropped);
		const claims = checked.flatMap(item => item.claims);
		if (!claims.length) return new Map(checked.map(({ index, answer }) => [index, { ...answer, summary: '', claims: [] }]));
		const reply = await this.ask(model, proofQuestion(claims), PROOF_SCHEMA);
		let holds: boolean[];
		try {
			holds = readProofs(claims.length, reply);
		} catch {
			return;
		}
		let next = 0;
		return new Map(checked.map(({ index, answer, summary, claims: own }) => {
			const kept = own.filter(() => holds[next++]).map(({ claim }) => claim);
			// The first claim stands in for a summary that covered more.
			return [index, { ...answer, claims: kept, summary: kept.length === own.length ? summary : '' }];
		}));
	}

}

/** Characters of note text for one entity: more notes, more text, within what a model reads well. */
const textShare = (notes: number): number => Math.min(60_000, Math.max(20_000, notes * 4000));

function chunk<T>(items: T[], size: number): T[][] {
	return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

function batches(entities: DueEntity[]): DueEntity[][] {
	const result: DueEntity[][] = [];
	let size = Infinity;
	for (const entity of entities) {
		const chars = textShare(entity.notes);
		if (size + chars > CHARS_PER_QUESTION || result[result.length - 1].length >= ENTITIES_PER_QUESTION) {
			result.push([]);
			size = 0;
		}
		result[result.length - 1].push(entity);
		size += chars;
	}
	return result;
}
