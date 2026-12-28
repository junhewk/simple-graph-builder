/**
 * Dreaming run by the app: what is asked, what an answer may change, stopping
 * and going on, and taking the whole of it back.
 */
import assert from 'node:assert/strict';
import './graph-harness';
import { fakeSyncPlugin } from './vault-stub';
import { GraphCache } from '../src/graph/cache';
import { pairKey, undoDreaming } from '../src/graph/dream-journal';
import { listBackups, restoreBackup } from '../src/graph/backup';
import { computeNoteHashes } from '../src/graph/hashes';
import { mergeEntity } from '../src/graph/entity-merge';
import { applyRelationshipCorrection, readRelationshipForReview } from '../src/analysis/relationship-review';
import { synthesisOf } from '../src/graph/synthesis';
import { upsertEntityNotes } from '../src/sync';
import { isNoteLayerEdge, isNoteNode } from '../src/types';
import { CodexError, CodexSession, findCodex, type ModelSession } from '../src/dreaming/codex';
import { duplicatePairs } from '../src/dreaming/duplicates';
import { createToolRegistry } from '../src/mcp/tools';
import { GraphWriter } from '../src/mcp/graph-writer';
import { Renewer } from '../src/dreaming/renew';
import { DreamWorker } from '../src/dreaming/worker';

// Waits are left pending; a test moves on with update().
(globalThis as any).window = { setTimeout: () => 0, clearTimeout: () => undefined };

const A = 'In May, Acme said its robot would ship in June.\nThe company promised a free repair service for every customer.\nAuthors sued Acme over training data.';
const B = 'In August, Acme moved the launch of its robot to December.\nThe repair service was dropped, according to the company.\nAcme Bakery sells bread in Busan.';

const node = (id: string, name: string, sourceNotes: string[], extra = {}) => ({ id, entityType: 'ORGANIZATION' as const, properties: { name, ...extra }, sourceNotes });
const edge = (source: string, target: string, relationship: string, note: string, bodyHash?: string) => ({
	id: `${source}->${target}:${relationship}`, source, target, relationship, properties: {}, sourceNote: note, noteEvidence: [{ note, ...(bodyHash ? { bodyHash } : {}) }], createdAt: 1 });

const GRAPH = {
	nodes: [
		node('acme', 'Acme', ['a.md', 'b.md']), node('acme2', 'ACME.', ['b.md']), node('robot', 'Robot', ['a.md', 'b.md']),
		node('robots', 'Robots', ['a.md']), node('suit', 'Lawsuit', ['a.md']), node('bread', 'Bread', ['b.md']),
	],
	edges: [edge('suit', 'acme', 'sues', 'a.md', computeNoteHashes(A).body), edge('acme2', 'bread', 'sells', 'b.md', computeNoteHashes(B).body), edge('robot', 'acme', 'made by', 'a.md', computeNoteHashes(A).body)],
	version: 3,
};

/** The same with results from before 0.11.0, which held no hash, and some of what those got wrong. */
const OLD = {
	nodes: [...GRAPH.nodes, node('data', 'data', ['a.md']), node('hub', 'Hub', ['a.md', 'z.md'])],
	edges: [edge('suit', 'acme', 'sues', 'a.md'), edge('acme2', 'bread', 'sells', 'b.md'), edge('robot', 'acme', 'made by', 'a.md'), edge('acme', 'data', 'destroys', 'a.md'), edge('hub', 'acme', 'owns', 'a.md')],
	version: 3,
};
const entity = (name: string, entity_type = 'CONCEPT') => ({ name, entity_type, description: `About ${name}` });
const extracted = (text: string, again: boolean) => {
	if (text.includes('Authors sued')) return again
		? { entities: [entity('Repair service')], relationships: [{ source: 'Acme', relationship: 'promises', target: 'Repair service', description: '' }] }
		: { entities: [entity('Acme', 'ORGANIZATION'), entity('Authors', 'PERSON'), entity('Robot', 'PROJECT')], relationships: [{ source: 'Authors', relationship: 'sue', target: 'Acme', description: 'over data' }, { source: 'Acme', relationship: 'makes', target: 'Robot', description: '' }] };
	return again ? { entities: [], relationships: [] } : { entities: [entity('Acme Bakery', 'ORGANIZATION'), entity('Bread'), entity('Acme', 'ORGANIZATION'), entity('Robot', 'PROJECT')],
		relationships: [{ source: 'Acme Bakery', relationship: 'sells', target: 'Bread', description: '' }, { source: 'Acme', relationship: 'delays', target: 'Robot', description: '' }] };
};

type Asked = { model: string; kind: 'pairs' | 'dream' | 'proof' | 'extract' | 'missed'; text: string; items: any[] };
interface FakeOptions { usage?: () => number; answer?: (asked: Asked) => unknown; settings?: object; data?: object; storage?: Map<string, unknown> }

function answerWell({ kind, items }: Asked): unknown {
	if (kind === 'pairs') return { results: items.map(({ pair, a }) => ({ pair, verdict: a.name === 'ACME.' ? 'same' : 'different' })) };
	if (kind === 'extract' || kind === 'missed') return { parts: items.map(({ part, text }) => ({ part, ...extracted(text, kind === 'missed') })) };
	if (kind === 'proof') return { results: items.map(({ claim, text }) => ({ claim, problem: '', holds: !text.includes('dropped a promise') })) };
	return { results: items.map(item => {
		const at = (text: string) => item.notes.find((n: any) => n.text.includes(text)).note;
		const relation = (verb: string) => item.relations.find((r: any) => r.verb === verb)?.relation;
		return item.name !== 'Acme' ? { entity: item.entity, corrections: [], claims: [], summary: '' } : {
			entity: item.entity, summary: 'The launch slipped.',
			corrections: [
				{ relation: relation('sues'), note: at('sued'), verb: 'targets', reverse: false, quote: 'Authors sued Acme over training data' },
				{ relation: relation('sells'), note: at('Bakery'), verb: '', reverse: false, quote: 'Acme Bakery sells bread in Busan' },
				{ relation: 99, note: 1, verb: 'x', reverse: false, quote: 'nothing' },
			],
			claims: [
				{ kind: 'change', claim: 'Acme moved the launch from June to December.', sources: [{ note: at('June'), quote: 'its robot would ship in June' }, { note: at('December'), quote: 'moved the launch of its robot to December' }] },
				{ kind: 'change', claim: 'Acme dropped a promise to everyone.', sources: [{ note: at('June'), quote: 'promised a free repair service' }, { note: at('December'), quote: 'The repair service was dropped' }] },
				{ kind: 'agree', claim: 'Invented.', sources: [{ note: 1, quote: 'words that are not there' }, { note: 2, quote: 'nor are these words' }] },
			],
		};
	}) };
}

async function fixture(options: FakeOptions = {}) {
	const ctx = fakeSyncPlugin({
		apiProvider: 'claude', apiKeys: {}, mcpDreaming: true, enableEmbeddings: false, enableEntityNotes: false, enableRelatedWriteback: false, ...options.settings,
	}, { graph: GRAPH, hashes: { hashes: [{ path: 'a.md', hash: computeNoteHashes(A).body, analyzedAt: 1 }, { path: 'b.md', hash: computeNoteHashes(B).body, analyzedAt: 1 }] }, ...options.data });
	const plugin = ctx.plugin as any;
	const storage = options.storage ?? new Map<string, unknown>([['simple-graph-builder-dreaming', 'on']]);
	Object.assign(plugin.app, { loadLocalStorage: (key: string) => storage.get(key) ?? null, saveLocalStorage: (key: string, value: unknown) => storage.set(key, value) });
	Object.assign(plugin, { updateStatusBar: () => undefined, saveSettings: async () => undefined, querySource: { isVisible: () => true } });
	await ctx.graphCache.ensureLoaded();
	ctx.vault.seed('a.md', A); ctx.vault.seed('b.md', B);
	const asked: Asked[] = [];
	let sessions = 0;
	const open = async (): Promise<ModelSession> => {
		sessions++;
		return {
			models: async () => ['gpt-7-astra', 'gpt-7-terra', 'gpt-6-terra', 'gpt-7-sol'],
			usage: async () => ({ used: options.usage?.() ?? 10, resetsAt: Date.now() + 1e6 }),
			ask: async (model, _instructions, text) => {
				const items = text.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
				const question: Asked = { model, kind: 'part' in items[0] ? (text.includes('## Already extracted') ? 'missed' : 'extract') : 'pair' in items[0] ? 'pairs' : 'claim' in items[0] ? 'proof' : 'dream', text, items };
				asked.push(question);
				const answer = await (options.answer ?? answerWell)(question);
				return typeof answer === 'string' ? answer : JSON.stringify(answer);
			},
			close: () => undefined,
		};
	};
	const worker = new DreamWorker(plugin, { open });
	const run = async (until = ['done', 'paused', 'problem', 'off']) => {
		worker.update(0);
		for (let i = 0; i < 2000 && (worker.status.message === 'Starting…' || !until.includes(worker.status.state)); i++) await new Promise(resolve => setImmediate(resolve));
		assert.ok(until.includes(worker.status.state), worker.status.message);
		return worker.status;
	};
	return { ...ctx, plugin, worker, run, asked, storage, sessions: () => sessions };
}

/** The graph as data, without the time of the last edit. */
const content = (cache: GraphCache) => ({
	nodes: cache.getAllNodes().filter(n => !isNoteNode(n)).map(({ updatedAt, ...n }) => JSON.parse(JSON.stringify(n))).sort((a, b) => a.id.localeCompare(b.id)),
	edges: cache.getAllEdges().filter(e => !isNoteLayerEdge(e)).map(e => JSON.parse(JSON.stringify(e))).sort((a, b) => a.id.localeCompare(b.id)),
	corrections: JSON.parse(JSON.stringify(cache.getAllRelationshipCorrections())), resolutions: [...cache.getResolutionEntries()].sort(),
});
const journalFiles = (vault: any) => [...vault.adapterFiles.keys()].filter((path: string) => /dreaming-[ab]\.json$/.test(path));
const relations = (cache: GraphCache) => content(cache).edges.map(e => e.id);

async function main() {
	// Candidates come from spelling alone.
	{
		const names = (list: string[], apart: string[] = []) => duplicatePairs(list.map(name => node(name, name, ['n.md'])), new Set(apart)).map(pair => pair.map(n => n.id).sort());
		assert.deepEqual(names(['Large language model', 'large-language models']), [['Large language model', 'large-language models']]);
		assert.deepEqual(names(['Retrieval-Augmented Generation (RAG)', 'RAG']), [['RAG', 'Retrieval-Augmented Generation (RAG)']]);
		assert.deepEqual(names(['World Health Organization', 'WHO', 'Who']).length, 2);
		assert.deepEqual(names(['세계보건기구 (WHO)', '세계보건기구']), [['세계보건기구', '세계보건기구 (WHO)']]);
		assert.deepEqual(names(['Mercury (planet)', 'planet', 'GPT-4', 'GPT-5', 'AI', 'AI safety', 'process', 'proces']), []);
		assert.deepEqual(names(['A b c', 'abc'], [pairKey('A b c', 'abc')]), []);
		const list = ['오픈AI', 'OpenAI', '오픈에이아이', '한국은행'].map(name => node(name, name, ['n.md']));
		assert.deepEqual(duplicatePairs(list, new Set(), { '오픈AI': ['OpenAI'], '오픈에이아이': ['Open AI'], '한국은행': ['Bank of Korea', 'BOK'] }).map(pair => pair.map(n => n.id).sort()), [['OpenAI', '오픈AI'], ['OpenAI', '오픈에이아이']]);
	}

	// A whole run: merge, correct, compare; what does not hold is left out, not the rest.
	{
		const { graphCache, plugin, run, asked, worker, latest, vault } = await fixture();
		const before = content(graphCache);
		assert.equal((await run()).state, 'done');
		assert.deepEqual([...new Set(asked.map(q => q.model))], ['gpt-7-terra'], 'the newest of the chosen family');
		assert.ok(!asked.some(q => /acme2|->/.test(q.text)), 'no internal ids are sent');
		assert.equal(graphCache.getNodeById('acme2'), undefined);
		assert.ok(graphCache.getNodeById('robots'), 'judged different');
		assert.deepEqual(relations(graphCache), ['acme->bread:sells', 'robot->acme:made by', 'suit->acme:targets'], 'nothing is removed');
		const synthesis = synthesisOf(graphCache.getNodeById('acme')!)!;
		assert.deepEqual([synthesis.claims.length, synthesis.summary], [1, 'Acme moved the launch from June to December.'], 'the summary does not outlive a dropped claim');
		assert.deepEqual(worker.counts, { done: 2, total: 2, of: 'entities' });
		assert.equal((await listBackups(plugin)).length, 1);
		assert.equal(graphCache.getEntityMergeUndo(), undefined, 'the user\'s own Undo merge is left alone');

		const count = asked.length;
		await run();
		assert.equal(asked.length, count, 'nothing is asked twice');

		// Also after a restart, from what was saved.
		const again = new GraphCache(plugin);
		await again.ensureLoaded();
		assert.deepEqual(content(again), content(graphCache));
		assert.deepEqual([latest().dreaming.journal, latest().dreaming.undo.merged, journalFiles(vault).length], [undefined, 1, 1], 'the journal is beside data.json, not in it');
		plugin.graphCache = again;
		const undone = await worker.undo();
		assert.deepEqual([undone!.merges, undone!.corrections], [1, 1]);
		assert.deepEqual(content(again), before, 'exactly the graph from before');
		assert.equal(worker.on, false, 'left on, it would do the same again');
		assert.equal(await undoDreaming(plugin), undefined);
		assert.deepEqual([latest().dreaming.undo, journalFiles(vault)], [undefined, []]);

		// Turned on again, it does not repeat a merge that was taken back.
		await worker.turn(true);
		await run();
		assert.ok(again.getNodeById('acme2'));
		worker.dispose();
	}

	// What the user did meanwhile stays.
	{
		const { graphCache, plugin, run, worker, vault } = await fixture();
		await run();
		const candidate = await readRelationshipForReview(plugin, 'suit->acme:targets', 'a.md');
		await applyRelationshipCorrection(plugin, candidate!, { kind: 'replace', verb: 'accuses' });
		graphCache.addNode(node('new', 'New thing', ['c.md']));
		vault.seed('c.md', 'x');
		graphCache.addEdge(edge('new', 'acme', 'buys', 'c.md'));
		graphCache.editNode(graphCache.getNodeById('acme')!, live => { live.sourceNotes.push('c.md'); live.properties.description = 'Mine'; });
		await worker.undo();
		assert.deepEqual(relations(graphCache), ['acme2->bread:sells', 'new->acme:buys', 'robot->acme:made by', 'suit->acme:accuses'], 'the user\'s verb stands, and the one it replaced does not return');
		const acme = graphCache.getNodeById('acme')!;
		assert.deepEqual([acme.sourceNotes, acme.properties.description, acme.properties.aliases ?? []], [['a.md', 'b.md', 'c.md'], 'Mine', []]);
		assert.equal(synthesisOf(acme), undefined);
		worker.dispose();
	}
	{
		// A note analyzed again since is not given its old results back.
		const { graphCache, plugin, run, worker } = await fixture();
		await run();
		await plugin.saveData({ ...(await plugin.loadData()), hashes: { hashes: [{ path: 'a.md', hash: 'later', analyzedAt: Date.now() + 1000 }, { path: 'b.md', hash: computeNoteHashes(B).body, analyzedAt: 1 }] } });
		graphCache.setRelationshipCorrections('a.md', []);
		graphCache.removeEdge('suit->acme:targets');
		await worker.undo();
		assert.deepEqual(relations(graphCache), ['acme2->bread:sells', 'robot->acme:made by']);
		worker.dispose();
	}
	{
		// The user merged further: that and what lies under it stand.
		const { graphCache, plugin, run, worker } = await fixture();
		await run();
		await mergeEntity(plugin, 'acme', 'robot');
		await worker.undo();
		assert.ok(!graphCache.getNodeById('acme') && !graphCache.getNodeById('acme2'));
		for (const e of graphCache.getAllEdges()) assert.ok(graphCache.getNodeById(e.source) && graphCache.getNodeById(e.target), 'no loose ends');
		worker.dispose();
	}
	{
		// A renamed note keeps its place in the record; a restored copy ends it.
		const { graphCache, plugin, run, worker, vault } = await fixture();
		await run();
		await vault.rename(vault.files.get('b.md')!, 'moved.md');
		graphCache.renameSourceNote('b.md', 'moved.md');
		await worker.undo();
		assert.deepEqual(graphCache.getNodeById('acme2')!.sourceNotes, ['moved.md']);
		assert.equal(graphCache.getEdgeById('acme2->bread:sells')!.noteEvidence![0].note, 'moved.md');
		await worker.turn(true);
		await run();
		assert.ok(graphCache.getDreamState().journal);
		await restoreBackup(plugin, (await listBackups(plugin))[0].path);
		assert.deepEqual([graphCache.getDreamState().undo, journalFiles(vault)], [undefined, []]);
		worker.dispose();
	}
	{
		// Entity notes: a merged one comes back byte for byte, one written in since is left.
		const { graphCache, plugin, run, worker, vault } = await fixture({ settings: { enableEntityNotes: true, entityFolder: 'Entities' } });
		await upsertEntityNotes(plugin, graphCache.getAllNodes());
		const notes = () => Object.fromEntries([...vault.bodies].filter(([path]) => path.startsWith('Entities/') && vault.files.has(path)));
		const before = notes();
		await run();
		assert.ok(Object.keys(notes()).length < Object.keys(before).length);
		await worker.undo();
		assert.deepEqual(notes(), before);
		worker.dispose();
	}

	// Limits, failures and stopping.
	{
		let used = 50;
		const { run, asked, worker } = await fixture({ usage: () => used });
		assert.match((await run()).message, /50% of your ChatGPT limit.*goes on after/);
		assert.equal(asked.length, 0);
		used = 49;
		await run(['done']);
		assert.ok(asked.length);
		worker.dispose();
	}
	{
		let limit = true;
		const { run, graphCache, worker } = await fixture({ answer: q => {
			if (q.kind === 'dream' && limit) throw new CodexError('limit', 'usage limit');
			return answerWell(q);
		} });
		assert.match((await run()).message, /reached its limit/);
		assert.ok(!graphCache.getNodeById('acme2'), 'what was finished stays');
		assert.equal(graphCache.getDreamState().tries, undefined, 'a limit is not the entity\'s fault');
		limit = false;
		await run(['done']);
		assert.ok(synthesisOf(graphCache.getNodeById('acme')!));
		worker.dispose();
	}
	{
		// An answer that cannot be used is asked for twice, and not again until the notes change.
		const { run, asked, worker, graphCache, vault } = await fixture({ answer: q => (q.kind === 'dream' ? { results: [] } : answerWell(q)) });
		await run();
		assert.equal(asked.filter(q => q.kind === 'dream').length, 2);
		assert.equal(graphCache.getDreamState().tries!.acme.count, 2);
		vault.bodies.set('a.md', `${A}\nMore.`);
		await run(['done']);
		await run(['done']);
		worker.dispose();
	}
	{
		// Turned off during a question: its answer changes nothing.
		let release!: () => void, reached!: () => void;
		const asking = new Promise<void>(resolve => { reached = resolve; });
		const { worker, graphCache, storage } = await fixture({ answer: async q => {
			reached();
			await new Promise<void>(resolve => { release = resolve; });
			return answerWell(q);
		} });
		const before = content(graphCache);
		worker.update(0);
		await asking;
		await worker.turn(false);
		release();
		for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
		assert.deepEqual(content(graphCache), before);
		assert.equal(worker.status.state, 'off');
		assert.equal(storage.get('simple-graph-builder-dreaming'), null);
	}
	{
		// On in the synced settings, but turned on at another computer.
		const { worker, asked } = await fixture({ storage: new Map() });
		worker.update(0);
		assert.deepEqual([worker.on, worker.status.state, asked.length], [false, 'off', 0]);
	}
	{
		// Claims whose check cannot be read are not saved.
		const { run, graphCache, worker } = await fixture({ answer: q => (q.kind === 'proof' ? { results: [] } : answerWell(q)) });
		await run();
		assert.equal(synthesisOf(graphCache.getNodeById('acme')!), undefined);
		assert.equal(graphCache.getDreamState().tries!.acme.count, 2);
		worker.dispose();
	}

	// Notes with old results are extracted afresh first, and the old results go.
	const old = (extra: object = {}, data: object = {}) => fixture({ ...extra, data: { graph: OLD, ...data } });
	const hashesOf = async (plugin: any) => (await plugin.loadData()).hashes.hashes.map((h: any) => [h.path, h.hash, h.analyzedAt]).sort();
	{
		// Text without blank lines is cut, and nothing of it is lost but encoded data.
		const line = Array.from({ length: 400 }, (_, i) => `Sentence number ${i} is about Acme.`).join(' ');
		const { plugin, worker } = await old();
		const note = { file: {} as any, path: 'x.md', hash: '', editedAt: 0, body: `${line} ${'aB3x'.repeat(5000)}\n\n${'가'.repeat(4000)}` };
		const renewer = new Renewer(plugin, () => true), parts = renewer.parts(note), texts = parts.flatMap(part => part.texts);
		assert.equal(parts.length, renewer.questions(note));
		assert.ok(texts.every(text => text.length <= 3000 && !text.includes('aB3xaB3x')) && texts.length > 8);
		assert.ok(texts.slice(0, -4).every(text => /[.]$/.test(text)), 'at the end of a sentence');
		assert.equal(texts.join('').replace(/\s/g, ''), `${line}${'가'.repeat(4000)}`.replace(/\s/g, ''));
		worker.dispose();
	}
	{
		// A note that says little: once is not enough to drop what the old result held, a second reading is.
		const { graphCache, run, asked, worker } = await old({ answer: (q: Asked) => (q.kind === 'extract' || q.kind === 'missed'
			? { parts: q.items.map(({ part }) => ({ part, entities: q.kind === 'extract' ? [entity('Acme', 'ORGANIZATION')] : [], relationships: [] })) } : answerWell(q)) });
		await run();
		assert.equal(asked.filter(q => q.kind === 'extract').length, 4, 'each of the two notes read twice');
		assert.deepEqual(relations(graphCache), []);
		assert.equal(graphCache.getDreamState().undo!.notes, 2);
		worker.dispose();
	}
	{
		// The same from a conversation, for apps that cannot run in the background.
		const { graphCache, plugin, worker, vault } = await old({ settings: { mcpGraphWrites: true } });
		const before = content(graphCache), hashes = await hashesOf(plugin);
		const registry = createToolRegistry({} as any, new GraphWriter(plugin, path => plugin.querySource.isVisible(path)));
		const call = async (name: string, args: any = {}) => (await registry.call(name, args)!).structuredContent as any;
		const answer = (q: any, empty = false) => ({ task_id: q.task_id, parts: q.question.split('\n').filter((l: string) => l.startsWith('{"part"')).map((l: string) => {
			const { part, text } = JSON.parse(l);
			return { part, ...(empty ? { entities: [], relationships: [] } : extracted(text, q.question.includes('Already extracted'))) };
		}) });
		let reply = await call('next_old_note');
		assert.deepEqual([reply.notes_left, reply.next.note], [2, 'a.md']);
		assert.equal((await call('next_old_note')).next.note, 'b.md', 'a second conversation gets another note');
		assert.match((await call('replace_old_note', { task_id: reply.next.task_id, parts: [] })).error, /each of the 1 parts/);
		const used = reply.next.task_id;
		reply = await call('replace_old_note', answer(reply.next));
		assert.match(reply.next.question, /Acme \| destroys \| data/);
		assert.ok(graphCache.getNodeById('data'), 'nothing changes before the note is complete');
		assert.match((await call('replace_old_note', { task_id: used, parts: [] })).error, /no longer open/);
		reply = await call('replace_old_note', answer(reply.next));
		assert.match(reply.result, /Replaced .*a\.md/);
		assert.ok(!graphCache.getNodeById('data'));
		assert.deepEqual([reply.notes_left, reply.next.note], [1, 'b.md']);
		// Answers with nothing in them do not take the place of a result, and do not go on for ever.
		for (let i = 0; i < 4; i++) reply = await call('replace_old_note', answer(reply.next, true));
		assert.equal(reply.next, undefined);
		assert.equal(reply.kept_old_results[0].note, 'b.md');
		assert.match(reply.then, /next step/);
		assert.ok(graphCache.getEdgesBySourceNote('b.md').some(e => e.relationship === 'sells'));
		// Changed since: due again with its new text; a change halfway drops the question.
		vault.bodies.set('b.md', `${vault.bodies.get('b.md')}\nOne more line.`);
		reply = await call('next_old_note');
		vault.bodies.set('b.md', `${vault.bodies.get('b.md')}\nAnd another.`);
		reply = await call('replace_old_note', answer((await call('replace_old_note', answer(reply.next))).next));
		assert.match(reply.result, /changed meanwhile/);
		reply = await call('replace_old_note', answer((await call('replace_old_note', answer(reply.next))).next));
		assert.deepEqual([reply.notes_left, reply.next], [0, undefined]);
		assert.equal((await worker.undo())!.notes, 2);
		assert.deepEqual(content(graphCache), before);
		assert.deepEqual(await hashesOf(plugin), hashes);
		assert.match((await call('next_old_note').catch(() => ({ error: 'turned off' }))).error, /off/, 'undo turns it off');
		worker.dispose();
	}
	{
		const { graphCache, plugin, run, asked, worker, latest } = await old();
		const before = content(graphCache), hashes = await hashesOf(plugin);
		await run();
		assert.deepEqual([...new Set(asked.map(q => q.kind))].slice(0, 2), ['extract', 'missed'], 'everything else rests on the new results');
		assert.match(asked.find(q => q.kind === 'missed')!.text, /Acme \| destroys \| data/, 'the old result is shown as a hint');
		assert.match(asked.find(q => q.kind === 'extract')!.text, /very same thing: .*Robot/, 'names of other notes are offered');
		assert.deepEqual(relations(graphCache), ['acme->concept:repair service:promises', 'acme->robot:delays', 'acme->robot:makes', 'organization:acme bakery->bread:sells', 'person:authors->acme:sue']);
		assert.ok(!graphCache.getNodeById('data') && !graphCache.getNodeById('suit'), 'what only the old result named is gone');
		assert.deepEqual(graphCache.getNodeById('hub')!.sourceNotes, ['z.md'], 'another note still names this one');
		assert.equal(graphCache.getNodeById('bread')!.properties.description, 'About Bread');
		assert.ok(graphCache.getAllEdges().every(e => isNoteLayerEdge(e) || e.noteEvidence!.every(item => item.bodyHash)));
		const count = asked.length;
		await run();
		assert.equal(asked.length, count, 'each note once');
		assert.deepEqual(latest().dreaming.undo.notes, 2);

		const again = new GraphCache(plugin);
		await again.ensureLoaded();
		plugin.graphCache = again;
		assert.equal((await worker.undo())!.notes, 2);
		assert.deepEqual(content(again), before, 'exactly the graph from before');
		assert.deepEqual(await hashesOf(plugin), hashes, 'and its analysis records');
		worker.dispose();
	}
	{
		// The user's corrections and confirmations hold against the new result, and their work since holds against Undo.
		const { graphCache, plugin, run, worker } = await old();
		await applyRelationshipCorrection(plugin, (await readRelationshipForReview(plugin, 'suit->acme:sues', 'a.md'))!, { kind: 'replace', verb: 'accuses' });
		await run();
		assert.ok(graphCache.getEdgeById('suit->acme:accuses') && graphCache.getNodeById('suit'));
		await applyRelationshipCorrection(plugin, (await readRelationshipForReview(plugin, 'person:authors->acme:sue', 'a.md'))!, { kind: 'replace', verb: 'blame' });
		await worker.undo();
		assert.deepEqual(relations(graphCache), ['acme->data:destroys', 'acme2->bread:sells', 'hub->acme:owns', 'person:authors->acme:blame', 'robot->acme:made by', 'suit->acme:accuses']);
		assert.equal(graphCache.getAllRelationshipCorrections().length, 2);
		worker.dispose();
	}
	{
		// A note changed since the user corrected it is left to them; one they analyzed since does not get its old results back.
		const { graphCache, plugin, run, worker, vault, asked } = await old();
		await applyRelationshipCorrection(plugin, (await readRelationshipForReview(plugin, 'suit->acme:sues', 'a.md'))!, { kind: 'replace', verb: 'accuses' });
		vault.bodies.set('a.md', `${A}\nMore.`);
		await run();
		assert.ok(graphCache.getEdgeById('acme->data:destroys') && graphCache.getEdgeById('suit->acme:accuses'));
		assert.equal(asked.filter(q => q.kind === 'extract').length, 1);
		await plugin.saveData({ ...(await plugin.loadData()), hashes: { hashes: [{ path: 'b.md', hash: 'later', analyzedAt: Date.now() + 1000 }] } });
		await worker.undo();
		assert.ok(!graphCache.getEdgeById('acme2->bread:sells'));
		assert.deepEqual((await hashesOf(plugin))[0].slice(0, 2), ['b.md', 'later']);
		worker.dispose();
	}
	{
		// Renamed where the journal is not loaded, several times over; a save cut short; a computer without the file.
		const { graphCache, plugin, run, worker, vault, latest } = await old();
		await run();
		const again = new GraphCache(plugin);
		await again.ensureLoaded();
		plugin.graphCache = again;
		for (const [from, to] of [['a.md', 'x.md'], ['x.md', 'y.md']]) {
			await vault.rename(vault.files.get(from)!, to);
			again.renameSourceNote(from, to);
		}
		await again.flush();
		assert.equal(again.getDreamState().journal, undefined);
		assert.equal(latest().dreaming.undo.renames.length, 2);

		const [file] = journalFiles(vault), write = vault.adapter.write;
		await again.loadDreamJournal();
		again.getDreamState();
		vault.adapter.write = async (path: string, data: string) => { await write(path, data.slice(0, 50)); throw new Error('cut short'); };
		await assert.rejects(again.flush(), /cut short/);
		vault.adapter.write = write;
		assert.equal(latest().dreaming.undo.file, file.split('/').pop(), 'the file in use was not written over');

		const elsewhere = new GraphCache(plugin), kept = vault.adapterFiles.get(file)!;
		await elsewhere.ensureLoaded();
		vault.adapterFiles.delete(file);
		await assert.rejects(elsewhere.loadDreamJournal(), /not on this computer/);
		vault.adapterFiles.set(file, kept);
		plugin.graphCache = elsewhere;
		await worker.undo();
		assert.deepEqual(elsewhere.getNodeById('data')!.sourceNotes, ['y.md']);
		assert.equal(elsewhere.getEdgeById('acme->data:destroys')!.noteEvidence![0].note, 'y.md');
		worker.dispose();
	}
	{
		// The same thing in two languages: asked once for each name, then judged like any pair.
		const { graphCache, run, worker, asked } = await fixture({
			data: { graph: { ...GRAPH, nodes: [...GRAPH.nodes, node('ko', '애크미', ['b.md'])] } },
			answer: q => (q.text.includes('commonly goes by') ? { results: [{ entity: 1, names: ['Acme'] }] }
				: q.kind === 'pairs' ? { results: q.items.map(({ pair, a, b }) => ({ pair, verdict: a.name === '애크미' || b.name === '애크미' ? 'same' : 'different' })) } : answerWell(q)),
		});
		await run();
		assert.equal(graphCache.getNodeById('ko'), undefined);
		assert.ok(graphCache.getNodeByNameOrAlias('애크미')?.id === 'acme');
		await run();
		assert.equal(asked.filter(q => q.text.includes('commonly goes by')).length, 1);
		worker.dispose();
	}
	for (const answer of [() => ({ parts: [] }), (q: Asked) => ({ parts: q.items.map(({ part }) => ({ part, entities: [], relationships: [] })) })]) {
		// An answer that is unreadable, or names nothing, does not replace anything.
		const { graphCache, run, worker, asked } = await old({ answer: (q: Asked) => (q.kind === 'extract' || q.kind === 'missed' ? answer(q) : answerWell(q)) });
		await run();
		assert.ok(graphCache.getEdgeById('acme->data:destroys'));
		assert.equal(asked.filter(q => q.kind === 'extract').length, 4, 'twice for each note');
		assert.ok(synthesisOf(graphCache.getNodeById('acme')!), 'the rest goes on');
		worker.dispose();
	}
	{
		// Entity notes follow, and come back.
		const { graphCache, plugin, run, worker, vault } = await old({ settings: { enableEntityNotes: true, enableRelatedWriteback: true, entityFolder: 'Entities' } });
		await upsertEntityNotes(plugin, graphCache.getAllNodes());
		const notes = () => Object.fromEntries([...vault.bodies].filter(([path]) => path.startsWith('Entities/') && vault.files.has(path)));
		const before = notes();
		await run();
		assert.ok(!('Entities/data.md' in notes()) && 'Entities/Authors.md' in notes());
		await worker.undo();
		assert.deepEqual(notes(), before);
		worker.dispose();
	}

	await codex();
	console.log('dream-worker: candidates, a whole run, undo, limits and the codex program passed');
}

/** The program itself, played by a script. */
async function codex() {
	const files = new Set(['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']);
	const spawned: any[] = [];
	const make = (reply: (message: any, send: (m: object) => void) => void) => ({
		fs: { statSync: (path: string) => { if (!files.has(path)) throw new Error('ENOENT'); return { isDirectory: () => false }; }, mkdirSync: () => undefined },
		os: { homedir: () => '/home', platform: () => 'darwin' }, path: { join: (...parts: string[]) => parts.join('/') },
		env: { HOME: '/home', PATH: '/bin', OPENAI_API_KEY: 'secret' },
		childProcess: { spawn: (command: string, args: string[], options: any) => {
			const listeners: Record<string, (value: any) => void> = {};
			const send = (m: object) => { const line = `${JSON.stringify(m)}\n`; queueMicrotask(() => { listeners.data(line.slice(0, 7)); listeners.data(line.slice(7)); }); };
			const child = { sent: [] as any[], killed: false, command, args, options,
				stdin: { on: () => undefined, write: (line: string) => { const m = JSON.parse(line); child.sent.push(m); reply(m, send); } },
				stdout: { setEncoding: () => undefined, on: (_: string, f: any) => { listeners.data = f; } }, stderr: { setEncoding: () => undefined, on: () => undefined },
				on: (event: string, f: any) => { listeners[event] = f; }, kill: () => { child.killed = true; } };
			spawned.push(child);
			return child;
		} },
	}) as any;
	const talk = (turn: (send: (m: object) => void) => void, account: object = { type: 'chatgpt' }) => make((m, send) => {
		const result = { initialize: {}, 'account/read': { account }, 'config/read': { config: { mcp_servers: { mine: {} } } }, 'thread/start': { thread: { id: 't' } }, 'turn/start': {}, 'turn/interrupt': {},
			'model/list': { data: [{ id: 'gpt-7-terra' }] }, 'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 20, resetsAt: 5 }, secondary: { usedPercent: 60, resetsAt: 9 } } } }[m.method as string];
		if (m.id !== undefined && result) send({ id: m.id, result });
		if (m.method === 'turn/start') turn(send);
	});
	const done = (status: string, error?: object) => ({ method: 'turn/completed', params: { threadId: 't', turn: { status, error } } });

	assert.equal(findCodex(talk(() => undefined), '/none'), [...files][0]);
	const session = await CodexSession.open(talk(send => {
		send({ method: 'item/completed', params: { threadId: 't', item: { type: 'agentMessage', text: '{"ok":1}' } } });
		send(done('completed'));
	}), '1');
	assert.equal(await session.ask('gpt-7-terra', 'i', 'q', {}), '{"ok":1}');
	assert.deepEqual(await session.usage(), { used: 60, resetsAt: 9000 });
	const [{ options, sent }] = spawned;
	assert.deepEqual(options.env, { HOME: '/home', PATH: '/bin' }, 'no API key is passed on');
	const start = sent.find((m: any) => m.method === 'thread/start').params;
	assert.deepEqual([start.sandbox, start.approvalPolicy, start.ephemeral, start.config['features.shell_tool'], start.config['mcp_servers.mine.enabled']], ['read-only', 'never', true, false, false]);
	session.close();
	assert.ok(spawned[0].killed);
	await assert.rejects(session.models(), /stopped/);

	const failsWith = async (kind: string, turn: (send: (m: object) => void) => void) => {
		const other = await CodexSession.open(talk(turn), '1');
		await assert.rejects(other.ask('m', 'i', 'q', {}), (error: CodexError) => error.kind === kind);
		other.close();
	};
	await failsWith('limit', send => send(done('failed', { message: 'x', codexErrorInfo: 'usageLimitExceeded' })));
	await failsWith('failed', send => { send({ method: 'item/started', params: { threadId: 't', turnId: 'u', item: { type: 'commandExecution' } } }); send(done('completed')); });
	assert.ok(spawned[2].sent.some((m: any) => m.method === 'turn/interrupt'));
	await assert.rejects(CodexSession.open(talk(() => undefined, { type: 'apiKey' }), '1'), (error: CodexError) => error.kind === 'signed-out');
	files.clear();
	await assert.rejects(CodexSession.open(talk(() => undefined), '1'), (error: CodexError) => error.kind === 'missing');
}

void main().catch(error => { console.error('FAIL', error); process.exitCode = 1; });
