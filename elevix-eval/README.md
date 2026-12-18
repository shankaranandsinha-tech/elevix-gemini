# Ask Elevix – Gemini Flash in a Chrome extension

Ask Elevix is a box in the Elevix popup. You type what you want in plain words ("it's late, make it easy on my eyes
and louder") and Gemini Flash turns it into Elevix settings: theme, volume, equalizer preset, or opening the clip
editor or download panel.

## What it does

| Assignment step | Where |
|---|---|
| Connected to Gemini Flash | `elevix-extension/ask-core.js` (calls `streamGenerateContent`), key and model in `elevix-extension/options.html` |
| Streaming: the reply appears while it arrives | `ask-core.js` reads the server-sent events; `elevix-extension/ask.js` shows the `reply` text as it grows |
| JSON that follows a schema | `SCHEMA` in `ask-core.js`, sent to Gemini as `responseJsonSchema` |
| Every reply validated, one retry with the error | `validate()` in `ask-core.js`; a failed answer goes back once with the error message; nothing is applied unless it passes |
| Baseline task set on two models | `tasks.json` (28 tasks) and `run-baseline.js`; results in `results/` |

## Run the baseline

```powershell
cd C:\Users\shank\Downloads\EAG\elevix-eval
node run-baseline.js
```

It asks for your Gemini API key, runs all tasks on `gemini-flash-latest` and `gemini-3.5-flash-lite`, and saves
`results/baseline-<date>.md` (the table) and `.csv` (every answer). To see which Flash models your key can use, run
`node run-baseline.js --list`, then pick two with `$env:MODELS = "model-a,model-b"`.

## Results

See the newest file in `results/`.
