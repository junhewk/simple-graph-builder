/**
 * Provider API keys in Obsidian's secret storage instead of data.json.
 *
 * data.json sits in the vault's config folder, so it travels with the vault:
 * Obsidian Sync, iCloud, a git commit, a template vault handed to a class.
 * Secret storage (Obsidian 1.11.4+) stays on this device and is encrypted with
 * the operating system's key store where one is available.
 *
 * The settings object in memory still holds the keys, so everything that reads
 * them is unchanged. Only what reaches disk changes: keys go to secret storage
 * and are blanked in data.json. On older Obsidian, or if secret storage fails,
 * keys stay in data.json as before.
 */
import type { ApiProvider, Settings } from './types';

export interface SecretStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

/** Obsidian's secret storage, when this version has it. */
export function getSecretStore(app: unknown): SecretStore | null {
	const candidate = (app as { secretStorage?: Partial<SecretStore> } | null)?.secretStorage;
	if (!candidate || typeof candidate.getSecret !== 'function' || typeof candidate.setSecret !== 'function') return null;
	return candidate as SecretStore;
}

interface SecretField {
	id: string;
	get(settings: Settings): string;
	set(settings: Settings, value: string): void;
}

const PROVIDERS: ApiProvider[] = ['claude', 'openai', 'gemini', 'deepseek', 'ollama'];

/** Every settings field that holds a key. IDs must stay stable: they name stored secrets. */
export const SECRET_FIELDS: readonly SecretField[] = [
	...PROVIDERS.map((provider): SecretField => ({
		id: `simple-graph-builder-api-key-${provider}`,
		get: settings => settings.apiKeys?.[provider] ?? '',
		set: (settings, value) => {
			const keys = { ...settings.apiKeys };
			if (value) keys[provider] = value;
			else delete keys[provider];
			settings.apiKeys = keys;
		},
	})),
	{
		id: 'simple-graph-builder-api-key-shared',
		get: settings => settings.apiKey ?? '',
		set: (settings, value) => { settings.apiKey = value; },
	},
	{
		id: 'simple-graph-builder-embedding-api-key',
		get: settings => settings.embeddingApiKey ?? '',
		set: (settings, value) => { settings.embeddingApiKey = value; },
	},
];

export class SettingsSecrets {
	/** What the store holds, so saving settings does not decrypt every key each time. */
	private readonly stored = new Map<string, string>();
	private store: SecretStore | null;

	constructor(store: SecretStore | null) {
		this.store = store;
	}

	/** Whether keys are kept out of data.json. */
	get available(): boolean {
		return this.store !== null;
	}

	/**
	 * Fill `settings` with the stored keys. A key still in data.json, from an
	 * earlier version or another device, moves to the store. Returns how many
	 * moved; the caller saves settings so data.json loses them.
	 */
	load(settings: Settings): number {
		if (!this.store) return 0;
		let moved = 0;
		try {
			for (const field of SECRET_FIELDS) {
				const onDisk = field.get(settings);
				if (onDisk) {
					this.write(field.id, onDisk);
					moved++;
					continue;
				}
				const value = this.store.getSecret(field.id) ?? '';
				this.stored.set(field.id, value);
				if (value) field.set(settings, value);
			}
		} catch (e) {
			this.disable(e);
			return 0;
		}
		return moved;
	}

	/** Write keys that changed since the last load or save. */
	save(settings: Settings): void {
		if (!this.store) return;
		try {
			for (const field of SECRET_FIELDS) {
				const value = field.get(settings);
				if (this.stored.get(field.id) !== value) this.write(field.id, value);
			}
		} catch (e) {
			this.disable(e);
		}
	}

	/** The settings as written to data.json: without keys when the store holds them. */
	forDisk(settings: Settings): Settings {
		if (!this.store) return settings;
		const copy: Settings = { ...settings, apiKeys: { ...settings.apiKeys } };
		for (const field of SECRET_FIELDS) field.set(copy, '');
		return copy;
	}

	/** A secret outside the settings object, such as the agent access token. */
	get(id: string): string | null {
		if (!this.store) return null;
		try {
			return this.store.getSecret(id);
		} catch (e) {
			console.error('[simple-graph-builder] could not read from secret storage', e);
			return null;
		}
	}

	/** Returns false when the secret could not be stored. */
	set(id: string, value: string): boolean {
		if (!this.store) return false;
		try {
			this.store.setSecret(id, value);
			return true;
		} catch (e) {
			console.error('[simple-graph-builder] could not write to secret storage', e);
			return false;
		}
	}

	private write(id: string, value: string): void {
		this.store?.setSecret(id, value);
		this.stored.set(id, value);
	}

	/** Keys go back to data.json rather than being lost. */
	private disable(e: unknown): void {
		console.error('[simple-graph-builder] secret storage failed; keeping API keys in data.json', e);
		this.store = null;
	}
}
