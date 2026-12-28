# Changelog

## 0.13.0 - Dreaming, and AI apps first

- **AI apps come first in settings.** Connect ChatGPT Desktop, Claude Desktop and
  Cowork, Claude Code or Codex CLI with one button, which also starts agent
  access. Analysis with an API key is optional and has its own page.
- **Dreaming.** Turn it on and leave Obsidian open: the plugin goes back over the
  graph by itself, through ChatGPT Desktop and on your ChatGPT plan. It extracts
  notes with results from before 0.11.0 afresh, merges the same thing under two
  names or in two languages, corrects relationships your notes contradict, and
  writes what several notes say together, with every quote checked against its note. See it under **Across notes** in the graph view; agents get it with
  their searches. It pauses when half of your plan's limit is used and continues
  where it stopped. Off until you turn it on. Claude can do the same in a
  conversation you start. [Dreaming](docs/AGENT_ACCESS.md#dreaming)
- **Undo dreaming.** One button takes back everything it changed and keeps what you
  changed yourself. The graph is also copied each day before the first change;
  restore a copy under **Data management**.
- **Clearer relationships.** New extractions use short verbs, reuse the ones your
  graph has, and skip reference lists.
- **Closed vault, clear answer.** If Obsidian is closed, ChatGPT and Claude are told
  to ask you to open it, and the same conversation then continues. Before, the
  tools were missing and ChatGPT could start searching your computer. Choose
  **Connect** again in settings to update an app you installed earlier.
- **Syncing two devices.** A device with unsaved changes no longer overwrites a
  graph another device saved meanwhile; its version is kept as a copy. Update
  every device to get this.

Dreaming was tested on macOS. Windows, Linux and the limits of a ChatGPT Plus plan
were not. See [the dreaming tests](docs/TESTING-0.13.0.md).

## 0.12.4 - Keep the graph view current and visible

- **See graph changes as they arrive.** Open views refresh after agent
  extraction, analysis, imports, removal, clearing and note-layer repair.
  Bursts share one debounced redraw; picking and review/merge dialogs defer it.
- **Keep your place.** Refreshes retain the camera, selection, inspector scroll,
  trail and search. New nodes settle around fixed existing positions. Automatic
  fitting stops when you take over the camera; **Open graph view** still refreshes.
- **Restore the whole graph.** The first canvas render waits for startup's
  note-layer repair, including note nodes unless **Show notes** is off.
- **Keep sidebar selections visible.** The inspector scrolls inside one cap,
  leaving at least 40% of the canvas or 200 px above it when space permits.
  Covered selections pan into the strip at the same zoom, respecting reduced
  motion. Wide panes keep their existing selection behavior.

See [the 0.12.4 acceptance report](docs/TESTING-0.12.4.md).

## 0.12.3 - Keep decimal passages and graph positions intact

- **Review the whole supporting sentence.** Decimal percentages, odds ratios,
  confidence intervals and abbreviations no longer drop the beginning of a
  passage. Korean and English highlights keep their exact source offsets.
- **Keep the existing map when adding nodes.** New extraction batches settle
  around remembered nodes without rescaling or repacking those positions,
  including when a batch outnumbers the existing graph or a worker fails.
  Merge and Undo keep the same layout.
- **Make review navigation clearer.** The modal shows **Source 1 of 1** before
  review and **All sources reviewed** after completion. **Open note at passage**
  reuses an existing tab for that note. Sidebar inspector rows scroll clear of
  Obsidian's status bar.
- **Retire a refused merge Undo.** A conflicting edit is explained once and
  the unavailable Undo action disappears from the inspector and command palette,
  including after restart. Repeated clicks do not produce duplicate notices.

See [the 0.12.3 acceptance report](docs/TESTING-0.12.3.md).

## 0.12.2 - Review and merge in the graph

- **Merge entities without a provider.** Select an entity and choose **Merge into…**.
  Pick another canvas node or search names and aliases, compare both entities and
  their source notes, swap the survivor if needed, then confirm. The inspector
  offers **Undo merge**, also available from the command palette and after restart.
- **Review from relations, paths and edges.** Compact **Review** actions work with
  the keyboard. Clicking an edge opens its relationship and sources in the inspector.
  Entity relationships come before collapsed note mentions. The sidebar inspector
  is taller, with a one-click **Open graph in a main tab** action beside search.
- **Find the supporting passage locally.** Review ranks sentence windows by both
  entity names, aliases and relationship detail, including NFC/NFD Korean text.
  It strips Markdown formatting, highlights the selected passage, retains PDF page
  headings and links, and opens the note with the passage selected. No match is
  reported plainly. Model-only controls are hidden when no extraction model is configured.
- **Keep corrections and agent names consistent.** Correction/retraction refreshes
  the inspector and offers Undo. Reviews identify the current source and remaining
  source count. Merges union aliases, notes and relationship evidence (including
  distinct entries from the same note), keep self-loops, sync entity notes and
  invalidate graph search. Later agent extraction reuses merged names and aliases.
- **Suggest possible duplicates locally.** Merge search suggests name variants
  without embeddings. Suggestions require comparison and explicit confirmation.

See [Graph view](docs/GRAPH_VIEW.md), [relationship review](docs/RELATIONSHIP_REVIEW.md)
and [merge semantics and undo](docs/DATA_MODEL.md#manual-entity-merges).

## 0.12.1 - One-click ChatGPT Desktop setup

- **Install for ChatGPT Desktop with one click.** In **Agent access**, choose
  **Install** next to **ChatGPT Desktop**, then **Install** on the plugin page
  ChatGPT Desktop opens. ChatGPT Desktop runs the plugin with its own Node.js,
  so there is no Node.js to install, no config file to edit and no token to
  copy. Each vault gets its own plugin.
- **Use it in Work or Codex.** Start a **Work** or **Codex** conversation, type
  `@Obsidian` and choose the vault. Regular **Chat** runs on OpenAI's servers,
  which cannot reach your vault, so the plugin's tools are not available there.
- **Your other ChatGPT plugins are kept.** Installing adds one entry per vault
  to ChatGPT's personal plugin list, `~/.agents/plugins/marketplace.json`, and
  leaves the rest of the list as it is.

Like the Claude Desktop extension, the plugin connects through a local socket
and holds no token. See
[ChatGPT Desktop: Work and Codex only](docs/AGENT_ACCESS.md#how-chatgpt-desktop-connects).

## 0.12.0 - Convert PDF articles to Markdown

- **Save a PDF article as a note.** Right-click a vault PDF or open it and run
  **Convert PDF to Markdown** from the command palette. Obsidian extracts the
  text locally and creates a note beside the PDF with a link to each source
  page. The converter preserves existing notes.
- **Read across columns and line wraps.** Conversion joins wrapped lines,
  including split Korean words it can identify, and keeps lower-page footnotes
  together. Matching running headers and footers appear once. The converter
  reads embedded OCR text and marks pages without extractable text.
- **Let an agent convert a vault PDF.** Turn on **Let agents convert PDFs to
  Markdown** in **Agent access**, reconnect the agent, and ask it to convert a
  PDF by its vault-relative path. The setting is off by default. Both paths
  must pass the vault's exclusion rules.

Use the original page links to check tables, figures, equations, and footnotes.
The converter preserves printed line-end hyphens. See
[PDF to Markdown](README.md#convert-a-pdf-to-markdown) and
[Agent access](docs/AGENT_ACCESS.md#converting-a-pdf-with-an-agent).

## 0.11.1 - One-click Claude Desktop setup and API keys out of the vault

- **Install for Claude Desktop with one click.** In **Agent access**, choose
  **Install** next to **Claude Desktop**, then **Install** in Claude Desktop.
  The plugin writes a Claude Desktop extension for the vault and opens it.
  Claude Desktop runs it with its own Node.js, so Node.js and editing
  `claude_desktop_config.json` are no longer needed.
- **No token for Claude Desktop.** The extension connects through a local
  socket that only your user account can open, so it holds no token and keeps
  working after you regenerate the token or change the port. The config-file
  setup, still there for when extensions are turned off, uses the same socket.
  Entries copied from earlier versions keep working.
- **API keys leave `data.json`.** On Obsidian 1.11.4 or later, extraction and
  embedding API keys and the agent access token move to Obsidian secret
  storage on first load, encrypted with the system keychain where available.
  They no longer travel with the vault through sync, git or a copied vault.
  If you sync the vault, enter the keys once on each other device. Older
  Obsidian versions keep them in `data.json` as before.

See [How Claude Desktop connects](docs/AGENT_ACCESS.md#how-claude-desktop-connects).

## 0.11.0 - Relationship review and correction

- **Review and correct a relationship from the graph.** Choose a source note
  in the inspector, edit the verb, reverse the direction, or retract that
  note's support. Use **Undo last relationship correction** to restore a change
  while its note revision is current.
- **Opt in to automatic background correction.** While Obsidian is open, the
  plugin checks up to six existing relationships per 24 hours in one bounded
  model request. It checks the returned citation against the current source
  before applying an edit and saves each correction with undo data.
- **Keep independent evidence.** Multiple notes can support the same edge.
  After a successful full-note extraction, the graph refreshes the evidence
  from that note and keeps contributions from other notes and imports.
- **Review the graph on demand.** Run **Review graph relationships** for a
  batch preview or ask the model to check one source in the inspector.

Read the [relationship review and correction guide](docs/RELATIONSHIP_REVIEW.md).

## 0.10.4 - Claude Sonnet 5.5, Haiku 5.5, Gemini 3.8 Flash and Gemini 4 Hydrogen

- **New models.** Claude now offers `claude-sonnet-5-5` (the default) and
  `claude-haiku-5-5`. Gemini offers `gemini-3.8-flash` (the default) and
  `gemini-4-hydrogen`.
- **Settings move to the successors on first load:** `claude-sonnet-5` becomes
  `claude-sonnet-5-5`, `claude-haiku-4-5` becomes `claude-haiku-5-5`, and
  `gemini-3.6-flash` becomes `gemini-3.8-flash`. Each costs the same or less.
  Other choices stay as they are, including `gemini-3.5-flash-lite` and models
  typed into **Custom…**. To go back to an older model, choose **Custom…** and
  type its ID.
- **Reasoning effort is sent in the form each model accepts.** On Claude Sonnet
  5.5, *Minimal* turns thinking off. On models that always think, such as Gemini
  3.8 Flash and Gemini 4 Hydrogen, *Minimal* uses their lowest level. Before,
  these models rejected the request and it ran again at the model's default
  level, which is the most expensive one on Gemini 4 Hydrogen. *Max* uses `xhigh`
  on Gemini 4 Hydrogen. Claude Haiku 5.5 is the first Haiku model that uses the
  effort setting.
- **Refusals are reported as refusals.** When Claude declines a request, the
  notice names the category. Before, it reported an empty response.

## 0.10.3 - Analysis records survive moves and renames

- Moving several analyzed notes at once no longer loses their analysis
  records. Each rename saved the plugin's data file separately and the last save
  won. The other notes then looked unanalyzed, and the next vault analysis paid
  to extract them again. A graph save or settings change at the same moment
  could restore stale records the same way. Writes to settings, the graph and
  analysis records now run one at a time, and each changes only its own data. A
  folder move is saved once instead of once per note.
- Vault analysis saves each note's analysis record as soon as that note
  finishes, instead of saving all records at the end. If Obsidian quits during a
  run, the notes it already analyzed stay analyzed.
- Analysis records match note paths in either Unicode form (NFC or NFD), as the
  rest of the plugin already does. On load, records stored in NFD are
  normalized. Duplicates stored in both forms, for example from different
  devices, are merged and the latest analysis is kept.
- **Remove current note from graph** now clears the analysis record of a note
  whose analysis found nothing, so the note can be analyzed again. Before, the
  notice said "This note is not in the graph" and the note stayed marked as
  analyzed. The notice now says whether nodes were removed, only the record was
  cleared, or the note was never analyzed.

## 0.10.2 - Direct AND conditions in literature search

- Type a term in **Required concept** or select a graph path suggestion. Press
  **Add AND condition** or Enter to create a group with that term. Both previews
  update immediately. Press **Search** to run the queries.
- Group titles show the selected search terms, with **AND** between groups and
  **Add alternative (OR)** inside each group.
- If a term is already selected as an OR alternative, the required concept
  field identifies the group and checkbox to clear.
- **Find more literature…** applies the current graph origin the first time you
  open a literature search tab restored by Obsidian.

See the [literature search guide](docs/LITERATURE_SEARCH.md#concepts-alternatives-and-exact-queries).

## 0.10.1: Obsidian review fixes

- Publish the review fixes as a new patch release so Obsidian can offer the
  update to existing 0.10.0 installations.
- Guard the literature action's language lookup with the Obsidian 1.8.7 API
  version check. Obsidian 1.7.2 remains supported, using the English label.
- Resolve the query-expression escape, article-URL control-character check and
  cache iterator assertion warnings without changing their validation behavior.
- Update the official Obsidian review rules and load their rule sets correctly.
  Local lint and release CI now reject errors and warnings, including unsupported
  APIs. Graph themes and background write-back checks use the active document
  for popout window compatibility.

## 0.10.0: find the next literature from your graph

- **Find more literature from a concept or path.** The graph inspector opens a
  literature pane with your original graph query, visited concepts, relationship
  directions and supporting source-note references. Imported evidence quotes
  remain attached to their sources. Ordinary graphs work too.
- **Build and edit the search.** Select aliases as OR alternatives within a
  concept and add separately required concepts with AND. PubMed and OpenAlex
  each show their own editable query, dates, result limits and search scope.
- **Read results inside Obsidian.** Inspect citations, available abstracts,
  source metadata differences, identifiers and reliable “Already in vault”
  matches. Requests run only when you press Search or request another page;
  one source failing leaves the other source's results available.
- **Open an article externally.** Follow an available article landing page,
  DOI or bibliographic record in your browser. Searching and opening articles
  create no notes, download no files and make no graph changes.
- **Independent of graph generation.** Literature retrieval is built into
  Simple Graph Builder. It needs no model key, agent session, med-lit-mcp or
  separate backend. Optional literature keys live in Obsidian secret storage,
  or only in memory on older Obsidian versions.

See [Literature search](docs/LITERATURE_SEARCH.md).

### Upgrading

Existing notes, extraction settings, graph data and import formats are preserved.
New literature preferences use additive defaults. The graph schema and minimum
supported Obsidian version remain unchanged.

## 0.9.0: build the graph with your agent

- **Build the graph with your agent's model, no API key needed.** With the new
  **Let agents add to the graph** setting (under Agent access, off by default),
  an agent such as Claude Code, Claude Desktop or Codex can analyze your notes
  itself: it lists the notes waiting for analysis, reads each one with the same
  rules the plugin gives its providers, and submits what it found. Results are
  checked like a provider's, stale ones are refused, and excluded notes stay
  out of reach. See [Building the graph with an agent](docs/AGENT_ACCESS.md#building-the-graph-with-an-agent).
- **What's new, once per feature update.** After an update like this one, the
  plugin shows these notes once. Fix releases are not announced, and a fresh
  install shows nothing. Turn it off with **Show what's new after updates**,
  under Support in settings.

## 0.8.1: analysis you can size up first

- **Vault analysis says what it will send.** **Start analysis** first counts the
  new and changed notes on your computer, then asks with those numbers, and the
  unchanged, too-short and excluded notes it will skip. Nothing is sent before
  you confirm, progress counts only the notes being sent, and when everything
  is up to date it says so instead of asking.
- **Auto-analyze on save is easier to find.** It now heads the **Analysis**
  section, next to **Analyze entire vault**.
- **A shorter settings page.** On Obsidian 1.13 and later, excluded files, agent
  access, vault write-back, entity resolution and imported projects each open
  on a page of their own, with their state (on or off, or a count) shown on the
  row, as Obsidian's own settings do. Rows are shorter too: descriptions fit on
  one line, the custom model ID box appears only once you choose *Custom…*, and
  graph statistics no longer add a blank paragraph.
- **A long node inspector no longer covers the search box** in the graph view;
  the inspector scrolls instead.

## 0.8.0: explore the graph

**Explore the graph, not just look at it.** The graph view becomes a working
tool for reading your notes through the graph:

- **Search inside the graph.** Matches light up on the map, and a separate list
  shows what the graph reached without matching your words, with the
  relationship that connects each one. Text matches no longer crowd those out.
- **Inspector.** Click a node for its description, every relationship (each one
  a link onward), the notes it came from, and the trail of nodes you visited.
- **Focus and paths.** Show only one or two hops around a node, or the shortest
  connection between two nodes.
- **Display and forces panel.** Node and edge size, color and opacity per type,
  relationship labels, filters, and the layout's forces, all applied live.
- **Clusters.** Groups detected from the graph itself, which you can color,
  list, highlight and pull together in the layout.
- **A faster layout that stays put.** The graph shows at once and settles in a
  background worker, instead of after a frozen wait: about 2 seconds to first
  view on a 2,000-node graph, against 5.4 before. Positions are remembered, so the
  map keeps its shape between sessions and after each analysis; dragged nodes
  stay where you put them.

Also fixed:

- Faded nodes did not fade under the WebGL renderer, so selecting a node left
  unrelated nodes at full strength.
- Opening the graph view laid the graph out twice.
- Double-clicking a node now searches around it inside the graph view, instead
  of opening the search window.

See [Graph View](docs/GRAPH_VIEW.md).

### Upgrading

Nothing changes in your graph or notes. The view saves its display settings in
`data.json` and node positions in a new `graph-layout.json` in the plugin
folder. The first open lays the graph out once; later opens reuse it.

## 0.7.2

**med-lit pages with Korean or accented names now import on a Mac.** A
project folder synced to a Mac can store its file names in decomposed Unicode
(NFD), while med-lit names the pages in its export in composed form (NFC). The
names then never matched, so those pages were left out as "leftover" pages, and
their entities joined the graph without one. The import now compares names in
composed form and writes the pages into the vault under those names. If an
earlier import left pages out, run **Update** on the project to add them.

### Upgrading

Nothing changes for an existing vault. If a med-lit import reported leftover
pages that are in fact part of the review, run **Update** on the project: the
missing pages are added, and the pages already imported are left as they are.

## 0.7.1: import literature reviews from med-lit-mcp

[**med-lit-mcp**](https://github.com/junhewk/med-lit-mcp) is a companion tool
for medical literature reviews, by the same author. It is an MCP server: you
work with it from Claude Code, Claude Desktop, Codex, ChatGPT desktop or
Hermes, and the agent takes a review question through
**search → screening → fetch → wiki**. Along the way it:

- searches PubMed, PMC, OpenAlex, Semantic Scholar, Scopus and Europe PMC,
- screens titles and abstracts, with every decision backed by a quote,
- fetches the full text where it is openly available, and
- writes a wiki: one page per article, one page per entity (conditions,
  interventions, technologies, methods, …) with an evidence-linked synthesis,
  and a knowledge graph of those entities and their relationships.

A scheduled **bot** can keep a review up to date, adding a few new articles a
day. Install it from [GitHub](https://github.com/junhewk/med-lit-mcp) or
[PyPI](https://pypi.org/project/med-lit-mcp/) (`uvx med-lit-mcp setup`).

Simple Graph Builder can now import such a project into your vault:

- **The pages stay together** in their own folder, named after the project
  (`<project>/sources`, `<project>/entities`, `<project>/updates`), apart from
  your notes and from the plugin's own entity notes.
- **Links become Obsidian wikilinks.** med-lit writes relative Markdown links;
  the import rewrites them to `[[<project>/entities/Empathy|Empathy]]`, so
  backlinks, the graph view and renames work as they do for your own notes.
- **Its knowledge graph joins yours.** med-lit's graph is merged into this
  plugin's graph, with no LLM extraction and no API calls. An entity med-lit
  found ("Large language models", acronym "LLM") becomes the same node as the
  "LLM" in your own notes, and relationships keep med-lit's verbatim quotes as
  evidence. med-lit's medical types are converted to this plugin's ten types by
  med-lit's own table.
- **Updating is the same command.** Import the project again after the bot has
  run and only what changed comes in. Pages you edited in Obsidian are kept and
  listed, never overwritten without your say-so.

Run **Import or update med-lit project**, or use **Settings → Imported
projects**. It needs med-lit-mcp 0.1.6 or later and the desktop app. See
[Importing med-lit Projects](docs/MED_LIT_IMPORT.md).

### Upgrading

Nothing changes for an existing vault. Importing a med-lit project adds an
`imports` entry to `data.json` and a copy of the project's graph to
`.obsidian/plugins/simple-graph-builder/med-lit/`.

## 0.7.0

**Agent access:** AI agents such as Claude Code, Codex and Claude Desktop can
query your vault and knowledge graph through a local, read-only
[MCP](https://modelcontextprotocol.io) server the plugin runs while Obsidian is
open. **Advanced search** ranks notes by text match and closeness in the graph,
with no API calls, and replaces Smart Search. Also new: DeepSeek, GPT-6 Luna,
and entities that follow renamed notes. See [Agent Access (MCP)](docs/AGENT_ACCESS.md).

### Upgrading

- **Smart Search is gone.** Its separate model settings are removed from your settings file on first load. **Search graph and notes** (same command, same hotkey) is the replacement inside Obsidian; for question answering, connect an agent through [Agent Access](docs/AGENT_ACCESS.md).
- **Model:** a stored `gpt-5.6-luna` becomes `gpt-6-luna`. Every other model choice, including `gpt-5.4-mini`, is left alone. New installs default to `gpt-6-luna` for OpenAI.
- **Nothing is re-analyzed.** The graph is unchanged, and the search index is built in memory from your notes the first time you search.

## 0.6.0

This release adds vault write-back and makes the data file smaller. Nothing is re-analyzed, no API calls are made, and no existing data is lost.

- **Your graph can now become Obsidian links.** Turn on **Create entity notes** under *Vault write-back* to get one note per entity — with the aliases entity resolution found, so Obsidian itself resolves "ML", "머신러닝" and "기계학습" to a single note — plus an optional `related:` property on each analyzed note. Both are off until you turn them on, and **Remove written links** undoes the property across the vault.
- **The data file shrinks — 44% on the 5,177-node vault this was tested against, 6.8 MB down to 3.8 MB.** Note nodes and their `mentions` / `links to` edges are no longer stored: they are rebuilt from your notes and Obsidian's link index every time the plugin loads, so keeping a second copy on disk only cost space. `mentions` is one edge per note-entity pair, usually the largest single population in the file. Your graph loads with exactly the same nodes and edges as before; the saving is larger the more entities per note you extract.
- **Frontmatter is no longer analyzed or hashed.** Tags and properties were being sent to the model as if they were prose. Notes are now compared by their body, so editing frontmatter — including the property this plugin writes — no longer costs an analysis. Notes analyzed by earlier versions are still recognized and will not be re-analyzed.

## 0.5.4

- **Connectivity is visible at a glance.** Node diameter now scales logarithmically with the number of visible connections, while edge opacity reflects the importance of both endpoints. Hover and selection preserve those relative sizes.
- **Settings are searchable on Obsidian 1.13+.** The settings tab now publishes declarative setting definitions while retaining compatibility with older supported Obsidian versions.
- **Popout windows are supported.** Layout scheduling uses window-scoped animation frames and timers.
- **Vault enumeration is user-triggered.** Markdown file paths are enumerated only after confirming **Analyze entire vault**, rather than when the settings page opens.

## 0.5.0

This release fixes a bug that made large graphs dense and slow to load, and repairs the damage automatically on first load. Nothing is re-analyzed and no API calls are made.

- **Redundant link edges are removed.** Wikilinks used to connect every entity in a note to every entity in each linked note, which grows as the square of the entities per note. One 141-note vault carried 188,097 such edges out of 191,436 — 98% of its graph, in a 115 MB data file. They are deleted on load.
- **Notes become nodes.** Each analyzed note now appears as a `NOTE` node that `mentions` its entities and `links to` the notes it wikilinks — one edge per link, as intended. The note layer is rebuilt from Obsidian's own link index. Turn it off with **Show note nodes**, or rebuild it any time with the **Rebuild note layer** command.
- **Duplicate Korean entities are merged.** Names were compared without Unicode normalization, so composed (NFC) and decomposed (NFD) Hangul — identical on screen, and what macOS puts in file paths — produced two separate nodes for one concept, and made Korean search miss. Names are now normalized to NFC everywhere, and existing duplicates are folded together, keeping both notes' references and the alternate spelling as an alias.
- **Rendering is faster.** The graph view uses WebGL where available, budgets edges as well as nodes, hides labels when zoomed out, and simplifies edges on large graphs.

The same vault above went from 191,436 edges / 115 MB to 7,449 edges / 6.3 MB, with average connections per node dropping from 178 to 6.6.

## 0.4.0

This release moves to each provider's current API. Two things happen automatically on first load:

- **Model IDs are migrated.** Retired IDs are rewritten to their current equivalents (for example `claude-sonnet-4-5-20250929` → `claude-sonnet-5`, `gpt-4o` → `gpt-5.6-luna`). Ollama model names are left alone, since those refer to models you have pulled locally. Check your model selection afterwards if you had a specific one configured.
- **Gemini embeddings are reset.** `text-embedding-004` was shut down in January 2026, so it is replaced by `gemini-embedding-001`. Stored embeddings from the old model are discarded and you will be prompted to recompute them; entity resolution is paused until you do. OpenAI and Ollama embeddings are unaffected.
