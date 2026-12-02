/** New extraction batches must not rescale the map or move remembered nodes. */
import assert from 'node:assert/strict';
import { refineLayout, separateCoincident } from '../src/graph/layout';
import type { LayoutNode } from '../src/graph/layout';
import { parsePositions, placeNewNodes, serializePositions } from '../src/graph/positions';

const extent = (nodes: LayoutNode[]) => ({
	width: Math.max(...nodes.map(n => n.x)) - Math.min(...nodes.map(n => n.x)),
	height: Math.max(...nodes.map(n => n.y)) - Math.min(...nodes.map(n => n.y)),
});
const anchors: LayoutNode[] = Array.from({ length: 12 }, (_, i) => ({
	id: `known-${i}`, x: (i % 4) * 250 + 0.123, y: Math.floor(i / 4) * 250 + 0.456, radius: 40,
}));
const fixed = new Set(anchors.map(n => n.id));
const known = new Map(anchors.map(n => [n.id, { x: n.x, y: n.y }]));

async function main() {
	assert.deepEqual(extent(anchors), { width: 750, height: 500 });
	for (const structureTicks of [0, 100]) {
		// A six-node extraction at one hub previously made prescale inflate
		// every coordinate after the worker had kept the anchors fixed.
		const additions = Array.from({ length: 6 }, (_, i) => ({ id: `new-${i}`, ...known.get('known-5')!, radius: 40 }));
		const nodes = [...additions, ...anchors.map(n => ({ ...n }))];
		const edges = additions.map(n => ({ source: n.id, target: 'known-5' }));
		await refineLayout(nodes, edges, { fixed, structureTicks, schedule: cb => cb() });
		assert.deepEqual(nodes.filter(n => fixed.has(n.id)), anchors, `anchors stay exact through ${structureTicks ? 'worker fallback and spacing' : 'spacing alone'}`);
		for (const a of nodes.filter(n => !fixed.has(n.id))) for (const b of nodes) {
			if (a === b) continue;
			assert.ok(Math.hypot(a.x - b.x, a.y - b.y) >= a.radius + b.radius - 0.1, `${a.id} clears ${b.id}`);
		}
		const size = extent(nodes);
		assert.ok(size.width < 1000 && size.height < 850, `compact layout stays compact: ${JSON.stringify(size)}`);
		// A second spacing/refresh pass is also stable, including after saving.
		await refineLayout(nodes, edges, { fixed, structureTicks: 0, schedule: cb => cb() });
		const saved = parsePositions(serializePositions(new Map(nodes.map(n => [n.id, n]))));
		for (const anchor of anchors) assert.deepEqual(saved.get(anchor.id), {
			x: Math.round(anchor.x * 10) / 10, y: Math.round(anchor.y * 10) / 10,
		});
	}
	// Batches bigger than the old graph, including a disconnected component,
	// still join its fixed frame rather than requiring a fresh global seed.
	const additions = Array.from({ length: 24 }, (_, i) => `batch-${i}`);
	const edges = additions.map(id => ({ source: id, target: 'known-5' }));
	edges.push({ source: 'island-a', target: 'island-b' });
	const placed = placeNewNodes([...fixed, ...additions, 'island-a', 'island-b'], edges, known, 80);
	const nodes = [...anchors.map(n => ({ ...n })), ...[...placed].map(([id, p]) => ({ id, ...p, radius: 40 }))];
	await refineLayout(nodes, edges, { fixed, structureTicks: 100, schedule: cb => cb() });
	assert.deepEqual(nodes.filter(n => fixed.has(n.id)), anchors);
	assert.ok(nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)));
	assert.ok(extent(nodes).width < 1500 && extent(nodes).height < 1500);

	const coincident = [{ x: 1, y: 2 }, { x: 1, y: 2, fixed: true }, { x: 1, y: 2, fixed: true }];
	separateCoincident(coincident);
	assert.deepEqual(coincident.slice(1), [{ x: 1, y: 2, fixed: true }, { x: 1, y: 2, fixed: true }]);
	assert.notDeepEqual(coincident[0], { x: 1, y: 2 }, 'only the newcomer moves, even when it appears first');
	console.log('layout-incremental: six-node and larger batches preserve anchors, extent, clearance and saved positions');
}
main().catch(error => { console.error('FAIL', error); process.exitCode = 1; });
