import assert from 'node:assert/strict';
import cytoscape from 'cytoscape';
import './graph-harness';
import { GraphChanges, GraphRefreshQueue, RefreshClock } from '../src/graph/changes';
import { GraphView } from '../src/ui/graph-view';
import SimpleGraphBuilderPlugin from '../src/main';
import { fakeSyncPlugin } from './vault-stub';
import { PositionStore } from '../src/graph/positions';
import { GraphWriter } from '../src/mcp/graph-writer';
import { applyExtraction, clearAllGraphData, removeCurrentNoteFromGraph } from '../src/commands/analyze';
import { MarkdownView } from './obsidian-stub';

class Clock implements RefreshClock {
	now = 0;
	next = 0;
	tasks = new Map<number, { at: number; run: () => void }>();
	set(run: () => void, delay: number) { const id = ++this.next; this.tasks.set(id, { at: this.now + delay, run }); return id; }
	clear(id: number) { this.tasks.delete(id); }
	advance(ms: number) {
		this.now += ms;
		for (const [id, task] of this.tasks) if (task.at <= this.now) { this.tasks.delete(id); task.run(); }
	}
}
const tick = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

async function main() {
	const clock = new Clock(), changes = new GraphChanges();
	let pickingMerge = false, pickingPath = false, draws = 0;
	const errors: unknown[] = [];
	const queue = new GraphRefreshQueue(async () => { draws++; }, () => pickingMerge || pickingPath || changes.blocked, e => errors.push(e), clock);
	const off = changes.onChange(() => queue.request());
	changes.onIdle(() => queue.resume());
	for (let i = 0; i < 6; i++) { changes.emit(); clock.advance(50); }
	clock.advance(449); await tick(); assert.equal(draws, 0);
	clock.advance(1); await tick(); assert.equal(draws, 1, 'one trailing redraw for a six-note burst');
	changes.emit(); clock.advance(500); changes.emit(); await tick();
	assert.equal(draws, 1, 'a signal during a queued resume restarts the debounce');
	clock.advance(500); await tick(); assert.equal(draws, 2);
	for (const mode of ['merge', 'path', 'review', 'nested modals']) {
		pickingMerge = mode === 'merge'; pickingPath = mode === 'path';
		const release = mode.includes('modal') || mode === 'review' ? changes.hold() : () => undefined;
		const nested = mode === 'nested modals' ? changes.hold() : () => undefined;
		const before = draws;
		changes.emit(); clock.advance(5000); await tick();
		assert.equal(draws, before, `${mode} blocks the debounce callback`);
		queue.resume(); await tick(); assert.equal(draws, before, mode);
		release(); release();
		if (mode === 'nested modals') { await tick(); assert.equal(draws, before); }
		pickingMerge = false; pickingPath = false; nested(); queue.resume(); await tick();
		assert.equal(draws, before + 1, `${mode} releases one pending redraw`);
	}
	const handoffBefore = draws;
	const release = changes.hold(); changes.emit(); clock.advance(500);
	release(); pickingMerge = true; await tick();
	const before = draws; assert.equal(before, handoffBefore); queue.resume(); await tick(); assert.equal(draws, before, 'modal-to-pick handoff defers');
	pickingMerge = false; queue.resume(); await tick(); assert.equal(draws, before + 1);
	changes.emit(); queue.dispose(); clock.advance(5000); await tick(); assert.equal(draws, before + 1, 'closed view cancels timers'); off();
	assert.deepEqual(errors, []);
	const merging = Object.create(GraphView.prototype) as any;
	let queued = 0;
	Object.assign(merging, { waitingForStartup: false, pickingMerge: true, selectedNodeId: 'from', trail: ['from'], freezeMergeLayout() {}, refreshQueue: { request() { queued++; } } });
	merging.onGraphChanged({ merge: { from: 'from', to: 'to' } });
	assert.equal(merging.pickingMerge, false, 'confirming a searched merge target ends canvas picking');
	assert.equal(merging.selectedNodeId, 'to'); assert.deepEqual(merging.trail, ['to']); assert.equal(queued, 1);

	// Real extraction/removal/clear entry points publish, without any graph view.
	const ctx = fakeSyncPlugin({ enableEntityNotes: false, enableRelatedWriteback: false, mcpGraphWrites: true });
	Object.assign(ctx.plugin, { manifest: { id: 'simple-graph-builder' } });
	await ctx.graphCache.ensureLoaded();
	ctx.plugin.updateStatusBar = () => undefined;
	let notifications = 0; ctx.plugin.graphChanges.onChange(() => notifications++);
	const text = '치아우식증과 공복혈당장애의 관계를 검토하는 합성 연구 자료입니다. '.repeat(3);
	const file = ctx.vault.seed('연구.md', text);
	const extraction = { nodes: [{ id: 'a', entityType: 'CONCEPT', properties: { name: '치아우식증' } }], relationships: [] };
	await applyExtraction(ctx.plugin, file, text, extraction as never, { replace: false });
	assert.equal(notifications, 1, 'manual/auto/vault analysis share the emitting mutation');
	const writer = new GraphWriter(ctx.plugin, () => true);
	const task = await writer.task(file.path); assert.ok('hash' in task);
	await writer.submit(file.path, task.hash, [{ name: '공복혈당장애', entity_type: 'CONCEPT' }], []);
	assert.equal(notifications, 2, 'MCP publishes through the same mutation');
	Object.assign(ctx.plugin.app.workspace ??= {} as never, { getActiveViewOfType: (type: unknown) => type === MarkdownView ? { file } : undefined });
	await removeCurrentNoteFromGraph(ctx.plugin); assert.equal(notifications, 3);
	await clearAllGraphData(ctx.plugin); assert.equal(notifications, 4);

	// Exercise the real render/restore path with Cytoscape's headless renderer.
	const g = globalThis as any;
	g.activeDocument = { body: { hasClass: () => false } };
	window.requestAnimationFrame = (() => 1) as typeof window.requestAnimationFrame;
	window.cancelAnimationFrame = () => undefined;
	const fixture = fakeSyncPlugin({ enableEntityNotes: false, enableRelatedWriteback: false });
	Object.assign(fixture.plugin, { manifest: { id: 'simple-graph-builder' }, querySource: { isVisible: () => true } });
	await fixture.graphCache.ensureLoaded();
	fixture.vault.seed('연구.md', text);
	const add = (id: string) => fixture.graphCache.addNode({ id, entityType: 'CONCEPT', properties: { name: id }, sourceNotes: ['연구.md'] });
	add('a'); add('b');
	fixture.graphCache.addEdge({ id: 'ab', source: 'a', target: 'b', relationship: '연관', properties: {}, sourceNote: '연구.md' });
	const view = new GraphView({} as never, fixture.plugin) as any;
	const store = new PositionStore({ read: async () => null, write: async () => undefined });
	await store.load(); store.update([['a', { x: 12.345, y: -15 }], ['b', { x: 200, y: 80 }]]);
	const panel = { scrollTop: 72 };
	Object.assign(view, {
		positionStore: store, graphContainer: { empty() {}, clientWidth: 900, querySelector() {} },
		inspector: { el: { querySelector: () => panel }, show() { panel.scrollTop = 0; } },
		searchBar: { query: '치아', show() { throw new Error('search list must stay open'); } },
		plugin: fixture.plugin, opening: false, autoFit: false, selectedNodeId: 'a', selectedEdgeId: 'ab',
		trail: ['b'], searchActive: true, searchMatches: new Set(['a']), searchRelated: new Set(['b']),
		path: { nodes: ['a', 'b'], edges: ['ab'] },
		createGraph: (opts: any) => cytoscape({ elements: opts.elements, layout: { name: 'preset', fit: false }, headless: true, zoom: opts.zoom, pan: opts.pan, minZoom: 0.01, maxZoom: 3 }),
		startLive: (_iterations: number, fixed: Set<string>) => { assert.deepEqual([...fixed].sort(), ['a', 'b']); },
	});
	// renderInspector uses cache/query metadata; keep that rendering boundary small.
	view.renderInspector = () => { panel.scrollTop = 0; };
	view.cy = cytoscape({ headless: true, elements: [{ data: { id: 'a' }, position: { x: 12.345, y: -15 } }, { data: { id: 'b' }, position: { x: 200, y: 80 } }], layout: { name: 'preset' } });
	view.cy.viewport({ zoom: 0.73, pan: { x: 107, y: -88 } });
	add('new');
	const render = view.renderGraph.bind(view);
	await view.renderGraph();
	assert.equal(view.cy.zoom(), 0.73); assert.deepEqual(view.cy.pan(), { x: 107, y: -88 });
	assert.deepEqual(view.cy.getElementById('a').position(), { x: 12.345, y: -15 });
	assert.equal(view.selectedNodeId, 'a'); assert.equal(view.selectedEdgeId, 'ab');
	assert.deepEqual(view.trail, ['b']); assert.deepEqual(view.path, { nodes: ['a', 'b'], edges: ['ab'] });
	assert.equal(view.searchBar.query, '치아'); assert.equal(view.searchActive, true); assert.equal(panel.scrollTop, 72);
	assert.deepEqual([...view.searchMatches], ['a']); assert.deepEqual([...view.searchRelated], ['b']);
	view.cy.destroy(); view.cy = null;

	// A restored leaf returns from onOpen without waiting on layout-ready. The
	// actual render barrier sees the repaired note layer on its FIRST draw.
	let first: string[] = [];
	view.renderGraph = async () => { first = fixture.graphCache.getAllNodes().map(node => node.id); };
	const opening = view.renderWhenReady(); await tick(); assert.equal(first.length, 0);
	let repaired = 0; fixture.plugin.graphChanges.onChange(() => repaired++);
	SimpleGraphBuilderPlugin.prototype.repairNoteLayer.call(fixture.plugin, false);
	fixture.plugin.graphChanges.completeStartup(); await opening;
	assert.equal(repaired, 1); assert.ok(first.some(id => id.startsWith('note:')));
	assert.equal(first.length, fixture.graphCache.getAllNodes().length);
	// Run the actual plugin lifecycle callback, rather than just completing a
	// synthetic barrier. A restored view must not block onLayoutReady itself.
	const boot = fakeSyncPlugin({}, { settings: { ...fixture.plugin.settings, showReleaseNotes: false }, graph: { version: 3, nodes: [{ id: 'concept:한국어', entityType: 'CONCEPT', properties: { name: '한국어' }, sourceNotes: ['연구.md'] }], edges: [] } });
	boot.vault.seed('연구.md', text);
	let layoutReady: () => void = () => { throw new Error('missing startup callback'); };
	boot.plugin.app.vault.on = (() => ({})) as never;
	boot.plugin.app.workspace = { onLayoutReady(callback: () => void) { layoutReady = callback; }, on() { return {}; } } as never;
	const plugin = new SimpleGraphBuilderPlugin(boot.plugin.app, {} as never);
	Object.assign(plugin, { loadData: boot.plugin.loadData, saveData: boot.plugin.saveData, manifest: { id: 'simple-graph-builder', version: '0.12.4' } });
	await plugin.onload();
	let ready = false, signalled = 0;
	void plugin.graphChanges.ready.then(() => { ready = true; });
	plugin.graphChanges.onChange(() => { signalled++; assert.equal(plugin.graphCache.getAllNodes().filter(n => n.entityType === 'NOTE').length, 1); });
	await tick(); assert.equal(ready, false); assert.equal(plugin.graphCache.getStats().nodes, 1);
	layoutReady(); await tick(); assert.equal(ready, true); assert.equal(signalled, 1); assert.equal(plugin.graphCache.getStats().nodes, 2);
	fixture.plugin.settings.graphShowNotes = false;
	view.startLive = () => undefined;
	await render(); assert.equal(view.cy.nodes().length, 3); assert.equal(fixture.graphCache.getStats().nodes, 4, 'hidden NOTE nodes stay in the cache');
	fixture.plugin.settings.graphShowNotes = true;
	await render(); assert.equal(view.cy.nodes().length, 4); assert.equal(view.cy.nodes('[entityType = "NOTE"]').length, 1);
	view.cy.destroy();
	view.closed = true;
	console.log('All graph refresh debounce, interaction, state and startup checks passed.');
}
main().catch(error => { console.error('FAIL', error); process.exitCode = 1; });
