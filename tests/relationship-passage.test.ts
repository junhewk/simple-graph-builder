import assert from 'node:assert/strict';
import { locateRelationshipPassage, passageText } from '../src/analysis/relationship-passage';
import type { OntologyNode } from '../src/types';
const node = (name: string, aliases: string[] = []): OntologyNode => ({ id: name, entityType: 'CONCEPT', properties: { name, aliases }, sourceNotes: [] });
const left = node('Diabetes mellitus', ['T2DM']), right = node('Exercise');
const intro = '# A review of diabetes\n\n[Open source PDF](paper.pdf)\n\n## Abstract\n\n' + 'The authors describe the study design and its background. '.repeat(12);
const body = intro + '\n\n## Results\n\nT2DM was considered alongside **exercise** in an early pilot.\n\nLater, T2DM management improved with **exercise** during the twelve-week intervention. [Trial](https://example.test)\n';
const found = locateRelationshipPassage(body, left, right, 'management improved during the twelve-week intervention')!;
assert.ok(found.text.startsWith('Later, T2DM'), found.text);
assert.ok(!found.text.includes('**') && !found.text.includes('https://'));
assert.equal(passageText(body.slice(...found.span)), found.text, 'offsets refer to untouched body');
assert.equal(locateRelationshipPassage('# Diabetes mellitus Exercise\n\nNo supporting names appear here.', left, right), undefined, 'a title alone is not evidence');
assert.equal(locateRelationshipPassage('Unrelated text with no entity matches.', left, right), undefined);
const ko = '---\nignored: true\n---\n# 연구\n\n' + '배경을 설명하는 문장입니다. '.repeat(50) + '\n\n당뇨병 환자에게는 혈당 조절이 중요하다. 운동 요법은 혈당 조절에 도움을 준다.'.normalize('NFD');
const korean = locateRelationshipPassage(ko, node('당뇨병', ['제2형 당뇨병']), node('운동', ['운동 요법']), '혈당 조절')!;
assert.ok(korean.text.normalize('NFC').includes('당뇨병') && korean.text.normalize('NFC').includes('운동 요법'));
assert.equal(ko.slice(...korean.span).normalize('NFC'), korean.text.normalize('NFC'));
const pdf = '# Paper\n\n[Open source PDF](연구%20논문.pdf)\n\n## Page 1\n[Open PDF page](연구%20논문.pdf#page=1)\n\nA title about unrelated research.\n\n## Page 7\n[Open PDF page](연구%20논문.pdf#page=7)\n\nDiabetes mellitus management improves with exercise.\n\n## Page 8\n[Open PDF page](연구%20논문.pdf#page=8)\n\nOther results.';
const page = locateRelationshipPassage(pdf, left, right)!;
assert.equal(page.page?.heading, 'Page 7');
assert.equal(page.page?.link, '연구%20논문.pdf#page=7');
assert.ok(!page.text.includes('Open PDF') && !page.text.includes('##'));
const stored = locateRelationshipPassage(body, left, right, '', found.span)!;
assert.deepEqual(stored, found);
for (const [sentence, subject, object] of [
	['공복혈당장애 군의 치아우식증 비율은 18.6%로 정상 군의 16.3%보다 높았다.', '치아우식증', '공복혈당장애'],
	['Smoking was associated with dental caries (OR 1.32, 95% CI 1.10-1.58).', 'Smoking', 'dental caries'],
	['Dental caries was more common with suspected diabetes (21.3% vs 16.3%).', 'Dental caries', 'suspected diabetes'],
	['In 2023, 21.3% of adults with suspected diabetes had dental caries.', 'suspected diabetes', 'dental caries'],
	['Smoking (e.g. daily use) increases dental caries.', 'Smoking', 'dental caries'],
]) {
	const prefix = '# 결과 / Results\n\nUnrelated background.\n\n';
	const source = prefix + sentence + '\n\n## Discussion\nUnrelated conclusion.';
	const passage = locateRelationshipPassage(source, node(subject), node(object));
	assert.ok(passage, sentence);
	assert.equal(passage.text, sentence, 'decimals and abbreviations retain the whole sentence');
	assert.deepEqual(passage.span, [prefix.length, prefix.length + sentence.length]);
	assert.equal(source.slice(...passage.span), sentence, 'offsets round-trip to the exact original passage');
	assert.equal(passageText(source.slice(...passage.span)), passage.text);
}
assert.equal(passageText('**Text** with [[Concept|a concept]] and [source](note.md) ![[image.png]] `code`'), 'Text with a concept and source code');
console.log('relationship-passage: decimals, abbreviations, English detail ranking, Korean NFC/NFD, PDF page links, offsets and no-match passed');
