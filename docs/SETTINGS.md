# Settings

Everything under **Settings → Simple Graph Builder**. The graph view's own
display and force settings are set in the view itself; see
[Graph View](GRAPH_VIEW.md#display-and-forces).

On Obsidian 1.13 and later, **Agent access**, **Analyze with an API key**,
**Excluded files** and the sections under **Advanced** (vault write-back, entity
resolution and imported projects) each open on a page of their own, with their
current state shown on the row, as Obsidian's own settings do.

## AI apps

Connect **ChatGPT Desktop**, **Claude Desktop and Cowork**, **Claude Code** or
**Codex CLI**, and choose what connected agents may do. Connecting an app turns
on agent access, the local MCP server (desktop only).

- **Let agents add to the graph**: on for new installs, unchanged by updates.
- **Let agents convert PDFs to Markdown**: off until you turn it on.
- **Agent access** page: the server's master toggle, status, port and token.

With PDF conversion enabled, a connected agent can create a note beside a PDF
in the vault when you ask. Both file paths must pass the analysis exclusions.
Start a new conversation after changing permissions so the agent sees the new
tools. [Agent Access (MCP)](AGENT_ACCESS.md)

## Dreaming

Desktop only, off by default, also after an update. What it does and sends:
[Dreaming](AGENT_ACCESS.md#dreaming).

- **Dreaming**: goes back over the graph while Obsidian is open, through ChatGPT
  Desktop and on your ChatGPT plan. Shows how far it is. Applies to this computer
- **Model for dreaming**: GPT Terra or GPT Sol, the newest version your plan has.
  Terra uses less of the plan
- **Location of codex**: shown when ChatGPT Desktop's codex program is not found
- **Undo dreaming**: takes back everything dreaming changed and turns it off. What
  you changed yourself stays
- **Dream in a conversation**: copies a request for Claude or another connected app

## Analyze with an API key (optional)

Obsidian sends notes to a provider itself, without an AI app. This is the only
way to analyze on mobile.

- **API Provider**: Choose between Claude, OpenAI, Gemini, DeepSeek, or Ollama (local)
- **API Key**: Stored per provider, so switching providers never sends one provider's key to another. Not needed for a local server unless it was started with `--api-key`. On Obsidian 1.11.4 or later, keys are kept in Obsidian secret storage on this device, encrypted with the system keychain where available, and not in `data.json`; so they do not sync with the vault, and each device needs its own. Keys saved by earlier versions move there on first load. On older Obsidian they stay in `data.json`.
- **Server API** (local only): Which API the local server speaks — *Ollama* (`/api/chat`) or *OpenAI-compatible* (`/v1/chat/completions`). Use OpenAI-compatible for llama.cpp's `llama-server`, LM Studio, vLLM and similar; set **Host** to the base address without the `/v1` suffix.
- **Model**: Select or enter a custom model name

## Analysis Settings
- **Auto-analyze on save**: Analyze a note each time you save it (2-second debounce), so new and edited notes join the graph without another vault analysis
- **Analyze entire vault** counts new, changed and skipped notes locally. After you confirm, it sends the new and changed notes for extraction, with progress tracking and cancellation support.
- **Automatically correct relationships** is off by default. When enabled, Obsidian checks up to six existing relationships after opening the vault and repeats while the vault stays open. The background review sends one request per 24 hours at most, capped at 6,000 prompt characters and 768 output tokens. It applies changes with a matching original passage that names both entities. Each edit has an undo record.
- **Review relationships after vault analysis** previews a batch after a vault analysis when automatic correction is off. Changes in the preview apply when you choose them.
- **Extraction Mode**: Control extraction depth
  - *Standard*: Max 15 entities per chunk (fast, low cost)
  - *Thorough*: No limits per chunk (comprehensive extraction)
- **Reasoning effort**: How much the model thinks before extracting — *Auto*, *Minimal*, *Low*, *Medium*, *High*, or *Max*. Defaults to *Minimal*: notes are processed in many parallel chunks, so higher levels raise cost and latency noticeably. Each level is sent in the form the model accepts. *Minimal* turns thinking off where the model allows it. On models that always think, such as `claude-opus-5-5`, `gemini-3.8-flash` and `gemini-4-hydrogen`, it uses their lowest level. *Max* uses the model's highest level, such as `xhigh` on `gemini-4-hydrogen`. Models that don't support the setting (such as `claude-haiku-4-5`) are flagged in settings and simply ignore it.
- **Chunked Processing**: Long notes are automatically split into ~500 token chunks and processed in parallel (max 3 concurrent)

Use **Review graph relationships** to run a batch when the vault is up to date.
Use **Review relationship** in the graph inspector to edit or retract a source
locally, flag it for the next batch, or ask the model to check a single excerpt.
Background review gives flagged sources priority and continues through older
relationships across runs. It applies corrections to the evidence from one
note. Inconclusive excerpts and evidence from other notes are preserved.
See [Relationship review and correction](RELATIONSHIP_REVIEW.md) for examples and undo.

## Analysis Exclusions

Under **Analysis → Excluded files**, add one vault-relative path or pattern per
line to **Excluded files and folders**. Exclusions apply to **Analyze current note**, **Analyze entire
vault**, **Auto-analyze on save**, and relationship review, before note content is read or sent to a
provider. Vault analysis reports excluded notes separately from unchanged or
short notes.

| Pattern | Excludes |
|---------|----------|
| `skills` or `skills/` | The root `skills` folder and all its descendants |
| `skills/**` | Everything beneath the root `skills` folder |
| `templates/*.md` | Markdown files immediately inside `templates` |
| `**/SKILL.md` | Files named `SKILL.md` anywhere, including the vault root |
| `notes/draft.md` | That exact file |

Patterns are anchored at the vault root. `*` matches characters within a path
segment, `?` matches one character, and a whole `**` segment crosses any number of
folders. Other characters are literal; regex, negation, and comment syntax are
not supported. Blank lines and surrounding whitespace are ignored. Matching is
case-insensitive and Unicode-normalized; both `/` and `\` separators work.

**Respect Obsidian excluded files** additionally honors **Files and links →
Excluded files**, using Obsidian’s matching rules rather than interpreting its
entries as plugin globs. This toggle is off by default. If the native matcher is
unavailable, the plugin stops opted-in analysis and asks you to turn the toggle
off; your custom patterns continue to work with it off.

Changing exclusions affects queued and future analysis; a note already being
analyzed finishes. Existing graph data, search results, and written links are
kept. Use **Remove current note from graph** to remove prior contributions and
the note's analysis record.
Standalone write-back commands remain independent of analysis exclusions.
Plugin-managed entity notes are always excluded from analysis.

## Entity Resolution (Opt-in)
Enable embedding-based entity resolution for intelligent deduplication:
- **Enable embeddings**: Turn on the hybrid resolution pipeline
- **Embedding provider**: OpenAI, Gemini, or a local server — chosen independently of the chat provider, so a local chat model does not force local embeddings
- **Embedding server API** (local only): *Ollama* (`/api/embed`) or *OpenAI-compatible* (`/v1/embeddings`), set separately from the chat provider's API
- **Embedding server host** (local only): leave blank to reuse the chat provider's host; set it when embeddings run elsewhere
- **Embedding API key**: Separate key for embedding API calls, kept like the API key above
- **Embedding model**:
  - OpenAI: `text-embedding-3-small` (1536 dims), `text-embedding-3-large` (3072 dims)
  - Gemini: `gemini-embedding-001` (768 / 1536 / 3072 dims)
  - Ollama: `nomic-embed-text` (768 dims), `mxbai-embed-large` (1024 dims)
- **High confidence threshold**: Auto-merge above this similarity (default: 0.90)
- **Low confidence threshold**: LLM verification range floor (default: 0.80)
- **Enable LLM verification**: Verify ambiguous matches with LLM calls
- **Compute embeddings**: Generate embeddings for existing nodes
- **Clear resolution cache**: Reset learned token mappings

## View
- **Open graph in main window**: Toggle to open the graph visualization in a main tab instead of the right sidebar
- **Show note nodes**: Include your notes in the graph alongside the entities they mention. Turn off for an entity-only view
- **Minimum connections**: Hide nodes with fewer than this many connections

## Literature search

- **Contact email:** optional real contact address included with PubMed requests.
- **PubMed API key / OpenAlex API key:** optional literature credentials, kept
  separately from extraction keys. Uses Obsidian secret storage when supported,
  otherwise session memory. No literature key is written into the graph/settings file.
- **Literature results per page:** 10, 20 (default) or 50 per source, with a
  100-record source cap. Additional pages require an explicit action.
- **Clear literature cache:** clears the bounded ten-minute in-memory cache.

These settings work independently of the selected model provider and agent
access. See [Literature search](LITERATURE_SEARCH.md).

## Vault Write-Back (Opt-in)
Off by default. This is the only part of the plugin that writes into your notes.

- **Create entity notes**: master toggle. Writes one note per entity, carrying its aliases, type and relationships
- **Entity folder**: where those notes live (default `Entities`). Notes in this folder are never analyzed
- **List relationships in entity notes**: adds a Relationships section linking each entity to the ones it connects to, so entity-to-entity edges show up in Obsidian's own graph
- **Link notes to their entities**: adds a property to each analyzed note listing the entities found in it
- **Property name**: which frontmatter property that is (default `related`)
- **Write links for the whole vault** / **Remove written links**: apply or undo across the vault; no API calls either way

**What the plugin edits, exactly:** in your own notes, only that one property — your prose is never touched. In entity notes, the `aliases`, `entity-type` and `sgb-id` properties and the text between the `%% sgb:managed:start %%` and `%% sgb:managed:end %%` markers. Anything you write outside those markers is kept through every regeneration, and a file that does not carry the plugin's `sgb-id` is never overwritten or deleted.

## Imported projects

See [Importing med-lit Projects](MED_LIT_IMPORT.md#managing-imported-projects).

## Data Management
- View graph statistics (nodes by entity type, total relationships)
- **Graph copies**: copies made each day before dreaming first changes the graph, with **Restore**. See [Dreaming](AGENT_ACCESS.md#dreaming)
- Clear all graph data

## Support
- **Show what's new after updates**: on by default. After a feature update (0.9.0, not 0.9.1), shows that release's changelog once. A fresh install shows nothing, and nothing is fetched: the notes are bundled with the plugin
