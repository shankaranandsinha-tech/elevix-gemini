# Elevix

**Elevix is a Chrome extension that makes any web page nicer to look at, listen to and work with, and you can control it in plain words with Google's Gemini.**

**Watch the introduction:** https://youtu.be/VZPqegXBUXI

> **Looking for an assignment?**
> Session 1 (the extension): **[elevix-extension/](elevix-extension)** · Assignment 2 (Ask Elevix): **[elevix-eval/](elevix-eval)** · Session 3 (Elevix Agent): **[elevix-agent/](elevix-agent)**

## What it can do

| Feature | What it does |
|---|---|
| **Themes** | Dark, Extra Dark (true black) and Warm (blue-light filter) on almost any website |
| **Sound** | Volume from 0 to 200%, a 10-band equalizer and 16 presets |
| **Clips** | Cut a section out of a video or live stream in seconds |
| **Downloads** | Save a video as MP4 or just its sound as M4A, and record live streams |
| **Ask Elevix** | Type what you want (*"it's late, make it easy on my eyes and a bit louder"*) and Gemini picks the settings |
| **Elevix Agent** | An AI agent that solves a task step by step with 7 tools and shows every step (*"Is it dark in Mumbai right now? If it is, switch this page to Warm mode"*) |

Every feature is described in detail in the [extension's README](elevix-extension/README.md).
Please respect the owner's rights when you save or share a video; downloading from YouTube is against its Terms of Service.

## Install it

1. Download this repository (**Code → Download ZIP**) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `elevix-extension` folder.

Ask Elevix and Elevix Agent also need a free Gemini API key from [aistudio.google.com](https://aistudio.google.com):
paste it on Elevix's **Settings** page, or put it in a `.env` file as shown in
[`.env.example`](elevix-extension/.env.example). No API key is stored in this repository.

## Course assignments (EAG V4)

| Assignment | What it added to Elevix | Report | Code | Video |
|---|---|---|---|---|
| **Session 1** | **The Elevix extension itself**: themes, sound booster, equalizer, video clips and downloads | [Features and how it works](elevix-extension) | [`elevix-extension/`](elevix-extension) | [Watch](https://youtu.be/VZPqegXBUXI) |
| **Assignment 2** | **Ask Elevix**: streaming replies, JSON checked against a schema with one retry, and a 28-task test on two Gemini models (both got 27 of 28 right) | [Report and results](elevix-eval) | [`ask-core.js`](elevix-extension/ask-core.js), [`ask.js`](elevix-extension/ask.js) | [Watch](https://youtu.be/eC0BVMHAt_s) |
| **Session 3** | **Elevix Agent**: an agent loop with 7 custom tools, a side panel that shows every step, and daily sunset schedules | [Report and logs](elevix-agent) | [`agent.js`](elevix-extension/agent.js), [`agent-tools.js`](elevix-extension/agent-tools.js) | [Watch](https://youtu.be/X91UQSUrV_M) |

## What's in this repository

| Folder | What it is |
|---|---|
| [`elevix-extension/`](elevix-extension) | The Chrome extension: all the code, including Ask Elevix and Elevix Agent |
| [`elevix-eval/`](elevix-eval) | Assignment 2: the report, the 28 test tasks, the script that runs them, and the results |
| [`elevix-agent/`](elevix-agent) | Session 3: the report and the agent's LLM logs |
