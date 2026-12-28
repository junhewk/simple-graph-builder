/**
 * Dreaming, from the tools through to the graph: what is due, that every quote
 * is checked, corrections, and what readers are given afterwards.
 */
import assert from 'node:assert/strict';
import './graph-harness';
import { fakeSyncPlugin } from './vault-stub';
import { createToolRegistry } from '../src/mcp/tools';
import { GraphWriter } from '../src/mcp/graph-writer';
import { buildInstructions } from '../src/mcp/instructions';
import { QueryEngine } from '../src/query/engine';
import { ObsidianVaultSource } from '../src/query/obsidian-source';
import { findQuote, synthesisOf } from '../src/graph/synthesis';
import { mergeEntityPairs, undoEntityMerge } from '../src/graph/entity-merge';
import { restoreBackup, listBackups } from '../src/graph/backup';

const A = 'In May, Acme said its robot would ship in June.\nThe company promised a free repair service for every customer.\nAuthors sued Acme over training data.';
const B = 'In August, Acme moved the launch of its robot to December.\nThe repair service was dropped, according to the company.\nAnalysts called the delay expected.';
const C = 'Acme was mentioned once in this note about something else entirely, a garden show in spring.';

async function fixture(settings: Record<string, unknown> = {}) {
	const ctx = fakeSyncPlugin({
		apiProvider: 'claude', apiKeys: {}, mcpGraphWrites: true, mcpDreaming: true, enableEmbeddings: false,
		enableEntityNotes: false, enableRelatedWriteback: false, ...settings,
	});
	const { plugin, vault, graphCache } = ctx;
	Object.assign(plugin, { updateStatusBar: () => undefined, graphChanged: () => undefined });
	await graphCache.ensureLoaded();
	vault.seed('a.md', A); vault.seed('b.md', B); vault.seed('c.md', C);
	const node = (id: string, name: string, sourceNotes: string[]) => graphCache.addNode({ id, entityType: 'ORGANIZATION', properties: { name }, sourceNotes });
	node('acme', 'Acme', ['a.md', 'b.md']); node('robot', 'Robot', ['a.md', 'b.md', 'c.md']); node('suit', 'Lawsuit', ['a.md']);
	graphCache.addEdge({ id: 'suit->acme:sues', source: 'suit', target: 'acme', relationship: 'sues', properties: {}, sourceNote: 'a.md', noteEvidence: [{ note: 'a.md' }], createdAt: 1 });
	const hidden = new Set<string>();
	const source = new ObsidianVaultSource(plugin);
	const visible = (path: string) => !hidden.has(path);
	source.isVisible = visible;
	const engine = new QueryEngine(graphCache, source, { yieldFn: async () => undefined });
	const registry = createToolRegistry(engine, new GraphWriter(plugin, visible));
	const call = async (name: string, args: Record<string, unknown> = {}) => {
		const result = await registry.call(name, args)!;
		assert.ok(result.structuredContent, `${name}: ${result.content[0].text}`);
		return result.structuredContent as any;
	};
	const claim = { kind: 'change', claim: 'Acme moved the launch from June to December.', sources: [
		{ note: 'a.md', quote: 'its robot would ship in June' }, { note: 'b.md', quote: 'moved the launch of its robot to December' }] };
	const save = async (args: Record<string, unknown> = {}) => call('save_dream', {
		entity: 'acme', task_id: (await call('get_dream_task', { entity: 'acme' })).task_id, summary: 'The launch slipped.', claims: [claim], ...args });
	return { ...ctx, engine, registry, call, claim, save, hidden, visible };
}

async function main() {
	assert.deepEqual(findQuote('one  two\nthree', 'two three'), [5, 14]);
	assert.equal(findQuote('one two', 'two one'), undefined);

	// Off unless chosen, and only described when on.
	{
		const { registry, plugin } = await fixture({ mcpDreaming: false });
		assert.equal(registry.call('dream_topics', {}), undefined);
		assert.ok(!registry.list().some(tool => tool.name === 'save_dream'));
		plugin.settings.mcpDreaming = true;
		assert.ok(registry.list().some(tool => tool.name === 'save_dream'));
		const stats = { notes: 1, entities: 1 };
		assert.ok(!buildInstructions('T', stats, true).includes('dream_topics'));
		assert.ok(buildInstructions('T', stats, true, false, true).includes('dream_topics'));
	}

	// Due entities, a saved synthesis, and coming due again.
	{
		const { call, save, vault, plugin, graphCache, visible, engine } = await fixture();
		const first = await call('dream_topics');
		assert.deepEqual(first.topics.map((t: any) => [t.id, t.notes, t.status]), [['robot', 3, 'new'], ['acme', 2, 'new']], 'an entity in one note has nothing to compare');
		await call('get_entity', { entity: 'Acme' });
		assert.equal((await call('dream_topics')).topics[0].id, 'acme', 'what the user asks about goes first');

		const task = await call('get_dream_task', { entity: 'acme' });
		assert.deepEqual(task.notes.map((n: any) => [n.path, n.text]), [['a.md', A], ['b.md', B]]);
		assert.deepEqual(task.relations.map((r: any) => r.id), ['suit->acme:sues']);

		const done = await save();
		assert.deepEqual([done.error, done.claims, done.due], [undefined, 1, 1]);
		assert.equal((await listBackups(plugin)).length, 1, 'the graph is copied first');
		const entity = await call('get_entity', { entity: 'acme' });
		assert.equal(entity.synthesis.summary, 'The launch slipped.');
		assert.equal(entity.synthesis.claims[0].sources.length, 2);
		const found = await call('search', { query: 'Acme' });
		assert.deepEqual(found.syntheses.map((s: any) => [s.entity, s.claims[0].notes]), [['acme', ['a.md', 'b.md']]], 'search carries the claims');
		assert.equal((graphCache as any).graphForDisk().nodes.find((n: any) => n.id === 'acme').properties.synthesis.claims.length, 1, 'kept in data.json');

		// An unrelated edit makes it due but leaves the claim; losing the quote removes it.
		vault.bodies.set('b.md', B + '\nMore.');
		assert.equal((await call('dream_topics')).topics.find((t: any) => t.id === 'acme').status, 'changed');
		assert.equal((await engine.synthesis('acme'))!.claims.length, 1);
		assert.deepEqual((await call('get_dream_task', { entity: 'acme' })).previous.changed_notes, ['b.md']);
		vault.bodies.set('b.md', B.replace('December', 'March'));
		assert.equal(await engine.synthesis('acme'), undefined, 'a claim never outlives its quote');
		vault.bodies.set('b.md', B);
		graphCache.renameSourceNote('b.md', 'moved.md');
		assert.ok('moved.md' in synthesisOf(graphCache.getNodeById('acme')!)!.notes);
		assert.equal(synthesisOf(graphCache.getNodeById('acme')!)!.claims[0].sources[1].note, 'moved.md');
	}

	// Nothing is saved unless every part checks out.
	{
		const { save, claim, call, vault, graphCache } = await fixture();
		const refused = async (args: Record<string, unknown>, why: RegExp) => {
			const result = await save(args);
			assert.match(result.error ?? '', why);
			assert.equal(synthesisOf(graphCache.getNodeById('acme')!), undefined);
		};
		await refused({ claims: [{ ...claim, sources: [claim.sources[0], { note: 'b.md', quote: 'the launch is now in January' }] }] }, /not in "b\.md"/);
		await refused({ claims: [{ ...claim, sources: [claim.sources[0]] }] }, /at least two notes/);
		await refused({ claims: [{ ...claim, sources: [claim.sources[0], { note: 'c.md', quote: 'a garden show in spring' }] }] }, /not one of this entity's notes/);
		await refused({ claims: Array(3).fill({ ...claim, claim: 'x'.repeat(600) }) }, /more than the/);
		await refused({ corrections: [{ relation: 'suit->acme:sues', note: 'a.md', verb: 'names', quote: 'never written there' }] }, /corrections\[0\]\.quote/);
		await refused({ corrections: [{ relation: 'suit->acme:sues', note: 'a.md', action: 'remove', quote: 'Authors sued Acme over training data' }] }, /needs a verb/);
		await refused({ claims: [{ ...claim, claim: 'Acme moved the launch to December 2026.' }] }, /2026 is not in its quotes/);
		await refused({ claims: [{ ...claim, claim: 'Note 1 and note 2 differ on the launch.' }] }, /by number/);
		await refused({ task_id: 'old' }, /changed/);
		const { topics, failed } = await call('dream_topics');
		assert.equal(topics.at(-1).id, 'acme', 'what keeps failing goes last');
		assert.equal(failed[0].id, 'acme');
		const { task_id } = await call('get_dream_task', { entity: 'acme' });
		vault.bodies.set('a.md', A + ' Edited.');
		await refused({ task_id }, /changed/);
	}

	// Corrections, an empty result, and restoring the copy afterwards.
	{
		const { save, call, graphCache, plugin } = await fixture();
		await graphCache.flush();
		const saved = await save({ claims: [], summary: '', corrections: [{ relation: 'suit->acme:sues', note: 'a.md', verb: 'names', quote: 'Authors sued Acme over training data' }] });
		assert.deepEqual([saved.error, saved.claims, saved.corrected], [undefined, 0, 1]);
		assert.equal(graphCache.getEdgeById('suit->acme:sues'), undefined);
		assert.ok(graphCache.getAllEdges().some(e => e.source === 'suit' && e.relationship === 'names'));
		assert.ok(!(await call('dream_topics')).topics.some((t: any) => t.id === 'acme'), 'nothing to say also counts as done');
		assert.equal((await call('get_entity', { entity: 'acme' })).synthesis, undefined);
		await restoreBackup(plugin, (await listBackups(plugin))[0].path);
		assert.ok(graphCache.getEdgeById('suit->acme:sues'), 'an agent\'s correction does not block a restore');
	}

	// A hidden note hides everything that rests on it.
	{
		const { save, call, hidden, engine } = await fixture();
		await save();
		hidden.add('b.md');
		engine.invalidate();
		assert.equal((await call('get_entity', { entity: 'acme' })).synthesis, undefined);
		assert.equal((await call('search', { query: 'Acme' })).syntheses, undefined);
		assert.ok((await call('get_dream_task', { entity: 'acme' })).error);
	}

	// Permission is checked when the queued save runs; a merge can still be undone.
	{
		const { save, plugin, graphCache } = await fixture();
		const { graphCache: cache } = plugin;
		cache.addNode({ id: 'acme-inc', entityType: 'ORGANIZATION', properties: { name: 'Acme Inc' }, sourceNotes: ['c.md'] });
		await mergeEntityPairs(plugin, [{ sourceId: 'acme-inc', targetId: 'acme' }]);
		assert.equal((await save()).error, undefined);
		assert.ok(await undoEntityMerge(plugin));
		assert.ok(graphCache.getNodeById('acme-inc'));
		assert.equal(synthesisOf(graphCache.getNodeById('acme')!), undefined, 'due again after the Undo');
		const waiting = save();
		plugin.settings.mcpDreaming = false;
		assert.ok((await waiting.catch(() => ({ error: 'gone' }))).error);
	}

	// Long notes are cut to the parts that name the entity.
	{
		const { call, vault } = await fixture();
		vault.bodies.set('a.md', `${'Filler paragraph about weather.\n\n'.repeat(800)}Acme opened a plant in Busan.\n\n${'More filler text here.\n\n'.repeat(800)}`);
		const { notes } = await call('get_dream_task', { entity: 'acme', max_chars: 5000 });
		assert.ok(notes[0].excerpts && notes[0].text.includes('plant in Busan') && notes[0].text.length <= 5000);
		assert.equal(notes[1].text, B);
	}
	console.log('dreaming: due list, checked quotes, corrections, visibility and undo passed');
}

void main().catch(error => { console.error('FAIL', error); process.exitCode = 1; });
