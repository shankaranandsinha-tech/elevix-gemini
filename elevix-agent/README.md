# Elevix Agent: an agentic AI Chrome plugin (Session 3)

**Elevix Agent** is an AI agent inside Elevix, my Chrome extension that themes web pages.
You ask in plain words, for example *"Is it dark in Mumbai right now? If it is, switch this page to Warm mode"*,
and the agent works it out **step by step**. Gemini decides which tool to call, the tool runs, its result goes
back to Gemini, and Gemini decides again, until it can answer.
The side panel shows **every step**: Gemini's thought, the tool it calls, and the tool's result, not just the final answer.

**Demo video:** https://youtu.be/X91UQSUrV_M

**Agent code:** [`elevix-extension/`](../elevix-extension), mainly [`agent.js`](../elevix-extension/agent.js) (the agent loop) and [`agent-tools.js`](../elevix-extension/agent-tools.js) (the 7 tools)

**LLM logs:** [`logs/`](logs)

## How the agent loop works

It follows the same plan as the lecture's `code5.py`, written in JavaScript because it runs inside Chrome:

```
User question
   └─► LLM call 1 ─► {"tool_name": "get_sun_times", ...} ─► tool runs ─► result added to the history
          └─► LLM call 2 (sees the question + call 1 + result 1) ─► {"tool_name": "apply_theme", ...} ─► ...
                 └─► LLM call 3 (sees everything so far) ─► {"answer": "..."}  ─► shown to the user
```

- **Every LLM call carries the whole history**: the question, each LLM reply, each tool call and each tool result
  (`messages` in `runAgent`, turned into `User: … / Assistant: … / Tool Result (name): …`, as in the lecture).
- Gemini answers in one of two JSON shapes: `{"thought", "tool_name", "tool_arguments"}` or `{"thought", "answer"}`.
  The `thought` is one sentence of reasoning, shown in the side panel.
- At most 8 iterations. A reply that isn't valid JSON is sent back with "Please respond with valid JSON only."
- A tool never crashes the agent: any failure becomes `{"error": "..."}` with a message that tells Gemini what to do instead.
- The free tier's rate limit (429) is handled by waiting the time Google asks for. When Google is overloaded (5xx),
  the agent retries, then switches to a backup model.

| Lecture `code5.py` | Elevix Agent |
|---|---|
| `.env` with `GEMINI_API_KEY`, `load_dotenv()` | `elevix-extension/.env`, read by `loadConfig()` in [`agent.js`](../elevix-extension/agent.js) |
| `system_prompt` | `SYSTEM_PROMPT` in [`agent.js`](../elevix-extension/agent.js), built from the tool list |
| Tool functions + the `tools` dictionary | [`agent-tools.js`](../elevix-extension/agent-tools.js) |
| `parse_llm_response()` | `parseLlmResponse()` in [`agent.js`](../elevix-extension/agent.js) |
| `call_llm()` with rate-limit waits | `callLlm()` in [`agent.js`](../elevix-extension/agent.js) |
| `run_agent()` | `runAgent()` in [`agent.js`](../elevix-extension/agent.js) |
| `print()` of each step | the side panel: [`sidepanel.html`](../elevix-extension/sidepanel.html), [`sidepanel.js`](../elevix-extension/sidepanel.js) |

## The tools (7, all written for this project)

Each tool has a name, a description and an argument schema (all of these go into the system prompt), and returns JSON.

| Tool | Arguments | What it does | Example error message |
|---|---|---|---|
| `get_page_info` | none | Reads the open tab: title, site, how bright the page is (0 = black, 100 = white, measured at 9 points), text contrast, words, reading time, and which Elevix theme is on it | *"The open tab (chrome://extensions) is a browser page. Chrome doesn't let extensions read or theme it. Ask the user to open a normal website."* |
| `get_sun_times` | `city` | Real sunrise and sunset today, local time, whether it's dark now, minutes until the next sunset and sunrise (Open-Meteo, free, no key) | *"No place called "Atlantisville" was found. Check the spelling, or add the country, for example "Paris, France"."* |
| `calculate` | `expression` | Exact maths: `+ - * / % ^`, brackets, `sqrt`, `round(x, digits)`, `min`, `max`… A small safe parser, with no `eval` | *"Could not calculate "2 + * 3": unknown word or sign "*". Use only numbers, + - * / % ^, brackets and the listed functions."* |
| `apply_theme` | `mode` (off / dark / xdark / warm), optional `brightness`, `contrast`, `warmth`, `dimming` | Switches the Elevix theme on all websites, then checks the open page really changed | *""blue" is not a theme. Use one of: off, dark, xdark, warm."* Out-of-range values are limited, with a note: *"brightness 150 is outside 60-120, used 120"* |
| `schedule_theme` | `mode`, `at` ("sunset", "sunrise" or "HH:MM"), `city` (for sunset or sunrise) | Switches the theme automatically **every day**, at the real sunset or sunrise of a city (recalculated each day) or at a clock time. Uses Chrome alarms, so it works with the panel closed | *"To schedule at sunset I need a city. Example: {"mode": "warm", "at": "sunset", "city": "Mumbai"}"* |
| `list_schedules` | none | Lists the daily schedules with their ids and next run | none needed |
| `cancel_schedule` | `id` (or `"all"`) | Deletes a schedule | *"No schedule has the id "999". Call list_schedules to see the ids."* |

## Examples and the tools the agent used

The full logs (every prompt sent to Gemini, every reply, every tool call and result) are in [`logs/`](logs).

| # | Request | Tools the agent used, in order | LLM calls | Log |
|---|---|---|---|---|
| 1 | *Is it dark in Mumbai right now? If it is, switch this page to Warm mode. If not, tell me how long until sunset.* | `get_sun_times` → `calculate` (not dark yet: "Sunset is in 132 minutes, about 2.2 hours") | 3 | [md](logs/1-dark-in-mumbai.md) · [json](logs/1-dark-in-mumbai.json) |
| 2 | *Check how bright this page is. If it is too bright, make it Dark, then make Dark mode come on every day at sunset in London.* | `get_page_info` (brightness 100) → `apply_theme` (dark) → `schedule_theme` (dark, sunset, London) | 4 | [md](logs/2-page-brightness-and-london-sunset.md) · [json](logs/2-page-brightness-and-london-sunset.json) |
| 3 | *How many hours and minutes of daylight does Tokyo get today?* | `get_sun_times` → `calculate` ×4 (sunset − sunrise = 585 min → 9 h 45 min) | 6 | [md](logs/3-tokyo-daylight.md) · [json](logs/3-tokyo-daylight.json) |
| 4 | *Turn on Extra Dark every day at 23:00 and back to normal at 07:00, then show me all my schedules.* | `schedule_theme` (xdark, 23:00) → `schedule_theme` (off, 07:00) → `list_schedules` | 4 | [md](logs/4-daily-schedules.md) · [json](logs/4-daily-schedules.json) |

All four ran on `gemini-3.5-flash-lite` with the API key read from the `.env` file. Each log shows, for every
iteration, the full prompt sent to Gemini (the whole history so far), Gemini's JSON reply, the tool call and the tool result.

## Run it yourself

1. Get a free Gemini API key at [aistudio.google.com](https://aistudio.google.com).
2. In the `elevix-extension` folder, copy `.env.example` to a new file named **`.env`** and put your key in it:
   `GEMINI_API_KEY=your-key-here`. The `.env` file is in `.gitignore`, so it never goes to GitHub.
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `elevix-extension` folder
   (or click the reload button if Elevix is already loaded).
4. Open any website, click the Elevix icon, then **Agent**. The agent opens in Chrome's side panel.
5. Type a request or click an example. After a run, **Save log** saves the run to `Downloads/elevix-agent-logs/`
   as Markdown and JSON.

## Files

| File | What it is |
|---|---|
| [`agent.js`](../elevix-extension/agent.js) | The agent: `.env` loading, system prompt, response parser, LLM call, the loop, the Markdown log |
| [`agent-tools.js`](../elevix-extension/agent-tools.js) | The 7 tools, their descriptions and argument schemas |
| [`sun.js`](../elevix-extension/sun.js) | Finds a city and its sunrise and sunset (Open-Meteo) |
| [`schedule.js`](../elevix-extension/schedule.js) | Keeps the daily theme schedules and their Chrome alarms |
| [`sidepanel.html`](../elevix-extension/sidepanel.html), [`sidepanel.js`](../elevix-extension/sidepanel.js) | The side panel that shows each step |
| [`background.js`](../elevix-extension/background.js) | Switches the theme when a schedule's alarm rings, and shows a notification |
| [`.env.example`](../elevix-extension/.env.example) | Template for your `.env` file |
| [`logs/`](logs) | Real runs of the agent |
