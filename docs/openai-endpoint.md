# OpenAI-compatible endpoint

With `agent-hub serve`, programs that speak the OpenAI Chat Completions format can ask your agents questions. It runs
in the terminal where you start it, answers on this computer only, and stops when you press Ctrl+C.

```sh
agent-hub serve --cwd C:/path/to/project
```

To start it with the computer, run `agent-hub serve autostart on --cwd C:/path/to/project`. Then
`agent-hub serve autostart status` shows the entry, and `agent-hub serve autostart off` removes it and stops the
serve it started. The [work queue and triggers guide](automation.md#start-with-the-computer) covers the details.

- The address is `http://127.0.0.1:8791/v1`. Choose another port with `--port`; `0` picks a free one.
- The agents may read the folder in `--cwd`, or the folder where you start the command.
- The key is made at the first start and saved in `local/openai-api.key` in the Agent Hub folder. The command prints
  where the file is, never the key. Delete the file to get a new key at the next start.

Every call is read-only and starts a new conversation. Each call uses the plan or quota of the agent it goes to, the
same as `ask_<agent>` does.

## Models

Call `GET /v1/models` to see who you can ask. It lists the agents that are installed, enabled and have a read-only
mode.

| Model | What answers |
| --- | --- |
| `codex` | The agent with its default model |
| `codex/gpt-6.3-astra` | The agent with that model. `list_models` shows the names |
| `deepseek:alibaba` | The agent's Alibaba route |

## Examples

Here are two examples: one with curl and one with the Python OpenAI client.

```sh
curl http://127.0.0.1:8791/v1/chat/completions \
  -H "Authorization: Bearer $AGENT_HUB_KEY" -H "Content-Type: application/json" \
  -d '{"model": "codex", "messages": [{"role": "user", "content": "What does src/locks.js protect against?"}]}'
```

```python
import pathlib
from openai import OpenAI

key = pathlib.Path("C:/path/to/agent-hub/local/openai-api.key").read_text().strip()
client = OpenAI(base_url="http://127.0.0.1:8791/v1", api_key=key)
answer = client.chat.completions.create(model="codex", messages=[{"role": "user", "content": "Explain this folder."}])
print(answer.choices[0].message.content)
```

## What it takes

- `messages` with the roles `system`, `developer`, `user` and `assistant`, and text only. One user message is passed
  on as it is. Several become one prompt with marked sections, because the agents take a single question.
- `reasoning_effort`, when the agent offers that value.
- `stream: true` sends the answer in one piece when the agent is done, with a sign of life every 10 seconds before
  that.
- `temperature`, `top_p`, `max_tokens`, `seed`, `stop` and the penalties are accepted and have no effect.
- Tools, images, audio, files, `n` above 1, `logprobs` and JSON formats are refused, and so is every unknown field.
- `usage` is an estimate: four characters per token.

A request may be up to 1 MiB with 200 messages. Four run at once, within the hub's own `maxInFlight`.

| Status | Meaning |
| --- | --- |
| 400 | The request is wrong or no valid JSON. The message says what is wrong |
| 401 | The key is missing or wrong |
| 403 | A web page sent the request, the address is not this computer's, or the agent cannot be called |
| 404 | There is no such model or path |
| 413, 415 | The request is too large, or its `Content-Type` is not `application/json` |
| 429 | Too many calls are running at once |
| 502 | The agent failed |
| 503 | The endpoint was stopped before the answer was ready |
| 504 | The agent ran out of time |

The same server also takes [jobs for the work queue](automation.md#work-queue) under `/v1/work` and signed
[web hooks](automation.md#web-hooks) under `/hooks/`, and runs your triggers while it is open.

Web pages cannot use the endpoint: requests with an `Origin` header are refused, and so are those for another host
name. Any program that can read the key file can use it, and with it your agents, so treat the file like a password.
