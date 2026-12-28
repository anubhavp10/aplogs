# Aplogs AI evidence

“An earlier brainstorming conversation outside this project folder was omitted. The included sessions begin with the project kickoff and Step 1.”

## Session coverage

One Codex Desktop project conversation covers the kickoff, planning, Steps 1–23 and the request for Step 24. The local session headers also identify 21 automatic approval reviews attached to that conversation. These are permission checks within the project chat.

The reviewed copy has **34 user messages and 182 assistant messages**, including 34 final replies. The saved raw file matches the start of the active session byte for byte. The kickoff attachment matches the recorded text, and every step from 1 through 23 has a final reply. The cutoff is the Step 24 request. Later replies and Step 25 need a fresh review before submission.

### Evidence on this machine

- Original files in `ai/sessions/` stay local and Git ignores them. The raw JSONL snapshot and kickoff text are preserved.
- `ai/sessions/reviewed/01-kickoff-prompt.txt` contains the original brief with its private link removed.
- `ai/sessions/reviewed/01-conversation.jsonl` keeps the user and assistant messages in order, including interruptions, approval questions, mistakes and corrections. Each line carries its original line number.
- `ai/sessions/reviewed/01-prompts.md` lists every prompt by step with original and reviewed line numbers. It includes the short follow-ups and form replies.

The reviewed export omits screenshots, private links, machine paths, account details, raw commands and tool output, internal instructions, hidden reasoning and runtime metadata. Bracketed labels mark edits inside retained messages. The original and reviewed copies are separate. The local evidence files stay outside Git.

### Recorded tools and model

The conversation records **Codex Desktop** with the OpenAI model identifier **`gpt-6.2-sol`** in its turn and usage records. Recorded tools include PowerShell, file patches, Git, npm, Node.js, web research, browser and desktop controls, and the Node REPL. The project used PostgreSQL locally and on Railway, with GitHub for source hosting.

## Prompts for my reflections

These excerpts come from the saved messages. The line numbers below refer to the reviewed JSONL unless a different file is named. Write two or three sentences under each question.

### 1. Which prompt shaped the architecture most?

Kickoff attachment, line 68

> Our extra feature is a **durable recovery report**. Before retrying, Riya sees the destination, exact scope, potentially affected orders, and uncertain outcomes. After confirmation, she can reload the report to see what recovered, what remains unresolved, and the attempts behind each result. New failures stay outside the confirmed batch.

Step 16, line 145

> yeah now for the next part, build bulk recovery with a preview, scoped confirmation, stale selection handling and double-submit protection. test it against PostgreSQL and both receivers, cmon get on it broski

Compare the [recovery transaction](../src/db/recovery.ts) with the [measured recovery](../tests/acceptance/railway.md). Why did the selection need to stay fixed? What would a count alone have hidden?

**My reflection**

### 2. When did AI get something wrong?

During deployment the assistant gave an incorrect repository owner in an approval request. The correction appears at line 37. The account details are redacted.

> I mistyped it in the approval prompt.

The assistant flagged this typo itself. If you caught a different mistake, choose the exchange you remember. What did you check independently, and what did you do next?

**My reflection**

### 3. Which prompt failed and how did I rewrite it?

The original deployment request is on line 12.

> yeah lesgo with step 3, deploy the web app, continuous worker and PostgreSQL. prefer free hosting and check with me before anything paid

The follow-up on line 48 described the blocker with a screenshot.

> got this on my railways screen, there's no repo to select

The Step 3 reply on line 55 records what fixed the connection. This is evidence of a follow-up. Only use it as a rewrite if that matches your experience. Which instruction failed, what did you change, and how did the result differ?

**My reflection**

### 4. When did I choose a different direction?

The assistant asked about completing Northflank verification on line 20. Your reply on line 21 was

> Use a different free host

The next message on line 22 records the switch. What mattered to you when you made that call? What trade-off did you accept?

**My reflection**

### Another short correction

The naming correction and Step 1 approval appear together on line 4.

> name is Aplogs not relaydesk and yeah lesgo with first step

## Preserve the final record

After the last project turn, close the conversation so the local log finishes writing. Match the session ID in the first line of `ai/sessions/01-kickoff.jsonl` against the Codex session archive, verify the saved prefix, then refresh the local snapshot and regenerate the reviewed copies. Repeat the scope and privacy checks for any later project chats. Keep the omitted brainstorming conversation outside the export.
