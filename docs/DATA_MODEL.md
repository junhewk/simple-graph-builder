# Data Model

## Why a lightweight ontology?

Traditional knowledge graphs often require complex schemas with dozens of entity and relationship types, making them difficult to maintain and query. Simple Graph Builder takes a different approach:

- **10 Fixed Entity Types**: PERSON, ORGANIZATION, CONCEPT, PROJECT, TOOL, EVENT, PLACE, DOCUMENT, METHOD, TOPIC - covering all common knowledge domains
- **Free-form Relationship Verbs**: Express relationships naturally with active verbs like "develops", "uses", "causes", "cites"
- **Detail Property**: Each relationship includes a `detail` field for nuanced descriptions without schema explosion

This design provides **structured entity classification with expressive relationships**, making it easy to build, query, and maintain your personal knowledge graph.

## Entity Types (10 Fixed Types)
The LLM must classify each entity into one of these types:

| Type | Description | Examples |
|------|-------------|----------|
| `PERSON` | People, individuals | Authors, researchers, team members |
| `ORGANIZATION` | Companies, institutions | Google, MIT, research labs |
| `CONCEPT` | Ideas, theories, principles | Machine learning, API design |
| `PROJECT` | Projects, products, initiatives | Obsidian, GraphRAG |
| `TOOL` | Software, hardware, instruments | Python, VS Code, Docker |
| `EVENT` | Meetings, conferences, milestones | NeurIPS 2024, sprint review |
| `PLACE` | Locations, venues, geography | San Francisco, AWS us-east-1 |
| `DOCUMENT` | Papers, books, articles, notes | "Attention Is All You Need" |
| `METHOD` | Techniques, approaches, workflows | Agile, TDD, fine-tuning |
| `TOPIC` | Subjects, themes, fields, domains | NLP, distributed systems |

One further type, `NOTE`, is created by the plugin rather than the LLM. Each
analyzed note becomes a `NOTE` node that `mentions` the entities extracted from
it and `links to` the notes it wikilinks, which is what ties separate notes into
one graph. Turn them off with **Show note nodes** for an entity-only view.

## Relationships (Free-form Verbs)
Relationships are expressed as active verbs describing how entities relate:

| Verb Examples | Meaning |
|--------------|---------|
| `develops`, `creates`, `builds` | Creation, authorship |
| `uses`, `applies`, `implements` | Usage, application |
| `causes`, `leads to`, `enables` | Causality, dependency |
| `contains`, `includes`, `has` | Composition, membership |
| `cites`, `references`, `based on` | Citation, source |
| `relates to`, `similar to` | General association |

Each relationship also includes an optional `detail` field for additional context.

A relationship can have multiple supporting notes. Each new contribution
stores the note path and body hash. A successful built-in analysis of a full
note refreshes that note's relationship contributions and keeps evidence from
other notes and imports. Truncated notes and
`submit_extraction` only add, because they can cover only part of a note. Old edges keep their
recorded source and gain evidence as notes are analyzed or reviewed.

What [dreaming](AGENT_ACCESS.md#dreaming) writes is kept on the entity, in
`properties.synthesis`: a summary, claims with quotes and their notes, and the
body hash of every note compared. Older plugin versions leave it alone.
The optional top-level `dreaming` record in `data.json` holds the pairs of
entities dreaming found to be different, other names it was given for names in
another script than Latin, the notes and entities whose answer could
not be used, and which file holds its journal: `dreaming-a.json` or
`dreaming-b.json` beside `data.json`. The journal has each record dreaming touched
before and after, including the results it replaced, so that all of it can be
undone. A save writes the other file first and then names it in `data.json`
together with the graph, so the two always agree. Undo puts back what still stands
as dreaming left it, and takes only dreaming's part out of what changed since; it
then removes the file.
`graph.stamp` changes with every save, so a device notices that another one saved
in between.

Reviewed passages are referenced by offsets in the note body. Manual and
automatic corrections and their undo data are stored with the graph in `data.json`.
Corrections apply to the reviewed note revision, including if extraction runs
again on the same text. After the note changes, a complete re-analysis can
refresh its contribution from the new text.

## Manual entity merges

Manual merges work without embeddings or an extraction provider. The user
chooses the survivor after comparing both entities. The survivor keeps its ID,
name, type and description; the removed entity's name and aliases join its
aliases, and both sets of source notes are unioned with NFC normalization.

Every incident relationship is re-pointed. Relationships with the same
endpoints and normalized verb combine, retaining every distinct `noteEvidence`
entry (including different details from the same note), imported evidence and
corrections. A relationship between the merged pair becomes a **self-loop**:
it stays visible and keeps its evidence so merging cannot silently discard a
recorded claim. Correction endpoints and resolution-cache mappings follow the
survivor. Derived note mentions, clusters, search snapshots and saved layout
positions are refreshed. The survivor keeps its position when available.

With entity-note write-back on, the removed entity's managed note goes to trash;
the survivor and entities whose outgoing links changed are rewritten using the
existing sync layer. Other note text is preserved by that layer.

The optional top-level `entityMergeUndo` record in `data.json` journals only
changed nodes, edges, correction lists, resolution entries, embeddings, positions
and exact before/after bytes of modified entity notes. It is a single last-merge
undo, survives restart, and restores those records and note bytes. Undo checks
the post-merge records and note contents before acting and refuses to overwrite
later edits. A refusal records an optional `unavailableReason` in that journal;
the inspector and command palette then hide Undo, including after restart.
The refusal notice is shown once per attempt. It does not undo unrelated graph
work. The next merge replaces this record; clearing the graph clears it. This
is additive to schema 3; older vaults need no migration. File modification times and Obsidian's trash history are not
restored.

Search, entity lookup, neighbors and paths resolve the removed names as aliases.
Agent extraction tasks list surviving names and aliases to reuse, and later
submissions resolve aliases even when embeddings are disabled.

## Entity Resolution

A key insight from recent knowledge graph research is that **entity resolution is critical** for quality knowledge graphs [3]. Without proper deduplication, "AI", "artificial intelligence", and "Artificial Intelligence" appear as separate nodes, fragmenting your knowledge.

Simple Graph Builder uses a hybrid resolution pipeline (opt-in feature):

| Stage | Method | Speed |
|-------|--------|-------|
| 1. Persistent cache | Previously resolved tokens | O(1) |
| 2. Session cache | Same name resolved this session | O(1) |
| 3. Exact name | Hash lookup on canonical name | O(1) |
| 4. Alias match | Hash lookup on stored aliases | O(1) |
| 5. Embedding similarity | Cosine similarity > 0.90 = auto-merge | O(n) |
| 6. LLM verification | Ambiguous matches (0.80-0.90) verified by LLM | API call |
| 7. Create new | No match found | - |

This approach resolves most entities via fast hash lookups, reserving expensive embedding searches and LLM calls for genuinely ambiguous cases.

## Where the data lives

Everything stays in your vault, in the plugin folder
`.obsidian/plugins/simple-graph-builder/`:

| File | What it holds |
|---|---|
| `data.json` | Settings (API keys only on Obsidian before 1.11.4; later versions keep them in secret storage, below); the graph: entities and their relationships; and an analysis record for each analyzed note, a hash of its text that lets analysis skip unchanged notes. Note nodes and their `mentions` / `links to` edges are not stored; they are rebuilt from your notes and Obsidian's link index on every load |
| `backups/` | Copies of the graph, made each day before dreaming first changes the graph, before a restore, and when another device's graph was kept over this one's; the newest seven of each. They hold no settings or keys. [Dreaming](AGENT_ACCESS.md#dreaming) |
| `dreaming-a.json`, `dreaming-b.json` | What [dreaming](AGENT_ACCESS.md#dreaming) changed, for **Undo dreaming**. One of the two at a time; can be larger than the graph |
| `embeddings.bin` | Entity embeddings, if [entity resolution](SETTINGS.md#entity-resolution-opt-in) is on |
| `graph-layout.json` | Where each node sits in the [graph view](GRAPH_VIEW.md#layout) |
| `med-lit/` | A copy of each [imported med-lit project](MED_LIT_IMPORT.md)'s graph |
| `mcp-bridge.cjs` | The bridge script for Claude Desktop's config-file setup, if [agent access](AGENT_ACCESS.md) is on |

Outside the vault, on each device:

- **Obsidian secret storage** holds the extraction and embedding API keys and
  the agent access token (Obsidian 1.11.4 or later). It is per device and
  never synced.
- **`~/.simple-graph-builder/`**, created when agent access is on, holds the
  socket Claude Desktop and ChatGPT Desktop connect through, the Claude
  Desktop extension file, and the ChatGPT Desktop plugin folder in `chatgpt/`.
  None of them contains a key or token. `dreaming/` there is an empty folder that
  [dreaming](AGENT_ACCESS.md#dreaming) runs ChatGPT Desktop's codex program in.
- **`~/.agents/plugins/marketplace.json`**, ChatGPT Desktop's personal plugin
  list, gets one entry per vault when you choose **Install** next to
  **ChatGPT Desktop**. Other entries in it are kept as they are.

If your vault is in git, keep `data.json` out of it; see
[Privacy](https://github.com/junhewk/simple-graph-builder#privacy).

Literature searches use session-only graph-context snapshots and public
citation results. Their in-memory cache lasts up to ten minutes, with no graph
schema or import-format change. Optional literature keys use Obsidian secret
storage when available, or session memory on older versions; they are not
added to `data.json`. Searches and external article links create no notes,
extractions or graph records. See [Literature search](LITERATURE_SEARCH.md).
