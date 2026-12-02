/** Local, deterministic passage lookup. Offsets always refer to the original note body. */
import type { EvidenceSpan, OntologyNode } from '../types';
import { normalizeKey } from '../types';

export interface SupportingPassage {
	span: EvidenceSpan;
	text: string;
	page?: { heading: string; link?: string };
}

/** Readable text only: link labels survive; destinations, embeds and formatting do not. */
export function passageText(markdown: string): string {
	return markdown
		.replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^\n]*?\)/g, '')
		.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_all: string, path: string, label?: string) => label ?? path)
		.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
		.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
		.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '')
		.replace(/[*_`~]+/g, '').replace(/\\([[\]()*_`#<>])/g, '$1')
		.replace(/\[\^[^\]]+\]/g, '').replace(/\s+/g, ' ').trim();
}

interface Sentence { start: number; end: number; section: number; page?: SupportingPassage['page'] }

function sentences(body: string): Sentence[] {
	const result: Sentence[] = [];
	let start = 0, section = 0, fenced = false;
	let page: SupportingPassage['page'];
	for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
		if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; section++; }
		else if (!fenced) {
			const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
			if (heading) {
				section++;
				const pageHeading = /^Page\s+\d+$/i.test(heading[1]);
				if (pageHeading) page = { heading: heading[1] };
			} else if (/^\s*\[Open PDF page\]\(/i.test(line)) {
				const link = /^\s*\[Open PDF page\]\((.+)\)\s*$/.exec(line);
				if (page && link) page.link = link[1].replace(/^<|>$/g, '');
			} else if (line.trim() && !/^\s*(?:\[Open source PDF\]\(|[-*_]{3,}\s*$|\[\^[^\]]+\]:)/i.test(line)) {
				// Punctuation inside a decimal or abbreviation belongs to the sentence.
				const re = /(?:[^.!?。！？]|[.!?。！？](?!\s|$))+(?:[.!?。！？]+(?=\s|$)|$)/g;
				for (const match of line.matchAll(re)) {
					const raw = match[0];
					if (!passageText(raw)) continue;
					const leading = raw.length - raw.trimStart().length;
					result.push({ start: start + (match.index ?? 0) + leading, end: start + (match.index ?? 0) + raw.trimEnd().length, section, page });
				}
			}
		}
		start += line.length;
	}
	return result;
}

function entityNames(node: OntologyNode): string[] {
	return [node.properties.name, ...(node.properties.aliases ?? [])].map(value => normalizeKey(passageText(value))).filter(Boolean);
}

/** Sentence windows never cross a heading/page. A missing match is explicit, never the note's opening. */
export function locateRelationshipPassage(
	body: string, subject: OntologyNode, object: OntologyNode, detail = '', storedSpan?: EvidenceSpan,
): SupportingPassage | undefined {
	const rows = sentences(body);
	const pack = (span: EvidenceSpan): SupportingPassage => ({ span, text: passageText(body.slice(...span)), page: rows.find(row => row.start <= span[0] && row.end >= span[0])?.page });
	if (storedSpan && storedSpan[0] >= 0 && storedSpan[1] > storedSpan[0] && storedSpan[1] <= body.length) return pack(storedSpan);
	const left = entityNames(subject), right = entityNames(object);
	const detailText = normalizeKey(passageText(detail));
	const terms = [...new Set(detailText.match(/[\p{L}\p{N}]{2,}/gu) ?? [])].filter(term => !/^(the|and|for|with|from|that|this|was|are|has|have|its|not|into)$/.test(term));
	let best: { span: EvidenceSpan; score: number } | undefined;
	for (let i = 0; i < rows.length; i++) {
		for (let width = 1; width <= 3 && i + width <= rows.length; width++) {
			const a = rows[i], b = rows[i + width - 1];
			if (a.section !== b.section || b.end - a.start > 1800) break;
			const text = normalizeKey(passageText(body.slice(a.start, b.end)));
			const hasLeft = left.some(name => text.includes(name)), hasRight = right.some(name => text.includes(name));
			const matches = terms.filter(term => text.includes(term)).length;
			const detailMatch = terms.length >= 2 && matches / terms.length >= 0.6;
			if (!(hasLeft && hasRight) && !(detailMatch && (hasLeft || hasRight))) continue;
			const score = Number(hasLeft) * 20 + Number(hasRight) * 20 + Math.min(12, matches * 2) +
				Number(detailText.length > 8 && text.includes(detailText)) * 10 - (width - 1) * 3 - text.length / 1800;
			if (!best || score > best.score) best = { span: [a.start, b.end], score };
		}
	}
	return best ? pack(best.span) : undefined;
}
