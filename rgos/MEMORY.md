# Memory that survives a model switch

**Keep the evidence. Send only what the next step needs.** If Claude writes a draft and ChatGPT reviews it, both should see the goal, completed work and permitted sources. A switch should continue the task without another model call just to summarize it.

## One private installation

Each installation has its own chats and task board. Bots on that installation can collaborate in groups, hand work to each other and review the same brief. Pairing a phone opens the same owner’s chats. Use separate private engine routes for direct chats.

Older versions offered sharing between people’s installations. Upgrading leaves transcripts, previous posts and credentials in place. The worker skips identified imported exchanges and their recorded dependencies when gathering new context. It does not fetch further updates or send the old queue. If an interrupted request depends on a retired source, stop it and make a fresh request with the details you want to use.

## Import notes from another assistant

1. Open **Settings → Bots → Import memory** on Mac or phone. From **Chat tools → Chat memory → Import memory**, the current direct chat is already selected.
2. Choose **Copy prompt** in RGOS. Paste the prompt into the other assistant, then paste its answer back into RGOS. You can also paste your own list. Use one fact per line. Remove anything you don’t want a bot to use. Check dates, names and amounts.
3. For saved notes, use **Add files** or drop up to 10 UTF-8 `.txt` or `.md` files into the panel (256 KB total per selection). RGOS appends their text to the draft. Keep each fact on a separate line. Markdown headings and table rows count as notes. RGOS removes list, task, quote and heading markers, turns tabs into spaces and skips lines with no letters or numbers, such as rules and code fences. Your own notes carry no assistant label. Choose a source to add one. File names stay on the device.
4. Choose **Edit notes** to correct, remove or categorize individual lines. RGOS splits up to 240 lines into batches of up to 24 notes and 8,000 characters. Keep each note within 500 characters and choose up to eight direct chats. A repeated note names the earlier row. RGOS does not decline a note for its wording.
5. **Review import** sends the selected lines in the current batch to your private worker. Check the bots, future model access and connected memory destinations. **Add to memory** saves each new note as its own message. No model runs during import. If a chat has an Optimal Engine connection, this also submits its new notes to that private workspace. The receipt distinguishes confirmed saves from unconfirmed ones.
6. Select **Next batch** to review the next group. Your bot choices carry over. Closing the panel discards outstanding batches and keeps confirmed notes.
7. In each receiving chat, choose **Chat tools → Chat memory → Show → Imported notes**. Search by text or category. Follow a note back to its message, or exclude it and its linked replies from future recall. Each chat has an independent copy.

The worker holds an unapproved review in memory for up to three minutes. Changing destinations or permissions requires a fresh review. Repeating a note skips existing imports in that chat, even excluded copies, after normalizing capitalization, spacing and Unicode. Check for paraphrases yourself. An interrupted save can leave local messages without a confirmed engine receipt. Check the destination before taking further action.

Imports use normal chat history, access controls and exclusions. They can influence a later reply or collaborative task. They do not change bot instructions, run a skill or authorize a tool. Every model enabled for a bot can read its imported notes, including one you enable later. Keep copies only where you want them used. Excluding a note leaves the transcript, earlier exports and connected copies intact.

## Check a reply and make corrections

Open **Message actions → Chat memory sources** to see links to recent chat messages, earlier matches and referenced exchanges in the last successful answer step. Only message identifiers are recorded. Source links open the original message, even when just an excerpt was used. Old replies have no retroactive record. Specialized reviews, image questions and task-board assignments use separate inputs. The list is not a record of model reasoning, tools, private profiles or external workspace data.

In **Chat tools → Chat memory**, search your messages and explicit remember requests, inspect the latest 200 verified receipts on the currently configured route, or manage excluded exchanges. A receipt reports a past save. Exclusion changes future recall and leaves the transcript and connected copies intact. To correct outdated details, write a new correction, check the draft and send it. Fact, preference and process choices format a normal Remember request. They do not create another knowledge store.

## What works today

| Layer | Behavior |
|---|---|
| [Work in progress](server/runtime.mjs) | SQLite keeps bot instructions, chat history and task checkpoints across restarts. An interrupted sequence can resume at the unfinished step. |
| [Recent context](server/memory.mjs) | A turn gets up to 200 messages and 80,000 characters of the chat, in time order. A long message is clipped to its head and tail, not dropped. Stopped, failed and paused exchanges are shown too, with bot replies marked "(did not finish)". Each bot reply carries up to eight of its own steps. Excluded exchanges stay out. |
| [Your wording](server/memory.mjs) | RGOS is self-hosted for one owner. The composer intercepts recognized credentials for [Vault](VAULT.md). The worker rejects detected credentials and saved secret values of eight or more characters before storing a new chat request. Detection is incomplete. Imported notes, files and prior messages may still reach a model. |
| [Earlier evidence](server/memory.mjs) | On SQLite builds with FTS5, RGOS can match completed text anywhere in the same chat before the request, both yours and bot replies. File-only posts are ineligible. Rare terms, names, amounts and your explicit corrections help rank up to ten distinct excerpts of at most 1,200 characters each, at most five of them from bots. Each excerpt says who spoke and links to its original message. |
| [Models and history](server/permissions.mjs) | Any model enabled for a bot can read the chats that bot is in, including a model you enable later and bots in a group with different models. A helper bot answers with its own models. Removing a model stops its use at once. Resume uses the bot’s current models. Image reviews and comparisons stay on their approved models. Only excluded exchanges, and old shared posts from retired versions, stay out. |
| [New versions](server/activity.mjs) | Revising a completed request appends a new exchange. Recent and older lookups stop before the original. The explicit reply link is kept only when allowed. Revisions never repeat a remote save or search. A new version uses the bot’s current models. Excluding an ancestor prevents reuse of its derived versions. |
| [Connected memory](README.md#one-private-host-for-phone-and-desktop) | In a linked direct chat, an explicit “remember” can save an owner message to a dedicated Optimal Engine workspace. Search can nominate up to ten source IDs through matching receipts. RGOS reads the original local text. A receipt confirms storage only. |

When a linked chat accepts a request, the worker records the identity of its configured engine and workspace. Only that destination can be used to save or look up the message, including after a restart or a retry. A request with every permitted model on hold waits before contacting the engine. Older receipts without a verified engine identity stay local and cannot confirm a save or nominate a source. Earlier messages remain available for permitted local recall.

Excluding a finished exchange blocks that exchange and replies that depend on it through tracked quotes, selected passages, earlier-message citations, revisions or recorded comparison sources. RGOS follows these links across multiple replies, even after a restart. Use **Show source** to find a blocking exchange. If the reply has several excluded sources, each must be restored separately. A queued reply or comparison must still have access to its quote before a connected search or save can start. The worker checks again after waiting for the engine. Exclusion cannot recall a request already in transit. Restoring access does not run a paused task.

A local exclusion leaves the transcript, connected services and backups intact. RGOS cannot track every copy of an idea. Text copied by hand, paraphrases and ordinary answers shaped by recent history without a recorded source link can remain available. Earlier comparisons may also lack source records.

## How earlier messages are selected

On the first lookup in a chat, SQLite indexes the completed text in a temporary, contentless full-text index. It holds search terms, their message row numbers and simple labels for notes, questions, corrections and bot replies. Subsequent lookups add newly appended messages and replies that have since finished. Closing the database releases the index. A restart rebuilds it on demand, so the first lookup in a long chat can take longer. Custom SQLite builds without FTS5 retain the earlier scan of up to 6,060 messages.

RGOS uses up to 12 distinct search terms. For each term it considers the earliest and latest eight matches from you and the same from bots, up to 16 of your recent statements and up to eight recent corrections. A multiword query can add 32 matches containing every term from you and 32 from bots. That gives at most 736 local candidates before merging duplicates. RGOS checks chat, time, exclusions and source text again before passing evidence to the model. The index alone cannot authorize a message. The local lookup makes no model calls or external requests.

Local search also checks four pairs of related business terms. These are deadline and due date, price and cost, client and customer, and supplier and vendor. It splits the existing lookup allowance between the alternatives and favors exact wording. For a reference such as AB-410, it checks the complete code before using a match. The connected engine still receives the original search terms.

For better results, include a distinctive project name, reference number or phrase. A common word can match more records than the shortlist holds. A question using different vocabulary can miss the source entirely. Use the source links to check what RGOS supplied and whether the answer reflects the latest decision.

## Why keep prompts small?

[Lost in the Middle](https://aclanthology.org/2024.tacl-1.9/) found that models sometimes missed relevant material buried in long prompts. [Anthropic’s engineering guide](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) describes keeping task state and fetching details on demand. For RGOS, reserve space for the current request, verified work, unresolved questions and the next action before adding history.

**A context window and a subscription allowance are separate limits.** Measure prompt size, attempts and actual provider usage separately. Character counts cannot establish tokens or remaining quota. [Codex guidance](https://developers.openai.com/codex/pricing) recommends trimming unnecessary context. [Anthropic’s account guidance](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) flags possible credit use by third-party tools. Apply [the subscription checks](PROVIDERS.md) to background work too. Pause when no eligible route remains.

RGOS requests lexical search for both contexts and durable memories. For an engine without background model calls, disable session summarization and extraction on the engine host with `config :optimal_engine, :session, llm_summary: false, llm_extraction: false`. Check indexing and outbound traffic separately. RGOS cannot attest to remote host settings.

## What to build next

1. **Handle changes explicitly.** Keep reviewed knowledge in Optimal Engine with source, author, audience, effective date and revision. If a budget moves from $500 to $800, cite the correction for today’s amount and the earlier source for the original amount. Ask when two sources conflict. Keep private chats separate unless the owner shares selected evidence.
2. **Test paraphrases.** Compare lexical search with the engine’s hybrid search under the same prompt budget and a verified local embedding setup. Exact terms help find invoice numbers. Semantic matching can connect “renewal” with “extend the agreement.” [Anthropic’s retrieval experiments](https://www.anthropic.com/research/contextual-retrieval) motivate testing the combination. Keep it only if it improves recall at acceptable latency.
3. **Verify forgetting.** Track derived copies, exclude forgotten material from reindexing and reapply exclusions after restore. Explain transcript and backup retention separately.

## How to measure progress

Run `node --test server/memory.test.mjs server/memory-import.test.mjs server/memory-relevance.test.mjs server/context.test.mjs server/permissions.test.mjs server/recall.test.mjs` from `rgos` for isolated checks. The [release target](../RGOS-PLAN.md) requires two distinct measurements.

- **Retrieval.** The [synthetic tests](server/recall.test.mjs) check 50 expected sources across 1,000 messages, four bots and two groups. A separate chat with 12,000 owner notes and 100 file-only posts tests the first decision, old corrections, revision boundaries, exclusion and restoration, source links and a simulated provider switch after restart. It checks that excluded earlier notes stay out of prompts. “Carriage hue?” misses “a wagon painted crimson” because the local search has no matching words. Test any connected index separately.
- **Answers.** With verified subscriptions, require 45 of 50 correct with evidence, all corrections honored, no privacy leaks and no forgotten facts resurfacing. Include questions with no answer. Force a quota failure and check that the next model uses the latest decision without repeating finished work.

[LongMemEval](https://arxiv.org/abs/2410.10813) tests updates, timing and knowing when information is absent. [LongMemEval-V2](https://arxiv.org/abs/2605.12493) extends evaluation to learning workflows. Finding the right message and acting on it correctly each need their own test.
