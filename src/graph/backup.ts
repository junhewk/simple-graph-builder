/**
 * Copies of the graph, taken before agents replace or merge what is in it.
 *
 * One regular copy a day, before that day's first replacement, so a refresh
 * that runs over several conversations keeps the graph it started from. Two
 * more kinds: the graph as it was before a restore, and unsaved changes that
 * lost to another device's. Each kind keeps its newest few.
 */
import type SimpleGraphBuilderPlugin from '../main';
import { readData, updateData } from '../data-store';
import type { PluginData } from '../types';
import { isNoteNode } from '../types';
import { deleteEntityNote } from '../sync/entity-notes';

export type BackupKind = 'daily' | 'before-restore' | 'other-device';
export interface GraphBackup { path: string; kind: BackupKind; label: string }
type BackupContent = Pick<PluginData, 'graph' | 'hashes' | 'resolutionCache' | 'entityMergeUndo'> & { version: 1; imports?: PluginData['imports'] };

const KEEP = 7;
const NAME = /^graph-(\d{4}-\d{2}-\d{2})(?:-(\d{2})(\d{2})(\d{2}))?(?:-(before-restore|other-device))?\.json$/;

function folder(plugin: SimpleGraphBuilderPlugin): string {
	return `${plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`}/backups`;
}

function stamp(now: Date): { day: string; time: string } {
	const two = (n: number) => String(n).padStart(2, '0');
	return {
		day: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
		time: `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`,
	};
}

/** Newest first. */
export async function listBackups(plugin: SimpleGraphBuilderPlugin): Promise<GraphBackup[]> {
	const adapter = plugin.app.vault.adapter, dir = folder(plugin);
	if (!(await adapter.exists(dir))) return [];
	const { files } = await adapter.list(dir);
	return files.flatMap(path => {
		const match = NAME.exec(path.slice(path.lastIndexOf('/') + 1));
		if (!match) return [];
		const [, day, h, m, s, kind] = match;
		const time = h ? ` ${h}:${m}` : '';
		const label = kind === 'before-restore' ? `${day}${time}, before a restore`
			: kind === 'other-device' ? `${day}${time}, changes from this device that were not saved`
				: `${day}, before dreaming`;
		return [{ path, kind: (kind ?? 'daily') as BackupKind, label, order: `${day}${h ?? ''}${m ?? ''}${s ?? ''}` }];
	}).sort((a, b) => b.order.localeCompare(a.order)).map(({ path, kind, label }) => ({ path, kind, label }));
}

export async function writeBackup(plugin: SimpleGraphBuilderPlugin, kind: BackupKind, content: Omit<BackupContent, 'version'>, now = new Date()): Promise<void> {
	const adapter = plugin.app.vault.adapter, dir = folder(plugin);
	if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
	const { day, time } = stamp(now);
	await adapter.write(`${dir}/graph-${day}${kind === 'daily' ? '' : `-${time}-${kind}`}.json`, JSON.stringify({ version: 1, ...content }));
	const old = (await listBackups(plugin)).filter(backup => backup.kind === kind).slice(KEEP);
	for (const { path } of old) await adapter.remove(path);
}

function contentOf(data: PluginData | null): Omit<BackupContent, 'version'> | null {
	if (!data?.graph?.nodes?.length) return null;
	const { graph, hashes, resolutionCache, entityMergeUndo, imports } = data;
	return { graph, hashes, resolutionCache, entityMergeUndo, imports };
}

/** Today's copy, if there is none yet. Throws when it cannot be written: then nothing may be replaced. */
export async function backupBeforeReplacing(plugin: SimpleGraphBuilderPlugin, now = new Date()): Promise<void> {
	if (await plugin.app.vault.adapter.exists(`${folder(plugin)}/graph-${stamp(now).day}.json`)) return;
	await plugin.graphCache.flush();
	const content = contentOf(await readData(plugin));
	if (content) await writeBackup(plugin, 'daily', content, now);
}

/**
 * Put a copy back. The current graph is copied first, so a restore can itself
 * be undone. Refused when the user has corrected relationships or changed
 * imports since: re-analysis can redo extractions, but not those.
 */
export async function restoreBackup(plugin: SimpleGraphBuilderPlugin, path: string): Promise<{ removed: number }> {
	const cache = plugin.graphCache;
	const backup = JSON.parse(await plugin.app.vault.adapter.read(path)) as BackupContent;
	if (backup.version !== 1 || !Array.isArray(backup.graph?.nodes) || !Array.isArray(backup.graph.edges)) throw new Error('This file is not a graph backup.');

	await cache.flush();
	const current = await readData(plugin);
	const kept = new Set((backup.graph.relationshipCorrections ?? []).map(correction => correction.id));
	const newer = (current?.graph?.relationshipCorrections ?? []).filter(correction => correction.by !== 'agent' && !kept.has(correction.id)).length;
	if (newer) throw new Error(`You corrected ${newer} relationship${newer === 1 ? '' : 's'} after this copy was made, and restoring would lose that. Nothing was changed.`);
	if (JSON.stringify(current?.imports ?? {}) !== JSON.stringify(backup.imports ?? {})) throw new Error('An imported project changed after this copy was made, and restoring would lose that. Nothing was changed.');

	const now = contentOf(current);
	if (now) await writeBackup(plugin, 'before-restore', now);
	const ids = new Set(backup.graph.nodes.map(node => node.id));
	const gone = cache.getAllNodes().filter(node => !isNoteNode(node) && !ids.has(node.id));
	await updateData(plugin, data => {
		// A new stamp, so another device sees the graph changed.
		data.graph = { ...backup.graph, stamp: newGraphStamp() };
		data.hashes = backup.hashes ?? { hashes: [] };
		data.resolutionCache = backup.resolutionCache;
		data.entityMergeUndo = backup.entityMergeUndo;
		// Its record of changes describes the graph being replaced.
		data.dreaming = { version: 1, apart: data.dreaming?.apart };
	});
	if (plugin.settings.enableEntityNotes) {
		for (const node of gone) await deleteEntityNote(plugin, node, { keepEdited: true });
	}
	await cache.reload();
	await cache.tidyJournalFiles();
	plugin.graphReloaded();
	return { removed: gone.length };
}

export function newGraphStamp(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const queues = new WeakMap<object, Promise<unknown>>();

/** Agent changes and restores run one at a time. */
export function exclusively<T>(plugin: object, run: () => Promise<T>): Promise<T> {
	const next = (queues.get(plugin) ?? Promise.resolve()).then(run, run);
	queues.set(plugin, next.catch(() => undefined));
	return next;
}
