import assert from 'node:assert/strict';
import { escapePdfMarkdown, layoutPdfPage, pdfDocumentParagraphs, type PdfTextItem, type PdfViewport } from '../src/pdf/layout';

const viewport: PdfViewport = { width: 612, height: 792, convertToViewportPoint: (x, y) => [x, y] };

function run(text: string, x: number, y: number, width: number, size = 10): PdfTextItem {
	return { str: text, transform: [size, 0, 0, size, x, y], width };
}

function pdfPageParagraphs(items: PdfTextItem[]): string[] {
	return pdfDocumentParagraphs([layoutPdfPage(items, viewport)])[0];
}

const twoColumns = [run('Running footer', 60, 765, 60), run('Running header', 60, 44, 60)];
for (let index = 0; index < 5; index++) {
	const y = 88 + index * 15;
	twoColumns.push(run(`right column line ${index + 1}`, 318, y, 210));
	twoColumns.push(run(`left column line ${index + 1}`, 60, y, 220));
}
assert.deepEqual(pdfPageParagraphs(twoColumns), [
	'Running header',
	'left column line 1 left column line 2 left column line 3 left column line 4 left column line 5',
	'right column line 1 right column line 2 right column line 3 right column line 4 right column line 5',
	'Running footer',
]);

const splitWords = [
	run('연구자는', 60, 100, 35), run(' ', 95, 100, 0.2), run('2013', 96, 100, 20), run('년', 116, 100, 10),
	run(' ', 126, 100, 0.2), run('11월', 127, 100, 20),
	run('First author', 60, 140, 50), run('1', 110, 136, 3, 6), run(', second author', 113, 140, 66),
];
assert.deepEqual(pdfPageParagraphs(splitWords), ['연구자는 2013년 11월', 'First author1, second author']);

const threeColumns = [run('Centered article title', 235, 82, 142, 16)];
for (const [column, x] of [45, 225, 405].entries()) {
	for (let line = 1; line <= 6; line++) {
		threeColumns.push(run(`Column ${column + 1} prose line ${line}.`, x, 96 + line * 14 + column * 4, 125));
	}
}
threeColumns.push(
	run('1) First footnote starts here.', 45, 560, 120, 8),
	run('Its hanging line belongs to the first note.', 56, 572, 154, 8),
	run('Final body line in the third column.', 405, 574, 158),
	run('2) Second footnote starts here.', 45, 585, 124, 8),
);
assert.deepEqual(pdfPageParagraphs(threeColumns), [
	'Centered article title',
	...[1, 2, 3].map(column => Array.from({ length: 6 }, (_, index) => `Column ${column} prose line ${index + 1}.`).join(' ')),
	'Final body line in the third column.',
	'1) First footnote starts here. Its hanging line belongs to the first note.',
	'2) Second footnote starts here.',
]);

const repeatedMargins = [1, 2].map(page => layoutPdfPage([
	run('Journal Running Header', 45, 35, 105),
	run(page === 1 ? 'Opening prose.' : 'Journal Running Header', 45, 100, 110),
	run('1) Note with identical wording', 45, 736, 116, 8),
	run(`Journal footer ${page} / 2`, 440, 760, 80, 8),
], viewport));
assert.deepEqual(pdfDocumentParagraphs(repeatedMargins), [
	['Journal Running Header', 'Opening prose.', '1) Note with identical wording', 'Journal footer 1 / 2'],
	['Journal Running Header', '1) Note with identical wording'],
]);
assert.deepEqual(pdfDocumentParagraphs([repeatedMargins[0], layoutPdfPage([
	run('Journal Running Header', 45, 35, 105),
], viewport)])[1], ['Journal Running Header']);

assert.deepEqual(pdfPageParagraphs([
	run('Small label', 45, 100, 44, 8), run('Large heading', 89, 104, 137, 22),
]), ['Small label', 'Large heading']);

assert.deepEqual(pdfPageParagraphs([
	run('one (', 60, 100, 45), run('reference', 60, 114, 65), run(') remains.', 60, 128, 70),
	run('evidence-', 60, 168, 42), run('based research', 60, 182, 70),
]), ['one (reference) remains.', 'evidence-based research']);

function reflowKorean(lines: string[]): string[] {
	return pdfPageParagraphs(lines.map((line, index) => run(line, 60, 100 + index * 14, 200)));
}

assert.deepEqual(reflowKorean(['필', '요하다', '우문일', '것이다', '중심으', '로']), ['필요하다 우문일 것이다 중심으로']);
assert.deepEqual(reflowKorean(['그러나', '이 경우', '인공지능', '이', '수', '많은']), ['그러나 이 경우 인공지능이 수많은']);
assert.deepEqual(reflowKorean(['연구는 1990년', '대에 시작했다.']), ['연구는 1990년대에 시작했다.']);
assert.deepEqual(reflowKorean(['비율은 0.8%에', '불과하다.']), ['비율은 0.8%에 불과하다.']);
assert.deepEqual(reflowKorean(['연구 [10]은', '국내 사례를 다뤘다.']), ['연구 [10]은 국내 사례를 다뤘다.']);
assert.deepEqual(reflowKorean(['안전 및', '연구 윤리']), ['안전 및 연구 윤리']);
assert.deepEqual(reflowKorean(['수업을 설계해야', '한다.']), ['수업을 설계해야 한다.']);

assert.equal(escapePdfMarkdown('\u2022 Figures\u00b7tables [[Appendix]]'), '- Figures / tables \\[\\[Appendix\\]\\]');
console.log('pdf-layout: columns, footnotes, running margins, Korean reflow and punctuation passed');
