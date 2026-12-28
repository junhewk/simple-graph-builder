import assert from 'node:assert/strict';
import './graph-harness';
import { fakeSyncPlugin } from './vault-stub';
import { allBodies, notices, resetBodies } from './obsidian-stub';
import { mergeEntity, possibleDuplicates, previewEntityMerge, undoEntityMerge } from '../src/graph/entity-merge';
import { generateEdgeId, rebuildNoteLayer } from '../src/graph/merge';
import { isNoteLayerEdge, isNoteNode } from '../src/types';
import { ObsidianVaultSource } from '../src/query/obsidian-source';
import { QueryEngine } from '../src/query/engine';
import { undoDreaming } from '../src/graph/dream-journal';
import { GraphWriter } from '../src/mcp/graph-writer';
import { createToolRegistry } from '../src/mcp/tools';
import { upsertEntityNotes } from '../src/sync';
import { undoMerge } from '../src/ui/entity-merge-modal';

async function fixture(writeback = false, data?: Record<string, unknown>) {
	const ctx = fakeSyncPlugin({ apiProvider: 'claude', apiKeys: {}, enableEmbeddings: false, enableEntityNotes: writeback, enableRelatedWriteback: false, mcpGraphWrites: true, mcpDreaming: true }, data);
	Object.assign(ctx.plugin, { manifest: { id: 'simple-graph-builder', dir: '.obsidian/plugins/simple-graph-builder' }, updateStatusBar: () => undefined });
	Object.assign(ctx.plugin.app.vault, { configDir: '.obsidian' });
	await ctx.graphCache.ensureLoaded();
	ctx.plugin.querySource = new ObsidianVaultSource(ctx.plugin);
	ctx.plugin.queryEngine = new QueryEngine(ctx.graphCache, ctx.plugin.querySource, { yieldFn: async () => undefined });
	return ctx;
}

function graphState(ctx: Awaited<ReturnType<typeof fixture>>) {
	return JSON.parse(JSON.stringify({
		nodes: ctx.graphCache.getAllNodes().filter(n => !isNoteNode(n)).sort((a, b) => a.id.localeCompare(b.id)),
		edges: ctx.graphCache.getAllEdges().filter(e => !isNoteLayerEdge(e)).sort((a, b) => a.id.localeCompare(b.id)),
		corrections: ctx.graphCache.getAllRelationshipCorrections(),
		resolutions: ctx.graphCache.getResolutionEntries().sort(),
	}));
}

async function seed(ctx: Awaited<ReturnType<typeof fixture>>) {
	const { graphCache: cache, vault } = ctx;
	vault.seed('연구/한글.md', 'T2DM and Type 2 diabetes refer to the same condition. Exercise helps manage Type 2 diabetes.');
	vault.seed('second.md', 'Exercise supports diabetes care. These are workshop fixture statements and are not clinical advice.');
	for (const [id, name, aliases, notes] of [
		['a', 'T2DM', ['제2형 당뇨병'], ['연구/한글.md']],
		['b', 'Type 2 diabetes', ['Adult onset diabetes'], ['second.md']],
		['c', 'Exercise', [], ['second.md']],
	] as const) cache.addNode({ id, entityType: 'CONCEPT', properties: { name, aliases: [...aliases], description: `Description of ${name}` }, sourceNotes: [...notes] });
	const add = (source: string, target: string, verb: string, evidence: NonNullable<ReturnType<typeof cache.getEdgeById>>['noteEvidence']) =>
		cache.addEdge({ id: generateEdgeId(source, target, verb), source, target, relationship: verb, properties: {}, noteEvidence: evidence, sourceNote: evidence?.[0]?.note, createdAt: 10 });
	add('a', 'c', 'benefits from', [{ note: '연구/한글.md', bodyHash: 'hash-a', detail: 'Source detail' }, { note: 'second.md', detail: 'Distinct detail from the same note' }]);
	add('b', 'c', 'benefits from', [{ note: 'second.md', bodyHash: 'hash-b', detail: 'Target detail', checked: true }]);
	add('c', 'a', 'helps', [{ note: 'second.md', correctionId: 'correction-a', bodyHash: 'hash-b', span: [0, 10] }]);
	add('a', 'b', 'same concept as', [{ note: '연구/한글.md', detail: 'Must survive as a loop' }]);
	add('a', 'a', 'refers to', [{ note: '연구/한글.md', detail: 'Existing loop' }]);
	cache.setRelationshipCorrections('second.md', [{ id: 'correction-a', original: { source: 'c', target: 'a', relationship: 'harms' }, replacement: { source: 'c', target: 'a', relationship: 'helps' }, evidence: { note: 'second.md', bodyHash: 'hash-b', detail: 'Original corrected detail' }, appliedAt: 123 }]);
	cache.cacheResolution('cached spelling', 'a');
	rebuildNoteLayer(cache, ctx.plugin.app);
}

async function main() {
	resetBodies();
	// An agent merges several pairs in one call: hidden notes stay out of reach,
	// a bad pair stops the whole call, and one Undo restores everything.
	{
		const ctx = await fixture(); await seed(ctx);
		const { graphCache: cache, plugin } = ctx;
		plugin.graphChanged = () => undefined;
		const add = (id: string, name: string, note: string) => cache.addNode({ id, entityType: 'CONCEPT', properties: { name }, sourceNotes: [note] });
		add('e1', 'Physical activity', 'second.md'); add('e2', '의료 윤리', 'second.md'); add('e3', '의료윤리', '연구/한글.md'); add('h', 'Hidden', 'private/x.md');
		cache.addEdge({ id: 'e1->e2:helps', source: 'e1', target: 'e2', relationship: 'helps', properties: {}, sourceNote: 'second.md', createdAt: 1 });
		const registry = createToolRegistry(plugin.queryEngine!, new GraphWriter(plugin, path => !path.startsWith('private/')));
		const call = async (name: string, args: Record<string, unknown>) => (await registry.call(name, args)!).structuredContent as any;
		const list = await call('list_entities', { min_notes: 1, limit: 2 });
		assert.deepEqual([list.entities.length, list.total, list.next_offset], [2, 6, 2]);
		assert.deepEqual(list.same_spelling.map((ids: string[]) => [...ids].sort()), [['e2', 'e3']]);
		assert.ok(!JSON.stringify(await call('list_entities', { min_notes: 1 })).includes('Hidden'));

		const before = graphState(ctx);
		for (const merges of [
			[{ merge: 'a', into: 'b' }, { merge: 'h', into: 'c' }],
			[{ merge: 'a', into: 'b' }, { merge: 'b', into: 'c' }],
			[{ merge: 'a', into: 'b' }, { merge: 'a', into: 'c' }],
			[{ merge: 'a', into: 'a' }], [],
		]) {
			assert.ok((await call('merge_entities', { merges })).error, JSON.stringify(merges));
			assert.deepEqual(graphState(ctx), before);
		}
		assert.equal((await call('merge_entities', { merges: [{ merge: 'a', into: 'b' }, { merge: 'e1', into: 'c' }, { merge: 'e3', into: 'e2' }] })).merged, 3);
		assert.deepEqual(['a', 'e1', 'e3'].map(id => cache.getNodeById(id)), [undefined, undefined, undefined]);
		assert.ok(cache.getNodeById('e2')!.properties.aliases!.includes('의료윤리'));
		assert.ok(cache.getEdgeById('c->e2:helps'));
		assert.equal(cache.getEntityMergeUndo(), undefined, 'the user\'s own Undo merge is left alone');
		assert.equal((await undoDreaming(plugin))!.merges, 3);
		assert.deepEqual(graphState(ctx), before);
	}
	{
		const ctx = await fixture(); await seed(ctx);
		const { graphCache: cache, plugin, vault } = ctx;
		cache.editNode(cache.getNodeById('a')!, node => { node.properties.medLit = { project: { entityIds: [1], types: ['concept'], pages: ['wiki/a.md'], aliases: ['old spelling'] } }; });
		cache.editNode(cache.getNodeById('b')!, node => { node.properties.medLit = { project: { entityIds: [2], types: ['concept'], pages: ['wiki/b.md'], aliases: ['survivor spelling'] } }; });
		const before = graphState(ctx);
		const derived = cache.getAllEdges().filter(edge => isNoteLayerEdge(edge)).map(edge => edge.id).sort();
		vault.adapterFiles.set('.obsidian/plugins/simple-graph-builder/graph-layout.json', JSON.stringify({ version: 1, positions: { a: [20, 30], b: [70, 80] } }));
		assert.deepEqual(previewEntityMerge(cache, 'a', 'b'), { moved: 4, duplicates: 1, selfLoops: 2 });
		await mergeEntity(plugin, 'a', 'b');
		assert.equal(cache.getNodeById('a'), undefined);
		assert.equal(cache.getNodeByNameOrAlias('t2dm')?.id, 'b');
		assert.equal(cache.getNodeByAlias('제2형 당뇨병'.normalize('NFD'))?.id, 'b');
		assert.deepEqual((cache.getNodeById('b')?.properties.medLit as any).project.entityIds, [2, 1], 'imported entity provenance is unioned too');
		assert.deepEqual(new Set(cache.getNodeById('b')?.sourceNotes), new Set(['연구/한글.md', 'second.md']));
		const combined = cache.getEdgeById(generateEdgeId('b', 'c', 'benefits from'))!;
		assert.equal(combined.noteEvidence?.length, 3, 'same-note evidence with different details is retained');
		assert.equal(cache.getEdgeById(generateEdgeId('c', 'b', 'helps'))?.noteEvidence?.[0].correctionId, 'correction-a');
		assert.equal(cache.getRelationshipCorrections('second.md')[0].replacement?.target, 'b');
		assert.ok(cache.getEdgeById(generateEdgeId('b', 'b', 'same concept as')), 'created loop preserves support');
		assert.ok(cache.getEdgeById(generateEdgeId('b', 'b', 'refers to')), 'original loop survives');
		assert.equal(cache.getResolvedNodeId('cached spelling'), 'b');
		assert.ok(!cache.getAllEdges().some(edge => edge.source === 'a' || edge.target === 'a'));
		assert.ok(ctx.latest().entityMergeUndo, 'Undo is persisted across sessions');
		assert.ok(await undoEntityMerge(plugin));
		assert.deepEqual(graphState(ctx), before, 'nodes, edges, aliases, evidence, corrections and resolution cache restored exactly');
		assert.deepEqual(cache.getAllEdges().filter(edge => isNoteLayerEdge(edge)).map(edge => edge.id).sort(), derived, 'Undo drops mentions inherited only from the merged node');
		assert.equal(JSON.parse(vault.adapterFiles.get('.obsidian/plugins/simple-graph-builder/graph-layout.json')!).positions.a[0], 20);
		assert.equal(cache.getEntityMergeUndo(), undefined);
		// Reloading a merge still permits Undo.
		await mergeEntity(plugin, 'a', 'b');
		const reloaded = await fixture(false, ctx.latest());
		for (const [path, text] of vault.bodies) reloaded.vault.seed(path, text);
		assert.ok(await undoEntityMerge(reloaded.plugin));
		assert.deepEqual(graphState(reloaded), before);
	}
	{
		const ctx = await fixture(true); await seed(ctx);
		await upsertEntityNotes(ctx.plugin, ctx.graphCache.getAllNodes());
		const before = graphState(ctx), notes = new Map(ctx.vault.bodies);
		await mergeEntity(ctx.plugin, 'a', 'b');
		assert.ok(ctx.vault.stats.trashed.some(path => path.includes('T2DM')));
		const bPath = ctx.graphCache.getNodeById('b')!.properties.entityNotePath as string;
		assert.ok(ctx.vault.bodies.get(bPath)!.includes('T2DM'));
		const cPath = ctx.graphCache.getNodeById('c')!.properties.entityNotePath as string;
		assert.ok(!ctx.vault.bodies.get(cPath)!.includes('[[Entities/T2DM'), 'incoming entity links follow the survivor');
		await undoEntityMerge(ctx.plugin);
		assert.deepEqual(graphState(ctx), before);
		assert.deepEqual([...ctx.vault.bodies].sort(), [...notes].sort(), 'entity notes restored byte for byte, including custom content');
	}
	{
		const ctx = await fixture(); await seed(ctx);
		await mergeEntity(ctx.plugin, 'a', 'b');
		ctx.graphCache.editNode(ctx.graphCache.getNodeById('b')!, node => { node.properties.description = 'Later user edit'; });
		await assert.rejects(undoEntityMerge(ctx.plugin), /later work/);
		assert.equal(ctx.graphCache.getNodeById('b')!.properties.description, 'Later user edit');
		assert.match(ctx.graphCache.getEntityMergeUndo()?.unavailableReason ?? '', /later work/);
		const reloaded = await fixture(false, ctx.latest());
		assert.match(reloaded.graphCache.getEntityMergeUndo()?.unavailableReason ?? '', /later work/, 'refused Undo stays unavailable after reload');
	}
	{
		const ctx = await fixture(true); await seed(ctx);
		await upsertEntityNotes(ctx.plugin, ctx.graphCache.getAllNodes());
		await mergeEntity(ctx.plugin, 'a', 'b');
		const path = ctx.graphCache.getNodeById('b')!.properties.entityNotePath as string;
		ctx.vault.bodies.set(path, ctx.vault.bodies.get(path)! + '\nUser edit after merging');
		await assert.rejects(undoEntityMerge(ctx.plugin), /overwrite that edit/);
		assert.match(ctx.graphCache.getEntityMergeUndo()?.unavailableReason ?? '', /overwrite that edit/);
	}
	{
		const ctx = await fixture(); await seed(ctx);
		await mergeEntity(ctx.plugin, 'a', 'b');
		ctx.graphCache.editNode(ctx.graphCache.getNodeById('b')!, node => { node.properties.description = 'Later edit'; });
		let refreshes = 0;
		ctx.plugin.refreshEntityViews = async () => { refreshes++; };
		const start = notices.length;
		await Promise.all([undoMerge(ctx.plugin), undoMerge(ctx.plugin)]);
		assert.equal(refreshes, 1, 'refresh the inspector so refused Undo disappears');
		assert.equal(notices.length - start, 1, 'repeated clicks report the refusal once');
		assert.match(notices[start], /later work/);
	}
	{
		const ctx = await fixture(); await seed(ctx);
		const registry = createToolRegistry(ctx.plugin.queryEngine, new GraphWriter(ctx.plugin, path => ctx.plugin.querySource.isVisible(path)));
		const call = async (name: string, args: Record<string, unknown>) => {
			const result = await registry.call(name, args);
			assert.ok(result && !result.isError, JSON.stringify(result));
			return result!.structuredContent as any;
		};
		// Prime search's graph snapshot before merging to exercise invalidation.
		await call('search', { query: 'T2DM', mode: 'entities' });
		await mergeEntity(ctx.plugin, 'a', 'b');
		assert.equal((await call('get_entity', { entity: 'T2DM' })).id, 'b');
		assert.equal((await call('get_entity', { entity: '제2형 당뇨병'.normalize('NFD') })).id, 'b');
		assert.equal((await call('neighbors', { entity: 'T2DM' })).entity.id, 'b');
		const path = await call('find_path', { from: 'T2DM', to: 'Exercise' });
		assert.ok(JSON.stringify(path).includes('"b"') && !JSON.stringify(path).includes('"a"'));
		const search = await call('search', { query: 'T2DM', mode: 'entities' });
		assert.equal(search.entities[0].id, 'b');
		const task = await call('get_extraction_task', { note: '연구/한글.md' });
		for (const name of ['Type 2 diabetes', 'T2DM', '제2형 당뇨병']) assert.ok(task.existing_entities.includes(name));
		await call('submit_extraction', { note: task.note, hash: task.hash,
			entities: [{ name: 'T2DM', entity_type: 'CONCEPT' }, { name: 'Exercise', entity_type: 'CONCEPT' }],
			relationships: [{ source: 'T2DM', target: 'Exercise', relationship: 'benefits from', description: 'Recorded in the workshop note' }],
		});
		assert.equal(ctx.graphCache.getAllNodes().filter(node => !isNoteNode(node)).length, 2, 'provider-free later extraction reuses the alias');
		assert.equal(ctx.graphCache.getNodeByName('T2DM'), undefined);
		assert.ok(ctx.graphCache.getEdgeById(generateEdgeId('b', 'c', 'benefits from')));
		assert.equal(allBodies.length, 0, 'no provider called for merge, undo, queries or extraction');
		for (let index = 0; index < 180; index++) ctx.graphCache.addNode({ id: `extra-${index}`, entityType: 'CONCEPT', properties: { name: `AAA ${index}` }, sourceNotes: ['연구/한글.md', 'second.md'] });
		const capped = await call('get_extraction_task', { note: '연구/한글.md' });
		assert.equal(capped.existing_entities.length, 150);
		for (const name of ['Type 2 diabetes', 'T2DM', '제2형 당뇨병']) assert.ok(capped.existing_entities.includes(name), 'recently merged names take priority in a bounded task');
	}
	{
		const ctx = await fixture();
		for (const [id, name] of [['a', 'Diabetes'], ['b', 'Diabetes mellitus'], ['c', 'diabetes-mellitus'], ['d', 'DIABETES  MELLITUS'], ['e', '당뇨병'.normalize('NFD')], ['f', '당뇨병 관리']])
			ctx.graphCache.addNode({ id, entityType: 'CONCEPT', properties: { name }, sourceNotes: [] });
		assert.deepEqual(new Set(possibleDuplicates(ctx.graphCache, ctx.graphCache.getNodeById('a')!).map(n => n.id)), new Set(['b', 'c', 'd']));
		assert.ok(possibleDuplicates(ctx.graphCache, ctx.graphCache.getNodeById('e')!).some(n => n.id === 'f'));
	}
	console.log('entity-merge: evidence, aliases, loops, persisted undo, exact write-back and MCP alias reuse passed');
}
main().catch(error => { console.error('FAIL', error); process.exitCode = 1; });
