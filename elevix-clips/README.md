# Elevix Clip Library: my own MCP server (Session 4)

[← Back to the Elevix main page](../README.md)

Tell Elevix Agent *"Watch 0:30 to 0:55 of this video, save it to my clip library and show me the library"*.
Gemini really watches that part of the YouTube video, I approve what gets saved, and a dashboard made with Prefab opens.

**Demo video:** coming soon

**Code:** this folder is the MCP server. The agent that uses it is in [`elevix-extension/`](../elevix-extension): [`agent.js`](../elevix-extension/agent.js) (the loop from Session 3, now with MCP tools), [`mcp-client.js`](../elevix-extension/mcp-client.js) (the MCP client) and [`sidepanel.js`](../elevix-extension/sidepanel.js) (Approve and Decline).

**LLM logs:** [`logs/`](logs) · **Test output:** [`test-output.txt`](test-output.txt)

## The tools

| Kind | Tool | What it does | Asks me first? |
|---|---|---|---|
| Internet | `watch_clip` | Gemini watches and listens to up to 60 seconds of a public YouTube video, and returns a title, description, spoken words and tags | No, it only reads |
| Internet | `get_video_details` | Title and channel of a video, from YouTube | No |
| Local file | `save_clip` | **Create**: adds a clip to `clip_library.json` | **Yes** |
| Local file | `find_clips`, `get_clip` | **Read**: search the clips, or read one in full | No |
| Local file | `update_clip` | **Update**: changes a title, description or tags | **Yes** |
| Local file | `delete_clip` | **Delete**: removes a clip | **Yes** |
| Prefab UI | `show_clip_library` | Opens the dashboard: clip preview, live search, tag filters, gallery, charts and table | No |

## One prompt that needs all three kinds

> Watch 0:30 to 0:55 of this video, save it to my clip library with a good title and tags, and show me the library.

`get_page_info` (Elevix) → `watch_clip` (internet) → `save_clip` (local file, after I click **Approve**) → `show_clip_library` (Prefab)

## The LLM logs

| Log | What it shows |
|---|---|
| [All three tools](logs/2-all-three-tools-approved.md) | The prompt above: watch, save after **Approve**, dashboard |
| [Declined](logs/1-save-declined.md) | The same prompt with **Decline**: nothing is saved, and the agent stops |
| [A helpful error](logs/3-unknown-clip-error.md) | Deleting a clip that does not exist: the agent follows the error message and lists the real clips |
| [Read-only](logs/4-read-only-refused.md) | I approve a change, but the server refuses it, because the caller may only read |

The side panel belongs to the tab where it was opened: other tabs do not show it, and its results are cleared when that tab moves to another page.

## How it works

```mermaid
flowchart LR
  Me -->|prompt| A[Elevix Agent<br/>Chrome side panel]
  A <-->|history + tool list| G[Gemini]
  A -->|Approve or Decline?| Me
  A -->|MCP over HTTP + token| S[clip_server.py]
  S -->|watch, details| Y[Gemini + YouTube]
  S -->|create, read, update, delete| F[(clip_library.json)]
  S -->|Prefab| D[Dashboard in a browser tab]
```

The agent does not know the clip tools in advance: it asks the server with `tools/list` at the start of every run.

## Safe to use

**Permission, in two separate places**
1. **In the agent:** every tool that is not marked read-only shows a card with **Approve** and **Decline**. This is code, not a sentence in the prompt, so the model cannot skip it.
2. **In the server:** the caller's token decides. With **Read-only** ticked in the side panel, Elevix connects as a viewer, and the server refuses `save_clip`, `update_clip` and `delete_clip` even if I click Approve.

**Errors that say what to do next**

| What happens | What the model reads |
|---|---|
| Unknown clip | *There is no clip C-999. Call find_clips to see the saved clips and their ids.* |
| Private or unlisted video | *Gemini could not open this part of the video… ask them for a public video or for their own title and description to save.* |
| Free Gemini limit used up | *…Tell the user to wait a minute, or offer to save the clip with a title in their own words.* |
| Clip too long | *…Choose a shorter part, for example 1:00 to 2:00…* |
| Same moment saved twice | *This moment is already saved as C-101… Use update_clip to change it.* |
| Read-only caller | *Permission denied… Do not try again. Tell the user that nothing was changed…* |
| Server not running | *Tell the user to double-click start-clip-server.bat…* |

**Also:** the Gemini key stays in the server and never reaches the model; the server only listens on this computer and refuses other websites; a damaged library file is never overwritten.

## Contract tests

18 tests, with no LLM and no internet, in [`test_clip_server.py`](test_clip_server.py). They check the tool names, the four file operations, every permission (also with real tokens over HTTP), the error messages, the dashboard and its player, and that the key never leaks.

```powershell
uv run --no-project --python 3.13 --with-requirements requirements.txt python -m pytest -v test_clip_server.py
```

## Run it

1. Install [uv](https://docs.astral.sh/uv/) (it brings its own Python).
2. Put a free Gemini key in `elevix-extension/.env`, as shown in [`.env.example`](../elevix-extension/.env.example). The server uses the same file.
3. Double-click **`start-clip-server.bat`** and leave its window open.
4. Load `elevix-extension` in Chrome (`chrome://extensions` → Developer mode → **Load unpacked**), open a public YouTube video, and open **Agent** from the Elevix popup.

## Limits

- Gemini can only watch public YouTube videos, and it can describe a scene wrongly. That is why I see the title and tags before anything is saved.
- The library stores the link, the times and the description, not the video file.
- The two tokens are demo tokens, as in the lecture. They are only safe because the server cannot be reached from other computers.

## Files

| File | What it is |
|---|---|
| [`clip_server.py`](clip_server.py) | The MCP server: tools, permissions and error messages |
| [`clip_store.py`](clip_store.py) | Create, read, update and delete in the local file |
| [`youtube.py`](youtube.py) | YouTube details, and Gemini watching a clip |
| [`dashboard.py`](dashboard.py) | The Prefab dashboard |
| [`player.py`](player.py) | The preview window: it looks like the preview in Elevix's clip editor and plays only the saved part |
| [`test_clip_server.py`](test_clip_server.py) | The contract tests |

No API key is stored in this repository.
