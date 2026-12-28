/**
 * Which entities might be one thing under two names. Spelling picks the pairs,
 * across the whole graph. It cannot tell that 오픈AI is OpenAI, so for names in
 * another script the model first gives the other names they go by, and those are
 * looked up here. The model then says of each pair whether it is the same.
 */
import { pairKey } from '../graph/dream-journal';
import { getNodeEntityType, normalizeKey, type OntologyNode } from '../types';

const squeeze = (name: string): string => normalizeKey(name).replace(/[\s\p{Pd}\p{Pc}\p{Po}\p{Pi}\p{Pf}\p{Ps}\p{Pe}]+/gu, '');
const singular = (key: string): string => (/[a-z]{4,}s$/.test(key) && !/(ss|us|is)$/.test(key) ? key.replace(/ies$/, 'y').replace(/s$/, '') : key);
const isAcronym = (text: string): boolean => /^[A-Z][A-Z0-9-]{1,7}$/.test(text);
const isHangul = (text: string): boolean => /\p{Script=Hangul}/u.test(text);

/** The spellings a name goes by: without punctuation or plural, and each side of "Name (NAME)". */
function spellings(name: string): string[] {
	const keys = [name];
	const [, outer, inner] = /^(.+?)\s*[(（]([^()（）]+)[)）]\s*$/.exec(name) ?? [];
	// "Mercury (planet)" says which one is meant; only another name for it counts.
	if (outer && (isAcronym(inner.trim()) || isHangul(outer) !== isHangul(inner))) keys.push(outer, inner);
	return keys.map(squeeze).map(singular).filter(key => key.length >= 2);
}

function initials(name: string): string | undefined {
	const words = name.split(/[\s-]+/).filter(word => /^\p{L}/u.test(word) && !/^(of|the|and|for|in|on|to|a|an)$/i.test(word));
	if (words.length >= 2 && words.every(word => /^[A-Za-z]/.test(word))) return words.map(word => word[0]).join('').toLowerCase();
}

/** Names spelling alone cannot match with an English one. */
export const needsOtherNames = (name: string): boolean => /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(name);

/** Pairs to ask about, the entity to keep second. `otherNames` are those a model gave, by name. */
export function duplicatePairs(nodes: readonly OntologyNode[], apart: ReadonlySet<string>, otherNames: Readonly<Record<string, string[]>> = {}): [OntologyNode, OntologyNode][] {
	const groups = new Map<string, Set<OntologyNode>>();
	const add = (key: string, node: OntologyNode) => {
		const group = groups.get(key);
		if (group) group.add(node);
		else groups.set(key, new Set([node]));
	};
	const acronyms = new Set<string>();
	for (const node of nodes) {
		for (const name of [node.properties.name, ...(node.properties.aliases ?? [])]) {
			for (const key of spellings(name)) add(key, node);
			if (isAcronym(name.trim())) acronyms.add(squeeze(name));
		}
	}
	for (const node of nodes) {
		const key = initials(node.properties.name);
		if (key && acronyms.has(key)) add(key, node);
	}
	// Only onto a name some entity has: two guesses that agree prove nothing.
	const held = new Set(groups.keys());
	for (const node of nodes) {
		for (const name of otherNames[node.properties.name] ?? []) {
			for (const key of spellings(name)) if (held.has(key)) add(key, node);
		}
	}
	const pairs = new Map<string, [OntologyNode, OntologyNode]>();
	for (const group of groups.values()) {
		if (group.size < 2) continue;
		const [keep, ...others] = [...group].sort((a, b) => b.sourceNotes.length - a.sourceNotes.length ||
			Number(getNodeEntityType(b) !== 'CONCEPT') - Number(getNodeEntityType(a) !== 'CONCEPT') || a.id.localeCompare(b.id));
		for (const other of others) {
			const key = pairKey(other.id, keep.id);
			if (!apart.has(key) && !pairs.has(key)) pairs.set(key, [other, keep]);
		}
	}
	return [...pairs.values()];
}
