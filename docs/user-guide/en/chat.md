---
id: "chat"
slug: "chat"
title: "Chat & attachments"
updatedAt: "2026-12-30"
reviewedAt: "2026-12-30"
reviewedSourceHash: "b1f43984e49ad805da8ab85aa682fce3e437571be7aa378e1cab392f0723052d"
---
# Chat & attachments

<a id="goal"></a>
## Outcome

Send messages and use files safely.

<a id="steps"></a>
## Steps

![Choose, configure, confirm](../assets/setup-flow.svg)

1. Choose or create a conversation and check the current model.

2. Attach a file and review its content and model compatibility before sending.

3. Stop generation if needed; use a new conversation for separate context.

4. Tap the magnifying glass at the top to find messages, attachment names, or document titles and text as they were sent. Each matching message counts once. Start at the newest match and use the up and down arrows to move between matches. In the Web search field, Enter and Shift+Enter also move between matches. Press Esc to close.

5. To keep several messages together, open a message menu, choose Multi-select, check the messages and tap Save. Confirm to open the [saved document](documents.md#save-and-reuse). Search keeps a checked reply version visible. Uncheck it to preview another matching version of that reply.

6. In Conversation history, tap ⋯ next to a chat and choose Pin to keep it at the top. You can also pin an older chat from search results. Results stay in order of relevance; clear the search field to see your pinned chats. Choose Unpin in the same menu to move a chat back. You can pin up to 20 chats on this device. Backups do not transfer pins.

<a id="success"></a>
## Success

Messages remain in the conversation. Successful parsing does not guarantee model understanding.

Search runs on your device. A reply in progress becomes searchable when it finishes. A match in another reply version opens a preview without changing your selected version or your draft.

Activities above the reply follow the order in which they actually occur. Live labels update to completed wording after success; absent stages are not invented. Tap an activity with an arrow to independently expand or collapse its thinking summary, tool input, execution result, or search result. Only explicitly supplied display summaries are shown, never raw internal reasoning. Awaiting confirmation, failure, stopping, and skipping are not shown as successful execution; a model's tool request does not mean the tool has run.

<a id="troubleshooting"></a>
## Common problems

Check format, size, and permissions. Attachments may reach your provider; local deletion does not delete provider copies.
