import assert from 'node:assert/strict';
import { GraphInspector, InspectorData } from '../src/ui/graph-explore';

/** Just the DOM operations the inspector uses, retaining the real render path. */
class Element {
	children: Element[] = [];
	dataset: Record<string, string> = {};
	attrs: Record<string, string> = {};
	open = false;
	events = new Map<string, () => void>();
	constructor(readonly tag = 'div') {}
	createEl(tag: string, options?: { attr?: Record<string, string> }) {
		const el = new Element(tag); this.children.push(el);
		for (const [key, value] of Object.entries(options?.attr ?? {})) el.setAttr(key, value);
		return el;
	}
	createDiv(options?: any) { return this.createEl('div', options); }
	createSpan(options?: any) { return this.createEl('span', options); }
	setAttr(key: string, value: string) { this.attrs[key] = value; if (key === 'data-sgb-detail') this.dataset.sgbDetail = value; }
	addEventListener(event: string, callback: () => void) { this.events.set(event, callback); }
	setCssProps() {}
	addClass() {}
	empty() { this.children = []; }
	show() {}
	hide() {}
	all(): Element[] { return this.children.flatMap(el => [el, ...el.all()]); }
	querySelectorAll() { return this.all().filter(el => el.tag === 'details' && el.dataset.sgbDetail); }
}
const root = new Element();
const inspector = new GraphInspector(root as never, {} as never);
const el = root.children[0];
const row = (id: string) => ({ id, name: id, type: 'CONCEPT', color: '#008888' });
const relation = (edgeId: string) => ({ edgeId, verb: '연결', direction: 'out' as const, other: row(edgeId), evidence: [{ path: '연구.md', quote: '합성 근거' }] });
const data: InspectorData = { node: row('selected'), description: '설명', degree: 2, relations: [relation('a'), { ...relation('note'), mention: true }], sourceNotes: [], trail: [], focusHops: 0, pickingPath: false, path: null };
const detail = (key: string) => {
	const result = el.querySelectorAll().find(el => el.dataset.sgbDetail === key);
	assert.ok(result, key); return result;
};
inspector.show(data);
assert.equal(detail('description').open, false);
detail('description').open = true; detail('relation:a').open = true; detail('mentions').open = true;
// An inserted row cannot transfer an expanded state to a different relation.
inspector.show({ ...data, relations: [relation('new'), ...data.relations] });
assert.equal(detail('description').open, true); assert.equal(detail('relation:a').open, true);
assert.equal(detail('mentions').open, true); assert.equal(detail('relation:new').open, false);
el.all().find(el => el.attrs['aria-label'] === 'Hide details')!.events.get('click')!();
assert.equal(el.querySelectorAll().length, 0);
el.all().find(el => el.attrs['aria-label'] === 'Show details')!.events.get('click')!();
assert.equal(detail('relation:a').open, true, 'collapse/expand retains source details');
inspector.show({ ...data, node: row('other') });
assert.equal(detail('description').open, false, 'another selection starts with its own state');
const edge = { edgeId: 'edge', subject: row('subject'), object: row('object'), verb: '연결', evidence: [{ path: '연구.md' }], reviewable: false };
inspector.show({ ...data, relationship: edge });
assert.equal(detail('relationship:edge').open, true);
detail('relationship:edge').open = false;
inspector.show({ ...data, relationship: edge });
assert.equal(detail('relationship:edge').open, false, 'edge inspector also retains a collapsed source');
console.log('All inspector expansion preservation checks passed.');
