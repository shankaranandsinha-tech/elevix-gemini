# Ask Elevix (Assignment 2): streaming, schema-validated JSON, two-model baseline

[← Back to the Elevix main page](../README.md)

[Elevix](../README.md) is a Chrome extension (themes, volume boost, equalizer, clips and downloads for web pages).
This assignment adds **Ask Elevix**: you type what you want in plain words, for example
*"it's late, make it easy on my eyes and a bit louder"*, and Gemini Flash turns it into Elevix settings:
theme, volume, equalizer preset, or opening the clip editor or download panel.

**Demo video:** https://youtu.be/eC0BVMHAt_s

**Code:** [`elevix-extension/`](../elevix-extension), mainly [`ask-core.js`](../elevix-extension/ask-core.js) (the Gemini call, schema and validation) and [`ask.js`](../elevix-extension/ask.js) (the popup box). The baseline is in this folder.

## What was built

| Assignment step | How | Where |
|---|---|---|
| Connect to Gemini Flash | Gemini REST API (`streamGenerateContent`), key and model set on the extension's Settings page | [`ask-core.js`](../elevix-extension/ask-core.js), [`options.html`](../elevix-extension/options.html) |
| Streaming | The reply is read from the server-sent event stream and shown word by word while it arrives | [`ask-core.js`](../elevix-extension/ask-core.js), [`ask.js`](../elevix-extension/ask.js) |
| JSON that follows a schema | Gemini is asked for JSON matching a schema: `reply`, `theme`, `volume` (0–200 or null), `eqPreset`, `open` | `SCHEMA` in [`ask-core.js`](../elevix-extension/ask-core.js) |
| Validate every reply, retry once with the error | Every answer is checked against the schema. If it fails, the answer and the error message are sent back once, asking for a corrected answer. Nothing is changed unless the answer passes | `validate()` and `ask()` in [`ask-core.js`](../elevix-extension/ask-core.js) |
| Baseline task set on two models | 28 requests with the expected settings, run on two models | [`tasks.json`](tasks.json), [`run-baseline.js`](run-baseline.js) |

## Results (28 tasks, free tier)

| Model | Success | Valid JSON, first try | Valid JSON after 1 retry | Retries | Latency avg / median | Tokens in / out | Cost |
|---|---|---|---|---|---|---|---|
| gemini-3.6-flash | 96% (27/28) | 100% | 100% | 0 | 32.9 s / 21.8 s | 6,852 / 1,037 | $0 (free tier) |
| gemini-3.5-flash-lite | 96% (27/28) | 93% | 100% | 2 | 2.0 s / 1.0 s | 7,417 / 1,421 | $0 (free tier) |

- **Success** = the settings Gemini chose matched the expected answer for that request.
- **Valid JSON, first try** = the first answer passed the schema check. **After 1 retry** = after the answer was sent back once with its error message.
- **Latency** = from sending the request to the complete answer.
- **Cost**: both runs used Google's free tier, so they cost nothing.

Full per-task results: [`results/baseline-2026-12-18-12-09.md`](results/baseline-2026-12-18-12-09.md) (and the `.csv` next to it with every answer).

### What the results show

- **Both models chose the right settings for 27 of 28 requests.**
- **The retry works.** flash-lite's first answer was not valid JSON twice (tasks 11 and 17). Sending it back with the error message fixed both, so 100% ended valid.
- **flash-lite is about 20× faster** (1.0 s vs 21.8 s median). For a popup where you click and wait, it is the better choice (it is the default model since Elevix 1.5.2).
- **The one miss was the same on both models.** Task 26, *"turn the theme off and put the sound back to original"*: both turned the theme off and set the volume to 100%, but left the equalizer as it was. The request is ambiguous ("sound" could mean only the volume), so the instructions to the model could say that "sound back to original" also resets the equalizer.

## Run it yourself

1. Load the `elevix-extension` folder in Chrome: `chrome://extensions` → Developer mode → **Load unpacked**.
2. Open Elevix's **Settings**, paste a free Gemini API key from [aistudio.google.com](https://aistudio.google.com), and click **Save & test**.
3. Run the baseline (needs Node.js 18 or newer):

   ```powershell
   cd elevix-eval
   node run-baseline.js
   ```

   It asks for your Gemini API key, runs all tasks on `gemini-flash-latest` and `gemini-3.5-flash-lite`, and saves
   `results/baseline-<date>.md` (the table) and `.csv` (every answer). To see which Flash models your key can use, run
   `node run-baseline.js --list`, then pick two with `$env:MODELS = "model-a,model-b"`.

No API key is stored in this repository.
