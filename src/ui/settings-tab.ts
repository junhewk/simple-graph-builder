import { App, Notice, PluginSettingTab, Setting, TextComponent, debounce } from 'obsidian';
import SimpleGraphBuilderPlugin from '../main';
import { ApiProvider, EmbeddingProvider, ExtractionMode, LocalApiStyle } from '../types';
import { MODEL_OPTIONS, EMBEDDING_MODEL_OPTIONS } from '../settings';
import { getAdapter } from '../extraction/providers/index';
import { EFFORT_LABELS, EFFORT_LEVELS, EffortLevel } from '../extraction/providers/effort';
import { getExtractionConfigError } from '../extraction/providers/models';
import { DREAM_MODELS, type DreamModel } from '../dreaming/worker';
import { exclusively, listBackups, restoreBackup } from '../graph/backup';
import { clearHashes } from '../graph/hashes';
import { analyzeEntireVault, isAnalyzingVault, cancelVaultAnalysis, planVaultAnalysis, VaultAnalysisPlan } from '../commands/analyze';
import { showRelationshipReviews } from './relationship-review-modal';
import { getEmbeddings, settingsToEmbeddingOptions } from '../extraction/llm-client';
import { writeLinksForVault, removeWrittenLinks, isWritebackRunning, cancelWriteback } from '../sync/batch';
import { normalizeFolder } from '../sync/filenames';
import { ConfirmModal } from './confirm-modal';
import { ImportModal, RemoveImportModal } from './import-modal';
import { rebuildImportGraph } from '../import/controller';
import { canReadExternalFolders } from '../import/reader';
import { parseExcludedPatterns, supportsNativeExclusions } from '../analysis/exclusions';
import type { McpStatus, TokenStorage } from '../mcp/controller';
import { LiteratureSource, SOURCE_NAMES } from '../literature/types';

const AUTOMATIC_CORRECTION_DESCRIPTION = 'While Obsidian is open, send short excerpts to the configured model at most once every 24 hours and apply supported relationship corrections. You can undo each correction.';

interface DeclarativeControl {
	type: 'toggle' | 'dropdown' | 'text' | 'slider';
	key: string;
	defaultValue?: unknown;
	options?: Record<string, string>;
	placeholder?: string;
	min?: number;
	max?: number;
	step?: number;
	displayFormat?: (value: number) => string;
}

interface DeclarativeSettingDefinition {
	name: string;
	desc?: string;
	aliases?: string[];
	visible?: () => boolean;
	control?: DeclarativeControl;
	// Renderers return the Setting they chain on, which has a then() and so
	// reads as a promise against a void return. The value is ignored.
	render?: (setting: Setting) => unknown;
}

interface DeclarativeSettingGroup {
	type: 'group';
	heading: string;
	items: (DeclarativeSettingDefinition | DeclarativeSettingPage)[];
	visible?: () => boolean;
}

/** A row that opens its items on a page of their own, as Obsidian's own tabs do. */
interface DeclarativeSettingPage {
	type: 'page';
	name: string;
	desc?: string;
	displayValue?: () => string;
	items: DeclarativeSettingItem[];
	visible?: () => boolean;
}

type DeclarativeSettingItem = DeclarativeSettingDefinition | DeclarativeSettingGroup | DeclarativeSettingPage;

interface ModelSettingOptions {
	name: string;
	desc: string;
	provider: ApiProvider;
	get: () => string;
	set: (value: string) => Promise<void>;
}

export class SettingsTab extends PluginSettingTab {
	plugin: SimpleGraphBuilderPlugin;
	private providerSettingsEls: Partial<Record<ApiProvider, HTMLElement>> = {};

	constructor(app: App, plugin: SimpleGraphBuilderPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/**
	 * A model picker: a dropdown of known models plus a "Custom…" escape hatch.
	 *
	 * Replaces eight near-identical dropdown+textbox pairs. Only the Ollama pair
	 * used to guard against a stored model that is missing from the list; the
	 * others called `setValue` with an off-list value, which Obsidian silently
	 * ignores, leaving the dropdown showing the first option while the setting
	 * held something else entirely.
	 */
	private addModelSetting(
		container: HTMLElement,
		opts: ModelSettingOptions
	): void {
		const setting = new Setting(container).setName(opts.name).setDesc(opts.desc);
		this.configureModelSetting(setting, opts);
	}

	private configureModelSetting(setting: Setting, opts: ModelSettingOptions): void {
		const CUSTOM = '__custom__';
		const options = MODEL_OPTIONS[opts.provider];
		const warningEl = setting.descEl.createDiv({ cls: 'sgb-model-warning' });

		const refreshWarning = () => {
			warningEl.empty();
			warningEl.removeClass('sgb-model-warning-error');

			const model = opts.get();
			if (!model) return;

			const caps = getAdapter(opts.provider, {
				apiKey: this.plugin.settings.apiKeys?.[opts.provider] || this.plugin.settings.apiKey,
				ollamaHost: this.plugin.settings.ollamaHost,
				localApiStyle: this.plugin.settings.localApiStyle,
			}).capabilities(model);
			if (!caps.structuredOutput) {
				warningEl.addClass('sgb-model-warning-error');
				warningEl.appendText(
					`${model} cannot return structured output, which note analysis requires. Choose another model.`
				);
			} else if (!caps.effort) {
				warningEl.appendText(`${model} does not support the reasoning effort setting; it will be ignored.`);
			}
		};

		let textInput: TextComponent | undefined;

		setting
			.addDropdown(dropdown => {
				for (const model of options) {
					dropdown.addOption(model, model);
				}
				dropdown.addOption(CUSTOM, 'Custom…');

				const current = opts.get();
				dropdown.setValue(options.includes(current) ? current : CUSTOM);

				dropdown.onChange(async (value) => {
					if (value === CUSTOM) {
						// Wait for the text field rather than storing the sentinel.
						textInput?.inputEl.show();
						textInput?.inputEl.focus();
						return;
					}
					textInput?.setValue('');
					textInput?.inputEl.hide();
					await opts.set(value);
					refreshWarning();
				});
			})
			.addText(text => {
				textInput = text;
				const current = opts.get();
				const isCustom = !options.includes(current);

				text
					.setPlaceholder('Custom model ID')
					.setValue(isCustom ? current : '')
					.onChange(async (value) => {
						const trimmed = value.trim();
						if (trimmed) {
							await opts.set(trimmed);
							refreshWarning();
						}
					});

				// Shown only while "Custom…" is chosen, keeping the row one line high
				text.inputEl.toggle(isCustom);
				text.inputEl.addClass('sgb-setting-input-wide');
			});

		refreshWarning();
	}

	/** Appended to every API key description. */
	private keyStorageNote(): string {
		return this.plugin.secrets?.available
			? 'Stored in Obsidian secret storage on this device, not in the vault.'
			: 'Stored in this plugin\'s data.json in the vault. Obsidian 1.11.4 or later keeps it in secret storage instead.';
	}

	private configureApiKeySetting(setting: Setting, provider: ApiProvider): void {
		setting.addText(text => {
			text
				.setPlaceholder('Enter API key')
				.setValue(this.plugin.settings.apiKeys?.[provider] ?? '')
				.onChange(async (value) => {
					this.plugin.settings.apiKeys = { ...this.plugin.settings.apiKeys, [provider]: value };
					await this.plugin.saveSettings();
				});
			text.inputEl.type = 'password';
		});
	}

	private configureEmbeddingModelSetting(setting: Setting): void {
		const embeddingModels = EMBEDDING_MODEL_OPTIONS[this.plugin.settings.embeddingProvider] || [];
		const custom = '__custom__';
		const knownIds = embeddingModels.map(model => model.id);
		let customInput: TextComponent | undefined;

		setting
			.addDropdown(dropdown => {
				for (const model of embeddingModels) dropdown.addOption(model.id, model.name);
				dropdown.addOption(custom, 'Custom…');
				const current = this.plugin.settings.embeddingModel;
				dropdown.setValue(knownIds.includes(current) ? current : custom);
				dropdown.onChange(async (value) => {
					if (value === custom) {
						customInput?.inputEl.show();
						customInput?.inputEl.focus();
						return;
					}
					customInput?.setValue('');
					customInput?.inputEl.hide();
					this.plugin.settings.embeddingModel = value;
					await this.plugin.saveSettings();
				});
			})
			.addText(text => {
				customInput = text;
				const current = this.plugin.settings.embeddingModel;
				const isCustom = !knownIds.includes(current);
				text
					.setPlaceholder('Custom model ID')
					.setValue(isCustom ? current : '')
					.onChange(async (value) => {
						const trimmed = value.trim();
						if (!trimmed) return;
						this.plugin.settings.embeddingModel = trimmed;
						await this.plugin.saveSettings();
					});
				text.inputEl.toggle(isCustom);
				text.inputEl.addClass('sgb-setting-input-wide');
			});
	}

	private refreshSettings(): void {
		const update = (this as unknown as { update?: () => void }).update;
		if (typeof update === 'function') update.call(this);
		else this.display();
	}

	/** Obsidian 1.13+ reads controls from the plugin's nested settings object. */
	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	/** Persist declarative controls without overwriting graph data in data.json. */
	async setControlValue(key: string, value: unknown): Promise<void> {
		if (key === 'respectObsidianExcludedFiles' && value && !supportsNativeExclusions(this.app)) return;
		const settings = this.plugin.settings as unknown as Record<string, unknown>;
		if (key === 'ollamaHost') value = String(value || 'http://localhost:11434');
		if (key === 'embeddingHost') value = String(value).trim();
		settings[key] = value;

		if (key === 'embeddingProvider') {
			const models = EMBEDDING_MODEL_OPTIONS[value as keyof typeof EMBEDDING_MODEL_OPTIONS];
			if (models?.length) this.plugin.settings.embeddingModel = models[0].id;
		} else if (key === 'resolutionThresholdHigh') {
			const high = Number(value);
			if (this.plugin.settings.resolutionThresholdLow >= high) {
				this.plugin.settings.resolutionThresholdLow = high - 0.05;
			}
		} else if (key === 'resolutionThresholdLow') {
			const low = Number(value);
			if (this.plugin.settings.resolutionThresholdHigh <= low) {
				this.plugin.settings.resolutionThresholdHigh = low + 0.05;
			}
		}

		await this.plugin.saveSettings();
		if ([
			'apiProvider', 'localApiStyle', 'enableEmbeddings', 'enableEntityNotes', 'embeddingProvider',
			'embeddingLocalApiStyle', 'resolutionThresholdHigh', 'resolutionThresholdLow',
		].includes(key)) {
			this.refreshSettings();
		}
	}

	/** Shared by the searchable settings renderer and the legacy settings page. */
	private getExclusionSettings(): DeclarativeSettingDefinition[] {
		return [
			{
				name: 'Excluded files and folders',
				desc: 'One vault-relative path or glob per line, such as skills/** or **/SKILL.md.',
				aliases: ['Exclusions', 'Ignore patterns'],
				render: setting => setting.addTextArea(text => {
					text.setPlaceholder('skills/**\ntemplates/*.md\n**/SKILL.md')
						.setValue(this.plugin.settings.excludedPatterns.join('\n'))
						.onChange(value => this.setControlValue('excludedPatterns', parseExcludedPatterns(value)));
					text.inputEl.rows = 4;
					text.inputEl.addClass('sgb-setting-input-wide');
				}),
			},
			{
				name: 'Respect Obsidian excluded files',
				desc: supportsNativeExclusions(this.app)
					? 'Also skip what Files and links → Excluded files lists.'
					: 'Unavailable in this Obsidian version; turn this off to resume analysis.',
				render: setting => setting.addToggle(toggle => {
					toggle.setValue(this.plugin.settings.respectObsidianExcludedFiles)
						.setDisabled(!supportsNativeExclusions(this.app) && !this.plugin.settings.respectObsidianExcludedFiles)
						.onChange(async value => {
							await this.setControlValue('respectObsidianExcludedFiles', value);
							toggle.setValue(this.plugin.settings.respectObsidianExcludedFiles)
								.setDisabled(!supportsNativeExclusions(this.app) && !this.plugin.settings.respectObsidianExcludedFiles);
						});
				}),
			},
		];
	}

	/**
	 * med-lit projects: one row per import, plus the way in. Shared by both
	 * settings renderers.
	 */
	private getImportSettings(): DeclarativeSettingDefinition[] {
		const desktop = canReadExternalFolders();
		const items: DeclarativeSettingDefinition[] = [{
			name: 'Import med-lit project',
			desc: desktop
				? 'Bring in a med-lit-mcp project, or update one imported before.'
				: 'Importing reads a folder outside the vault, which needs the desktop app.',
			aliases: ['med-lit', 'Import', 'Literature review'],
			render: setting => setting.addButton(button => button
				.setButtonText('Import...')
				.setDisabled(!desktop)
				.onClick(() => new ImportModal(this.app, this.plugin).open())),
		}];

		for (const manifest of this.plugin.imports?.all() ?? []) {
			const files = Object.keys(manifest.files).length;
			const when = new Date(manifest.importedAt).toLocaleString();
			items.push({
				name: manifest.name,
				desc: `${files} pages in "${manifest.vaultFolder}", imported ${when}.`,
				render: setting => setting
					.addButton(button => button
						.setButtonText('Update')
						.setDisabled(!desktop)
						.onClick(() => new ImportModal(this.app, this.plugin, manifest).open()))
					.addButton(button => button
						.setButtonText('Rebuild graph')
						.setTooltip('Re-derive this project\'s entities and relationships from the stored copy of its graph')
						.onClick(async () => {
							try {
								const result = await rebuildImportGraph(this.plugin, manifest.projectId);
								new Notice(`Rebuilt ${manifest.name}: ${result.graph.nodesCreated} entities and ${result.graph.edgesCreated} relationships restored.`);
							} catch (error) {
								new Notice(error instanceof Error ? error.message : String(error));
							}
							this.refreshSettings();
						}))
					.addButton(button => button
						.setButtonText('Remove')
						.setWarning()
						.onClick(() => new RemoveImportModal(this.app, this.plugin, manifest, () => this.refreshSettings()).open())),
			});
		}
		return items;
	}

	// A port typed digit by digit must not restart the server per keystroke.
	private readonly debouncedMcpRestart = debounce(() => {
		void this.plugin.mcp.restart().then(() => this.refreshSettings());
	}, 1000, true);

	/**
	 * Agent access (MCP). Shared by both settings renderers. Render-only items,
	 * so the legacy page can draw them with the same code.
	 */
	/** The apps, most common first. Connecting one also starts the server. */
	private getConnectionSettings(): DeclarativeSettingDefinition[] {
		const mcp = this.plugin.mcp;
		const supported = () => mcp.supported;
		const turnsOn = () => (this.plugin.settings.mcpEnabled ? '' : ' This also turns on agent access.');
		const socketProblem = () => (mcp.localSocket.state === 'error' ? mcp.localSocket.message : '');
		const copy = async (what: string, text: () => string) => {
			if (!(await this.startAgentAccess('server'))) return;
			await copyText(text(), what);
		};

		return [
			{
				name: 'ChatGPT Desktop',
				desc: 'Install as a ChatGPT Desktop plugin.',
				aliases: ['ChatGPT', 'Agent access', 'MCP'],
				visible: supported,
				render: (setting: Setting) => {
					setting.setDesc(socketProblem() || 'Choose Connect, then Install in ChatGPT Desktop. Start a new conversation there, type @Obsidian and choose this vault. ' +
						'To build the graph, choose GPT-6.2 Sol at Medium; GPT-6.1 Terra uses less of your plan but finds less.' + turnsOn());
					setting.addButton(button => button.setButtonText('Connect').setCta().onClick(() => void this.installChatGptPlugin()));
				},
			},
			{
				name: 'Claude Desktop and Cowork',
				desc: 'Install as a Claude Desktop extension.',
				aliases: ['Claude Desktop extension', 'Claude Cowork', 'mcpb', 'Agent access'],
				visible: supported,
				render: (setting: Setting) => {
					setting.setDesc(socketProblem() || `Choose Connect, then Install in Claude Desktop. One extension serves both.${turnsOn()}`);
					setting.addButton(button => button.setButtonText('Connect').setCta().onClick(() => void this.installClaudeDesktopExtension()));
					setting.addButton(button => button.setButtonText('Show file').onClick(() => void (async () => {
						if (!(await this.startAgentAccess('desktop apps'))) return;
						try {
							mcp.revealClaudeDesktopExtension();
						} catch (e) {
							new Notice(`Could not create the extension: ${e instanceof Error ? e.message : String(e)}`);
						}
					})()));
				},
			},
			{
				name: 'Claude Code',
				desc: 'Run the copied command once in a terminal.',
				visible: supported,
				render: (setting: Setting) => {
					setting.addButton(button => button.setButtonText('Copy command').onClick(() => void copy('Command', () => mcp.snippets().claudeCode)));
				},
			},
			{
				name: 'Codex CLI',
				desc: 'Add the copied block to ~/.codex/config.toml.',
				aliases: ['Codex'],
				visible: supported,
				render: (setting: Setting) => {
					setting.addButton(button => button.setButtonText('Copy config').onClick(() => void copy('Codex config', () => mcp.snippets().codex)));
				},
			},
		];
	}

	/** What connected agents may do, beyond reading. */
	private getAgentPermissionSettings(): DeclarativeSettingDefinition[] {
		const enabled = () => this.plugin.settings.mcpEnabled;
		return [
			{
				name: 'Let agents add to the graph',
				desc: 'Agents analyze notes with their own model and add what they find, so you need no API key. Start a new conversation after changing this.',
				aliases: ['Graph writes', 'Agent extraction'],
				visible: enabled,
				render: (setting: Setting) => {
					setting.addToggle(toggle => {
						toggle.setValue(this.plugin.settings.mcpGraphWrites).onChange(async value => {
							this.plugin.settings.mcpGraphWrites = value;
							await this.plugin.saveSettings();
						});
					});
				},
			},
			{
				name: 'Let agents convert PDFs to Markdown',
				desc: 'Allow an agent to create a note beside a vault PDF when you ask. Start a new conversation after changing this.',
				visible: enabled,
				render: (setting: Setting) => {
					setting.addToggle(toggle => {
						toggle.setValue(this.plugin.settings.mcpPdfConversion).onChange(async value => {
							this.plugin.settings.mcpPdfConversion = value;
							await this.plugin.saveSettings();
						});
					});
				},
			},
		];
	}

	/** The server itself, and what only hand-made configurations need. */
	private getServerSettings(): DeclarativeSettingDefinition[] {
		const mcp = this.plugin.mcp;
		const enabled = () => this.plugin.settings.mcpEnabled && mcp.supported;

		return [
			{
				name: 'Enable agent access',
				desc: mcp.supported
					? 'Let AI agents search this vault and its graph through a local server.'
					: 'Agent access runs a local server, so it is available on desktop only.',
				aliases: ['MCP', 'Claude Code', 'Codex', 'Claude Desktop', 'ChatGPT Desktop'],
				render: (setting: Setting) => {
					setting.addToggle(toggle => {
						toggle.setValue(enabled()).setDisabled(!mcp.supported).onChange(async value => {
							this.plugin.settings.mcpEnabled = value;
							await this.plugin.saveSettings();
							if (value) await mcp.start();
							else await mcp.stop();
							this.refreshSettings();
						});
					});
				},
			},
			{
				name: 'Status',
				desc: 'Whether the server is running.',
				visible: enabled,
				// Rendered, not a static desc: the searchable settings page builds
				// these definitions once, before the server has started.
				render: (setting: Setting) => {
					setting.setDesc(describeMcpStatus(mcp.status));
				},
			},
			{
				name: 'Port',
				desc: 'For Claude Code and Codex. Change it if another app uses it, then copy their settings again.',
				visible: enabled,
				render: (setting: Setting) => {
					setting.addText(text => {
						text.setPlaceholder('27180').setValue(String(this.plugin.settings.mcpPort)).onChange(async value => {
							const port = Number(value);
							if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
							this.plugin.settings.mcpPort = port;
							await this.plugin.saveSettings();
							this.debouncedMcpRestart();
						});
					});
				},
			},
			{
				name: 'Access token',
				desc: `For Claude Code and Codex; Claude Desktop needs none. ${TOKEN_STORAGE_TEXT[mcp.tokenStorage]} Regenerating disconnects them.`,
				visible: enabled,
				render: (setting: Setting) => {
					setting.addButton(button => button.setButtonText('Copy').onClick(() => void copyText(mcp.token(), 'Token')));
					setting.addButton(button => button.setButtonText('Regenerate').onClick(() => {
						new ConfirmModal(this.app, 'Regenerate the access token? Claude Code and Codex stop working until you paste their new settings. Claude Desktop is not affected.', async () => {
							await mcp.regenerateToken();
							this.refreshSettings();
						}).open();
					}));
				},
			},
			{
				name: 'Claude Desktop config file',
				desc: 'Only if you cannot install extensions: merge into claude_desktop_config.json, then restart Claude Desktop. Needs Node.js.',
				visible: enabled,
				render: (setting: Setting) => {
					const config = mcp.snippets().claudeDesktop;
					if (!config) {
						setting.setDesc('Unavailable: the vault is not on a local file system.');
						return;
					}
					setting.addButton(button => button.setButtonText('Copy config').onClick(() => void copyText(config, 'Claude Desktop config')));
				},
			},
			{
				name: 'Node.js executable',
				desc: 'For the config file only: full path to node, if Claude Desktop cannot find it (run "which node").',
				visible: enabled,
				render: (setting: Setting) => {
					setting.addText(text => {
						text.setPlaceholder('Path to node').setValue(this.plugin.settings.mcpNodePath).onChange(async value => {
							this.plugin.settings.mcpNodePath = value.trim() || 'node';
							await this.plugin.saveSettings();
						});
					});
				},
			},
		];
	}

	/** Turn agent access on if it is off, and say why when the needed part did not start. */
	private async startAgentAccess(part: 'desktop apps' | 'server'): Promise<boolean> {
		const mcp = this.plugin.mcp;
		if (!this.plugin.settings.mcpEnabled) {
			this.plugin.settings.mcpEnabled = true;
			await this.plugin.saveSettings();
			this.refreshSettings();
		}
		await mcp.start();
		const status = part === 'server' ? mcp.status : mcp.localSocket;
		if (status.state === 'running') return true;
		new Notice(status.state === 'error' ? status.message : 'Agent access did not start. Restart Obsidian and try again.', 10000);
		return false;
	}

	/**
	 * Dreaming runs by itself through ChatGPT Desktop, whether or not agent access
	 * is on. The status line follows it while the page is open.
	 */
	private getDreamingSettings(): DeclarativeSettingDefinition[] {
		const { dreaming, mcp, settings } = this.plugin;
		const supported = () => mcp.supported;
		return [
			{
				name: 'Dreaming',
				desc: 'While Obsidian is open, look back over the graph: extract notes with old results afresh, merge the same thing under two names, correct relations your notes contradict, and write what several notes say together, with checked quotes.',
				aliases: ['Refresh the graph', 'Merge entities', 'Synthesis', 'Background', 'ChatGPT', 'Codex'],
				visible: supported,
				render: (setting: Setting) => {
					setting.setDesc('While Obsidian is open, look back over the graph: extract notes with old results afresh, merge the same thing under two names, correct relations your notes contradict, and write what several notes say together, with checked quotes. ' +
						'It sends text from your notes to ChatGPT, except excluded files, through the ChatGPT Desktop on this computer, on your ChatGPT plan. It pauses when half of the plan\'s limit is used. Your notes are not changed, apart from entity notes and related links if you use them.');
					const status = setting.descEl.createDiv({ cls: 'sgb-dream-status' });
					const show = () => {
						const { done, total, of } = dreaming.counts, { state, message } = dreaming.status;
						status.setText(state === 'off' ? '' : `${message}${total ? ` ${done.toLocaleString()} of ${total.toLocaleString()} ${of === 'notes' ? 'notes read again' : 'entities compared'}.` : ''}`);
					};
					show();
					const stop = dreaming.onStatus(() => {
						if (status.isConnected) show();
						else stop();
					});
					setting.addToggle(toggle => toggle.setValue(dreaming.on).onChange(async value => {
						await dreaming.turn(value);
						this.refreshSettings();
					}));
				},
			},
			{
				name: 'Model for dreaming',
				desc: 'Both are part of ChatGPT Plus. Terra uses less of your plan. Claude is not listed because Anthropic does not let other programs use a Claude plan in the background; use Dream in a conversation.',
				aliases: ['Claude', 'Sonnet'],
				visible: () => supported() && dreaming.on,
				render: (setting: Setting) => {
					setting.addDropdown(dropdown => dropdown.addOptions(DREAM_MODELS).setValue(settings.dreamModel).onChange(async value => {
						settings.dreamModel = value as DreamModel;
						await this.plugin.saveSettings();
					}));
				},
			},
			{
				name: 'Location of codex',
				desc: 'Only if ChatGPT Desktop is installed but not found: the full path of its codex program.',
				visible: () => supported() && dreaming.on && (dreaming.status.state === 'problem' || !!settings.codexPath),
				render: (setting: Setting) => {
					setting.addText(text => text.setPlaceholder('Path to codex').setValue(settings.codexPath).onChange(async value => {
						settings.codexPath = value.trim();
						await this.plugin.saveSettings();
					}));
				},
			},
			{
				name: 'Undo dreaming',
				desc: 'Take back everything dreaming changed and turn it off. What you changed yourself stays.',
				visible: () => !!this.plugin.graphCache.getDreamState().undo,
				render: (setting: Setting) => {
					const { undo } = this.plugin.graphCache.getDreamState();
					if (!undo) return;
					const parts = [
						count(undo.notes, 'note') + ' read again',
						count(undo.merged, 'merge'), count(undo.corrected, 'corrected relation'),
						`${undo.compared.toLocaleString()} compared entities`,
					];
					setting.setDesc(`Since ${new Date(undo.startedAt).toLocaleDateString()}: ${parts.join(', ')}. Undo takes all of it back and turns dreaming off. What you changed yourself stays.`);
					setting.addButton(button => button.setButtonText('Undo').setWarning().onClick(() => {
						new ConfirmModal(this.app, 'Take back everything dreaming changed in the graph, and turn dreaming off?\n\nYour own corrections, merges and analyses stay.', async () => {
							const notice = new Notice('Undoing. Waiting for the last answer…', 0);
							try {
								const undone = await dreaming.undo();
								new Notice(undone?.keptFiles.length ? `Dreaming undone. ${count(undone.keptFiles.length, 'entity note')} you edited since stayed as they are.` : 'Dreaming undone.');
							} catch (e) {
								new Notice(`Could not undo: ${e instanceof Error ? e.message : String(e)}`, 15000);
							} finally {
								notice.hide();
							}
							this.refreshSettings();
						}).open();
					}));
				},
			},
			{
				name: 'Dream in a conversation',
				desc: 'For Claude, or any connected app: copy a request and paste it there. It uses the model you choose in that app. It stops when the conversation does; paste it again to go on.',
				aliases: ['Claude', 'Start dreaming'],
				visible: () => supported() && settings.mcpEnabled,
				render: (setting: Setting) => {
					setting.addButton(button => button.setButtonText('Copy request').onClick(() => this.copyDreamRequest()));
				},
			},
		];
	}

	private copyDreamRequest(): void {
		const request = `Dream over my Obsidian vault "${this.app.vault.getName()}": extract notes with old results afresh, merge duplicate entities, ` +
			'then compare the notes of every entity that is due and save what they show together. Do not stop to ask between items; ' +
			'continue until nothing is left, even if there are hundreds, and tell me what you found and what failed.';
		const { settings } = this.plugin;
		if (settings.mcpGraphWrites && settings.mcpDreaming) {
			void copyText(request, 'Request');
			return;
		}
		new ConfirmModal(this.app, 'This lets connected agents add to the graph, and correct, merge and compare what is in it when you ask. Undo dreaming takes it back. Allow it and copy the request?', async () => {
			settings.mcpGraphWrites = settings.mcpDreaming = true;
			await this.plugin.saveSettings();
			await copyText(request, 'Request');
			this.refreshSettings();
		}).open();
	}

	private getBackupSetting(): DeclarativeSettingDefinition {
		return {
			name: 'Graph copies',
			desc: 'Made once a day, before dreaming first changes the graph.',
			aliases: ['Backup', 'Restore'],
			render: (setting: Setting) => {
				void listBackups(this.plugin).then(backups => {
					if (!backups.length) {
						setting.setDesc('None yet. One is made each day before dreaming first changes the graph.');
						return;
					}
					let chosen = backups[0];
					setting.addDropdown(dropdown => {
						for (const backup of backups) dropdown.addOption(backup.path, backup.label);
						dropdown.setValue(chosen.path).onChange(value => {
							chosen = backups.find(backup => backup.path === value) ?? chosen;
						});
					});
					setting.addButton(button => button.setButtonText('Restore').setWarning().onClick(() => {
						new ConfirmModal(this.app, `Put back the graph from ${chosen.label}?\n\nNotes analyzed since then will be listed for analysis again. The current graph is copied first.`, async () => {
							try {
								if (isAnalyzingVault()) throw new Error('A vault analysis is running. Try again when it finishes.');
								// Left on, it would make the same changes to the restored graph.
								const wasDreaming = this.plugin.dreaming.on;
								if (wasDreaming) await this.plugin.dreaming.turn(false);
								await exclusively(this.plugin, () => restoreBackup(this.plugin, chosen.path));
								new Notice(wasDreaming ? 'Graph restored. Dreaming is off now.' : 'Graph restored.');
								this.refreshSettings();
							} catch (e) {
								new Notice(`Could not restore: ${e instanceof Error ? e.message : String(e)}`, 15000);
							}
						}).open();
					}));
				}).catch(e => console.error('Simple Graph Builder: could not list graph copies', e));
			},
		};
	}

	/** Opening the file shows Claude Desktop's install dialog. */
	private async installClaudeDesktopExtension(): Promise<void> {
		if (!(await this.startAgentAccess('desktop apps'))) return;
		try {
			const { error } = await this.plugin.mcp.openClaudeDesktopExtension();
			if (error) {
				new Notice(`Could not open the extension in Claude Desktop (${error}). Is Claude Desktop installed? Choose Show file, then in Claude Desktop open Settings → Extensions → Advanced settings → Install extension.`, 15000);
			} else {
				new Notice('Opening in Claude Desktop. Choose Install there.', 8000);
			}
		} catch (e) {
			new Notice(`Could not create the extension: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	/** The link opens the plugin's page in ChatGPT Desktop, with its Install button. */
	private async installChatGptPlugin(): Promise<void> {
		if (!(await this.startAgentAccess('desktop apps'))) return;
		try {
			const error = await this.plugin.mcp.openChatGptPlugin();
			if (error) {
				new Notice(`Could not open ChatGPT Desktop (${error}). Is it installed? Open it, then choose Install here again.`, 15000);
			} else {
				new Notice('Opening in ChatGPT Desktop. Choose Install there.', 8000);
			}
		} catch (e) {
			new Notice(`Could not create the ChatGPT plugin: ${e instanceof Error ? e.message : String(e)}`, 15000);
		}
	}

	/**
	 * Vault analysis: count new and changed notes locally, then ask before
	 * sending any of them. Shared by both settings renderers.
	 */
	private configureVaultAnalysisButton(setting: Setting, onChange: () => void): void {
		setting.addButton(button => {
			const updateButton = () => {
				if (isAnalyzingVault()) button.setButtonText('Cancel').setWarning();
				else button.setButtonText('Start analysis').removeCta().setClass('mod-cta');
			};
			updateButton();
			button.onClick(() => {
				if (isAnalyzingVault()) {
					cancelVaultAnalysis();
					new Notice('Cancelling vault analysis...');
					// The button updates once the current note finishes
					window.setTimeout(updateButton, 1000);
					return;
				}
				button.setDisabled(true).setButtonText('Checking notes...');
				void planVaultAnalysis(this.plugin)
					.then(plan => this.confirmVaultAnalysis(plan, async () => {
						const run = analyzeEntireVault(this.plugin, undefined, plan, reviews => showRelationshipReviews(this.plugin, reviews));
						updateButton();
						onChange();
						await run;
						updateButton();
						onChange();
					}))
					.catch(error => new Notice(`Could not check the vault: ${error instanceof Error ? error.message : String(error)}`))
					.finally(() => {
						button.setDisabled(false);
						updateButton();
					});
			});
		});
	}

	private confirmVaultAnalysis(plan: VaultAnalysisPlan, run: () => Promise<void>): void {
		if (plan.unavailable) {
			new Notice(plan.unavailable);
			return;
		}
		const skipped = [
			plan.unchanged && count(plan.unchanged, 'unchanged note'),
			plan.tooShort && `${count(plan.tooShort, 'note')} too short to analyze`,
			plan.excluded && count(plan.excluded, 'excluded note'),
		].filter(Boolean).join(', ');
		if (!plan.files.length) {
			new Notice(`Nothing to analyze: every note is up to date.${skipped ? `\nSkipped: ${skipped}.` : ''}`);
			return;
		}
		const message = `Analyze ${count(plan.files.length, 'note')}?\n\n` +
			`New: ${plan.newNotes.toLocaleString()}\nChanged since last analysis: ${plan.changedNotes.toLocaleString()}\n` +
			(skipped ? `Skipped: ${skipped}\n` : '') +
			'\nThese notes are sent to your configured provider in chunks. You can cancel at any time.' +
			(this.plugin.settings.reviewAfterVaultAnalysis && !this.plugin.settings.autoCorrectRelationships
				? '\n\nReview will send short note excerpts for up to six relationships in one extra model call.' : '') +
			(this.plugin.settings.autoAnalyzeOnSave ? '' : '\n\nTo keep new notes analyzed as you write, turn on Auto-analyze on save.');
		new ConfirmModal(this.app, message, run).open();
	}

	/** Reasoning-effort picker. */
	private addEffortSetting(
		container: HTMLElement,
		opts: { name: string; desc: string; get: () => EffortLevel; set: (value: EffortLevel) => Promise<void> }
	): void {
		new Setting(container)
			.setName(opts.name)
			.setDesc(opts.desc)
			.addDropdown(dropdown => {
				for (const level of EFFORT_LEVELS) {
					dropdown.addOption(level, EFFORT_LABELS[level]);
				}
				dropdown.setValue(opts.get()).onChange(async (value) => {
					await opts.set(value as EffortLevel);
				});
			});
	}

	/**
	 * Searchable settings for Obsidian 1.13+. The imperative display() below is
	 * retained for older supported Obsidian versions.
	 */
	private literatureSettings(): DeclarativeSettingDefinition[] {
		return [{
			name: 'Contact email',
			desc: 'Contact address sent with PubMed requests. Recommended by NCBI for distributed software; no account or model provider is required.',
			render: setting => setting.addText(text => text.setPlaceholder('Contact email (optional)')
				.setValue(this.plugin.settings.literatureContactEmail).onChange(async value => {
					this.plugin.settings.literatureContactEmail = value.trim();
					await this.plugin.saveSettings();
				})),
		}, ...(['pubmed', 'openalex'] as LiteratureSource[]).map(source => ({
			name: `${SOURCE_NAMES[source]} API key (optional)`,
			desc: this.plugin.literatureCredentials?.persistent
				? 'Stored in Obsidian secret storage on this device, outside the vault graph/settings. Leave blank to search without a key.'
				: 'Kept only for this session on this Obsidian version. Leave blank to search without a key.',
			render: (setting: Setting) => setting.addText(text => {
				text.inputEl.type = 'password';
				text.inputEl.autocomplete = 'off';
				text.setValue(this.plugin.literatureCredentials?.get(source) ?? '').onChange(value => {
					this.plugin.literatureCredentials?.set(source, value);
				});
			}),
		})), {
			name: 'Literature results per page',
			desc: 'Each search is limited to 100 records per source. Additional pages load only when requested.',
			render: setting => setting.addDropdown(dropdown => {
				for (const count of [10, 20, 50]) dropdown.addOption(String(count), String(count));
				dropdown.setValue(String(this.plugin.settings.literaturePageSize)).onChange(async value => {
					this.plugin.settings.literaturePageSize = Number(value);
					await this.plugin.saveSettings();
				});
			}),
		}, {
			name: 'Clear literature cache',
			desc: 'Cached public citation results stay in memory for up to ten minutes. Searches never create notes or change the graph.',
			render: setting => setting.addButton(button => button.setButtonText('Clear cache').onClick(() => {
				this.plugin.literature?.clearCache();
				new Notice('Literature search cache cleared.');
			})),
		}];
	}

	getSettingDefinitions(): DeclarativeSettingItem[] {
		const providerLabels: Record<ApiProvider, string> = {
			claude: 'Claude',
			openai: 'OpenAI',
			gemini: 'Gemini',
			deepseek: 'DeepSeek',
			ollama: 'Ollama',
		};
		const extractionModelKeys = {
			claude: 'claudeModel',
			openai: 'openaiModel',
			gemini: 'geminiModel',
			deepseek: 'deepseekModel',
			ollama: 'ollamaModel',
		} as const;
		const providerOptions = {
			claude: 'Claude',
			openai: 'OpenAI',
			gemini: 'Gemini',
			deepseek: 'DeepSeek (cloud)',
			ollama: 'Ollama (local)',
		};
		const effortOptions = Object.fromEntries(
			EFFORT_LEVELS.map(level => [level, EFFORT_LABELS[level]])
		);

		const extractionModels = (Object.keys(providerLabels) as ApiProvider[]).map(provider => {
			const key = extractionModelKeys[provider];
			return {
				name: `${providerLabels[provider]} model`,
				desc: `${providerLabels[provider]} model to use for entity extraction.`,
				aliases: ['Model', 'Extraction model'],
				visible: () => this.plugin.settings.apiProvider === provider,
				render: (setting: Setting) => this.configureModelSetting(setting, {
					name: `${providerLabels[provider]} model`,
					desc: 'Model to use for entity extraction.',
					provider,
					get: () => this.plugin.settings[key],
					set: async model => {
						this.plugin.settings[key] = model;
						await this.plugin.saveSettings();
					},
				}),
			};
		});

		return [
			{
				type: 'group',
				heading: 'AI apps',
				items: [
					...this.getConnectionSettings(),
					...this.getAgentPermissionSettings(),
					{
						type: 'page',
						name: 'Agent access',
						desc: 'The local server the apps connect to, its port and token.',
						displayValue: () => (this.plugin.settings.mcpEnabled && this.plugin.mcp.supported ? 'On' : 'Off'),
						items: this.getServerSettings(),
					},
				],
			},
			{ type: 'group', heading: 'Dreaming', visible: () => this.plugin.mcp.supported, items: this.getDreamingSettings() },
			{
				type: 'group',
				heading: 'Analysis',
				items: [
					{
						type: 'page',
						name: 'Analyze with an API key',
						desc: 'Optional. Obsidian sends notes to a provider itself, without an AI app.',
						displayValue: () => (getExtractionConfigError(this.plugin.settings) ? 'Not set up' : providerLabels[this.plugin.settings.apiProvider]),
						items: [
							{
								name: 'API provider',
								desc: 'Select the provider for entity extraction.',
								control: { type: 'dropdown', key: 'apiProvider', options: providerOptions },
							},
							...(['claude', 'openai', 'gemini', 'deepseek'] as ApiProvider[]).map(provider => ({
								name: `${providerLabels[provider]} API key`,
								desc: `API key used for ${providerLabels[provider]} requests. ${this.keyStorageNote()}`,
								aliases: ['API key'],
								visible: () => this.plugin.settings.apiProvider === provider,
								render: (setting: Setting) => this.configureApiKeySetting(setting, provider),
							})),
							{
								name: 'Server API',
								desc: 'Which API the local server speaks.',
								visible: () => this.plugin.settings.apiProvider === 'ollama',
								control: {
									type: 'dropdown', key: 'localApiStyle',
									options: {
										ollama: 'Ollama (/api/chat)',
										openai: 'OpenAI-compatible (/v1/chat/completions)',
									},
								},
							},
							{
								name: 'Host',
								desc: 'Base address of the local model server.',
								visible: () => this.plugin.settings.apiProvider === 'ollama',
								control: { type: 'text', key: 'ollamaHost', placeholder: 'http://localhost:11434' },
							},
							...extractionModels,
							{
								name: 'Auto-analyze on save',
								desc: 'Keep new and edited notes in the graph as you write.',
								aliases: ['Auto-analysis', 'Analyze on save'],
								control: { type: 'toggle', key: 'autoAnalyzeOnSave' },
							},
							{
								name: 'Analyze entire vault',
								desc: 'Counts new and changed notes, then asks before sending them.',
								aliases: ['Batch analysis', 'Vault analysis', 'Vault enumeration'],
								render: setting => this.configureVaultAnalysisButton(setting, () => this.refreshSettings()),
							},
							{
								name: 'Review relationships after vault analysis',
								desc: 'Preview suggestions after a vault analysis. Used when automatic correction is off.',
								control: { type: 'toggle', key: 'reviewAfterVaultAnalysis' },
							},
							{
								name: 'Automatically correct relationships',
								desc: AUTOMATIC_CORRECTION_DESCRIPTION,
								control: { type: 'toggle', key: 'autoCorrectRelationships' },
							},
							{
								name: 'Reasoning effort',
								desc: 'How much the model reasons before extracting.',
								control: { type: 'dropdown', key: 'extractionEffort', options: effortOptions },
							},
						],
					},
					{
						name: 'Extraction mode',
						desc: 'How many entities to extract from each part of a note, by agents and by API.',
						control: {
							type: 'dropdown', key: 'extractionMode',
							options: {
								standard: 'Standard (max 15 entities per chunk)',
								thorough: 'Thorough (no limits per chunk)',
							},
						},
					},
					{
						type: 'page',
						name: 'Excluded files',
						desc: 'Notes and folders that are never analyzed.',
						displayValue: () => this.plugin.settings.excludedPatterns.length
							? count(this.plugin.settings.excludedPatterns.length, 'pattern')
							: 'None',
						items: this.getExclusionSettings(),
					},
				],
			},
			{
				type: 'group',
				heading: 'View',
				items: [
					{
						name: 'Open graph in main window',
						desc: 'Open the graph in a main tab instead of the right sidebar.',
						control: { type: 'toggle', key: 'openGraphInMain' },
					},
					{
						name: 'Show note nodes',
						desc: 'Include notes in the graph alongside the entities they mention.',
						control: { type: 'toggle', key: 'graphShowNotes' },
					},
					{
						name: 'Minimum connections',
						desc: 'Hide nodes with fewer than this many visible connections.',
						control: {
							type: 'slider', key: 'graphMinDegree', min: 0, max: 10, step: 1,
							displayFormat: value => String(value),
						},
					},
				],
			},
			{ type: 'group', heading: 'Literature search', items: this.literatureSettings() },
			{
				type: 'group',
				heading: 'Advanced',
				items: [
					{
						type: 'page',
						name: 'Vault write-back',
						desc: 'Mirror the graph into your vault as entity notes and links.',
						displayValue: () => (this.plugin.settings.enableEntityNotes ? 'On' : 'Off'),
						items: [
							{
								name: 'Create entity notes',
								desc: 'One note per entity, so the graph shows in Obsidian’s graph and backlinks. Your prose is never touched.',
								aliases: ['Write-back', 'Entity notes', 'Obsidian links'],
								control: { type: 'toggle', key: 'enableEntityNotes' },
							},
							{
								name: 'Entity folder',
								desc: 'Where entity notes live. Notes in this folder are never analyzed.',
								visible: () => this.plugin.settings.enableEntityNotes,
								render: setting => setting.addText(text => text
									.setPlaceholder('Entities')
									.setValue(this.plugin.settings.entityFolder)
									.onChange(async value => {
										// normalizeFolder, not trim: "/" survives a trim but names
										// the vault root, which would scatter entity notes among the
										// user's own notes and leave them analyzable.
										this.plugin.settings.entityFolder = normalizeFolder(value) || 'Entities';
										await this.plugin.saveSettings();
									})),
							},
							{
								name: 'List relationships in entity notes',
								desc: 'Link each entity note to the entities it connects to.',
								visible: () => this.plugin.settings.enableEntityNotes,
								control: { type: 'toggle', key: 'writeRelationshipsSection' },
							},
							{
								name: 'Link notes to their entities',
								desc: 'Add a property listing the entities found in each analyzed note.',
								visible: () => this.plugin.settings.enableEntityNotes,
								control: { type: 'toggle', key: 'enableRelatedWriteback' },
							},
							{
								name: 'Property name',
								desc: 'The property the plugin owns and rewrites on every analysis.',
								visible: () => this.plugin.settings.enableEntityNotes && this.plugin.settings.enableRelatedWriteback,
								render: setting => setting.addText(text => text
									.setPlaceholder('related')
									.setValue(this.plugin.settings.relatedPropertyName)
									.onChange(async value => {
										this.plugin.settings.relatedPropertyName = value.trim().replace(/:/g, '') || 'related';
										await this.plugin.saveSettings();
									})),
							},
							{
								name: 'Write links for the whole vault',
								desc: 'Apply the current graph to every analyzed note at once. Makes no API calls.',
								aliases: ['Write links', 'Vault write-back'],
								visible: () => this.plugin.settings.enableEntityNotes,
								render: setting => setting.addButton(button => {
									const updateButton = () => {
										if (isWritebackRunning()) button.setButtonText('Cancel').setWarning();
										else button.setButtonText('Write links').removeCta().setClass('mod-cta');
									};
									updateButton();
									button.onClick(() => {
										if (isWritebackRunning()) {
											cancelWriteback();
											new Notice('Cancelling...');
											return;
										}
										const entities = this.plugin.graphCache.getAllNodes()
											.filter(node => node.entityType !== 'NOTE').length;
										const message = `Write links for ${entities} entities into your vault?\n\n` +
											`This creates or updates notes in "${this.plugin.settings.entityFolder}"` +
											(this.plugin.settings.enableRelatedWriteback
												? `, and adds a "${this.plugin.settings.relatedPropertyName}" property to each analyzed note.`
												: '.');
										void new ConfirmModal(this.app, message, async () => {
											this.refreshSettings();
											await writeLinksForVault(this.plugin);
											this.refreshSettings();
										}).open();
									});
								}),
							},
							{
								name: 'Remove written links',
								desc: 'Take the plugin’s links out of every note. Your own links are kept.',
								visible: () => this.plugin.settings.enableEntityNotes,
								render: setting => setting.addButton(button => button
									.setButtonText('Remove links')
									.setWarning()
									.onClick(() => {
										const message = `Remove the plugin’s entity links from the ` +
											`"${this.plugin.settings.relatedPropertyName}" property of every note?\n\n` +
											'Links you wrote yourself are kept, and your prose is not touched.';
										void new ConfirmModal(this.app, message, async () => {
											await removeWrittenLinks(this.plugin);
										}).open();
									})),
							},
						],
					},
					{
						type: 'page',
						name: 'Entity resolution',
						desc: 'Merge entities with similar meanings, using embeddings.',
						displayValue: () => (this.plugin.settings.enableEmbeddings ? 'On' : 'Off'),
						items: [
							{
								name: 'Enable embedding-based resolution',
								desc: 'Use embeddings to find and merge similar entities.',
								control: { type: 'toggle', key: 'enableEmbeddings' },
							},
							{
								name: 'Embedding provider',
								desc: 'Select the provider for embeddings.',
								visible: () => this.plugin.settings.enableEmbeddings,
								control: {
									type: 'dropdown', key: 'embeddingProvider',
									options: { openai: 'OpenAI', gemini: 'Gemini', ollama: 'Ollama (local)' },
								},
							},
							{
								name: 'Embedding API key',
								desc: `Leave blank to use the selected provider’s main API key. ${this.keyStorageNote()}`,
								visible: () => this.plugin.settings.enableEmbeddings &&
									this.plugin.settings.embeddingProvider !== 'ollama',
								render: (setting: Setting) => {
									setting.addText(text => {
										text.setPlaceholder('Leave blank to use main key')
											.setValue(this.plugin.settings.embeddingApiKey)
											.onChange(async value => {
												this.plugin.settings.embeddingApiKey = value;
												await this.plugin.saveSettings();
											});
										text.inputEl.type = 'password';
									});
								},
							},
							{
								name: 'Embedding server API',
								desc: 'Which API the embedding server speaks.',
								visible: () => this.plugin.settings.enableEmbeddings &&
									this.plugin.settings.embeddingProvider === 'ollama',
								control: {
									type: 'dropdown', key: 'embeddingLocalApiStyle',
									options: {
										ollama: 'Ollama (/api/embed)',
										openai: 'OpenAI-compatible (/v1/embeddings)',
									},
								},
							},
							{
								name: 'Embedding server host',
								desc: 'Leave blank to reuse the chat provider’s host.',
								visible: () => this.plugin.settings.enableEmbeddings &&
									this.plugin.settings.embeddingProvider === 'ollama',
								control: { type: 'text', key: 'embeddingHost', placeholder: 'http://localhost:11434' },
							},
							{
								name: 'Embedding model',
								desc: 'Changing model requires recomputing stored embeddings.',
								visible: () => this.plugin.settings.enableEmbeddings,
								render: setting => this.configureEmbeddingModelSetting(setting),
							},
							{
								name: 'Auto-merge threshold',
								desc: 'Similarity above this threshold automatically merges entities.',
								visible: () => this.plugin.settings.enableEmbeddings,
								control: {
									type: 'slider', key: 'resolutionThresholdHigh', min: 0.85, max: 0.99, step: 0.01,
									displayFormat: value => value.toFixed(2),
								},
							},
							{
								name: 'Verification threshold',
								desc: 'Similarity above this but below auto-merge uses model verification.',
								visible: () => this.plugin.settings.enableEmbeddings,
								control: {
									type: 'slider', key: 'resolutionThresholdLow', min: 0.70, max: 0.90, step: 0.01,
									displayFormat: value => value.toFixed(2),
								},
							},
							{
								name: 'Enable verification',
								desc: 'Use the model to verify ambiguous entity matches.',
								visible: () => this.plugin.settings.enableEmbeddings,
								control: { type: 'toggle', key: 'enableLLMVerification' },
							},
							{
								name: 'Compute embeddings for existing nodes',
								desc: 'Generate missing embeddings, or recompute all when none are missing.',
								visible: () => this.plugin.settings.enableEmbeddings,
								render: setting => {
									const embeddings = this.plugin.graphCache.getEmbeddingsCount();
									const nodes = this.plugin.graphCache.getStats().nodes;
									const missing = nodes - embeddings;
									setting.setDesc(`${embeddings}/${nodes} nodes have embeddings.${missing > 0 ? ` ${missing} missing.` : ''}`)
										.addButton(button => button
											.setButtonText(missing > 0 ? 'Compute missing' : 'Recompute all')
											.onClick(() => this.computeEmbeddings(missing > 0)));
								},
							},
							{
								name: 'Clear resolution cache',
								desc: 'Clear cached entity-resolution decisions.',
								visible: () => this.plugin.settings.enableEmbeddings,
								render: setting => setting
									.setDesc(`${this.plugin.graphCache.getResolutionCacheSize()} cached resolutions.`)
									.addButton(button => button.setButtonText('Clear cache').setWarning().onClick(async () => {
										this.plugin.graphCache.clearResolutionCache();
										await this.plugin.graphCache.flush();
										new Notice('Resolution cache cleared');
										this.refreshSettings();
									})),
							},
						],
					},
					{
						type: 'page',
						name: 'Imported projects',
						desc: 'med-lit projects imported into this vault.',
						displayValue: () => {
							const imports = this.plugin.imports?.all().length ?? 0;
							return imports ? count(imports, 'project') : 'None';
						},
						items: this.getImportSettings(),
					},
				],
			},
			{
				type: 'group',
				heading: 'Data management',
				items: [
					{
						name: 'Graph statistics',
						render: setting => setting.setDesc(this.describeGraphStats()),
					},
					this.getBackupSetting(),
					{
						name: 'Clear graph data',
						desc: 'Remove all nodes, edges, and analysis history. This cannot be undone.',
						render: setting => setting.addButton(button => button
							.setButtonText('Clear all data')
							.setWarning()
							.onClick(() => {
								const message = 'Clear all graph data and analysis history? This cannot be undone.';
								void new ConfirmModal(this.app, message, async () => {
									this.plugin.graphCache.clear();
									this.plugin.graphChanged();
									await this.plugin.graphCache.flush();
									await clearHashes(this.plugin);
									new Notice('Graph data cleared');
									this.refreshSettings();
								}).open();
							})),
					},
				],
			},
			{
				type: 'group',
				heading: 'Support',
				items: [{
					name: 'Show what\'s new after updates',
					desc: 'After a feature update, show what changed, once.',
					control: { type: 'toggle', key: 'showReleaseNotes' },
				}, {
					name: 'Buy me a coffee',
					desc: 'Support development of Simple Graph Builder.',
					render: setting => setting.addButton(button => button
						.setButtonText('Buy me a coffee')
						.setCta()
						.onClick(() => window.open('https://buymeacoffee.com/junhewkkim', '_blank'))),
				}],
			},
		];
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		new Setting(containerEl).setName('AI apps').setHeading();
		for (const definition of [...this.getConnectionSettings(), ...this.getAgentPermissionSettings(), ...this.getServerSettings(), ...this.getDreamingSettings()]) {
			if (definition.visible && !definition.visible()) continue;
			const setting = new Setting(containerEl).setName(definition.name).setDesc(definition.desc ?? '');
			definition.render?.(setting);
		}

		new Setting(containerEl).setName('Analyze with an API key (optional)').setHeading();

		// API Provider
		new Setting(containerEl)
			.setName('API provider')
			.setDesc('Select the provider for entity extraction')
			.addDropdown(dropdown => {
				dropdown
					.addOption('claude', 'Claude')
					.addOption('openai', 'OpenAI')
					.addOption('gemini', 'Gemini')
					.addOption('deepseek', 'DeepSeek (cloud)')
					.addOption('ollama', 'Ollama (local)')
					.setValue(this.plugin.settings.apiProvider)
					.onChange(async (value) => {
						this.plugin.settings.apiProvider = value as ApiProvider;
						await this.plugin.saveSettings();
						this.updateProviderSettings();
					});
			});

		// Claude settings
		this.providerSettingsEls.claude = containerEl.createDiv();
		new Setting(this.providerSettingsEls.claude)
			.setName('API key')
			.setDesc(`Claude key. ${this.keyStorageNote()}`)
			.addText(text => {
				text
					.setPlaceholder('Enter API key')
					.setValue(this.plugin.settings.apiKeys?.claude ?? '')
					.onChange(async (value) => {
						this.plugin.settings.apiKeys = { ...this.plugin.settings.apiKeys, claude: value };
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});
		this.addModelSetting(this.providerSettingsEls.claude, {
			name: 'Model',
			desc: 'Claude model to use',
			provider: 'claude',
			get: () => this.plugin.settings.claudeModel,
			set: async (value) => {
				this.plugin.settings.claudeModel = value;
				await this.plugin.saveSettings();
			},
		});

		// OpenAI settings
		this.providerSettingsEls.openai = containerEl.createDiv();
		new Setting(this.providerSettingsEls.openai)
			.setName('API key')
			.setDesc(`Your OpenAI API key. ${this.keyStorageNote()}`)
			.addText(text => {
				text
					.setPlaceholder('Enter API key')
					.setValue(this.plugin.settings.apiKeys?.openai ?? '')
					.onChange(async (value) => {
						this.plugin.settings.apiKeys = { ...this.plugin.settings.apiKeys, openai: value };
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});
		this.addModelSetting(this.providerSettingsEls.openai, {
			name: 'Model',
			desc: 'OpenAI model to use',
			provider: 'openai',
			get: () => this.plugin.settings.openaiModel,
			set: async (value) => {
				this.plugin.settings.openaiModel = value;
				await this.plugin.saveSettings();
			},
		});

		// Gemini settings
		this.providerSettingsEls.gemini = containerEl.createDiv();
		new Setting(this.providerSettingsEls.gemini)
			.setName('API key')
			.setDesc(`Gemini key. ${this.keyStorageNote()}`)
			.addText(text => {
				text
					.setPlaceholder('Enter API key')
					.setValue(this.plugin.settings.apiKeys?.gemini ?? '')
					.onChange(async (value) => {
						this.plugin.settings.apiKeys = { ...this.plugin.settings.apiKeys, gemini: value };
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});
		this.addModelSetting(this.providerSettingsEls.gemini, {
			name: 'Model',
			desc: 'Gemini model to use',
			provider: 'gemini',
			get: () => this.plugin.settings.geminiModel,
			set: async (value) => {
				this.plugin.settings.geminiModel = value;
				await this.plugin.saveSettings();
			},
		});

		// DeepSeek settings
		this.providerSettingsEls.deepseek = containerEl.createDiv();
		new Setting(this.providerSettingsEls.deepseek)
			.setName('API key')
			.setDesc(`Your DeepSeek API key. ${this.keyStorageNote()}`)
			.addText(text => {
				text
					.setPlaceholder('Enter API key')
					.setValue(this.plugin.settings.apiKeys?.deepseek ?? '')
					.onChange(async (value) => {
						this.plugin.settings.apiKeys = { ...this.plugin.settings.apiKeys, deepseek: value };
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});
		this.addModelSetting(this.providerSettingsEls.deepseek, {
			name: 'Model',
			desc: 'DeepSeek model to use',
			provider: 'deepseek',
			get: () => this.plugin.settings.deepseekModel,
			set: async (value) => {
				this.plugin.settings.deepseekModel = value;
				await this.plugin.saveSettings();
			},
		});

		// Ollama settings
		this.providerSettingsEls.ollama = containerEl.createDiv();
		new Setting(this.providerSettingsEls.ollama)
			.setName('Server API')
			.setDesc(
				'Which API the local server speaks. Use OpenAI-compatible for llama.cpp (llama-server), LM Studio, vLLM and similar.'
			)
			.addDropdown(dropdown => {
				dropdown
					.addOption('ollama', 'Ollama (/api/chat)')
					.addOption('openai', 'OpenAI-compatible (/v1/chat/completions)')
					.setValue(this.plugin.settings.localApiStyle ?? 'ollama')
					.onChange(async (value) => {
						this.plugin.settings.localApiStyle = value as LocalApiStyle;
						await this.plugin.saveSettings();
						this.refreshSettings();
					});
			});

		new Setting(this.providerSettingsEls.ollama)
			.setName('Host')
			.setDesc(
				this.plugin.settings.localApiStyle === 'openai'
					? 'Base address of the server, without the /v1 suffix (e.g. http://127.0.0.1:8091)'
					: 'Ollama server address'
			)
			.addText(text => {
				text
					.setPlaceholder('Server address')
					.setValue(this.plugin.settings.ollamaHost)
					.onChange(async (value) => {
						this.plugin.settings.ollamaHost = value || 'http://localhost:11434';
						await this.plugin.saveSettings();
					});
			});
		this.addModelSetting(this.providerSettingsEls.ollama, {
			name: 'Model',
			desc: 'Ollama model to use',
			provider: 'ollama',
			get: () => this.plugin.settings.ollamaModel,
			set: async (value) => {
				this.plugin.settings.ollamaModel = value;
				await this.plugin.saveSettings();
			},
		});

		// Update visibility based on current provider
		this.updateProviderSettings();

		// Analysis section
		new Setting(containerEl).setName('Analysis').setHeading();

		// Auto-analysis toggle
		new Setting(containerEl)
			.setName('Auto-analyze on save')
			.setDesc('Analyze a note each time you save it, so new and edited notes join the graph without another vault analysis. Requires an API key.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.autoAnalyzeOnSave)
					.onChange(async (value) => {
						this.plugin.settings.autoAnalyzeOnSave = value;
						await this.plugin.saveSettings();
					});
			});

		// Optional review after a user-initiated vault analysis.
		new Setting(containerEl)
			.setName('Review relationships after vault analysis')
			.setDesc('Preview suggestions after a vault analysis. Used when automatic correction is off.')
			.addToggle(toggle => toggle.setValue(this.plugin.settings.reviewAfterVaultAnalysis).onChange(async value => {
				this.plugin.settings.reviewAfterVaultAnalysis = value;
				await this.plugin.saveSettings();
			}));
		new Setting(containerEl)
			.setName('Automatically correct relationships')
			.setDesc(AUTOMATIC_CORRECTION_DESCRIPTION)
			.addToggle(toggle => toggle.setValue(this.plugin.settings.autoCorrectRelationships).onChange(async value => {
				this.plugin.settings.autoCorrectRelationships = value;
				await this.plugin.saveSettings();
			}));

		// Extraction mode
		new Setting(containerEl)
			.setName('Extraction mode')
			.setDesc('Controls how thorough the entity extraction is. Content is split into chunks (~500 tokens each) for parallel processing.')
			.addDropdown(dropdown => {
				dropdown
					.addOption('standard', 'Standard (max 15 entities per chunk)')
					.addOption('thorough', 'Thorough (no limits per chunk)')
					.setValue(this.plugin.settings.extractionMode || 'standard')
					.onChange(async (value) => {
						this.plugin.settings.extractionMode = value as ExtractionMode;
						await this.plugin.saveSettings();
					});
			});

		this.addEffortSetting(containerEl, {
			name: 'Reasoning effort',
			desc: 'How much the model reasons before extracting. Notes are processed in many parallel chunks, so higher levels raise cost and latency noticeably.',
			get: () => this.plugin.settings.extractionEffort,
			set: async (value) => {
				this.plugin.settings.extractionEffort = value;
				await this.plugin.saveSettings();
			},
		});

		for (const definition of this.getExclusionSettings()) {
			const setting = new Setting(containerEl).setName(definition.name).setDesc(definition.desc ?? '');
			definition.render?.(setting);
		}

		// View section
		new Setting(containerEl).setName('View').setHeading();

		new Setting(containerEl)
			.setName('Open graph in main window')
			.setDesc('If enabled, the graph view will open in a main tab instead of the right sidebar.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.openGraphInMain)
					.onChange(async (value) => {
						this.plugin.settings.openGraphInMain = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('Show note nodes')
			.setDesc('Include your notes in the graph, linked to the entities they mention. Turn off for an entity-only view.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.graphShowNotes)
					.onChange(async (value) => {
						this.plugin.settings.graphShowNotes = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('Minimum connections')
			.setDesc(`Hide nodes with fewer than this many connections (current: ${this.plugin.settings.graphMinDegree})`)
			.addSlider(slider => {
				slider
					.setLimits(0, 10, 1)
					.setValue(this.plugin.settings.graphMinDegree)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.graphMinDegree = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl).setName('Literature search').setHeading();
		for (const definition of this.literatureSettings()) {
			const setting = new Setting(containerEl).setName(definition.name).setDesc(definition.desc ?? '');
			definition.render?.(setting);
		}

		this.renderWritebackSection(containerEl);

		// Entity Resolution section
		new Setting(containerEl).setName('Entity resolution (advanced)').setHeading();

		const resolutionInfo = containerEl.createDiv({ cls: 'setting-item-description sgb-resolution-info' });
		resolutionInfo.appendText('Entity resolution uses embeddings to detect semantically similar entities (e.g., "AI" and "Artificial Intelligence") and merge them automatically. This is optional and incurs additional API costs.');

		// Enable embeddings toggle
		new Setting(containerEl)
			.setName('Enable embedding-based resolution')
			.setDesc('Use embeddings to find and merge similar entities. Requires an embedding API key.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.enableEmbeddings)
					.onChange(async (value) => {
						this.plugin.settings.enableEmbeddings = value;
						await this.plugin.saveSettings();
						this.refreshSettings(); // Refresh to show/hide related settings
					});
			});

		// Only show embedding settings if enabled
		if (this.plugin.settings.enableEmbeddings) {
			// Embedding provider
			new Setting(containerEl)
				.setName('Embedding provider')
				.setDesc('Select the provider for embeddings. Claude and DeepSeek do not offer embeddings.')
				.addDropdown(dropdown => {
					dropdown
						.addOption('openai', 'OpenAI')
						.addOption('gemini', 'Gemini')
						.addOption('ollama', 'Ollama (local)')
						.setValue(this.plugin.settings.embeddingProvider)
						.onChange(async (value) => {
							this.plugin.settings.embeddingProvider = value as EmbeddingProvider;
							// Set default model for the provider
							const models = EMBEDDING_MODEL_OPTIONS[value as keyof typeof EMBEDDING_MODEL_OPTIONS];
							if (models && models.length > 0) {
								this.plugin.settings.embeddingModel = models[0].id;
							}
							await this.plugin.saveSettings();
							this.refreshSettings(); // Refresh to update model options
						});
				});

			// Embedding API key (separate from main key)
			const embeddingProvider = this.plugin.settings.embeddingProvider;
			if (embeddingProvider !== 'ollama') {
				const keySetting = new Setting(containerEl)
					.setName('Embedding API key')
					.setDesc(`API key for embeddings. Leave blank to use the main API key. ${this.keyStorageNote()}`)
					.addText(text => {
						text
							.setPlaceholder('Leave blank to use main key')
							.setValue(this.plugin.settings.embeddingApiKey)
							.onChange(async (value) => {
								this.plugin.settings.embeddingApiKey = value;
								await this.plugin.saveSettings();
								this.refreshSettings();
							});
						text.inputEl.type = 'password';
					});

				// The fallback to the main key is empty when the chat provider is
				// a local server, which needs no key. Say so here rather than
				// letting it surface as a failure on the first resolution pass.
				const providerKey = this.plugin.settings.apiKeys?.[embeddingProvider];
				if (!this.plugin.settings.embeddingApiKey && !providerKey && !this.plugin.settings.apiKey) {
					keySetting.descEl
						.createDiv({ cls: 'sgb-model-warning sgb-model-warning-error' })
						.appendText(
							`No key set for ${embeddingProvider}, and no other key to fall back on. Entity resolution will fail until a key is entered here.`
						);
				}
			}

			// A local chat model does not imply a local embedding model, so the
			// embedding server is configured independently of the chat provider.
			if (embeddingProvider === 'ollama') {
				new Setting(containerEl)
					.setName('Embedding server API')
					.setDesc('Which API the embedding server speaks. Set independently of the chat provider.')
					.addDropdown(dropdown => {
						dropdown
							.addOption('ollama', 'Ollama (/api/embed)')
							.addOption('openai', 'OpenAI-compatible (/v1/embeddings)')
							.setValue(this.plugin.settings.embeddingLocalApiStyle ?? 'ollama')
							.onChange(async (value) => {
								this.plugin.settings.embeddingLocalApiStyle = value as LocalApiStyle;
								await this.plugin.saveSettings();
								this.refreshSettings();
							});
					});

				new Setting(containerEl)
					.setName('Embedding server host')
					.setDesc('Leave blank to reuse the chat provider’s host. Set this when embeddings run on a different server.')
					.addText(text => {
						text
							.setPlaceholder(this.plugin.settings.ollamaHost || 'http://localhost:11434')
							.setValue(this.plugin.settings.embeddingHost)
							.onChange(async (value) => {
								this.plugin.settings.embeddingHost = value.trim();
								await this.plugin.saveSettings();
							});
						text.inputEl.addClass('sgb-setting-input-wide');
					});
			}

			// Embedding model
			const embeddingModels = EMBEDDING_MODEL_OPTIONS[embeddingProvider] || [];
			const EMBEDDING_CUSTOM = '__custom__';
			const knownEmbeddingIds = embeddingModels.map(m => m.id);
			let embeddingCustomInput: TextComponent | undefined;

			new Setting(containerEl)
				.setName('Embedding model')
				.setDesc(
					'Select the embedding model to use. Vector width is taken from the model’s actual output, so custom models work; changing model requires recomputing embeddings.'
				)
				.addDropdown(dropdown => {
					for (const model of embeddingModels) {
						dropdown.addOption(model.id, model.name);
					}
					dropdown.addOption(EMBEDDING_CUSTOM, 'Custom…');

					const current = this.plugin.settings.embeddingModel;
					dropdown.setValue(knownEmbeddingIds.includes(current) ? current : EMBEDDING_CUSTOM);

					dropdown.onChange(async (value) => {
						if (value === EMBEDDING_CUSTOM) {
							if (embeddingCustomInput) {
								embeddingCustomInput.inputEl.disabled = false;
								embeddingCustomInput.inputEl.focus();
							}
							return;
						}
						embeddingCustomInput?.setValue('');
						if (embeddingCustomInput) embeddingCustomInput.inputEl.disabled = true;
						this.plugin.settings.embeddingModel = value;
						await this.plugin.saveSettings();
					});
				})
				.addText(text => {
					embeddingCustomInput = text;
					const current = this.plugin.settings.embeddingModel;
					const isCustom = !knownEmbeddingIds.includes(current);

					text
						.setPlaceholder('Custom model ID')
						.setValue(isCustom ? current : '')
						.onChange(async (value) => {
							const trimmed = value.trim();
							if (trimmed) {
								this.plugin.settings.embeddingModel = trimmed;
								await this.plugin.saveSettings();
							}
						});

					text.inputEl.disabled = !isCustom;
					text.inputEl.addClass('sgb-setting-input-wide');
				});

			// High confidence threshold
			new Setting(containerEl)
				.setName('Auto-merge threshold')
				.setDesc(`Similarity above this threshold will auto-merge (current: ${this.plugin.settings.resolutionThresholdHigh.toFixed(2)})`)
				.addSlider(slider => {
					slider
						.setLimits(0.85, 0.99, 0.01)
						.setValue(this.plugin.settings.resolutionThresholdHigh)
						.setDynamicTooltip()
						.onChange(async (value) => {
							this.plugin.settings.resolutionThresholdHigh = value;
							// Ensure low threshold is lower than high
							if (this.plugin.settings.resolutionThresholdLow >= value) {
								this.plugin.settings.resolutionThresholdLow = value - 0.05;
							}
							await this.plugin.saveSettings();
						});
				});

			// Low confidence threshold
			new Setting(containerEl)
				.setName('Verification threshold')
				.setDesc(`Similarity above this but below auto-merge will use LLM verification (current: ${this.plugin.settings.resolutionThresholdLow.toFixed(2)})`)
				.addSlider(slider => {
					slider
						.setLimits(0.70, 0.90, 0.01)
						.setValue(this.plugin.settings.resolutionThresholdLow)
						.setDynamicTooltip()
						.onChange(async (value) => {
							this.plugin.settings.resolutionThresholdLow = value;
							// Ensure high threshold is higher than low
							if (this.plugin.settings.resolutionThresholdHigh <= value) {
								this.plugin.settings.resolutionThresholdHigh = value + 0.05;
							}
							await this.plugin.saveSettings();
						});
				});

			// LLM verification toggle
			new Setting(containerEl)
				.setName('Enable verification')
				.setDesc('Use the model to verify ambiguous matches. Adds extra API calls but improves accuracy.')
				.addToggle(toggle => {
					toggle
						.setValue(this.plugin.settings.enableLLMVerification)
						.onChange(async (value) => {
							this.plugin.settings.enableLLMVerification = value;
							await this.plugin.saveSettings();
						});
				});

			// Compute embeddings button
			const embeddingsCount = this.plugin.graphCache.getEmbeddingsCount();
			const nodesCount = this.plugin.graphCache.getStats().nodes;
			const missingEmbeddings = nodesCount - embeddingsCount;

			new Setting(containerEl)
				.setName('Compute embeddings for existing nodes')
				.setDesc(`${embeddingsCount}/${nodesCount} nodes have embeddings.${missingEmbeddings > 0 ? ` ${missingEmbeddings} missing.` : ''}`)
				.addButton(button => {
					button
						.setButtonText(missingEmbeddings > 0 ? 'Compute Missing' : 'Recompute All')
						.onClick(async () => {
							await this.computeEmbeddings(missingEmbeddings > 0);
						});
				});

			// Clear resolution cache button
			const cacheSize = this.plugin.graphCache.getResolutionCacheSize();
			new Setting(containerEl)
				.setName('Clear resolution cache')
				.setDesc(`${cacheSize} cached resolutions. Clearing will re-resolve entities on next analysis.`)
				.addButton(button => {
					button
						.setButtonText('Clear cache')
						.setWarning()
						.onClick(async () => {
							this.plugin.graphCache.clearResolutionCache();
							await this.plugin.graphCache.flush();
							new Notice('Resolution cache cleared');
							this.refreshSettings();
						});
				});
		}

		// Vault analysis section
		new Setting(containerEl).setName('Vault analysis').setHeading();

		const vaultWarning = containerEl.createDiv({ cls: 'setting-item-description vault-analysis-warning' });
		vaultWarning.createEl('strong', { text: 'Warning:' });
		vaultWarning.appendText(' Analyzing the entire vault will:');
		const warningList = vaultWarning.createEl('ul');
		warningList.createEl('li', { text: 'Send changed eligible notes to your provider in chunks (can be expensive for large vaults)' });
		warningList.createEl('li', { text: 'Take a long time (approx. 10-15 seconds per note)' });
		warningList.createEl('li', { text: 'May hit rate limits depending on your API plan' });
		vaultWarning.createEl('em', { text: 'Already analyzed notes will be skipped unless changed.' });

		const vaultButtonContainer = containerEl.createDiv({ cls: 'vault-analysis-buttons' });

		const vaultSetting = new Setting(vaultButtonContainer)
			.setName('Analyze entire vault')
			.setDesc('Counts the new and changed notes first, then asks before sending them to your provider.');
		this.configureVaultAnalysisButton(vaultSetting, () => this.renderGraphStats(statsEl));

		new Setting(containerEl).setName('Imported projects').setHeading();
		for (const definition of this.getImportSettings()) {
			const setting = new Setting(containerEl).setName(definition.name).setDesc(definition.desc ?? '');
			definition.render?.(setting);
		}

		// Data Management section
		new Setting(containerEl).setName('Data management').setHeading();

		// Graph stats
		const statsEl = containerEl.createDiv({ cls: 'graph-stats' });
		this.renderGraphStats(statsEl);

		const copies = this.getBackupSetting();
		copies.render?.(new Setting(containerEl).setName(copies.name).setDesc(copies.desc ?? ''));

		// Clear graph button
		new Setting(containerEl)
			.setName('Clear graph data')
			.setDesc('Remove all nodes, edges, and analysis history. This cannot be undone.')
			.addButton(button => {
				button
					.setButtonText('Clear all data')
					.setWarning()
					.onClick(() => {
						const message = 'Are you sure you want to clear all graph data?\n\n' +
							'This will remove:\n' +
							'- All extracted nodes and relationships\n' +
							'- All note connections\n' +
							'- Analysis history (notes will be re-analyzed)\n\n' +
							'This action cannot be undone.';
						void new ConfirmModal(this.app, message, async () => {
							this.plugin.graphCache.clear();
							this.plugin.graphChanged();
							await this.plugin.graphCache.flush();
							await clearHashes(this.plugin);
							new Notice('Graph data cleared');
							this.renderGraphStats(statsEl);
						}).open();
					});
			});

		// Support section
		new Setting(containerEl).setName('Support').setHeading();

		new Setting(containerEl)
			.setName('Show what\'s new after updates')
			.setDesc('After a feature update, show what changed, once.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.showReleaseNotes)
					.onChange(async (value) => {
						this.plugin.settings.showReleaseNotes = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('Buy me a coffee')
			.setDesc('If you find this plugin useful, consider supporting its development!')
			.addButton(button => {
				button
					.setButtonText('Buy me a coffee')
					.setCta()
					.onClick(() => {
						window.open('https://buymeacoffee.com/junhewkkim', '_blank');
					});
			});
	}

	/**
	 * Vault write-back: the settings that let the plugin edit notes.
	 *
	 * Gated behind one master toggle and spelled out in detail, because this is
	 * the only part of the plugin that writes into a user's own files. The
	 * ownership contract is stated here so nobody has to discover it by finding
	 * their text replaced.
	 */
	private renderWritebackSection(containerEl: HTMLElement): void {
		new Setting(containerEl).setName('Vault write-back').setHeading();

		const intro = containerEl.createDiv({ cls: 'setting-item-description' });
		intro.appendText(
			'Mirror the knowledge graph into your vault as real Obsidian links, so it also shows up in the ' +
			'built-in graph view, in backlinks, and in the properties panel. Entity notes carry the aliases ' +
			'found by entity resolution, which is what lets Obsidian treat "ML" and "머신러닝" as one thing.'
		);

		new Setting(containerEl)
			.setName('Create entity notes')
			.setDesc('Write one note per entity, with its aliases, type and relationships.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.enableEntityNotes)
					.onChange(async (value) => {
						this.plugin.settings.enableEntityNotes = value;
						await this.plugin.saveSettings();
						this.display();
					});
			});

		if (!this.plugin.settings.enableEntityNotes) return;

		const ownership = containerEl.createDiv({ cls: 'setting-item-description' });
		ownership.createEl('strong', { text: 'What the plugin will edit:' });
		const ownershipList = ownership.createEl('ul');
		ownershipList.createEl('li', { text: 'In entity notes: the aliases, entity-type and sgb-id properties, and the text between the sgb managed markers. Anything you write outside those is kept.' });
		ownershipList.createEl('li', { text: 'In your own notes: nothing but the link property below. Your prose is never touched.' });

		new Setting(containerEl)
			.setName('Entity folder')
			.setDesc('Where entity notes live. Notes in this folder are never analyzed.')
			.addText(text => {
				text
					.setPlaceholder('Entities')
					.setValue(this.plugin.settings.entityFolder)
					.onChange(async (value) => {
						// Must go through normalizeFolder: "/" trims to a non-empty
						// string but names the vault root, which would scatter entity
						// notes among the user's own and leave them analyzable.
						this.plugin.settings.entityFolder = normalizeFolder(value) || 'Entities';
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('List relationships in entity notes')
			.setDesc('Add a Relationships section linking each entity to the ones it connects to, so entity-to-entity edges appear in the built-in graph.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.writeRelationshipsSection)
					.onChange(async (value) => {
						this.plugin.settings.writeRelationshipsSection = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName('Link notes to their entities')
			.setDesc('Add a property to each analyzed note listing the entities found in it.')
			.addToggle(toggle => {
				toggle
					.setValue(this.plugin.settings.enableRelatedWriteback)
					.onChange(async (value) => {
						this.plugin.settings.enableRelatedWriteback = value;
						await this.plugin.saveSettings();
						this.display();
					});
			});

		if (this.plugin.settings.enableRelatedWriteback) {
			new Setting(containerEl)
				.setName('Property name')
				.setDesc('The frontmatter property the plugin owns. It is replaced on every analysis.')
				.addText(text => {
					text
						.setPlaceholder('related')
						.setValue(this.plugin.settings.relatedPropertyName)
						.onChange(async (value) => {
							const clean = value.trim().replace(/:/g, '');
							this.plugin.settings.relatedPropertyName = clean || 'related';
							await this.plugin.saveSettings();
						});
				});
		}

		new Setting(containerEl)
			.setName('Write links for the whole vault')
			.setDesc('Apply the current graph to every analyzed note at once. No API calls.')
			.addButton(button => {
				const update = () => {
					if (isWritebackRunning()) button.setButtonText('Cancel').setWarning();
					else button.setButtonText('Write links').removeCta().setClass('mod-cta');
				};
				update();

				button.onClick(() => {
					if (isWritebackRunning()) {
						cancelWriteback();
						new Notice('Cancelling...');
						window.setTimeout(update, 1000);
						return;
					}

					const entities = this.plugin.graphCache.getAllNodes().filter(n => n.entityType !== 'NOTE').length;
					const message = `Write links for ${entities} entities into your vault?\n\n` +
						`This creates or updates notes in "${this.plugin.settings.entityFolder}"` +
						(this.plugin.settings.enableRelatedWriteback
							? `, and adds a "${this.plugin.settings.relatedPropertyName}" property to each analyzed note.`
							: '.');

					void new ConfirmModal(this.app, message, async () => {
						update();
						await writeLinksForVault(this.plugin);
						update();
					}).open();
				});
			});

		new Setting(containerEl)
			.setName('Remove written links')
			.setDesc('Take the link property back out of every note. Entity notes are left in place for you to delete.')
			.addButton(button => {
				button
					.setButtonText('Remove links')
					.setWarning()
					.onClick(() => {
						const message = `Remove the "${this.plugin.settings.relatedPropertyName}" property from every note in the vault?\n\n` +
							'Your prose is not touched, and the entity notes stay where they are.';
						void new ConfirmModal(this.app, message, async () => {
							await removeWrittenLinks(this.plugin);
						}).open();
					});
			});
	}

	private renderGraphStats(container: HTMLElement): void {
		container.empty();
		container.createEl('p', { cls: 'setting-item-description', text: this.describeGraphStats() });
	}

	private describeGraphStats(): string {
		const stats = this.plugin.graphCache.getStats();
		if (stats.nodes === 0) return 'No graph data yet. Analyze some notes to build your knowledge graph.';

		// Build label breakdown
		const labelCounts = Object.entries(stats.labels)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 5)
			.map(([label, count]) => `${count} ${label}`)
			.join(', ');
		return `Graph contains: ${stats.nodes} nodes, ${stats.edges} connections` +
			(labelCounts ? ` (${labelCounts})` : '');
	}

	private updateProviderSettings() {
		const currentProvider = this.plugin.settings.apiProvider;
		const providers: ApiProvider[] = ['claude', 'openai', 'gemini', 'deepseek', 'ollama'];

		for (const provider of providers) {
			const el = this.providerSettingsEls[provider];
			if (el) {
				el.toggle(provider === currentProvider);
			}
		}
	}

	/**
	 * Compute embeddings for existing nodes.
	 * @param onlyMissing If true, only compute for nodes without embeddings.
	 */
	private async computeEmbeddings(onlyMissing: boolean): Promise<void> {
		const nodes = this.plugin.graphCache.getAllNodes();
		const embeddingOptions = settingsToEmbeddingOptions(this.plugin.settings);

		// Filter nodes if only computing missing
		const nodesToProcess = onlyMissing
			? nodes.filter(n => !this.plugin.graphCache.hasEmbedding(n.id))
			: nodes;

		if (nodesToProcess.length === 0) {
			new Notice('All nodes already have embeddings');
			return;
		}

		const progressNotice = new Notice(`Computing embeddings: 0/${nodesToProcess.length}...`, 0);

		try {
			// Process in batches to avoid API limits
			const batchSize = 50;
			let processed = 0;

			for (let i = 0; i < nodesToProcess.length; i += batchSize) {
				const batch = nodesToProcess.slice(i, i + batchSize);
				const names = batch.map(n => n.properties.name);

				progressNotice.setMessage(`Computing embeddings: ${processed}/${nodesToProcess.length}...`);

				const embeddings = await getEmbeddings(embeddingOptions, names);

				for (let j = 0; j < batch.length; j++) {
					this.plugin.graphCache.setEmbedding(batch[j].id, embeddings[j]);
				}

				processed += batch.length;

				// Small delay between batches
				if (i + batchSize < nodesToProcess.length) {
					await new Promise(resolve => window.setTimeout(resolve, 100));
				}
			}

			// Save embeddings
			await this.plugin.graphCache.saveEmbeddings();

			progressNotice.hide();
			new Notice(`Computed embeddings for ${processed} nodes`);
			this.refreshSettings(); // Refresh to update counts

		} catch (error) {
			progressNotice.hide();
			console.error('Failed to compute embeddings:', error);
			new Notice(`Failed to compute embeddings: ${(error as Error).message}`);
		}
	}
}

/** "1 note", "1,204 notes". */
function count(n: number, noun: string): string {
	return `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
}

const TOKEN_STORAGE_TEXT: Record<TokenStorage, string> = {
	secret: 'Kept in Obsidian secret storage on this device.',
	local: 'Kept on this device, not synced.',
	settings: 'Kept in this plugin\'s data.json.',
};

async function copyText(text: string, what: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		new Notice(`${what} copied.`);
	} catch {
		new Notice(`Could not copy ${what.toLowerCase()}.`);
	}
}

function describeMcpStatus(status: McpStatus): string {
	switch (status.state) {
		case 'running':
			return `Running at http://127.0.0.1:${status.port}/mcp`;
		case 'starting':
			return 'Starting…';
		case 'error':
			return status.message;
		case 'unsupported':
			return 'Not available on this device.';
		default:
			return 'Stopped.';
	}
}
