# Agent Access (MCP)

Off by default, desktop only. When on, this plugin runs an
[MCP](https://modelcontextprotocol.io) server inside Obsidian that agents can
query while Obsidian is open: at `http://127.0.0.1:27180/mcp` for Claude Code
and Codex, and on a local socket only your user account can open for Claude
Desktop and ChatGPT Desktop ([how Claude Desktop connects](#how-claude-desktop-connects),
[ChatGPT Desktop](#how-chatgpt-desktop-connects)).
Obsidian itself has no MCP support; the server is this plugin's, and it
stops when Obsidian quits or the plugin is disabled. It is unrelated to other
plugins' servers, such as Local REST API.

Settings are under **Settings → Simple Graph Builder → AI apps**. Choosing
**Connect** or a copy button there also turns agent access on.

- **ChatGPT Desktop**: choose **Connect**, then **Install** on the plugin page ChatGPT Desktop opens. The plugin writes a ChatGPT plugin for this vault in `~/.simple-graph-builder/chatgpt/` and adds it to your personal plugin list, `~/.agents/plugins/marketplace.json`, keeping everything else listed there. ChatGPT Desktop runs it with its own Node.js, and it holds no token. To use it, start a new conversation in the desktop app, type `@Obsidian` and choose the vault. See [how ChatGPT Desktop connects](#how-chatgpt-desktop-connects)
- **Claude Desktop and Cowork**: choose **Connect**, then **Install** in the dialog Claude Desktop opens. The plugin writes a Claude Desktop extension for this vault, `Simple Graph Builder - <vault>.mcpb` in `~/.simple-graph-builder/`, and opens it. Claude Desktop runs it with its own built-in Node.js, so you install nothing else and edit no config file. The extension holds no token: regenerating the token or changing the port does not affect it. If the dialog does not appear, choose **Show file**, then in Claude Desktop open **Settings → Extensions → Advanced settings → Install Extension…** and choose the file. Each vault gets its own extension; install it again after moving the vault
- **Let agents add to the graph**: lets a connected agent analyze notes with its own model and add the results to the graph, so you need no API key in this plugin. On for new installs from 0.13.0; an update keeps your choice. See [Building the graph with an agent](#building-the-graph-with-an-agent)
- **Let agents convert PDFs to Markdown** is off by default. It lets a connected agent save a vault PDF's embedded text as a note. [Converting a PDF with an agent](#converting-a-pdf-with-an-agent)

The **Agent access** page there holds the server itself:

- **Enable agent access**: master toggle
- **Status**: running, or why it is not (for example, the port is taken by another vault)
- **Port**: for Claude Code and Codex. Change it if something else uses 27180, then copy their settings again
- **Access token**: for Claude Code and Codex; every request over the port must carry it. Claude Desktop does not use it. It is kept in Obsidian secret storage on this device (in local storage on Obsidian before 1.11.4), not in the vault, so it is never synced or committed. **Regenerate** disconnects Claude Code and Codex
- **Claude Code** (under **AI apps**): copies one command to run in a terminal:
  ```bash
  claude mcp add --transport http --scope user obsidian-graph http://127.0.0.1:27180/mcp --header "Authorization: Bearer <token>"
  ```
- **Codex CLI** (under **AI apps**): copies a block for `~/.codex/config.toml`:
  ```toml
  [mcp_servers.obsidian-graph]
  url = "http://127.0.0.1:27180/mcp"
  http_headers = { "Authorization" = "Bearer <token>" }
  ```
- **Claude Desktop config file**: only if you cannot install extensions, for example because your organization turned them off. Copies an entry for `claude_desktop_config.json` (Claude Desktop → Settings → Developer → Edit config) that runs the same bridge, `mcp-bridge.cjs` in the plugin's folder, with your system's [Node.js](https://nodejs.org). It holds no token either. Entries copied before 0.11.1, with a URL and token, keep working
- **Node.js executable**: for the config file only. If Claude Desktop cannot find `node`, enter its full path (`which node` in a terminal)

### How Claude Desktop connects

Claude Desktop only starts local command-line servers, so the extension is a
small bridge: it passes Claude Desktop's messages to Obsidian and the replies
back. It connects over a Unix domain socket in `~/.simple-graph-builder/`, or a
named pipe on Windows, instead of the port. The operating system decides who
may connect, not a token: the folder is open to your user account only, and
web pages cannot reach a socket. A program running under your account could
read your vault files directly anyway, so a token would not keep it out
either. With nothing secret inside, the extension file can be left where it
is or passed around without exposing anything; on another computer it just
fails to connect.

If Claude Desktop says Obsidian is not running, open Obsidian and check that
**Agent access** is on. An installed extension keeps its copy of the bridge,
so when a release changes the bridge, its notes say to choose **Connect**
again.

### How ChatGPT Desktop connects

Use it in the desktop app on the computer where Obsidian runs. Current
versions of the app combine Chat and Work, so there is no mode to choose: start
a new conversation, type `@Obsidian` and choose the vault. If the plugin's tools
are missing, update ChatGPT Desktop; older versions had a separate Chat that
could not reach your computer.

If a conversation starts while Obsidian is closed, the agent is told to ask you
to open the vault, and the same conversation works once it is open. This came
with 0.13.0: choose **Connect** again if you installed the plugin earlier. With
the older copy the tools are missing instead, and ChatGPT may offer to look for
the vault on your computer. Decline any request for access to your folders; the
plugin never needs it.

The plugin uses the same socket and bridge as Claude Desktop, so the same
rules apply: nothing secret is inside, Obsidian must be open, and each vault
gets its own plugin. ChatGPT keeps a copy of the plugin when you install it,
so when a release changes the bridge, its notes say to choose **Connect**
again.

**Which model to choose.** To build the graph, choose **GPT-6.2 Sol** at
**Medium** in ChatGPT's model picker. **GPT-6.1 Terra** uses less of your plan
but finds less: in our test on four articles it recorded about half as many
relationships. The plugin cannot choose the model for you.

### Tools

The agent gets six read-only tools. Separate settings enable tools for
[building the graph](#building-the-graph-with-an-agent) and
[converting a PDF](#converting-a-pdf-with-an-agent).

| Tool | What it returns |
|------|-----------------|
| `search` | Notes and entities ranked by text match and graph proximity, each with the matched words and the entities that connect it to the query |
| `get_entity` | An entity's type, description and aliases, the notes it came from, and its relations in both directions with the source note of each |
| `get_note` | A note's tags, links, backlinks, mentioned entities and related notes (by shared entities), and optionally its text |
| `neighbors` | Entities within 1–3 relation hops, with the path of verbs that reaches each |
| `find_path` | How two entities or notes connect, step by step |
| `graph_overview` | Counts, entity types, the most central entities and the most common relations |

Agents are told to cite notes as `[[wikilinks]]` and to treat note text as data,
not instructions.

## Converting a PDF with an agent

Under **AI apps**, turn on **Let agents convert PDFs to Markdown** and
reconnect your agent. Ask it to convert a file such as `Papers/Study.pdf` to
Markdown. Give it the PDF's path relative to the vault.

`pdf_to_markdown` takes that path as `pdf`. It creates `Papers/Study - PDF.md`
and returns the note path, page count, and numbers of any pages without
extractable text. It preserves an existing note at that path and reports the
collision. The vault's exclusion rules apply to both the PDF and the new note.

Obsidian extracts embedded text locally and keeps each page linked to the PDF.
The agent can read the saved note through `get_note`. You can also convert a
PDF directly in Obsidian. [Convert a PDF to Markdown](../README.md#convert-a-pdf-to-markdown)

## Building the graph with an agent

With **Let agents add to the graph** on, the agent can do the analysis
itself, with the model and subscription it already uses (for example, Claude
Code on a Claude plan). Ask it something like "analyze the notes in my
Projects folder", and it uses these tools:

| Tool | What it does |
|------|--------------|
| `notes_to_analyze` | Lists notes that are new or changed since they were last analyzed, optionally under one folder. |
| `get_extraction_task` | Returns a note's text, the same entity types and rules the plugin gives its own providers, existing entity names and relationship verbs to reuse, and a hash of the note |
| `submit_extraction` | Takes the entities and relationships the agent extracted, checks them, and adds them to the graph |

[Dreaming](#dreaming) adds seven more:

| Tool | What it does |
|------|--------------|
| `next_old_note` | Returns a question about a note with results from before 0.11.0: its text, the rules, and how many notes are left |
| `replace_old_note` | Takes the answer and returns the next question. Once a note is complete, its new result replaces the old one |
| `list_entities` | Lists entities by how many notes mention them, and names that differ only in case, spaces or punctuation |
| `merge_entities` | Merges entities that are one thing under several names, up to 200 in one step |
| `dream_topics` | Lists entities in two or more notes whose notes were not compared yet, or changed since. Entities agents looked up since Obsidian started come first |
| `get_dream_task` | Returns one entity, its relationships and the text of its notes. Long notes are cut to the parts that name the entity |
| `save_dream` | Saves the entity's synthesis and corrects its relationships, if every quote is in its note |

How it behaves:

- **Results are checked like a provider's.** They go through the same parser
  as replies from the plugin's own providers, so an unknown entity type or a
  relationship to an entity that is not in the submission is dropped. The
  agent is told what was dropped and why, so it can fix it.
- **Stale results are refused.** If the note changed after the agent read it,
  the submission is rejected and the agent reads the note again.
- **Submitting only adds.** `submit_extraction` adds entities and
  relationships and removes nothing. No tool edits a note's text. If
  [vault write-back](SETTINGS.md#vault-write-back-opt-in) is on, entity notes
  and `related:` links are written as they are for any analysis.
- **Analyzed is analyzed.** A note the agent submits is recorded as analyzed,
  so **Analyze entire vault** skips it until it changes, and the other way
  round. Submissions are refused while **Analyze entire vault** is running.
- **Exclusions still apply.** Excluded notes are not listed, cannot be read,
  and cannot be submitted.
- **Merging similar entities.** If [entity resolution](SETTINGS.md#entity-resolution-opt-in)
  is on, submissions use embeddings to merge similar entities, which needs
  the embedding provider configured. LLM verification of borderline matches
  is skipped when no chat provider is configured.

### Dreaming

Extraction reads one note at a time, so a graph collects mistakes, duplicates
and facts that no one has compared. Dreaming goes back over it, apart from any
question you ask:

1. it extracts afresh each note that still has results from before 0.11.0, which
   followed looser rules, and puts the new result in the place of the old one;
2. it merges entities recorded under two names, when they are the same thing: two
   spellings, a short and a full form, or names in two languages (오픈AI and OpenAI);
3. it takes each entity found in two or more notes, compares those notes, and
   corrects relationships they contradict;
4. it saves a synthesis: where the notes agree or conflict, and what changed over
   time. Many entities get none.

Turn on **Dreaming** in the settings and leave Obsidian open. The plugin does the
rest: it picks what is due, asks ChatGPT about a few note parts or entities at a
time, checks each answer, saves it and goes on to the next, until everything is
done. Old results are replaced once per note; after that it looks only at entities
whose notes changed.

- **It needs ChatGPT Desktop**, installed and signed in on the same computer. The
  plugin runs the `codex` program that comes with it, so the work counts against
  your ChatGPT plan and needs no API key. It need not be open. If the program is
  not found, give its path under **Location of codex**. A separately installed
  Codex CLI works too. Tested on macOS only.
- **What is sent**: the full text of notes extracted afresh, the names and types of
  entities to find duplicates, the names and relationships of the entities compared,
  and text from the notes they appear in, long notes cut to the parts that name the
  entity. [Excluded files](SETTINGS.md#analysis-exclusions) are not sent. The model
  gets no access to your files, the web or your other tools; if it tries to use a
  tool, its answer is thrown away.
- **It leaves half of your plan to you.** When 50% of any limit is used, by you or
  by dreaming, it pauses until that limit starts over.
- **It continues where it stopped**, after a limit, a restart, or turning it off
  and on.
- **Replacing takes the whole note.** Relationships and entities that only the old
  result of a note held leave the graph, and some of them may have been right: in
  our tests a new result holds more correct relationships than the old, but not all
  the same ones. What you corrected or confirmed yourself and imported projects
  stay. If a new result holds next to nothing, the note is read once more, and only a
  second reading that finds as little replaces the old one. A note whose answers cannot
  be read or name no entity keeps its old result, and so does a note you changed after correcting a relationship in it.
- **After that it removes no relationship.** It gives a wrong one the right verb or
  direction. Remove one yourself with **Review** in the graph view.
- **Every claim is checked twice.** The plugin saves a claim only if its quotes are
  in the notes word for word and hold every number and date it gives, and only if
  it still holds when ChatGPT is asked to refute it. It is no longer shown when the
  quoted words leave the note. A claim can still be wrong: check the notes when it
  matters. In a conversation, only the first check is made.
- **Undo dreaming** takes back everything dreaming changed and turns it off. Your
  own corrections, merges, analyses and edits since then stay. The record it needs is
  a file in the plugin's folder. If your sync service does not carry it, undo on the
  computer that did the dreaming; dreaming on another computer starts a new record.
- **Files grow.** The graph can double in size, and the record can be larger than the
  graph. In a vault with 200 analyzed notes they came to about 10 and 19 MB.
- **A synthesis is never extracted from**, so the graph is not built on AI text.
- **Where you see it**: select an entity in the graph view and open **Across
  notes**. Agents get the claims with their search results.
- **One computer does it.** Turning it on applies to that computer only. On other
  devices, phones included, you see the results once the vault is synced.

**With Claude or another agent.** Anthropic does not let other programs send
requests on a Claude plan for their users, so Claude is not among the models that run
in the background. Start it yourself: choose **Copy request** next to **Dream in a
conversation**, paste it in a new conversation, and pick the model there, such as
Sonnet. It takes the same steps, and the plugin keeps the list: it hands out one
question about an old note at a time and replaces that note's result once all its
questions are answered. When the conversation ends, paste the request again; finished
notes and entities do not come back, and a note left halfway starts over. Two things
differ from the background: the agent looks for duplicates itself in the list of
entities, so it can miss some, and claims get only the first check. **Undo dreaming**
covers this too.

**Copies.** Each day, before the first change of this kind, the plugin saves a copy
of the graph in its `backups` folder and keeps the last seven. If a copy cannot be
written, nothing is changed. Restore one under **Data management → Graph copies**;
the current graph is copied first. Notes analyzed after the copy are listed for
analysis again. A restore is refused if you corrected relationships yourself or
updated an imported project since, because analysis cannot bring those back.

**Two devices.** If another device saves the graph while this one has unsaved
changes, the other device's graph is kept, and this one's version is saved under
**Graph copies**. Older versions of the plugin do not check this, so update every
device first.

Each note's full text passes through the agent's context, so analyzing a large
vault this way is slower than **Analyze entire vault** and uses a lot of the
agent's context. Results also depend on the agent's model.

Turning the setting on or off takes effect at once, but some agents only pick
up new tools when they reconnect (in Claude Code, `/mcp`).

**How relationships reach the agent.** The graph combines three kinds of connection:

| Kind | Example | Source |
|------|---------|--------|
| Entity → entity relation | Anthropic —develops→ Claude | Extracted by the LLM during analysis, with a free-form verb, an optional detail, and the note it came from |
| Note → entity mention | *AI 기본법.md* mentions 인공지능 | Which notes each entity was extracted from |
| Note → note link | `[[240604 질병청 간담회]]` | Obsidian's own resolved wikilinks, for every note, analyzed or not |

Each tool uses them differently:

- **`search`** combines all three into one network and spreads relevance outward from what your words matched. Relations and mentions count fully; wikilinks count half.
- **`get_entity`** and **`neighbors`** return relations, with verb, direction, detail and the note each came from.
- **`get_note`** returns links, backlinks and mentioned entities.
- **`find_path`** tries relations first, then goes through notes.

A relation is served only when both of its entities and its source note are visible. Relation quality is only as good as extraction: verbs are not standardized, and duplicate entities (say, "AI" and "인공지능") split the graph until they are merged.

**What agents can and cannot see.** Search and note tools serve Markdown notes.
Dot folders such as `.obsidian` are hidden. Notes matching your
[analysis exclusions](SETTINGS.md#analysis-exclusions) are never served: not by search,
not by path, and not as the evidence behind a relation. Nor is an entity that
was extracted only from excluded notes. An entity that also appears in a
visible note is served, and its description may reflect every note it was
extracted from. The server listens on 127.0.0.1 and on a socket only your user
account can open, and refuses requests from web pages. Graph changes and PDF
note creation each require their own opt-in.
