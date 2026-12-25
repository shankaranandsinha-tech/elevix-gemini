# Elevix + Gemini Flash: streaming, schema-validated JSON, two-model baseline

> **Session 3 assignment (agentic AI Chrome plugin):** see **[elevix-agent/](elevix-agent)**: Elevix Agent, with its tools, the agent loop, and the LLM logs. Demo video: https://youtu.be/X91UQSUrV_M

Elevix is a Chrome extension (themes, volume boost, equalizer, clips and downloads for web pages).
This assignment adds **Ask Elevix**: you type what you want in plain words, for example
*"it's late, make it easy on my eyes and a bit louder"*, and Gemini Flash turns it into Elevix settings.

**Demo video:** https://youtu.be/eC0BVMHAt_s

## What's in this repository

| Folder | What it is |
|---|---|
| [`elevix-extension/`](elevix-extension) | The Chrome extension itself, with Ask Elevix (load this folder in Chrome) |
| [`elevix-eval/`](elevix-eval) | The baseline task set, the script that runs it on two models, and the results |
| [`elevix-agent/`](elevix-agent) | Session 3: Elevix Agent's README and its LLM logs (the code is in `elevix-extension/`) |

## What was built

| Assignment step | How | Where |
|---|---|---|
| Connect to Gemini Flash | Gemini REST API (`streamGenerateContent`), key and model set on the extension's Settings page | `elevix-extension/ask-core.js`, `elevix-extension/options.html` |
| Streaming | The reply is read from the server-sent event stream and shown word by word while it arrives | `ask-core.js`, `elevix-extension/ask.js` |
| JSON that follows a schema | Gemini is asked for JSON matching a schema: `reply`, `theme`, `volume` (0–200 or null), `eqPreset`, `open` | `SCHEMA` in `ask-core.js` |
| Validate every reply, retry once with the error | Every answer is checked against the schema. If it fails, the answer and the error message are sent back once, asking for a corrected answer. Nothing is changed unless the answer passes | `validate()` and `ask()` in `ask-core.js` |
| Baseline task set on two models | 28 requests with the expected settings, run on two models | `elevix-eval/tasks.json`, `elevix-eval/run-baseline.js` |

## Results (28 tasks, free tier)

| Model | Success | Valid JSON, first try | Valid JSON after 1 retry | Retries | Latency avg / median | Tokens in / out | Cost |
|---|---|---|---|---|---|---|---|
| gemini-3.6-flash | 96% (27/28) | 100% | 100% | 0 | 32.9 s / 21.8 s | 6,852 / 1,037 | $0 (free tier) |
| gemini-3.5-flash-lite | 96% (27/28) | 93% | 100% | 2 | 2.0 s / 1.0 s | 7,417 / 1,421 | $0 (free tier) |

- **Success** = the settings Gemini chose matched the expected answer for that request.
- **Valid JSON, first try** = the first answer passed the schema check. **After 1 retry** = after the answer was sent back once with its error message.
- **Latency** = from sending the request to the complete answer.
- **Cost**: both runs used Google's free tier, so they cost nothing.

Full per-task results: [`elevix-eval/results/baseline-2026-12-18-12-09.md`](elevix-eval/results/baseline-2026-12-18-12-09.md) (and the `.csv` next to it with every answer).

### What the results show

- **Both models chose the right settings for 27 of 28 requests.**
- **The retry works.** flash-lite's first answer was not valid JSON twice (tasks 11 and 17). Sending it back with the error message fixed both, so 100% ended valid.
- **flash-lite is about 20× faster** (1.0 s vs 21.8 s median). For a popup where you click and wait, it is the better choice (set it as the model on the Settings page).
- **The one miss was the same on both models.** Task 26, *"turn the theme off and put the sound back to original"*: both turned the theme off and set the volume to 100%, but left the equalizer as it was. The request is ambiguous ("sound" could mean only the volume), so the instructions to the model could say that "sound back to original" also resets the equalizer.

## Run it yourself

1. Load the `elevix-extension` folder in Chrome: `chrome://extensions` → Developer mode → **Load unpacked**.
2. Open Elevix's **Settings**, paste a free Gemini API key from [aistudio.google.com](https://aistudio.google.com), and click **Save & test**.
3. Baseline: in `elevix-eval`, run `node run-baseline.js` (Node.js 18 or newer) and paste the key when asked. Choose models with `$env:MODELS = "model-a,model-b"`.

No API key is stored in this repository.
