# Self-edit context for Claude Code

Claude can replace hundreds of finished steps with one **checkpoint**, a short summary it writes itself. It can search the original conversation, read exact details, or undo the checkpoint later. The plugin changes the copy sent to the model. The original messages stay in Claude Code's transcript.

## Install

Requires **Claude Code 2.1.348 or later**, with mods enabled. Install from the public GitHub marketplace:

```sh
claude plugin install self-edit-context --marketplace Nurik1002/claude-self-edit-context
```

Start a new chat. The plugin uses Claude Code's existing model connection. For a single session from a checkout, use `claude --plugin-dir ./plugins/self-edit-context`.

See [releases](https://github.com/Nurik1002/claude-self-edit-context/releases) for tagged versions and [what the hooks do](plugins/self-edit-context/README.md) for permissions, request changes, and stored data.

In a long task, try: **“Checkpoint the finished work now. Keep the decisions and open questions. Check the actual input count after applying it.”** To undo it, ask Claude to **“Restore all context edits.”**

## When Claude self-edits

| Plugin option | Default | Meaning |
| --- | ---: | --- |
| `threshold_tokens` | 500,000 | Ask Claude to make a checkpoint when one main request reaches this many input tokens. Set to `0` for manual edits only. |
| `history_tokens` | 12,000 | Aim to keep this much conversation history. Choose a value from 5,000 to 20,000. |

Claude receives the reminder on its next normal step. It can defer or skip the edit. If Claude has not used a context tool, the plugin can remind it **once** when the turn ends or input grows by another 20% of the threshold. The plugin never starts a turn or calls a second model.

The next cycle normally starts after input falls to 80% of the threshold (400,000 by default). A confirmed edit can also qualify once, even after a resume. For example, if input drops from 630,000 to 430,000, Claude gets a new reminder when it reaches 500,000 again. If the edit saves less than 20% of the threshold or leaves input at or above it, the plugin waits for 100,000 more tokens of growth at the default settings. Restoring a large history does not immediately ask Claude to shorten it again.

After an unfinished checkpoint or a model switch, the plugin can send one recovery reminder. Input must grow by another 20% of the threshold and reach the threshold on a verified full request. The plugin measures growth on the new model after a switch. It never compares savings across models.

**The history target is a goal.** The model also receives its system prompt, tool definitions and other setup. User instructions, system messages, images, unknown content, current work and unverified exchanges can keep history above target. The plugin works from oldest to newest.

The preview estimates text at about four serialized characters per token. It counts images separately using [Claude's image sizes and 28-pixel tiles](https://platform.claude.com/docs/en/build-with-claude/vision-coordinates), including images in tool results. A larger file with the same pixels does not cost more history. `history.images` in the outline and `checkpoint.images` in the preview show the count, `estimatedTokens` and `fallbackCount`. A URL, file ID or unreadable header reserves the model's maximum image allowance. The plugin never fetches, resizes or removes an image. The provider's actual input count already includes images.

## Checkpoint and recovery

1. Claude calls `context_outline` with `{"limit":1}` to see the current budget and delivery status.
2. Claude writes a cumulative summary of finished work, including earlier notes, decisions, constraints, file paths, checks and open work. It previews **one** checkpoint, even during a single long tool loop:

   ```json
   {"dryRun":true,"operations":[{"checkpoint":"Parser now accepts UTF-8. Length is checked before decoding. Tests passed. Next: check the release notes."}]}
   ```

3. The preview reports the number of complete steps, tool pairs and old thinking blocks it can retire. Claude checks the result and calls `edit_context` separately with `{"apply":"plan:…"}` using the returned ID. The checkpoint replaces prior edits. Only the previewed steps retire. Each includes the assistant reply and **all** its tool results. The summary stays in the original assistant tool call. The plugin keeps a short assistant marker if needed to preserve message order around user text.
4. After a successful request, `context_outline.delivery.measurement` shows **before and after input tokens** and their signed difference. This includes new activity and counts uncached input, cache reads and cache writes once. It excludes output. The plugin keeps the first confirmed measurement for that apply across retries and resumes. It needs counts from the same model. The `history` section estimates setup and conversation tokens separately when Claude Code provides a local breakdown.
5. To recover a detail, call `context_outline` with `{"search":"exact text"}`. Pass a hit's `id` and `offset` to `context_read` with `"source":"original"`. The search is literal and case-sensitive. To read the summary itself, use its `checkpoint:…` ID in the working view. To undo, preview `{"dryRun":true,"operations":[{"restore":"all"}]}` and apply the returned plan.

A checkpoint can cover more than 128 rows and uses one edit slot. Aim for 4,000–6,000 characters in the summary. The limit is 12,000 characters. If the history is already short or a cut would not help, Claude gets no plan.

Some [server tools such as Advisor](https://platform.claude.com/docs/en/agents-and-tools/tool-use/advisor-tool#usage-and-billing) can run the model several times. The plugin counts the input from the last main model pass. When Claude Code supplies only a combined total, the plugin skips that reading for reminders and measurements.

## Tools

| Tool | What Claude can do |
| --- | --- |
| `context_outline` | Inspect delivery, input counts and the original row index. Search readable originals. `candidates` suggests up to five large results for **individual** folds. |
| `context_read` | Read a summary, row, block, or completed call result. Choose `working` or `original`. Pass `next` as the next `offset` for pages of 4,000 Unicode characters. |
| `edit_context` | Preview a checkpoint or a batch of smaller edits. Apply only the returned plan. Undo by ID or restore all. |

### Smaller edits

Example tool inputs (use actual IDs from the outline and preview):

```json
{"operations":[{"fold":"call:toolu_example","note":"Parser accepts UTF-8; the byte limit is checked before decoding."}],"dryRun":true}
```
```json
{"apply":"plan:toolu_preview_example"}
```
```json
{"operations":[{"restore":"call:toolu_example"}],"dryRun":true}
```

- A **fold** shortens a completed text result and keeps the tool call. Copy `candidates[].fold` into `fold`. A unique tool call or result block ID (`row:…/bN`) also resolves to its `call:` ID. Check that the work is done before choosing a result. `candidates[].maxNoteChars` gives the 2,000-character limit. If `skipped[].reason` says the note is too long, shorten it and preview the same ID again.
- A **replacement** (`id`, `replacement`) edits an old assistant text block; `null` removes it.
- A **range** (`foldRange: {from, to, note}`) uses whole row IDs. It can replace up to 128 complete rows from a finished turn. In a single long turn, or when a range includes protected content or a partial pair, check `resultOnly`. The preview can offer up to five complete results inside those bounds instead. It keeps every call, the rest of the rows and all protected blocks. The results share one range note of up to 8,000 characters.
- `restore` takes an active edit ID or `"all"`. Restores use the same preview and apply steps. Each result in `resultOnly` can be restored separately. The note stays with the first remaining result. Restore an overlapping edit before replacing it.

The preview compares each target with the last outgoing main request. For a whole checkpoint, Claude Code may omit `replace_all: false` from an `Edit` call or add `cd <directory> && ` to a `Bash` command. The directory must be a plain absolute path matching both the host's project root and its current directory at preview. All other arguments, call IDs, result text and error flags must match. The plugin records a separate fingerprint for each version and checks both again at apply. It never runs the command.

Unverified steps stay in the chat. Individual folds still require the original call and list mismatches under `skipped`. If a target changes after apply, the request goes out unchanged. `context_read` shows working edits only after provider acceptance.

After a retry, Claude Code can send an older tool list. If the plugin definitions are missing, the plugin checks the active main step, model, and latest completed tool exchange against the local chat. `context_outline` shows `verification: "recent main exchange"` when that check succeeds. The plugin leaves the tool list intact. If the chat cannot be identified, the request goes out unchanged.

On a [thread continuation](https://platform.claude.com/docs/en/build-with-claude/message-threads), the provider holds the earlier messages. The plugin passes the request through unchanged. `edit_context` returns `deferred: true`. Continue the task and check the outline on the next full request. A deferred call makes no edit.

## How this differs from Pi

The design follows Gilad Barnea's MIT-licensed [pi-self-edit-context](https://github.com/giladbarnea/pi-self-edit-context): stable targets, preview before apply, paired tool calls, and reversible edits. Pi can rebuild its own message history. This port uses Claude Code's [mods API](https://code.claude.com/docs/en/plugins/mods/reference) to apply the edits to outbound Messages API requests instead. It does not edit transcript files or call `/compact`.

- Only the main conversation gets the tools. Checkpoints retire old thinking with complete steps. The tools never expose thinking text or rewrite signatures. If the host uses adaptive thinking without an explicit binding policy, checkpoint and restore requests with retained signed thinking use the provider's [prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks) to drop invalidated blocks. User text and system messages stay in order. A result with an inline system reminder stays in place; a reminder that Claude Code moved to a system message stays there.
- Each tool runs after Claude Code's usual `PreToolUse` hooks and permission checks. The plugin does not run shell commands, read files, or send requests to another service.
- The plugin handles direct Anthropic and Azure Foundry Messages endpoints. Bedrock, Vertex, custom gateways, and hosts that block user mods from seeing model requests are outside this version's scope. New folds need a verified request. A thread continuation also defers restores until Claude Code sends full history again.
- The session stores edit IDs, change checks, and the notes you supplied. It does not keep a second copy of the original conversation. Disabling the plugin stops the projection. `/clear` and a new fork start without active edits. A resumed session can use its saved edits while the original targets and the apply call are still present.
- An edit never splits a tool pair. If a target changes, occurs twice, or disappears after native compaction, the plugin sends the original request. Use `context_outline` to see why, then preview `restore: "all"` to clear stale edits. Details already removed by Claude Code's own compaction cannot be recovered by this plugin.
- The plugin checks at most 4,096 messages and 16,777,216 characters of uncompressed request JSON. If it cannot check a large request, it sends the original. A successful main step can still report the token threshold and tell Claude to continue without retrying that edit.
- `estimatedTokensSaved` uses about four serialized characters per token. Use the provider measurement to check the actual change. A lower token count does not guarantee a lower bill: edits can invalidate the prompt cache. Claude Code keeps its original transcript and its own compaction settings.

## Check a checkout

```sh
npm test
claude plugin test plugins/self-edit-context
claude plugin validate --strict plugins/self-edit-context
claude plugin validate --strict .claude-plugin/marketplace.json
```

The Node and Claude Code tests use local fixtures. They do not load real chats or contact a model. [MIT license](LICENSE).
