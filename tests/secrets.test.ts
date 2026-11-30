/**
 * API keys and the agent token in Obsidian secret storage instead of
 * data.json: moved there on load, never written back to disk, still used by
 * everything that reads settings, and kept in data.json when secret storage
 * is missing or fails.
 */
import assert from 'node:assert/strict';
import './graph-harness';
import SimpleGraphBuilderPlugin from '../src/main';
import { McpController } from '../src/mcp/controller';
import { SECRET_FIELDS, SettingsSecrets, getSecretStore, type SecretStore } from '../src/secrets';
import { updateData } from '../src/data-store';
import { resolveModelConfig } from '../src/extraction/providers/models';
import { settingsToEmbeddingOptions } from '../src/extraction/llm-client';
import { DEFAULT_SETTINGS } from '../src/settings';
import { notices } from './obsidian-stub';
import { fakeSyncPlugin } from './vault-stub';
import type { Settings } from '../src/types';

class MemoryStore implements SecretStore {
	readonly values = new Map<string, string>();
	writes = 0;
	reads = 0;
	getSecret(id: string) { this.reads++; return this.values.get(id) ?? null; }
	setSecret(id: string, secret: string) {
		if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`invalid id ${id}`);
		this.writes++;
		this.values.set(id, secret);
	}
}

const KEYS = { claude: 'sk-ant-SECRET-C', openai: 'sk-SECRET-O', gemini: 'SECRET-G', deepseek: 'SECRET-D' };
const withKeys = (): Settings => ({
	...DEFAULT_SETTINGS,
	apiProvider: 'claude',
	apiKey: 'SECRET-SHARED',
	apiKeys: { ...KEYS },
	embeddingApiKey: 'SECRET-EMB',
});
const leaks = (value: unknown) => /SECRET/.test(JSON.stringify(value));

async function main() {
	// --- detection ---
	assert.equal(getSecretStore({}), null, 'older Obsidian: no store');
	assert.equal(getSecretStore({ secretStorage: { getSecret: () => null } }), null, 'half an API is no store');
	assert.ok(getSecretStore({ secretStorage: new MemoryStore() }), 'Obsidian 1.11.4+: store');
	for (const field of SECRET_FIELDS) assert.match(field.id, /^[a-z0-9-]+$/, `${field.id} is a valid secret id`);

	// --- moving keys out of data.json ---
	const store = new MemoryStore();
	const secrets = new SettingsSecrets(store);
	const loaded = withKeys();
	assert.equal(secrets.load(loaded), 6, 'four provider keys, the shared key and the embedding key moved');
	assert.equal(store.values.get('simple-graph-builder-api-key-claude'), KEYS.claude);
	assert.equal(store.values.get('simple-graph-builder-embedding-api-key'), 'SECRET-EMB');
	assert.deepEqual(loaded.apiKeys, KEYS, 'keys stay in memory');
	const disk = secrets.forDisk(loaded);
	assert.ok(!leaks(disk), `data.json gets no key: ${JSON.stringify({ apiKey: disk.apiKey, apiKeys: disk.apiKeys, embeddingApiKey: disk.embeddingApiKey })}`);
	assert.deepEqual(disk.apiKeys, {});
	assert.deepEqual(loaded.apiKeys, KEYS, 'forDisk does not touch the live settings');
	assert.equal(disk.claudeModel, loaded.claudeModel, 'other settings written as they are');

	// --- next start: keys come from the store ---
	const next = new SettingsSecrets(store);
	const fromDisk = { ...disk };
	assert.equal(next.load(fromDisk), 0, 'nothing left to move');
	assert.deepEqual(fromDisk.apiKeys, KEYS, 'keys restored from the store');
	assert.equal(resolveModelConfig(fromDisk).apiKey, KEYS.claude, 'extraction still gets the key');
	assert.equal(settingsToEmbeddingOptions(fromDisk).apiKey, 'SECRET-EMB', 'embeddings still get theirs');

	// --- saving writes only what changed ---
	const before = store.writes;
	next.save(fromDisk);
	assert.equal(store.writes, before, 'unchanged keys are not rewritten');
	const readsBefore = store.reads;
	next.save(fromDisk);
	assert.equal(store.reads, readsBefore, 'saving does not read the store');
	fromDisk.apiKeys = { ...fromDisk.apiKeys, openai: 'sk-NEW' };
	next.save(fromDisk);
	assert.equal(store.writes, before + 1);
	assert.equal(store.values.get('simple-graph-builder-api-key-openai'), 'sk-NEW');
	fromDisk.apiKeys = { ...fromDisk.apiKeys, gemini: '' };
	next.save(fromDisk);
	assert.equal(store.values.get('simple-graph-builder-api-key-gemini'), '', 'a cleared key is cleared in the store');

	// --- no secret storage: data.json as before ---
	const none = new SettingsSecrets(null);
	const legacy = withKeys();
	assert.equal(none.load(legacy), 0);
	assert.equal(none.forDisk(legacy), legacy, 'written whole');

	// --- a failing store leaves keys in data.json rather than losing them ---
	const broken = new SettingsSecrets({ getSecret: () => null, setSecret: () => { throw new Error('keychain locked'); } });
	const kept = withKeys();
	const quiet = console.error;
	console.error = () => undefined;
	assert.equal(broken.load(kept), 0);
	console.error = quiet;
	assert.equal(broken.available, false);
	assert.deepEqual(broken.forDisk(kept).apiKeys, KEYS, 'keys still written to data.json');

	// --- the real plugin: load moves keys, every later save stays clean ---
	const ctx = fakeSyncPlugin({}, { settings: { ...withKeys(), settingsVersion: 99 }, graph: { nodes: [], edges: [], version: 3 }, hashes: { hashes: [] } });
	const plugin = ctx.plugin;
	const pluginStore = new MemoryStore();
	(plugin.app as unknown as { secretStorage: SecretStore }).secretStorage = pluginStore;
	const proto = SimpleGraphBuilderPlugin.prototype;
	Object.assign(plugin, { loadSettings: proto.loadSettings, saveSettings: proto.saveSettings, settingsForDisk: proto.settingsForDisk });
	notices.length = 0;
	await plugin.loadSettings();
	const saved = ctx.latest() as { settings: Settings; hashes: unknown };
	assert.ok(!leaks(saved.settings), 'data.json rewritten without keys on load');
	assert.deepEqual(saved.hashes, { hashes: [] }, 'other data.json keys untouched');
	assert.deepEqual(plugin.settings.apiKeys, KEYS, 'plugin keeps using the keys');
	assert.equal(pluginStore.values.get('simple-graph-builder-api-key-deepseek'), KEYS.deepseek);
	assert.equal(notices.filter(n => /secret storage/.test(n)).length, 1, 'told once, with what to do on other devices');

	plugin.settings.apiKeys = { ...plugin.settings.apiKeys, claude: 'sk-ant-SECRET-NEWER' };
	await plugin.saveSettings();
	assert.ok(!leaks(ctx.latest()), 'a changed key does not reach data.json');
	assert.equal(pluginStore.values.get('simple-graph-builder-api-key-claude'), 'sk-ant-SECRET-NEWER');

	notices.length = 0;
	await plugin.loadSettings();
	assert.deepEqual(plugin.settings.apiKeys.claude, 'sk-ant-SECRET-NEWER', 'restored on the next start');
	assert.equal(notices.length, 0, 'no notice once nothing moves');

	// A first write by another writer, with no data.json yet, does not leak keys either.
	const fresh = fakeSyncPlugin();
	Object.assign(fresh.plugin, { secrets: new SettingsSecrets(new MemoryStore()) });
	fresh.plugin.settings = withKeys();
	await updateData(fresh.plugin, data => { data.hashes = { hashes: [] }; });
	assert.ok(!leaks(fresh.latest()), 'data.json created by a graph write holds no keys');

	// --- the agent token moves to secret storage and keeps its value ---
	const local = new Map<string, unknown>([['simple-graph-builder-mcp-token', 'OLD-LOCAL-TOKEN']]);
	const app = plugin.app as unknown as Record<string, unknown>;
	app.loadLocalStorage = (key: string) => local.get(key) ?? null;
	app.saveLocalStorage = (key: string, value: unknown) => { if (value === null) local.delete(key); else local.set(key, value); };
	const mcp = new McpController(plugin);
	assert.equal(mcp.token(), 'OLD-LOCAL-TOKEN', 'existing Claude Code and Codex configs keep working');
	assert.equal(pluginStore.values.get('simple-graph-builder-mcp-token'), 'OLD-LOCAL-TOKEN');
	assert.equal(local.has('simple-graph-builder-mcp-token'), false, 'the local storage copy is removed');
	assert.equal(mcp.tokenStorage, 'secret');
	await mcp.regenerateToken();
	const rotated = mcp.token();
	assert.notEqual(rotated, 'OLD-LOCAL-TOKEN');
	assert.equal(pluginStore.values.get('simple-graph-builder-mcp-token'), rotated, 'regenerated in secret storage');
	const reads = pluginStore.reads;
	for (let i = 0; i < 5; i++) mcp.token();
	assert.equal(pluginStore.reads, reads, 'per-request token reads do not decrypt each time');
	assert.equal(local.size, 0, 'and nowhere else');

	plugin.settings.mcpToken = 'OLD-SETTINGS-TOKEN';
	pluginStore.values.delete('simple-graph-builder-mcp-token');
	assert.equal(new McpController(plugin).token(), 'OLD-SETTINGS-TOKEN', 'a data.json token moves too, on the next start');
	assert.equal(plugin.settings.mcpToken, '', 'and leaves data.json');

	// Without secret storage the token stays in local storage, as before.
	Object.assign(plugin, { secrets: new SettingsSecrets(null) });
	const generated = mcp.token();
	assert.equal(local.get('simple-graph-builder-mcp-token'), generated);
	assert.equal(mcp.tokenStorage, 'local');

	console.log('secrets: all pass');
}

main().catch(e => {
	console.error(e);
	process.exit(1);
});
