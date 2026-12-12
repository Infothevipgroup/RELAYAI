# RelayDesk

A local chat workspace for moving a task between AI accounts and models. RelayDesk maintains its own conversations. You can retry a saved prompt through another connection, fork the thread, or export it to Markdown.

## Run on Windows

Install Node.js 22 or later. From the project folder run:

```powershell
node server/index.js
```

Open [RelayDesk](http://127.0.0.1:4317). There are no npm dependencies. Keep the terminal running while you use the app.

## Connections

| Connection | Setup |
|---|---|
| ChatGPT plan | Select **Continue with ChatGPT**. Authorize eligible plan usage in the official browser flow, then use **Models** to load that account's catalog. Repeat to add another account. [OpenAI documentation](https://developers.openai.com/siwc/token-sharing-open-source) |
| OpenAI API | Add a Platform API key for separately billed API use. |
| Claude website | Sign in on claude.ai and use the website handoff. |
| Gemini website | Sign in on gemini.google.com and use the website handoff. |
| Gemini via Antigravity | Install [Google’s Antigravity CLI](https://antigravity.google/download), then use **Sign in with Google** in Connections or run `agy` to sign in there. Use **Models** in RelayDesk to load choices for that account. RelayDesk uses the CLI’s active account via [ACP](https://antigravity.google/docs/ide/extensions/acp/). |
| Claude | Add an Anthropic Console API key. Eligible Claude plans can claim separate API credits in Console. [Claim your credits](https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers) |
| Gemini | Add a Gemini API key from Google AI Studio. This integration is a direct Gemini API connection. [Gemini API documentation](https://ai.google.dev/gemini-api/docs/api-key) |
| Kimi Code membership | Use a key from the [international Kimi Code Console](https://www.kimi.ai/code/console) to use your membership’s coding quota. Pick a model supported by your plan. [Kimi Code model and API docs](https://www.kimi.com/code/docs/en/kimi-code/models.html) |
| Kimi API | Add a Moonshot API key for separately billed use. The default model ID is `kimi-k3`. |
| Ollama | Start Ollama and install a model first. Add an Ollama connection on port 11434, then choose your installed GLM model or another model from **Models**. [Ollama API](https://docs.ollama.com/api/chat) |

Cloud connections use the selected account's supported API or plan entitlements. Use **Import transcript** to bring in an existing text or Markdown conversation. ChatGPT's plan flow authorizes new requests through this app.

### Website handoff

Save a Claude or Gemini website connection, then select it in the composer and choose **Prepare handoff**. Copy the prepared prompt and open the official site in a new tab. Pick your logged-in account and paste and send the prompt. Paste its reply into RelayDesk to save it in the same conversation. **Resume website handoff** reopens a pending handoff after you close the dialog or restart the app. Each website connection label is for your reference; the website chooses the browser account.

### Gemini via Antigravity

RelayDesk sends turns to the official Antigravity runtime using the CLI’s active Google sign-in and model. This uses Antigravity’s plan allowance. The Gemini web app has its own conversation history and features. There is one Antigravity connection for the active local CLI account. Use Gemini website handoff when you want to choose a different browser account.

The CLI runs in a separate workspace folder with its terminal sandbox enabled and RelayDesk rejects permission requests. The integration requests text replies and cancels turns when the agent reports a tool call. Google manages sign-in and CLI credential storage. Restart RelayDesk after installing the CLI if it was already running. Set `RELAY_AGY_PATH` to the official CLI executable’s absolute path if `agy` is missing from PATH.

## Projects and repository work

Create a project with **+** beside **Projects**, then select it before choosing **New chat**. Use **Project settings** to move an existing conversation or link a repository to a project. A project's chats and checkpoints are stored locally.

To work on code, supply the absolute path to a local Git repository. With Git installed, **Repo** opens its tracked and non-ignored files. Select an existing UTF-8 file up to 160 KB. Use **Use as context** to ask about it or **Ask AI to edit** to request a replacement. The selected file snapshot is saved with the chat and sent to the connection you select. Website connections include it in the prompt you copy.

You can also edit the file in the repo panel. Compare the current and proposed contents using **Review changes** or an AI reply's **Review edit** button. **Apply to repository** writes the reviewed change to disk. RelayDesk checks that the original file has the same revision before saving. Use your normal Git tooling to run tests, commit, or push.

## Continue a task

1. Save important facts, source excerpts, decisions, and the next step under **Checkpoint**.
2. Select an account and model. The composer shows where it will send the request.
3. Switch connections whenever you need to. If a request fails, its prompt stays in the conversation. Usage or balance limits show suggested alternatives when you have eligible connections configured. Select an account and model, check its usage route, and click **Retry**. RelayDesk uses one connection per send. Choose **Discard pending prompt** if you no longer want to retry it. Earlier replies and the checkpoint stay in the chat.
4. Choose **Fork** to start a separate local thread from the completed transcript and checkpoint. Choose **Export** to save an individual conversation as Markdown.

Add another ChatGPT account with **Continue with ChatGPT**, or add another API or Kimi Code key under a distinct label. The composer remembers account and model preferences for each chat. Antigravity uses the CLI’s active account, and the website chooses the active browser account on website handoffs. A website’s **Website limit reached** button opens fallback suggestions manually. RelayDesk reacts to provider-reported limits and displays an official retry time when one is returned.

Recent-message mode sends the checkpoint and up to 12 messages. Full-conversation mode sends the checkpoint and complete available transcript, subject to model limits. Both retain your full local history. Checkpoint guidance asks the model to flag missing evidence and verify earlier claims. Review important answers against the originals.

## Local data

RelayDesk only listens on `127.0.0.1`. By default its data lives in `%LOCALAPPDATA%\RelayDesk` on Windows and `~/.relaydesk` on other systems. Set `RELAY_DATA_DIR` to use a different local folder, or `RELAY_PORT` to pick another port. Run one instance per data directory.

Chats and credentials are stored in separate local files. File permissions rely on your operating system user account. Keep the data folder private. Markdown exports contain the conversation and checkpoint without connection credentials. Cloud providers receive the selected context to generate replies. For on-device inference, select an Ollama model installed on this device.
