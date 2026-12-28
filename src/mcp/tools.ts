/**
 * The MCP tool surface: six read-only tools over the query engine.
 *
 * Agents already have grep; these give them what grep cannot: resolved
 * wikilinks and backlinks, extracted entities with typed relations and the
 * note each relation came from, and graph-aware ranking.
 *
 * With graph writes on, three more let the agent build the graph itself:
 * find notes waiting for analysis, read one with the extraction rules, and
 * submit what it extracted.
 */
import { EXTRACT_SCHEMA } from '../dreaming/questions';
import { CLAIM_KINDS, MAX_CLAIMS } from '../graph/synthesis';
import type { QueryEngine } from '../query/engine';
import type { NotFound } from '../query/types';
import { EXTRACTION_ENTITY_TYPES } from '../types';
import type { GraphWriter } from './graph-writer';
import type { ToolDefinition, ToolRegistry, ToolResult } from './protocol';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Adds data without overwriting or removing it. */
const ADDITIVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** Replaces or merges extracted data. Notes themselves are never changed. */
const REPLACING = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

const ENTITY_TYPES_PARAM = {
	type: 'array',
	items: { type: 'string' },
	description: 'Only these entity types, e.g. ["PERSON", "CONCEPT"]. See graph_overview for the types in use.',
};

export const TOOL_DEFINITIONS: ToolDefinition[] = [
	{
		name: 'search',
		title: 'Search notes and entities',
		description:
			'Search the Obsidian vault. Ranks notes by text match and by closeness in the knowledge graph, so notes ' +
			'about a matched entity rank even when they do not contain the query words. Handles Korean particles. ' +
			'Each note result lists matched words and the entities connecting it to the query. Start here.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Words, a concept, or an entity name.' },
				limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Results per section (default 10).' },
				mode: { type: 'string', enum: ['both', 'notes', 'entities'], description: 'What to return (default both).' },
				entity_types: ENTITY_TYPES_PARAM,
				folder: { type: 'string', description: 'Only notes under this vault folder.' },
				around: { type: 'string', description: 'Also rank by closeness to this entity id or note path.' },
			},
			required: ['query'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'get_entity',
		title: 'Get an entity',
		description:
			'An entity from the knowledge graph by id, name, or alias: type, description, aliases, the notes it was ' +
			'extracted from, and its relations in both directions with the note each relation came from.',
		inputSchema: {
			type: 'object',
			properties: {
				entity: { type: 'string', description: 'Entity id (e.g. "concept:transformer"), name, or alias.' },
			},
			required: ['entity'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'get_note',
		title: 'Get a note',
		description:
			'A note by vault path or [[link text]]: tags, aliases, outgoing links, backlinks, the entities it mentions, ' +
			'and other notes sharing those entities. Set include_content to also get its text.',
		inputSchema: {
			type: 'object',
			properties: {
				note: { type: 'string', description: 'Vault-relative path (e.g. "Projects/Plan.md") or link text.' },
				include_content: { type: 'boolean', description: 'Include the note text (default false).' },
				max_chars: { type: 'integer', minimum: 200, maximum: 100000, description: 'Cap on returned text (default 20000).' },
			},
			required: ['note'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'neighbors',
		title: 'Related entities',
		description:
			'Entities within a few relation hops of an entity, each with the path of relation verbs that reaches it.',
		inputSchema: {
			type: 'object',
			properties: {
				entity: { type: 'string', description: 'Entity id, name, or alias.' },
				hops: { type: 'integer', minimum: 1, maximum: 3, description: 'How far to walk (default 1).' },
				direction: { type: 'string', enum: ['both', 'out', 'in'], description: 'Follow relations out of, into, or both (default both).' },
				relation: { type: 'string', description: 'Only relations whose verb contains this text.' },
				entity_types: ENTITY_TYPES_PARAM,
				include_notes: { type: 'boolean', description: 'Also list the notes that mention the entity.' },
				limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum results (default 50).' },
			},
			required: ['entity'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'find_path',
		title: 'How two things connect',
		description:
			'Shortest connection between two entities or notes. Tries entity relations first, then goes through notes ' +
			'(mentions and wikilinks). Each step names the relation and its source note.',
		inputSchema: {
			type: 'object',
			properties: {
				from: { type: 'string', description: 'Entity id/name/alias or note path.' },
				to: { type: 'string', description: 'Entity id/name/alias or note path.' },
				max_hops: { type: 'integer', minimum: 1, maximum: 6, description: 'Longest path to consider (default 4).' },
				through_notes: { type: 'boolean', description: 'Allow paths through notes (default true).' },
			},
			required: ['from', 'to'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'graph_overview',
		title: 'Graph overview',
		description:
			'Size and shape of the knowledge graph: note and entity counts, entity types, the most central entities, and ' +
			'the most common relation verbs. Useful first call to learn what the vault is about.',
		inputSchema: { type: 'object', additionalProperties: false },
		annotations: READ_ONLY,
	},
];

const EXTRACTION_INPUT = {
	type: 'object',
	properties: {
		note: { type: 'string', description: 'The note, as get_extraction_task returned it.' },
		hash: { type: 'string', description: 'The hash get_extraction_task returned.' },
		entities: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					name: { type: 'string', description: 'Canonical name, 1-4 words.' },
					entity_type: { type: 'string', enum: [...EXTRACTION_ENTITY_TYPES] },
					description: { type: 'string', description: 'One short sentence, or empty.' },
				},
				required: ['name', 'entity_type'],
				additionalProperties: false,
			},
		},
		relationships: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					source: { type: 'string', description: 'Name of an entity in this submission.' },
					target: { type: 'string', description: 'Name of an entity in this submission.' },
					relationship: { type: 'string', description: 'Short active verb of 1-3 words, e.g. "develops". Not a clause.' },
					description: { type: 'string', description: 'Brief context, or empty.' },
				},
				required: ['source', 'target', 'relationship'],
				additionalProperties: false,
			},
		},
	},
	required: ['note', 'hash', 'entities', 'relationships'],
	additionalProperties: false,
};

export const WRITE_TOOL_DEFINITIONS: ToolDefinition[] = [
	{
		name: 'notes_to_analyze',
		title: 'Notes waiting for analysis',
		description:
			'Notes that are new or changed since they were last added to the knowledge graph. Take each through ' +
			'get_extraction_task and submit_extraction.',
		inputSchema: {
			type: 'object',
			properties: {
				limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Notes to list (default 20).' },
				folder: { type: 'string', description: 'Only notes under this vault folder.' },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'get_extraction_task',
		title: 'Get a note to extract from',
		description:
			'A note\'s text, the rules for extracting entities and relationships from it, existing entity names to ' +
			'reuse, and a hash to pass back to submit_extraction.',
		inputSchema: {
			type: 'object',
			properties: {
				note: { type: 'string', description: 'Vault-relative path, as notes_to_analyze lists it.' },
				max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Cap on returned text (default 40000).' },
			},
			required: ['note'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'submit_extraction',
		title: 'Add a note\'s entities to the graph',
		description:
			'Save the entities and relationships you extracted from a note into the knowledge graph. Refused if the ' +
			'note changed after get_extraction_task. Items that break the rules are dropped and listed in the result.',
		inputSchema: EXTRACTION_INPUT,
		annotations: ADDITIVE,
	},
];

/** Tools that combine entities, behind the Dreaming setting. */
export const MERGE_TOOL_DEFINITIONS: ToolDefinition[] = [
	{
		name: 'list_entities',
		title: 'List entities by use',
		description:
			'Entities by how many notes mention them, plus groups spelled the same apart from case, spaces or punctuation. ' +
			'For finding one thing recorded under several names, such as a name in two languages.',
		inputSchema: {
			type: 'object',
			properties: {
				min_notes: { type: 'integer', minimum: 1, description: 'Only entities in at least this many notes (default 2).' },
				limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Entities to list (default 200).' },
				offset: { type: 'integer', minimum: 0, description: 'Where to continue, from next_offset.' },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'merge_entities',
		title: 'Merge entities that are the same thing',
		description:
			'Merge entities that are one thing under several names. Relationships and sources move to the kept entity and ' +
			'the merged name becomes its alias. Do not merge different versions, a part and its whole, a person and their ' +
			'work, a broader and a narrower concept, or legal and technical terms that are only similar. Check with get_entity when unsure. Send all merges in one call: ' +
			'the user can undo only the latest call. Only when the user asks to clean up duplicates.',
		inputSchema: {
			type: 'object',
			properties: {
				merges: {
					type: 'array',
					minItems: 1,
					maxItems: 200,
					items: {
						type: 'object',
						properties: {
							merge: { type: 'string', description: 'Id of the entity to merge away.' },
							into: { type: 'string', description: 'Id of the entity to keep.' },
						},
						required: ['merge', 'into'],
						additionalProperties: false,
					},
				},
			},
			required: ['merges'],
			additionalProperties: false,
		},
		annotations: REPLACING,
	},
];

/** Dreaming: comparing each entity's notes. Listed with the tools above, behind the same setting. */
export const DREAM_TOOL_DEFINITIONS: ToolDefinition[] = [
	{
		name: 'next_old_note',
		title: 'Get a note to extract afresh',
		description:
			'The next question about a note whose relations came from an extraction before 0.11.0, with the rules and the text. Answer it ' +
			'with replace_old_note, which returns the question after it. Only when the user asks for dreaming.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: READ_ONLY,
	},
	{
		name: 'replace_old_note',
		title: 'Answer a question about an old note',
		description:
			'Send what you extracted for the question from next_old_note; the reply holds the next question. Each note takes at least ' +
			'two. When a note is complete, the new result takes the place of its old one; the user\'s own corrections stay.',
		inputSchema: {
			type: 'object',
			properties: { task_id: { type: 'string', description: 'The task_id of the question.' }, ...EXTRACT_SCHEMA.properties },
			required: ['task_id', 'parts'],
			additionalProperties: false,
		},
		annotations: REPLACING,
	},
	{
		name: 'dream_topics',
		title: 'Entities to look back over',
		description:
			'Entities found in several notes whose notes have not been compared yet, or have changed since. Take each through ' +
			'get_dream_task and save_dream. Only when the user asks for dreaming.',
		inputSchema: {
			type: 'object',
			properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Entities to list (default 20).' } },
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'get_dream_task',
		title: 'Get an entity and its notes to compare',
		description:
			'One entity with its relations in the graph, the text of every note it appears in, any earlier synthesis, the rules, ' +
			'and a task_id to pass to save_dream.',
		inputSchema: {
			type: 'object',
			properties: {
				entity: { type: 'string', description: 'Entity id from dream_topics.' },
				max_chars: { type: 'integer', minimum: 5000, maximum: 200000, description: 'Cap on note text in all (default 60000). Long notes are cut to the parts that name the entity.' },
			},
			required: ['entity'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'save_dream',
		title: 'Save a synthesis and corrections',
		description:
			'Save what comparing the entity\'s notes showed, in place of its earlier synthesis, and correct relations its notes do ' +
			'not support. Every quote is checked against the note; nothing is saved if one is not there word for word.',
		inputSchema: {
			type: 'object',
			properties: {
				entity: { type: 'string', description: 'Entity id.' },
				task_id: { type: 'string', description: 'The task_id from get_dream_task.' },
				summary: { type: 'string', description: 'One or two sentences that restate the claims. Empty if there are none.' },
				claims: {
					type: 'array',
					maxItems: MAX_CLAIMS,
					items: {
						type: 'object',
						properties: {
							kind: { type: 'string', enum: [...CLAIM_KINDS] },
							claim: { type: 'string' },
							sources: {
								type: 'array',
								items: {
									type: 'object',
									properties: {
										note: { type: 'string', description: 'Path of the note.' },
										quote: { type: 'string', description: 'Words copied exactly from that note, 10 to 400 characters.' },
									},
									required: ['note', 'quote'],
									additionalProperties: false,
								},
							},
						},
						required: ['kind', 'claim', 'sources'],
						additionalProperties: false,
					},
				},
				corrections: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							relation: { type: 'string', description: 'Relation id from the task.' },
							note: { type: 'string', description: 'The note this relation was taken from.' },
							verb: { type: 'string', description: 'The right verb, 1 to 3 words.' },
							reverse: { type: 'boolean', description: 'True to swap the two ends.' },
							quote: { type: 'string', description: 'Words copied exactly from that note that show what is true.' },
						},
						required: ['relation', 'note', 'quote'],
						additionalProperties: false,
					},
				},
			},
			required: ['entity', 'task_id', 'summary', 'claims'],
			additionalProperties: false,
		},
		annotations: REPLACING,
	},
];

/** Syntheses sent with one search. */
const MAX_SYNTHESES = 2;

const PDF_TOOL: ToolDefinition = {
	name: 'pdf_to_markdown',
	title: 'Convert a PDF article to Markdown',
	description: 'Extract the text of a PDF already in this vault. Creates a Markdown note beside it with page links and returns the new note path and any pages without extractable text. Use only when the user asks to convert a PDF.',
	inputSchema: {
		type: 'object',
		properties: { pdf: { type: 'string', description: 'Exact vault-relative path of the PDF, such as Papers/Study.pdf.' } },
		required: ['pdf'],
		additionalProperties: false,
	},
	annotations: ADDITIVE,
};

/**
 * The query tools and any write tools the user enabled. Permissions are checked per request.
 */
export function createToolRegistry(
	engine: QueryEngine,
	writer?: GraphWriter,
	pdfConversion?: { enabled(): boolean; convert(path: string): Promise<unknown> },
): ToolRegistry {
	const handlers: Record<string, (args: Args) => Promise<unknown>> = {
		search: async args => {
			await ready(engine);
			const found = await engine.search(args.string('query', true), {
				limit: args.int('limit'),
				mode: args.oneOf('mode', ['both', 'notes', 'entities'] as const),
				types: args.strings('entity_types'),
				pathPrefix: args.string('folder'),
				seed: args.string('around'),
			});
			// Agents answer from search and seldom look an entity up, so what dreaming found comes along.
			const syntheses = [];
			for (const { id, name } of found.entities.filter(entity => entity.synthesis).slice(0, MAX_SYNTHESES)) {
				const synthesis = await engine.synthesis(id);
				if (!synthesis) continue;
				syntheses.push({
					entity: id, name, ...synthesis,
					claims: synthesis.claims.map(({ kind, claim, sources }) => ({ kind, claim, notes: [...new Set(sources.map(source => source.note))] })),
				});
			}
			return {
				...found,
				entities: found.entities.map(entity => ({ ...entity, synthesis: undefined })),
				...(syntheses.length ? { syntheses } : {}),
			};
		},
		get_entity: async args => {
			const entity = engine.getEntity(args.string('entity', true));
			if ('error' in entity) return entity;
			writer?.dreamer.used(entity.id);
			const synthesis = await engine.synthesis(entity.id);
			return synthesis ? { ...entity, synthesis } : entity;
		},
		get_note: async args => {
			await ready(engine);
			return engine.getNote(args.string('note', true), {
				includeContent: args.bool('include_content'),
				maxChars: args.int('max_chars'),
			});
		},
		neighbors: async args => engine.neighbors(args.string('entity', true), {
			hops: args.int('hops'),
			direction: args.oneOf('direction', ['both', 'out', 'in'] as const),
			relation: args.string('relation'),
			types: args.strings('entity_types'),
			includeNotes: args.bool('include_notes'),
			limit: args.int('limit'),
		}),
		find_path: async args => engine.findPath(args.string('from', true), args.string('to', true), {
			maxHops: args.int('max_hops'),
			throughNotes: args.bool('through_notes'),
		}),
		graph_overview: async () => engine.overview(),
	};

	const writeHandlers: Record<string, (args: Args, writer: GraphWriter) => Promise<unknown>> = {
		notes_to_analyze: async (args, w) => w.pending({ limit: args.int('limit'), folder: args.string('folder') }),
		get_extraction_task: async (args, w) => w.task(args.string('note', true), { maxChars: args.int('max_chars') }),
		submit_extraction: async (args, w) => w.submit(
			args.string('note', true),
			args.string('hash', true),
			args.list('entities'),
			args.list('relationships')
		),
		list_entities: async (args, w) => w.entities({ minNotes: args.int('min_notes'), limit: args.int('limit'), offset: args.int('offset') }),
		merge_entities: async (args, w) => w.merge(args.list('merges')),
		next_old_note: async (_args, w) => w.renewals.next(),
		replace_old_note: async (args, w) => w.renewals.save(args.string('task_id', true), args.list('parts')),
		dream_topics: async (args, w) => w.dreamer.topics(args.int('limit')),
		get_dream_task: async (args, w) => w.dreamer.task(args.string('entity', true), args.int('max_chars')),
		save_dream: async (args, w) => w.dreamer.save(
			args.string('entity', true), args.string('task_id', true), args.string('summary'), args.list('claims'), args.has('corrections') ? args.list('corrections') : []
		),
	};

	return {
		list: () => [
			...TOOL_DEFINITIONS,
			...(writer?.enabled ? WRITE_TOOL_DEFINITIONS : []),
			...(writer?.canReplace ? [...MERGE_TOOL_DEFINITIONS, ...DREAM_TOOL_DEFINITIONS] : []),
			...(pdfConversion?.enabled() ? [PDF_TOOL] : []),
		],
		call(name, rawArgs) {
			const handler = Object.prototype.hasOwnProperty.call(handlers, name) ? handlers[name] : undefined;
			if (handler) return run(() => handler(new Args(rawArgs)));
			const write = Object.prototype.hasOwnProperty.call(writeHandlers, name) ? writeHandlers[name] : undefined;
			if ([...MERGE_TOOL_DEFINITIONS, ...DREAM_TOOL_DEFINITIONS].some(tool => tool.name === name) && !writer?.canReplace) return undefined;
			if (write && writer?.enabled) return run(() => write(new Args(rawArgs), writer));
			if (name === PDF_TOOL.name && pdfConversion?.enabled()) {
				return run(() => pdfConversion.convert(new Args(rawArgs).string('pdf', true)));
			}
			return undefined;
		},
	};
}

async function ready(engine: QueryEngine): Promise<void> {
	await engine.ensureIndexed();
	await engine.settle();
}

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
	try {
		const value = await fn();
		if (isNotFound(value)) {
			return {
				content: [{ type: 'text', text: JSON.stringify(value) }],
				structuredContent: value as unknown as Record<string, unknown>,
				isError: true,
			};
		}
		return {
			content: [{ type: 'text', text: JSON.stringify(value) }],
			structuredContent: value as Record<string, unknown>,
		};
	} catch (e) {
		// Argument problems are tool errors, so the model can correct and retry.
		const message = e instanceof ArgumentError ? e.message : `Tool failed: ${e instanceof Error ? e.message : String(e)}`;
		return { content: [{ type: 'text', text: message }], isError: true };
	}
}

function isNotFound(value: unknown): value is NotFound {
	return !!value && typeof value === 'object' && 'error' in value && typeof (value as NotFound).error === 'string';
}

class ArgumentError extends Error {}

/** Typed access to tool arguments, rejecting wrong types with a useful message. */
class Args {
	constructor(private readonly raw: Record<string, unknown>) {}

	has(key: string): boolean {
		return this.raw[key] !== undefined && this.raw[key] !== null;
	}

	string(key: string, required: true): string;
	string(key: string, required?: false): string | undefined;
	string(key: string, required = false): string | undefined {
		const value = this.raw[key];
		if (value === undefined || value === null) {
			if (required) throw new ArgumentError(`"${key}" is required.`);
			return undefined;
		}
		if (typeof value !== 'string') throw new ArgumentError(`"${key}" must be a string.`);
		return value;
	}

	int(key: string): number | undefined {
		const value = this.raw[key];
		if (value === undefined || value === null) return undefined;
		if (typeof value !== 'number' || !Number.isFinite(value)) throw new ArgumentError(`"${key}" must be a number.`);
		return Math.floor(value);
	}

	bool(key: string): boolean | undefined {
		const value = this.raw[key];
		if (value === undefined || value === null) return undefined;
		if (typeof value !== 'boolean') throw new ArgumentError(`"${key}" must be true or false.`);
		return value;
	}

	strings(key: string): string[] | undefined {
		const value = this.raw[key];
		if (value === undefined || value === null) return undefined;
		if (typeof value === 'string') return [value];
		if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
			throw new ArgumentError(`"${key}" must be a list of strings.`);
		}
		return value as string[];
	}

	/** A required list; its items are checked by whoever uses them. */
	list(key: string): unknown[] {
		const value = this.raw[key];
		if (value === undefined || value === null) throw new ArgumentError(`"${key}" is required.`);
		if (!Array.isArray(value)) throw new ArgumentError(`"${key}" must be a list.`);
		return value;
	}

	oneOf<T extends string>(key: string, allowed: readonly T[]): T | undefined {
		const value = this.string(key);
		if (value === undefined) return undefined;
		if (!(allowed as readonly string[]).includes(value)) {
			throw new ArgumentError(`"${key}" must be one of: ${allowed.join(', ')}.`);
		}
		return value as T;
	}
}
