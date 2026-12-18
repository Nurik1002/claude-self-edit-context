# Self-edit context for Claude Code

Claude can replace finished work with a short summary called a checkpoint. It can then find an exact detail in the original chat or undo the edit. The plugin changes the copy of the conversation that Claude Code sends to the model. It leaves the original messages in the transcript.

Use Claude Code 2.1.348 or later with mods enabled. Start a new chat and ask: **“Checkpoint the finished work. Keep my decisions and the next steps. Tell me how many input tokens the next request used.”** To undo, ask: **“Restore all context edits.”**

## Tools and permissions

The mod runs local JavaScript. Only `hooks/register.js` calls Claude Code's mods API. It registers five hooks:

| Hook | What it does |
| --- | --- |
| `session.start` | Adds three tools: `context_outline` lists or searches the chat, `context_read` retrieves a page, and `edit_context` previews, applies or restores edits. |
| `tool.offer` | Hides these three tools from child agents. |
| `tool.run` | Supplies results for the three tools it registered, after Claude Code runs `PreToolUse` and checks permissions. It refuses child calls and passes calls from other mods on unchanged. |
| `http.fetch` | Checks the main conversation's outgoing model request and applies verified edits to that request. See below. |
| `turn.step` | Uses the provider's input counts to report delivery and savings. It can add a reminder to Claude's next normal step. It does not start a new turn. |

The three tools have no built-in implementation. Claude Code's [tool registration contract](https://github.com/anthropics/claude-code/blob/6ddcb4a94cd8e65f335fa2f595f687e28b5d2922/mods/types/claude-code.d.ts#L4355-L4361) requires the mod to supply each result. Its [`tool.run` example](https://github.com/anthropics/claude-code/blob/6ddcb4a94cd8e65f335fa2f595f687e28b5d2922/mods/types/claude-code.d.ts#L5940-L5943) shows how to do that after the host checks permissions. The mod does not handle other tools or change permission settings.

## What goes to the model

The network hook handles only Claude Code's existing Messages API POST to `api.anthropic.com/v1/messages` or the configured Azure Foundry resource at `*.services.ai.azure.com/anthropic/v1/messages`. It uses the same address, method and authentication. It makes no separate requests. It runs no shell commands, reads no environment variables or files, and needs no credentials of its own.

Claude must preview an edit and apply its plan in a separate call. The hook checks the session, source messages and successful apply result. If it cannot verify them, it forwards the original request. An edit can shorten old assistant text or tool output, or replace completed steps with the summary from the preview. The summary and any details recovered with the tools go to the same model as other chat content. User instructions, system messages and images stay in place.

On a thread continuation the provider holds earlier messages. The plugin forwards the request unchanged and defers edits until it can verify a full request. It keeps the first confirmed input change for each apply across retries. For server tools with several model passes, the plugin uses the last main pass and skips combined totals when it cannot separate them.

The hook checks header names and Claude Code's request class and session hints to exclude other conversations. For a changed body it removes any stale `Content-Length`. After a checkpoint or restore, retained signed thinking can refer to an earlier conversation prefix. For adaptive thinking with no explicit policy, the hook adds the [provider's prefix check](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks) (`anthropic-beta` and `thinking.block_binding`) so the provider can drop invalidated blocks. It never rewrites a signature.

## Local data and settings

The code enumerates and sorts message fields to compare content even when JSON keys arrive in a different order. It inspects block fields to keep unfamiliar content intact and decodes small image header segments to estimate image size. It does not execute message content or fetch images.

For checkpoint previews the plugin asks Claude Code for its project root and working directory. It can match an added `cd <directory> && ` prefix only when both paths agree with that exact directory. It can also match an omitted `replace_all: false` on an `Edit` call. All other arguments and the result must match. It checks each version again at apply.

Claude Code keeps plans, notes, target IDs, content fingerprints, reminders and delivery counts in the current session's plugin state. The plugin does not keep a second transcript. Disable the plugin to stop applying edits. It cannot recover messages Claude Code has already removed from its own history.

The two optional settings are numbers. `threshold_tokens` defaults to 500,000 input tokens in one request. Set it to `0` for manual edits only. After an unfinished checkpoint or a model switch, the plugin can remind Claude once more after input grows by 20% of the threshold. `history_tokens` defaults to 12,000. It sets a target for conversation history. A checkpoint summary can use up to 12,000 characters.
