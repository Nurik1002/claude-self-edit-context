# Self-edit context for Claude Code

Give Claude three tools to inspect its chat, replace finished work with a short note, and recover the original detail later. Claude chooses what to fold and writes the note. The plugin makes no extra model calls. It changes the copy of the conversation sent to the model; the original messages stay in the local transcript.

## Install

Requires **Claude Code 2.1.348 or later**, with mods enabled. To install the implementation from its review branch:

```sh
claude plugin marketplace add 'Nurik1002/claude-self-edit-context#feature/reversible-context-edits'
claude plugin install self-edit-context@nurik-context-tools
```

After the branch is merged, new installs can omit `#feature/reversible-context-edits`. Start a new chat. For a single session from a checkout, use `claude --plugin-dir ./plugins/self-edit-context`. No API key, server, extra runtime, or package install is needed for the plugin.

In a long task, try: **“Fold the finished file reads into a note. Keep the decisions and open questions. If you need an exact line later, read the original.”** You can also ask Claude to undo an edit or restore all edits.

## Automatic self-edit at 500,000 tokens

After a main chat request reaches **500,000 input tokens**, the plugin asks Claude to inspect finished work, preview useful folds, apply them, and continue the task. It counts uncached input, cache reads, and cache writes for that single request. It does not count output tokens or add up earlier requests.

Claude receives the instruction on the next normal model request. If the chat is idle, it waits for your next turn. This is a trigger, not a hard limit. The usual tool permissions apply. The plugin sends one instruction per crossing and re-arms after a request drops below the threshold. To change the threshold, set the plugin's `threshold_tokens` option; `0` turns off automatic edits. Manual edits still work.

## Tools

| Tool | What Claude can do |
| --- | --- |
| `context_outline` | Page through rows and block IDs. `active` lists accepted edits. `delivery` shows whether the last main request used them, how many it used, and the measured change in message length. |
| `context_read` | Read a row, block, or completed call result. Choose `working` or `original`. Use the returned offset for the next 4,000 Unicode characters. |
| `edit_context` | Preview a batch with `dryRun: true`. Check `activeAfter` and `skipped`, then apply the exact plan in a separate call. A batch with no matching folds returns no plan. |

Example tool inputs (use actual IDs from the outline):

```json
{"operations":[{"fold":"call:toolu_example","note":"Parser accepts UTF-8; the byte limit is checked before decoding."}],"dryRun":true}
```
```json
{"apply":"plan:toolu_preview_example"}
```
```json
{"operations":[{"restore":"call:toolu_example"}],"dryRun":true}
```

A **fold** shortens a text-only tool result and keeps its call and ID. A **replacement** (`id`, `replacement`) edits an old assistant text block; `null` removes it. A **range** (`foldRange: {from, to, note}`) replaces complete rows from a finished turn, including both halves of every tool call in the range. `restore` takes an active edit ID or `"all"`. Restores use the same preview and apply steps. Overlapping edits are refused: restore the first edit before replacing it.

After a resume, Claude Code can send a different Bash command than the one in the local session view. The preview compares each target with the last outgoing main request. A mismatched fold is listed under `skipped`; other matching folds can still form a plan. Apply checks that plan again. If a target changes after apply, the whole request goes out unchanged. Claude receives a short delivery update on its next normal step. `context_read` shows a fold in the working view only after a successful provider response. The original stays available throughout.

## How this differs from Pi

The design follows Gilad Barnea's MIT-licensed [pi-self-edit-context](https://github.com/giladbarnea/pi-self-edit-context/tree/dbd33a1b4ea9fe2655cf988644589f20278448dc): stable targets, preview before apply, paired tool calls, and reversible edits. Pi can rebuild its own message history. This port uses Claude Code's [mods API](https://code.claude.com/docs/en/plugins/mods/reference) to apply the edits to outbound Messages API requests instead. It does not edit transcript files or call `/compact`.

- User prompts, system instructions, signed thinking, images, PDFs, and unknown block types are not edit targets. If Claude attaches a reminder to a file read, folding the read keeps the reminder. There is no `dropThinking` operation. Only the main conversation gets the three tools.
- Each tool runs after Claude Code's usual `PreToolUse` hooks and permission checks. The plugin does not run shell commands, read files, or send requests to another service.
- The plugin handles direct Anthropic and Azure Foundry Messages endpoints. Bedrock, Vertex, custom gateways, and hosts that block user mods from seeing model requests are outside this version's scope. Without an eligible request to verify, new folds cannot be previewed or applied. Restoring all edits stays available.
- The session stores edit IDs, change checks, and the notes you supplied. It does not keep a second copy of the original conversation. Disabling the plugin stops the projection. `/clear` and a new fork start without active edits. A resumed session can use its saved edits while the original targets and the apply call are still present.
- An edit never splits a tool pair. If a target changes, occurs twice, or disappears after native compaction, the plugin sends the original request. Use `context_outline` to see why, then preview `restore: "all"` to clear stale edits. Details already removed by Claude Code's own compaction cannot be recovered by this plugin.
- Claude Code exposes at most 4,096 messages to a mod and limits the request body available to the hook to 4 MiB. Requests outside these limits do not use the edits.
- `estimatedTokensSaved` is a rough estimate from the change in serialized message length. A lower token count does not guarantee a lower bill: edits can invalidate part of the prompt cache. The native context meter and auto-compaction still see the original conversation.

## Check a checkout

```sh
npm test
claude plugin test plugins/self-edit-context
claude plugin validate --strict plugins/self-edit-context
claude plugin validate --strict .claude-plugin/marketplace.json
```

The Node and Claude Code tests use local fixtures. They do not load real chats or contact a model. [MIT license](LICENSE).
