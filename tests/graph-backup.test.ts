/** Copies of the graph, restoring them, and another device saving in between. */
import assert from 'node:assert/strict';
import './graph-harness';
import { fakeSyncPlugin } from './vault-stub';
import { GraphCache } from '../src/graph/cache';
import { GraphWriter } from '../src/mcp/graph-writer';
import { backupBeforeReplacing, listBackups, restoreBackup } from '../src/graph/backup';
import { computeNoteHashes } from '../src/graph/hashes';
import { withDefaults } from '../src/settings-migration';

const node = (id: string, note = 'n.md') => ({ id, entityType: 'CONCEPT' as const, properties: { name: id }, sourceNotes: [note] });
const graph = (...ids: string[]) => ({ nodes: ids.map(id => node(id)), edges: [], version: 3 });
const DIR = '.obsidian/plugins/simple-graph-builder/backups';
const text = 'Anthropic develops Claude, a large language model used for research and writing.';

async function fixture(settings = {}, data: Record<string, unknown> = { graph: graph('a', 'b'), hashes: { hashes: [{ path: 'n.md', hash: 'old', analyzedAt: 1 }] } }) {
	const ctx = fakeSyncPlugin({ enableEntityNotes: false, enableEmbeddings: false, mcpGraphWrites: true, mcpDreaming: true, ...settings }, data);
	(ctx.plugin as any).updateStatusBar = () => undefined;
	await ctx.graphCache.ensureLoaded();
	return { ...ctx, reloads: (ctx.plugin as any).reloads as boolean[] };
}
/** Another device: its own cache over the same data.json. */
async function otherDevice(plugin: any) {
	const cache = new GraphCache({ ...plugin, reloads: [], graphReloaded() {} });
	await cache.ensureLoaded();
	return cache;
}

async function main() {
	assert.equal(withDefaults(null).mcpGraphWrites, true, 'a new install lets agents add');
	assert.equal(withDefaults({ settingsVersion: 6 }).mcpGraphWrites, false, 'an older install never chose it');
	assert.equal(withDefaults({ mcpGraphWrites: true }).mcpGraphWrites, true);
	assert.equal(withDefaults({ mcpGraphWrites: true }).mcpDreaming, false, 'replacing is never on by itself');

	{
		const { plugin, graphCache, latest, vault, reloads } = await fixture();
		const other = await otherDevice(plugin);
		other.addNode(node('from-other'));
		await other.flush();
		graphCache.addNode(node('from-here'));
		await assert.rejects(graphCache.flush(), /Another device changed the graph/);
		assert.deepEqual(latest().graph.nodes.map((n: any) => n.id), ['a', 'b', 'from-other'], 'the other device\'s work stays');
		assert.ok(graphCache.getNodeById('from-other') && !graphCache.getNodeById('from-here'));
		assert.deepEqual(reloads, [true]);
		const [copy] = await listBackups(plugin);
		assert.equal(copy.kind, 'other-device');
		assert.ok(vault.adapterFiles.get(copy.path)!.includes('from-here'), 'this device\'s version is kept as a copy');
		graphCache.addNode(node('again'));
		await graphCache.flush();
		assert.ok(latest().graph.nodes.some((n: any) => n.id === 'again'), 'saving works after the reload');
	}
	{
		// A device on 0.12.4 rewrites the graph without a stamp.
		const { plugin, graphCache, latest } = await fixture();
		graphCache.addNode(node('c'));
		await graphCache.flush();
		assert.ok(latest().graph.stamp);
		await plugin.saveData({ ...latest(), graph: graph('a', 'old-version') });
		graphCache.addNode(node('d'));
		await assert.rejects(graphCache.flush(), /Another device/);
		assert.deepEqual(latest().graph.nodes.map((n: any) => n.id), ['a', 'old-version']);
	}
	{
		// Nothing unsaved here: a synced change is simply loaded.
		const { plugin, graphCache } = await fixture();
		assert.equal(await graphCache.reloadIfReplaced(), false);
		const other = await otherDevice(plugin);
		other.addNode(node('synced'));
		await other.flush();
		assert.equal(await graphCache.reloadIfReplaced(), true);
		assert.ok(graphCache.getNodeById('synced'));
		assert.equal(await graphCache.reloadIfReplaced(), false);
		await graphCache.flush();
	}
	{
		// The first replacement of a day copies the graph; restoring brings it and the hashes back.
		const { plugin, vault, graphCache, latest } = await fixture();
		vault.seed('n.md', text);
		const { hash } = { hash: computeNoteHashes(text).body };
		graphCache.addNode(node('z'));
		await backupBeforeReplacing(plugin);
		graphCache.removeNode('a');
		const writer = new GraphWriter(plugin, () => true);
		const added = await writer.submit('n.md', hash, [{ name: 'Claude', entity_type: 'TOOL' }], []) as any;
		assert.equal(added.error, undefined);
		const backups = await listBackups(plugin);
		assert.deepEqual(backups.map(b => b.kind), ['daily']);
		const first = vault.adapterFiles.get(backups[0].path);
		await backupBeforeReplacing(plugin);
		assert.equal(vault.adapterFiles.get(backups[0].path), first, 'the copy from before the first replacement is not overwritten');

		await restoreBackup(plugin, backups[0].path);
		assert.deepEqual(latest().graph.nodes.map((n: any) => n.id), ['a', 'b', 'z']);
		assert.equal(latest().hashes.hashes[0].hash, 'old');
		assert.ok(graphCache.getNodeById('a'));
		const undo = (await listBackups(plugin)).find(b => b.kind === 'before-restore')!;
		assert.ok(vault.adapterFiles.get(undo.path)!.includes('Claude'), 'the restored-over graph is kept');

		graphCache.setRelationshipCorrections('n.md', [{ id: 'mine', original: { source: 'a', target: 'b', relationship: 'causes' }, evidence: { note: 'n.md', bodyHash: computeNoteHashes(text).body }, appliedAt: 1 }]);
		await graphCache.flush();
		const before = JSON.stringify(latest());
		await assert.rejects(restoreBackup(plugin, backups[0].path), /corrected 1 relationship after/);
		assert.equal(JSON.stringify(latest()), before);
	}
	{
		// No copy, no replacement.
		const { plugin, vault, graphCache } = await fixture();
		vault.adapter.write = async () => { throw new Error('disk full'); };
		const refused = await new GraphWriter(plugin, () => true).merge([{ merge: 'a', into: 'b' }]) as any;
		assert.match(refused.error, /disk full/);
		assert.ok(graphCache.getNodeById('a'));
	}
	{
		const { plugin, vault } = await fixture();
		for (let day = 1; day <= 9; day++) await backupBeforeReplacing(plugin, new Date(2026, 0, day, 12));
		const left = await listBackups(plugin);
		assert.deepEqual([left.length, left[0].path, left[6].path], [7, `${DIR}/graph-2026-01-09.json`, `${DIR}/graph-2026-01-03.json`]);
		assert.equal(vault.adapterFiles.size, 7);
	}
	{
		// A note that keeps failing goes last and is reported, until it succeeds.
		const { plugin, vault } = await fixture({}, { graph: graph(), hashes: { hashes: [] } });
		vault.seed('1.md', text);
		vault.seed('2.md', text);
		const writer = new GraphWriter(plugin, () => true);
		const { hash } = await writer.task('1.md') as any;
		for (let i = 0; i < 2; i++) assert.ok('error' in await writer.submit('1.md', hash, [{ name: 'X1', entity_type: 'NOPE' }], []));
		const pending = await writer.pending() as any;
		assert.deepEqual(pending.notes.map((n: any) => n.path), ['2.md', '1.md']);
		assert.deepEqual(pending.failed.map((n: any) => n.path), ['1.md']);
		await writer.submit('1.md', hash, [{ name: 'Claude', entity_type: 'TOOL' }], []);
		assert.equal((await writer.pending() as any).failed, undefined);
	}
	console.log('graph-backup: all pass');
}
void main().catch(error => { console.error(error); process.exit(1); });
