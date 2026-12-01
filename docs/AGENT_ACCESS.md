# Agent Access (MCP)

Off by default, desktop only. When on, this plugin runs an
[MCP](https://modelcontextprotocol.io) server inside Obsidian that agents can
query while Obsidian is open: at `http://127.0.0.1:27180/mcp` for Claude Code
and Codex, and on a local socket only your user account can open for Claude
Desktop and ChatGPT Desktop ([how Claude Desktop connects](#how-claude-desktop-connects),
[ChatGPT Desktop](#chatgpt-desktop-work-and-codex-only)).
Obsidian itself has no MCP support; the server is this plugin's, and it
stops when Obsidian quits or the plugin is disabled. It is unrelated to other
plugins' servers, such as Local REST API.

- **Agent access**: master toggle
- **Status**: running, or why it is not (for example, the port is taken by another vault)
- **Let agents add to the graph**: off by default. Lets a connected agent analyze notes with its own model and add the results to the graph, so you need no API key in this plugin. See [Building the graph with an agent](#building-the-graph-with-an-agent)
- **Let agents convert PDFs to Markdown** is off by default. It lets a connected agent save a vault PDF's embedded text as a note. [Converting a PDF with an agent](#converting-a-pdf-with-an-agent)
- **Claude Desktop**: choose **Install**, then **Install** in the dialog Claude Desktop opens. The plugin writes a Claude Desktop extension for this vault, `Simple Graph Builder - <vault>.mcpb` in `~/.simple-graph-builder/`, and opens it. Claude Desktop runs it with its own built-in Node.js, so you install nothing else and edit no config file. The extension holds no token: regenerating the token or changing the port does not affect it. If the dialog does not appear, choose **Show file**, then in Claude Desktop open **Settings → Extensions → Advanced settings → Install Extension…** and choose the file. Each vault gets its own extension; install it again after moving the vault
- **ChatGPT Desktop**: choose **Install**, then **Install** on the plugin page ChatGPT Desktop opens. The plugin writes a ChatGPT plugin for this vault in `~/.simple-graph-builder/chatgpt/` and adds it to your personal plugin list, `~/.agents/plugins/marketplace.json`, keeping everything else listed there. ChatGPT Desktop runs it with its own Node.js, and it holds no token. To use it, start a **Work** or **Codex** conversation, type `@Obsidian` and choose the vault. Regular **Chat** cannot use it: see [ChatGPT Desktop: Work and Codex only](#chatgpt-desktop-work-and-codex-only)
- **Port**: for Claude Code and Codex. Change it if something else uses 27180, then copy their settings again
- **Access token**: for Claude Code and Codex; every request over the port must carry it. Claude Desktop does not use it. It is kept in Obsidian secret storage on this device (in local storage on Obsidian before 1.11.4), not in the vault, so it is never synced or committed. **Regenerate** disconnects Claude Code and Codex
- **Claude Code**: copies one command to run in a terminal:
  ```bash
  claude mcp add --transport http --scope user obsidian-graph http://127.0.0.1:27180/mcp --header "Authorization: Bearer <token>"
  ```
- **Codex**: copies a block for `~/.codex/config.toml`:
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
so when a release changes the bridge, its notes say to choose **Install**
again.

### ChatGPT Desktop: Work and Codex only

ChatGPT Desktop runs a plugin that lives on your computer only in
conversations that use your computer: **Work**, which connects to this
computer to run its tools, and **Codex**. Regular **Chat** runs entirely on
OpenAI's servers, which cannot reach the socket. You can still pick the plugin
with `@` there, but its tools are missing and it cannot read the vault. This
is how ChatGPT works, not a setting in this plugin.

The plugin uses the same socket and bridge as Claude Desktop, so the same
rules apply: nothing secret is inside, Obsidian must be open, and each vault
gets its own plugin. ChatGPT keeps a copy of the plugin when you install it,
so when a release changes the bridge, its notes say to choose **Install**
again.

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

In **Agent access**, turn on **Let agents convert PDFs to Markdown** and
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
Projects folder", and it uses three more tools:

| Tool | What it does |
|------|--------------|
| `notes_to_analyze` | Lists notes that are new or changed since they were last analyzed, optionally under one folder |
| `get_extraction_task` | Returns a note's text, the same entity types and rules the plugin gives its own providers, existing entity names to reuse, and a hash of the note |
| `submit_extraction` | Takes the entities and relationships the agent extracted, checks them, and adds them to the graph |

How it behaves:

- **Results are checked like a provider's.** They go through the same parser
  as replies from the plugin's own providers, so an unknown entity type or a
  relationship to an entity that is not in the submission is dropped. The
  agent is told what was dropped and why, so it can fix it.
- **Stale results are refused.** If the note changed after the agent read it,
  the submission is rejected and the agent reads the note again.
- **It only adds.** A submission adds entities and relationships, the same as
  analyzing a note in Obsidian; nothing is removed, and the note's text is
  never edited. If [vault write-back](SETTINGS.md#vault-write-back-opt-in) is on,
  entity notes and `related:` links are written as they are for any analysis.
- **Analyzed is analyzed.** A note the agent submits is recorded as analyzed,
  so **Analyze entire vault** skips it until it changes, and the other way
  round. Submissions are refused while **Analyze entire vault** is running.
- **Exclusions still apply.** Excluded notes are not listed, cannot be read,
  and cannot be submitted.
- **Merging similar entities.** If [entity resolution](SETTINGS.md#entity-resolution-opt-in)
  is on, submissions use embeddings to merge similar entities, which needs
  the embedding provider configured. LLM verification of borderline matches
  is skipped when no chat provider is configured.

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
