import assert from 'node:assert/strict';
import { narrowInspectorCap, panIntoOpenArea } from '../src/ui/graph-framing';
import { GraphView } from '../src/ui/graph-view';
import cytoscape from 'cytoscape';

const area = { left: 0, right: 300, top: 48, bottom: 370 };
const node = { left: 140, right: 160, top: 470, bottom: 490 };
const delta = panIntoOpenArea(area, node, node)!;
assert.deepEqual(delta, { x: 0, y: -136 }, 'covered node pans minimally into the strip');
assert.equal(node.bottom + delta.y, area.bottom - 16);
assert.equal(panIntoOpenArea(area, { ...node, top: 180, bottom: 200 }, { ...node, top: 180, bottom: 200 }), null, 'visible selection leaves camera alone');
const neighbours = { left: 80, right: 220, top: 400, bottom: 520 };
assert.deepEqual(panIntoOpenArea(area, neighbours, node), { x: 0, y: -166 }, 'one-hop neighbours pan together');
const oversized = { left: -100, right: 500, top: -200, bottom: 800 };
const shift = panIntoOpenArea(area, oversized, node)!;
assert.ok(node.top + shift.y >= area.top + 16 && node.bottom + shift.y <= area.bottom - 16, 'selected node wins if neighbourhood cannot fit at current zoom');
assert.ok(node.left + shift.x >= area.left + 16 && node.right + shift.x <= area.right - 16);
for (const height of [350, 500, 790, 1200]) for (const search of [40, 120, 170]) {
	const cap = narrowInspectorCap(height, search);
	assert.ok(cap >= 0);
	if (cap) assert.ok(height - 8 - cap - search >= Math.max(200, height * 0.4) - 1e-9);
}
assert.equal(narrowInspectorCap(100, 50), 0, 'tiny split never gives a negative cap');

// The view consumes the geometry as a pan, without fitting or moving nodes.
const cy = cytoscape({ headless: true, elements: [{ data: { id: 'selected' }, position: { x: 150, y: 480 } }], layout: { name: 'preset', fit: false } });
cy.viewport({ zoom: 0.8, pan: { x: 20, y: 100 } });
const view = Object.create(GraphView.prototype) as any;
let reduced = true, animations = 0;
Object.assign(view, {
	cy, selectedNodeId: 'selected', focusHops: 0,
	plugin: { graphChanges: { blocked: false } },
	graphContainer: { clientWidth: 300, clientHeight: 816, getBoundingClientRect: () => ({ top: 0 }), win: { matchMedia: () => ({ matches: reduced }) }, parentElement: { style: { setProperty() {} } } },
	openArea: () => area,
});
view.keepSelectionVisible();
const at = cy.getElementById('selected').renderedPosition();
assert.ok(at.y < area.bottom && at.y > area.top);
assert.equal(cy.zoom(), 0.8); assert.deepEqual(cy.getElementById('selected').position(), { x: 150, y: 480 });
const retained = { ...cy.pan() }; view.keepSelectionVisible(); assert.deepEqual(cy.pan(), retained, 'recheck stops once visible');
cy.pan({ x: 20, y: 100 }); reduced = false;
cy.animate = ((options: any, timing: any) => { animations++; assert.equal(timing.duration, 250); assert.equal(options.zoom, undefined); cy.pan(options.pan); return cy; }) as typeof cy.animate;
view.keepSelectionVisible(); assert.equal(animations, 1); assert.equal(cy.zoom(), 0.8);
view.graphContainer.clientWidth = 900; cy.pan({ x: 20, y: 100 }); view.keepSelectionVisible();
assert.deepEqual(cy.pan(), { x: 20, y: 100 }, 'wide pane keeps 0.12.3 behavior');
cy.destroy();
console.log('All narrow-pane cap and pan-only framing checks passed.');
