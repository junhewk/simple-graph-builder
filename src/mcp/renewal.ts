/**
 * Extracting notes with old results afresh from a conversation, for apps that
 * cannot be run in the background. The app keeps the list, cuts the notes and
 * hands out one question at a time; the reply to each answer holds the next.
 */
import type SimpleGraphBuilderPlugin from '../main';
import { isAnalyzingVault } from '../commands/analyze';
import { extractQuestion, missedQuestion, readExtract, type Extract } from '../dreaming/questions';
import { Renewer, type NotePart, type OldNote } from '../dreaming/renew';
import type { NotFound } from '../query/types';

/** How long a question stays with the conversation that got it before another gets it too. */
const LEASE = 10 * 60_000;
/** Fewer than in the background: in a long conversation, models write shorter answers. */
const PARTS_PER_QUESTION = 2;
const NOT_ALLOWED = 'The user turned Dreaming off in the settings of Simple Graph Builder. Nothing was changed.';

interface Session { id: number; note: OldNote; parts: NotePart[]; found: Extract[]; first?: Extract; at: number }

export interface OldNoteQuestion {
	task_id: string;
	note: string;
	question: string;
}
export interface OldNotesReply {
	/** What became of the answer just sent. */
	result?: string;
	notes_left: number;
	next?: OldNoteQuestion;
	/** Notes that keep their old results: the new ones were refused twice. */
	kept_old_results?: { note: string; problem: string }[];
	then?: string;
}

export class Renewals {
	private readonly renewer: Renewer;
	private readonly sessions = new Map<string, Session>();
	private count = 0;

	constructor(private readonly plugin: SimpleGraphBuilderPlugin, private readonly allowed: () => boolean) {
		this.renewer = new Renewer(plugin, allowed, PARTS_PER_QUESTION);
	}

	async next(result?: string): Promise<OldNotesReply | NotFound> {
		if (!this.allowed()) return { error: NOT_ALLOWED };
		const { open, failed } = await this.renewer.open();
		const now = Date.now(), current = new Map(open.map(note => [note.path, note.hash]));
		for (const [path, { note }] of this.sessions) if (current.get(path) !== note.hash) this.sessions.delete(path);
		const held = (note: OldNote) => this.sessions.get(note.path)?.at ?? 0;
		const note = open.find(item => now - held(item) > LEASE) ?? [...open].sort((a, b) => held(a) - held(b))[0];
		const reply = {
			...(result ? { result } : {}),
			notes_left: open.length,
			...(failed.length ? { kept_old_results: failed.map(({ path, problem }) => ({ note: path, problem })) } : {}),
		};
		if (!note) return { ...reply, then: 'No note with old results is left to extract. Go on with the next step of dreaming.' };
		return { ...reply, next: this.question(this.session(note)) };
	}

	async save(taskId: string, parts: unknown[]): Promise<OldNotesReply | NotFound> {
		if (!this.allowed()) return { error: NOT_ALLOWED };
		if (isAnalyzingVault()) return { error: 'Obsidian is analyzing the vault right now. Send this again when it finishes.' };
		const session = [...this.sessions.values()].find(item => this.taskId(item) === taskId);
		if (!session) return { error: 'This question is no longer open. Call next_old_note for the next one.' };
		const { note, first } = session, { texts } = session.parts[session.found.length];
		let answer: Extract;
		try {
			answer = readExtract(first ? 0 : texts.length, JSON.stringify({ parts }));
		} catch {
			return { error: `Not saved: return one result for each of the ${texts.length} parts, numbered as in the question, and send them all again.` };
		}
		session.at = Date.now();
		if (!first) {
			session.first = answer;
			return this.proceed(session);
		}
		session.found.push({ entities: [...first.entities, ...answer.entities], relationships: [...first.relationships, ...answer.relationships] });
		session.first = undefined;
		if (session.found.length < session.parts.length) return this.proceed(session);

		this.sessions.delete(note.path);
		try {
			await this.plugin.graphCache.loadDreamJournal();
			const saved = await this.renewer.replace(note, {
				entities: session.found.flatMap(found => found.entities), relationships: session.found.flatMap(found => found.relationships),
			});
			if (!saved) return await this.next(`"${note.path}" changed meanwhile. Nothing was replaced.`);
			await this.renewer.settle(note, saved);
			return await this.next('problem' in saved ? `Kept the old results of "${note.path}": ${saved.problem}` : `Replaced the old results of "${note.path}".`);
		} catch (e) {
			return { error: e instanceof Error ? e.message : String(e) };
		}
	}

	/** The next question about the same note. */
	private async proceed(session: Session): Promise<OldNotesReply> {
		return { notes_left: (await this.renewer.open()).open.length, next: this.question(session) };
	}

	private session(note: OldNote): Session {
		const held = this.sessions.get(note.path);
		const session = held ?? { id: ++this.count, note, parts: this.renewer.parts(note), found: [], at: 0 };
		session.at = Date.now();
		this.sessions.set(note.path, session);
		return session;
	}

	private taskId({ id, found, first }: Session): string { return `${id}-${found.length + 1}${first ? 'b' : 'a'}`; }

	private question(session: Session): OldNoteQuestion {
		const { texts, known, earlier } = session.parts[session.found.length], mode = this.plugin.settings.extractionMode || 'standard';
		return {
			task_id: this.taskId(session),
			note: session.note.path,
			question: session.first ? missedQuestion(texts, session.first, earlier, mode) : extractQuestion(texts, known, mode),
		};
	}
}
