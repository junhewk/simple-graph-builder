/**
 * What dreaming writes: one synthesis per entity, comparing what its notes say.
 *
 * A claim is kept only while every quote under it is still in its note, word for
 * word. That is checked here, by code, when a synthesis is saved and again each
 * time it is served, so a model's text never stands without its source.
 *
 * Kept on the entity itself, so graph copies, renames and restores carry it, and
 * an older plugin version leaves it alone. It is never extracted from.
 */
import type { OntologyNode } from '../types';
import { normalizeUnicode } from '../types';

/**
 * No kind for a pattern across separate cases: in tests a third of those claims
 * joined facts their notes do not connect, against 1 in 31 of the others.
 */
export const CLAIM_KINDS = ['agree', 'conflict', 'change', 'single'] as const;
export type ClaimKind = typeof CLAIM_KINDS[number];
export interface SynthesisSource { note: string; quote: string }
export interface SynthesisClaim { kind: ClaimKind; claim: string; sources: SynthesisSource[] }
export interface Synthesis {
	writtenAt: number;
	/** Every note compared, with its body hash. A difference makes the entity due again. */
	notes: Record<string, string>;
	summary: string;
	/** Empty when the notes only mention the entity in passing. */
	claims: SynthesisClaim[];
}

export const MAX_CLAIMS = 12;
const MAX_CLAIM_CHARS = 700;
const MAX_SUMMARY_CHARS = 500;
const MAX_TOTAL_CHARS = 8000;
const MIN_TOTAL_CHARS = 1500;
const MIN_QUOTE_CHARS = 10;
const MAX_QUOTE_CHARS = 400;

/** The stored value, or undefined when it is missing or not in this form. */
export function synthesisOf(node: OntologyNode): Synthesis | undefined {
	const value = node.properties.synthesis as Partial<Synthesis> | undefined;
	if (!value || typeof value !== 'object' || !Array.isArray(value.claims) || !value.notes || typeof value.notes !== 'object') return;
	return value as Synthesis;
}

/** Where a quote stands in a note, allowing only for whitespace and Unicode form. */
export function findQuote(body: string, quote: string): [number, number] | undefined {
	const trimmed = quote.trim();
	if (!trimmed) return;
	for (const form of new Set([trimmed, trimmed.normalize('NFC'), trimmed.normalize('NFD')])) {
		const pattern = form.split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
		const match = new RegExp(pattern, 'u').exec(body);
		if (match) return [match.index, match.index + match[0].length];
	}
}

/** A synthesis as long as its notes is no use, but two short notes can still differ on something that takes a few sentences to say. */
function roomFor(bodies: ReadonlyMap<string, string>): number {
	const source = [...bodies.values()].reduce((sum, body) => sum + body.length, 0);
	return Math.min(MAX_TOTAL_CHARS, Math.max(MIN_TOTAL_CHARS, Math.floor(source / 2)));
}

const numbersIn = (text: string): string[] => (text.replace(/(\d),(?=\d{3})/g, '$1').match(/\d+/g) ?? []).map(number => number.replace(/^0+(?=\d)/, ''));

/**
 * Check what an agent sent. `bodies` holds the entity's notes, by path. All or
 * nothing: a claim silently dropped would leave the agent thinking it was saved.
 */
export function checkSynthesis(raw: { summary: unknown; claims: unknown[] }, bodies: ReadonlyMap<string, string>): { summary: string; claims: SynthesisClaim[] } | { problems: string[] } {
	const problems: string[] = [];
	const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
	if (summary.length > MAX_SUMMARY_CHARS) problems.push(`summary: at most ${MAX_SUMMARY_CHARS} characters`);
	if (raw.claims.length && !summary) problems.push('summary: needed when there are claims');
	if (raw.claims.length > MAX_CLAIMS) problems.push(`claims: at most ${MAX_CLAIMS}`);

	const claims = raw.claims.slice(0, MAX_CLAIMS).map((item, index): SynthesisClaim => {
		const { kind, claim, sources } = (item && typeof item === 'object' ? item : {}) as Partial<Record<keyof SynthesisClaim, unknown>>;
		const at = `claims[${index}]`;
		if (!CLAIM_KINDS.includes(kind as ClaimKind)) problems.push(`${at}.kind: one of ${CLAIM_KINDS.join(', ')}`);
		const text = typeof claim === 'string' ? claim.trim() : '';
		if (!text || text.length > MAX_CLAIM_CHARS) problems.push(`${at}.claim: 1 to ${MAX_CLAIM_CHARS} characters`);
		const checked = (Array.isArray(sources) ? sources : []).map((source, i): SynthesisSource => {
			const { note, quote } = (source && typeof source === 'object' ? source : {}) as { note?: unknown; quote?: unknown };
			const path = typeof note === 'string' ? normalizeUnicode(note) : '';
			const words = typeof quote === 'string' ? quote.trim() : '';
			const body = bodies.get(path);
			if (body === undefined) problems.push(`${at}.sources[${i}].note: not one of this entity's notes`);
			else if (words.length < MIN_QUOTE_CHARS || words.length > MAX_QUOTE_CHARS) problems.push(`${at}.sources[${i}].quote: ${MIN_QUOTE_CHARS} to ${MAX_QUOTE_CHARS} characters`);
			else if (!findQuote(body, words)) problems.push(`${at}.sources[${i}].quote: these words are not in "${path}". Copy them exactly`);
			return { note: path, quote: words };
		});
		if (new Set(checked.map(source => source.note)).size < (kind === 'single' ? 1 : 2)) {
			problems.push(`${at}.sources: ${kind === 'single' ? 'needs a source' : 'needs quotes from at least two notes, or kind "single"'}`);
		}
		// Models take dates from file names and from lists of other articles, so a number must be in the quoted words.
		const loose = numbersIn(text).filter(number => !checked.some(({ quote }) => numbersIn(quote).includes(number)));
		if (loose.length) problems.push(`${at}.claim: ${loose.join(', ')} is not in its quotes. Quote the words that give each number or date, or leave it out`);
		if (/\bnotes? #?\d|노트 ?\d/i.test(text)) problems.push(`${at}.claim: name notes by their author or title, not by number`);
		return { kind: kind as ClaimKind, claim: text, sources: checked };
	});

	const length = claims.reduce((sum, claim) => sum + claim.claim.length, summary.length);
	const limit = roomFor(bodies);
	if (length > limit) problems.push(`claims: ${length} characters in all, more than the ${limit} allowed for these notes. Keep what comparing the notes adds`);
	return problems.length ? { problems } : { summary, claims };
}

/**
 * The part of an unattended answer that holds: each claim is checked by itself,
 * and one that fails is left out, since nobody is there to send it again.
 */
export function validSynthesis(raw: { summary: unknown; claims: unknown[] }, bodies: ReadonlyMap<string, string>): { summary: string; claims: SynthesisClaim[]; dropped: string[] } {
	const claims: SynthesisClaim[] = [];
	const dropped: string[] = [];
	let left = roomFor(bodies);
	for (const item of raw.claims) {
		const checked = checkSynthesis({ summary: '-', claims: [item] }, bodies);
		if ('problems' in checked) dropped.push(checked.problems.join(' | '));
		else if (claims.length >= MAX_CLAIMS || checked.claims[0].claim.length > left) dropped.push('over the length allowed for these notes');
		else {
			claims.push(checked.claims[0]);
			left -= checked.claims[0].claim.length;
		}
	}
	const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
	// A summary written for claims that fell away may still state them.
	const holds = summary && summary.length <= MAX_SUMMARY_CHARS && !dropped.length &&
		numbersIn(summary).every(number => claims.some(({ claim }) => numbersIn(claim).includes(number)));
	return { summary: !claims.length ? '' : holds ? summary : claims[0].claim.slice(0, MAX_SUMMARY_CHARS), claims, dropped };
}

/** The claims whose quotes are all still in their notes. */
export async function currentClaims(synthesis: Synthesis, read: (note: string) => Promise<string | null>): Promise<SynthesisClaim[]> {
	const bodies = new Map<string, string | null>();
	const kept: SynthesisClaim[] = [];
	for (const claim of synthesis.claims) {
		let holds = true;
		for (const { note, quote } of claim.sources) {
			if (!bodies.has(note)) bodies.set(note, await read(note));
			const body = bodies.get(note);
			if (!body || !findQuote(body, quote)) { holds = false; break; }
		}
		if (holds) kept.push(claim);
	}
	return kept;
}
