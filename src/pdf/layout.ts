/** The text layer has coordinates but may store its runs in any order. */
export interface PdfTextItem {
	str: string;
	transform: number[];
	width: number;
}

export interface PdfViewport {
	width: number;
	height: number;
	convertToViewportPoint(x: number, y: number): number[];
}

type Line = { left: number; right: number; top: number; size: number; text: string };
type Row = { lines: Line[]; tabular: boolean };
type Gutter = { x: number; rightFirst: boolean };
export type PdfPageLayout = { width: number; height: number; rows: Row[]; rotated: string[] };

const PDF_BULLET = /^[\u00b7\u2022\u2219]\s+/u;
const FOOTNOTE_LABEL = /^(?:\d{1,3}(?:[.)\uff09](?=\s|\p{L})|\s+(?=\p{L}))|[*†‡])/u;

export function replacePdfSeparators(text: string, replacement: string): string {
	return text.replace(/[\u00b7\u0387\u2022\u2027\u2219\u22c5\u2e31\u2e33\u30fb\uff65]/gu, replacement);
}

export function escapePdfMarkdown(text: string): string {
	const bullet = PDF_BULLET.test(text);
	const escaped = replacePdfSeparators(text.replace(PDF_BULLET, ''), ' / ')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/[\\`*_[\]<>$#|~=]/g, '\\$&')
		.replace(/^(\d+)([.)])(?=\s)/u, '$1\\$2')
		.replace(/^([-+])(?=\s|[-+])/u, '\\$1');
	return bullet ? `- ${escaped}` : escaped;
}

export function layoutPdfPage(items: readonly (PdfTextItem | { type: string })[], viewport: PdfViewport): PdfPageLayout {
	const horizontal: Line[] = [];
	const rotated: string[] = [];
	let spaceBefore = false;
	for (const item of items) {
		if (!('str' in item)) continue;
		const text = item.str.replace(/\u00ad/g, '').replace(/\s+/g, ' ').replace(/\p{Cc}/gu, '');
		if (!text.trim()) {
			spaceBefore = text === ' ';
			continue;
		}
		const [a, b, c, d, x, y] = item.transform;
		const [left, top] = viewport.convertToViewportPoint(x, y);
		const [nextX, nextY] = viewport.convertToViewportPoint(x + a, y + b);
		if (Math.abs(nextY - top) > Math.abs(nextX - left) / 2) {
			rotated.push(text.trim());
		} else {
			horizontal.push({
				left, right: left + Math.abs(item.width), top, size: Math.hypot(c, d) || 10,
				text: spaceBefore && !text.startsWith(' ') ? ` ${text}` : text,
			});
		}
		spaceBefore = false;
	}

	return { width: viewport.width, height: viewport.height, rows: groupRows(alignRaisedText(horizontal)), rotated };
}

export function pdfDocumentParagraphs(pages: readonly PdfPageLayout[]): string[][] {
	const seenMargins = new Set<string>();
	return pages.map((page, index) => {
		const pageMargins = new Set<string>();
		const rows = page.rows.flatMap(row => {
			const edge = pageMargin(row.lines[0].top, page.height);
			if (!edge) return [row];
			const lines = row.lines.filter(line => {
				const key = marginKey(line, edge, index + 1, pages.length);
				if (!key) return true;
				pageMargins.add(key);
				return !seenMargins.has(key);
			});
			return lines.length ? [{ ...row, lines }] : [];
		});
		for (const key of pageMargins) seenMargins.add(key);
		// Preserve the first copy of margin text for citation and keep sparse pages readable.
		return pageParagraphs({ ...page, rows: rows.length ? rows : page.rows });
	});
}

function pageMargin(top: number, height: number): 'header' | 'footer' | null {
	if (top < height * 0.08) return 'header';
	if (top > height * 0.92) return 'footer';
	return null;
}

function marginKey(line: Line, edge: 'header' | 'footer', page: number, pageCount: number): string | null {
	let text = line.text.trim().normalize('NFC').toLowerCase().replace(/\s+/g, ' ');
	// Only normalize a counter that agrees with the PDF page links.
	const counter = edge === 'footer' ? /(?:^| )(\d+)\s*\/\s*(\d+)$/u.exec(text) : null;
	if (counter && Number(counter[1]) === page && Number(counter[2]) === pageCount) {
		if (counter.index === 0) return `footer:page-count:${pageCount}`;
		text = text.slice(0, counter.index);
	}
	if (text.length < 8 || !/\p{L}/u.test(text) || FOOTNOTE_LABEL.test(text) || /^(?:fig(?:ure)?\b|table\b|표\s|그림\s)/u.test(text)) return null;
	return `${edge}:${Math.round(line.left / 16)}:${Math.round(line.top / 12)}:${text}`;
}

function pageParagraphs({ rows, rotated, width, height }: PdfPageLayout): string[] {
	const headers = rows.filter(row => pageMargin(row.lines[0].top, height) === 'header');
	const footers = rows.filter(row => pageMargin(row.lines[0].top, height) === 'footer');
	const body = rows.filter(row => !pageMargin(row.lines[0].top, height));
	const bodyLines = body.filter(row => !row.tabular).flatMap(row => row.lines)
		.filter(line => line.right - line.left >= 50 && line.text.trim().length >= 14);
	const gutters = findGutters(bodyLines, width);
	if (!gutters.length) return [...paragraphs(rows.map(joinRow)), ...rotated];

	const sizes = bodyLines.map(line => line.size).sort((a, b) => a - b);
	const bodySize = sizes[Math.floor(sizes.length / 2)];
	const columnTop = Math.min(...bodyLines.filter(line => line.size >= bodySize * 0.85 && line.size <= bodySize * 1.25).map(line => line.top));

	const output = paragraphs(headers.map(joinRow));
	const columns: Line[][] = Array.from({ length: gutters.length + 1 }, () => []);
	const readingOrder = gutters.length === 1 && gutters[0].rightFirst ? [columns[1], columns[0]] : columns;
	const spanning: Line[] = [];
	const footnotes: Line[] = [];
	const flushColumns = () => {
		for (const column of readingOrder) {
			output.push(...paragraphs(column));
			column.length = 0;
		}
	};
	for (const row of body) {
		const lines = row.lines.filter(line => {
			if (row.tabular || line.top < height * 0.6 || line.size > bodySize * 0.85) return true;
			const previous = footnotes[footnotes.length - 1];
			const continues = previous && line.top > previous.top && line.top - previous.top <= previous.size * 2
				&& Math.abs(line.left - previous.left) <= previous.size * 4;
			if (!continues && !FOOTNOTE_LABEL.test(line.text.trim())) return true;
			footnotes.push(line);
			return false;
		});
		if (!lines.length) continue;
		const first = lines[0];
		const title = lines.length === 1 && first.top < columnTop && first.size > bodySize * 1.25
			&& Math.abs((first.left + first.right) / 2 - width / 2) < width * 0.14;
		const spansColumns = lines.some(line => gutters.some(gutter => line.left < gutter.x && line.right > gutter.x));
		if (row.tabular || title || spansColumns) {
			flushColumns();
			spanning.push(joinRow({ ...row, lines }));
			continue;
		}
		output.push(...paragraphs(spanning.splice(0)));
		const parts = columns.map((): Line[] => []);
		for (const line of lines) {
			const column = gutters.filter(gutter => line.left >= gutter.x).length;
			parts[column].push(line);
		}
		for (const [column, part] of parts.entries()) {
			if (part.length) columns[column].push(joinRow({ lines: part, tabular: false }));
		}
	}
	flushColumns();
	return [...output, ...paragraphs(spanning), ...paragraphs(footnotes, true), ...rotated, ...paragraphs(footers.map(joinRow))];
}

function alignRaisedText(lines: Line[]): Line[] {
	return lines.map((line, index) => {
		// Raised references often sit in a separate run immediately next to the word they annotate.
		const base = [lines[index - 1], lines[index + 1]].find(neighbor => neighbor &&
			neighbor.size > line.size * 1.16 && neighbor.size <= line.size * 2 &&
			neighbor.top > line.top && neighbor.top - line.top <= neighbor.size * 0.7 &&
			Math.min(Math.abs(line.left - neighbor.right), Math.abs(line.right - neighbor.left)) <= neighbor.size * 0.42);
		return base ? { ...line, top: base.top } : line;
	});
}

function groupRows(fragments: Line[]): Row[] {
	const baselines: Line[][] = [];
	for (const fragment of fragments.sort((a, b) => a.top - b.top)) {
		const previous = baselines[baselines.length - 1];
		if (previous && fragment.top - previous[0].top <= Math.min(previous[0].size, fragment.size) * 0.36) {
			previous.push(fragment);
		} else {
			baselines.push([fragment]);
		}
	}
	return baselines.map(fragments => {
		const lines: Line[] = [];
		for (const fragment of fragments.sort((a, b) => a.left - b.left)) {
			const previous = lines[lines.length - 1];
			const gap = previous ? fragment.left - previous.right : 0;
			if (!previous || gap > Math.max(11, Math.min(previous.size, fragment.size) * 1.4)) {
				lines.push({ ...fragment });
				continue;
			}
			const needsSpace = gap > Math.min(previous.size, fragment.size) * 0.18 && !/ $/.test(previous.text) && !/^ /.test(fragment.text);
			previous.text += (needsSpace ? ' ' : '') + fragment.text;
			previous.right = Math.max(previous.right, fragment.right);
			previous.size = Math.max(previous.size, fragment.size);
		}
		const tabular = lines.length >= 3 && lines.some(line => /^\s*[<>±-]?\d+(?:[.,]\d+)?[*%)\s]*$/u.test(line.text));
		return { lines, tabular };
	});
}

function joinRow(row: Row): Line {
	const { lines, tabular } = row;
	return {
		...lines[0],
		right: Math.max(...lines.map(line => line.right)),
		size: Math.max(...lines.map(line => line.size)),
		text: lines.map(line => line.text.trim()).join(tabular ? ' | ' : ' '),
	};
}

function findGutters(lines: readonly Line[], width: number): Gutter[] {
	// A column needs a recurring left edge, with another stream of text alongside it.
	const starts = new Set(lines.map(line => Math.round(line.left / 4) * 4)
		.filter(x => x >= width * 0.18 && x <= width * 0.84));
	const candidates: (Gutter & { score: number })[] = [];
	for (const start of starts) {
		const x = start - 8;
		const right = lines.filter(line => Math.abs(line.left - start) <= 6);
		if (right.length < 4) continue;
		const top = Math.min(...right.map(line => line.top));
		const bottom = Math.max(...right.map(line => line.top));
		if (bottom - top < 35) continue;
		const alongside = lines.filter(line => line.top >= top - 10 && line.top <= bottom + 10);
		const left = alongside.filter(line => line.right <= x);
		if (left.length < 4) continue;
		const crossing = alongside.filter(line => line.left < x && line.right > x).length;
		const score = Math.min(left.length, right.length) - crossing * 2;
		if (score < 4) continue;
		const widest = (column: Line[]) => Math.max(...column.map(line => line.right - line.left));
		candidates.push({ x, rightFirst: widest(right) > widest(left) * 1.65, score });
	}
	const gutters: Gutter[] = [];
	for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
		if (gutters.every(gutter => Math.abs(candidate.x - gutter.x) >= width * 0.12)) gutters.push(candidate);
	}
	return gutters.sort((a, b) => a.x - b.x);
}

function paragraphs(lines: readonly Line[], footnote = false): string[] {
	const output: string[] = [];
	let text = '';
	let previous: Line | undefined;
	for (const line of lines) {
		const continuesWord = previous && /\p{L}[-\u2010]$/u.test(previous.text) && /^\p{L}/u.test(line.text);
		if (previous && (
			line.top - previous.top > Math.max(line.size, previous.size) * 1.85 ||
			Math.abs(line.size - previous.size) > Math.min(line.size, previous.size) * 0.15 ||
			(!footnote && !continuesWord && line.left - previous.left > line.size * 0.65) ||
			(footnote && FOOTNOTE_LABEL.test(line.text)) ||
			/^\d+[.)]\s/u.test(line.text) || PDF_BULLET.test(line.text) || line.text.includes(' | ') || previous.text.includes(' | ')
		)) {
			output.push(text);
			text = '';
		}
		// Keep printed hyphens because PDF.js does not expose the discretionary break marker.
		const touchesPunctuation = /[([{“‘]$/u.test(text) || /^[,.;:!?%)\]}\u3001\u3002\uff0c\uff0e\uff09]/u.test(line.text);
		const join = text && !continuesWord && !touchesPunctuation && !shouldJoinKoreanWrap(text, line.text) ? ' ' : '';
		text += join + line.text;
		previous = line;
	}
	if (text) output.push(text);
	return output;
}

// Korean reflow follows MDConv's distinction between a split word and a word boundary.
const BOUND_WORDS = new Set(['것', '곳', '데', '등', '될', '된', '때', '바', '뿐', '수', '안', '외', '전', '중', '할', '후', '및']);
const CONNECTIVES = new Set(['그러나', '그리고', '따라서', '또한', '단', '다음', '먼저', '물론', '우선', '즉', '한편']);
const SHORT_ENDINGS = new Set(['고', '나', '는', '도', '라', '로', '를', '며', '면', '서', '은', '을', '의', '이', '지']);

function shouldJoinKoreanWrap(previous: string, current: string): boolean {
	const tail = /[가-힣]+$/u.exec(previous);
	const head = /^[가-힣]+/u.exec(current)?.[0];
	if (!tail || !head) return false;

	const [word] = tail;
	if (word === '수' && head.startsWith('많')) return true;
	if (BOUND_WORDS.has(word)) return false;
	if (word.length === 1) {
		// A particle after a number or citation belongs to that token, such as 0.8%에 or [10]은.
		const beforeWord = previous.charAt(tail.index - 1);
		const attachedParticle = /^[가과는도로를에와은을의이]$/u.test(word) && /[\p{L}\p{N}%\])}]/u.test(beforeWord);
		return !attachedParticle;
	}
	if (word.endsWith('으') && head.startsWith('로')) return true;
	// The auxiliary verb remains separate after endings such as 해야 or 되어야.
	if (word.endsWith('야') && /^[하한할함해했]/u.test(head)) return false;
	if (SHORT_ENDINGS.has(head)) return !CONNECTIVES.has(word);
	return /^[되된될됨려으하한할함해히]/u.test(head);
}
