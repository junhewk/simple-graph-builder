import { Modal, Notice, Setting } from 'obsidian';
import { getNodeEntityType, isNoteNode, normalizeKey } from '../types';
import type { OntologyNode } from '../types';
import { mergeEntity, possibleDuplicates, previewEntityMerge, undoEntityMerge } from '../graph/entity-merge';
import { getAnalysisEligibility } from '../analysis/exclusions';
import type SimpleGraphBuilderPlugin from '../main';

const undoing = new WeakSet<SimpleGraphBuilderPlugin>();

export async function undoMerge(plugin: SimpleGraphBuilderPlugin): Promise<void> {
	if (undoing.has(plugin)) return;
	undoing.add(plugin);
	try {
		const undo = await undoEntityMerge(plugin);
		if (!undo) { new Notice('There is no entity merge to undo.'); return; }
		await plugin.refreshEntityViews(undo.targetId, undo.sourceId);
		new Notice(`Restored “${undo.sourceName}” and “${undo.targetName}”.`);
	} catch (error) {
		const undo = plugin.graphCache.getEntityMergeUndo();
		if (undo?.unavailableReason) await plugin.refreshEntityViews(undo.targetId, undo.targetId);
		new Notice(error instanceof Error ? error.message : String(error));
	} finally { undoing.delete(plugin); }
}

/** Search/pick first, then explicit side-by-side comparison and confirmation. */
export class EntityMergeModal extends Modal {
	private busy = false;
	private releaseRefresh?: () => void;
	constructor(
		private readonly plugin: SimpleGraphBuilderPlugin,
		private source: OntologyNode,
		private target?: OntologyNode,
		private readonly pickOnGraph?: () => void,
	) { super(plugin.app); }

	onOpen(): void {
		this.releaseRefresh = this.plugin.graphChanges.hold();
		this.setTitle('Merge entity'); this.render();
	}
	onClose(): void { this.contentEl.empty(); this.releaseRefresh?.(); }

	private render(): void {
		const el = this.contentEl;
		el.empty(); el.addClass('entity-merge-modal');
		if (this.target) { this.compare(); return; }
		el.createEl('p', { text: `Choose the entity that “${this.source.properties.name}” will merge into.` });
		const results = el.createDiv({ cls: 'entity-search-results' });
		const show = (query: string) => {
			results.empty();
			const value = normalizeKey(query);
			const matches = value ? this.plugin.graphCache.getAllNodes().filter(node => node.id !== this.source.id && !isNoteNode(node) &&
				[node.properties.name, ...(node.properties.aliases ?? [])].some(name => normalizeKey(name).includes(value))).slice(0, 30)
				: possibleDuplicates(this.plugin.graphCache, this.source);
			results.createEl('p', { cls: 'search-hint', text: value ? `${matches.length} matching ${matches.length === 1 ? 'entity' : 'entities'}` : 'Possible duplicates (names only; compare their meanings)' });
			for (const node of matches) {
				const button = results.createEl('button', { cls: 'entity-search-result' });
				button.createSpan({ text: node.properties.name, cls: 'entity-name' });
				button.createSpan({ text: `${getNodeEntityType(node)} · ${this.relationCount(node)} relations`, cls: 'entity-label' });
				button.createSpan({ text: `Aliases: ${(node.properties.aliases ?? []).join(', ') || 'None'}`, cls: 'alias-preview' });
				button.addEventListener('click', () => { this.target = node; this.render(); });
			}
		};
		const search = new Setting(el).setName('Search for target entity').addSearch(field => {
			field.setPlaceholder('Name or alias…').onChange(show);
			window.setTimeout(() => field.inputEl.focus(), 0);
		});
		el.insertBefore(search.settingEl, results);
		show('');
		new Setting(el)
			.addButton(button => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton(button => button.setButtonText('Pick on graph').setDisabled(!this.pickOnGraph).onClick(() => { this.close(); this.pickOnGraph?.(); }));
	}

	private relationCount(node: OntologyNode): number {
		return new Set(this.plugin.graphCache.getConnectedEdges(node.id).filter(edge => {
			const other = this.plugin.graphCache.getNodeById(edge.source === node.id ? edge.target : edge.source);
			return other && !isNoteNode(other);
		}).map(edge => edge.id)).size;
	}

	private entity(parent: HTMLElement, node: OntologyNode, label: string): void {
		const section = parent.createDiv({ cls: 'entity-merge-entity' });
		section.createEl('h3', { text: label });
		section.createEl('h4', { text: node.properties.name });
		section.createEl('p', { text: `${getNodeEntityType(node)} · ${this.relationCount(node)} relations` });
		section.createEl('p', { text: node.properties.description || 'No description.' });
		section.createEl('p', { text: `Aliases: ${(node.properties.aliases ?? []).join(', ') || 'None'}` });
		const notes = node.sourceNotes.filter(path => this.plugin.querySource.isVisible(path));
		const details = section.createEl('details');
		details.createEl('summary', { text: `Source notes (${notes.length})` });
		for (const path of notes) {
			const link = details.createEl('button', { text: path });
			link.addEventListener('click', () => {
				const file = this.app.vault.getMarkdownFiles().find(item => item.path.normalize('NFC') === path.normalize('NFC'));
				if (file && getAnalysisEligibility(this.plugin, file).status === 'allowed') void this.app.workspace.openLinkText(file.path, '', 'tab');
			});
		}
	}

	private compare(): void {
		const target = this.target!;
		const compare = this.contentEl.createDiv({ cls: 'entity-merge-compare' });
		this.entity(compare, this.source, 'Merge this entity');
		this.entity(compare, target, 'Keep this entity');
		const preview = previewEntityMerge(this.plugin.graphCache, this.source.id, target.id);
		this.contentEl.createEl('p', { cls: 'merge-preview', text: `“${this.source.properties.name}” becomes an alias of “${target.properties.name}”; ${preview.moved} ${preview.moved === 1 ? 'relation moves' : 'relations move'}; ${preview.duplicates} duplicate ${preview.duplicates === 1 ? 'relation combines' : 'relations combine'}.` });
		if (preview.selfLoops) this.contentEl.createEl('p', { text: `${preview.selfLoops} ${preview.selfLoops === 1 ? 'relation' : 'relations'} will point back to the surviving entity. The evidence will be kept.` });
		if (getNodeEntityType(this.source) !== getNodeEntityType(target)) this.contentEl.createEl('p', { cls: 'mod-warning', text: 'These entity types differ. The surviving entity keeps its type. Check that both names mean the same concept.' });
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText('Choose another').setDisabled(this.busy).onClick(() => { this.target = undefined; this.render(); }))
			.addButton(button => button.setButtonText('Swap survivor').setDisabled(this.busy).onClick(() => { [this.source, this.target] = [target, this.source]; this.render(); }));
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText('Cancel').setDisabled(this.busy).onClick(() => this.close()))
			.addButton(button => button.setButtonText(this.busy ? 'Merging…' : 'Confirm merge').setCta().setDisabled(this.busy).onClick(() => void this.apply()));
	}

	private async apply(): Promise<void> {
		if (this.busy || !this.target) return;
		this.busy = true; this.render();
		try {
			await mergeEntity(this.plugin, this.source.id, this.target.id);
			await this.plugin.refreshEntityViews(this.source.id, this.target.id);
			new Notice(`Merged “${this.source.properties.name}” into “${this.target.properties.name}”. Undo merge is in the inspector.`);
			this.close();
		} catch (error) {
			new Notice(error instanceof Error ? error.message : String(error));
			await this.plugin.refreshEntityViews(this.source.id, this.target.id);
		} finally { this.busy = false; if (this.contentEl.isConnected) this.render(); }
	}
}
