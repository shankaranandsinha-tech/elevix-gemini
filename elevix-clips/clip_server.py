# Elevix Clip Library: an MCP server that watches, saves and shows video moments.
#   python clip_server.py           -> Streamable HTTP on http://127.0.0.1:8765/mcp  (Elevix connects here)
#   python clip_server.py --stdio   -> stdio (for Claude Desktop, VS Code or the MCP Inspector)
import logging
import os
import re
import sys
from typing import Annotated
from urllib.parse import urlencode

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from fastmcp.server.dependencies import get_access_token
from fastmcp.tools import ToolResult
from mcp_types import ToolAnnotations
from pydantic import Field
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse

import clip_store
import youtube
from dashboard import build_dashboard, library_data
from player import player_page

logging.basicConfig(level=logging.WARNING)  # logs go to stderr: over stdio, stdout belongs to the protocol

HOST, PORT = "127.0.0.1", int(os.environ.get("CLIP_PORT", "8765"))
SITE = f"http://{HOST}:{PORT}"
MAX_SECONDS = 60  # keeps every clip well inside the free Gemini limit

# --- Who is calling? (HTTP only) ---
# Demo tokens, as in the lecture: they only work on this computer. A real server gets them from OAuth.
CALLERS = {
    "viewer-token": {"client_id": "viewer", "scopes": ["clips:read"]},
    "agent-token": {"client_id": "elevix-agent", "scopes": ["clips:read", "clips:write"]},
}

mcp = FastMCP(
    "elevix-clips",
    version="1.0.0",
    instructions="Watch a clip before you save it. Read a clip before you change it.",
    auth=StaticTokenVerifier(tokens=CALLERS, required_scopes=["clips:read"]),
)

READ = ToolAnnotations(read_only_hint=True)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False)
DESTROY = ToolAnnotations(read_only_hint=False, destructive_hint=True)

Video = Annotated[str, Field(description="YouTube link of the video", min_length=5)]
Time = Annotated[str, Field(description="Time in the video as m:ss or h:mm:ss, for example 1:20", pattern=r"^\d+(:[0-5]?\d){0,2}$")]
ClipId = Annotated[str, Field(description="Clip id in the form C-101", pattern=r"^C-\d+$")]
Title = Annotated[str, Field(min_length=3, max_length=100, description="Short title for this moment")]
Tags = Annotated[list[str], Field(max_length=6, description="Up to 6 short tags, for example ['funny', 'rabbit']")]


# --- Helpers that every tool uses ---
def require(scope: str) -> None:
    """Stop the call if this caller does not have the permission."""
    caller = get_access_token()  # set for HTTP, None for stdio
    scopes = caller.scopes if caller else os.environ.get("CLIP_SCOPES", "clips:read clips:write").split()
    if scope not in scopes:
        raise ToolError(f"Permission denied: this connection is read-only (it does not have {scope}). Do not try again. Tell the user that nothing was changed, and that they can turn off Read-only in the Elevix Agent panel.")


def run(function, *args):
    """Run one step and turn every failure into a message that tells the model what to do next."""
    try:
        return function(*args)
    except clip_store.NotFound as e:
        raise ToolError(f"There is no clip {e}. Call find_clips to see the saved clips and their ids.") from e
    except clip_store.Duplicate as e:
        raise ToolError(f"This moment is already saved as {e.clip['id']} ('{e.clip['title']}'). Do not save it again. Use update_clip to change it.") from e
    except clip_store.LibraryBroken as e:
        raise ToolError("The file clip_library.json is damaged, so nothing was read or changed. Do not try again. Tell the user to repair the file or rename it to start a new library.") from e
    except youtube.BadLink as e:
        raise ToolError(f"'{e}' is not a link to a YouTube video. Call get_page_info to get the link of the open video, or ask the user for the link.") from e
    except youtube.Unavailable as e:
        raise ToolError("YouTube says this video is private or does not exist. Do not try again. Ask the user for a public video.") from e
    except youtube.CannotWatch as e:
        raise ToolError("Gemini could not open this part of the video. It is probably private or unlisted, or shorter than the start time. Do not try again. Tell the user, and ask them for a public video or for their own title and description to save.") from e
    except youtube.RateLimited as e:
        raise ToolError("The free Gemini limit is used up for now, so the clip was not watched. Do not try again now. Tell the user to wait a minute, or offer to save the clip with a title in their own words.") from e
    except youtube.NoKey as e:
        raise ToolError("This server has no working Gemini API key. Do not try again. Tell the user to check GEMINI_API_KEY in the .env file and restart the clip server.") from e
    except youtube.ServiceDown as e:
        raise ToolError(f"{e} did not give a usable answer. Try this call once more. If it fails again, tell the user to try later.") from e


def clock(seconds: int) -> str:
    h, rest = divmod(seconds, 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02}:{s:02}" if h else f"{m}:{s:02}"


def seconds(time: str) -> int:
    total = 0
    for part in time.split(":"):
        total = total * 60 + int(part)
    return total


def section(start: str, end: str) -> tuple[int, int]:
    a, b = seconds(start), seconds(end)
    if b <= a:
        raise ToolError(f"end ({end}) must be later than start ({start}). Fix the times and call again.")
    if b - a > MAX_SECONDS:
        raise ToolError(f"This part is {b - a} seconds long and the limit is {MAX_SECONDS}. Choose a shorter part, for example {clock(a)} to {clock(a + MAX_SECONDS)}, or ask the user which part matters.")
    return a, b


def clean_tags(tags: list[str]) -> list[str]:
    return list(dict.fromkeys(re.sub(r"\s+", " ", t).strip().lstrip("#").lower()[:30] for t in tags if t.strip(" #")))


def brief(clip: dict) -> dict:
    """What the model needs to know about a clip. The long text stays in get_clip."""
    return {"id": clip["id"], "title": clip["title"], "tags": clip["tags"], "video": clip["video_title"], "time": f"{clock(clip['start'])}-{clock(clip['end'])}"}


# --- 1. Internet tools: they only read ---
@mcp.tool(annotations=READ)
def get_video_details(video: Video) -> dict:
    """Get the title and channel of a YouTube video. Use it when the clip itself cannot be watched."""
    require("clips:read")
    return run(youtube.details, run(youtube.video_id, video))


@mcp.tool(annotations=READ)
def watch_clip(video: Video, start: Time, end: Time) -> dict:
    """Watch and listen to one part of a public YouTube video (at most 60 seconds) and get a title, a description, the spoken words and tags. This saves nothing: call save_clip next if the user wants to keep it."""
    require("clips:read")
    a, b = section(start, end)
    vid = run(youtube.video_id, video)
    info = run(youtube.details, vid)
    return {"video": info["video_title"], "channel": info["channel"], "time": f"{clock(a)}-{clock(b)}", **run(youtube.watch, vid, a, b)}


# --- 2. The local file: create, read, update, delete ---
@mcp.tool(annotations=WRITE)
def save_clip(
    video: Video,
    start: Time,
    end: Time,
    title: Title,
    description: Annotated[str, Field(max_length=600, description="What happens in the clip")] = "",
    spoken: Annotated[str, Field(max_length=800, description="The words spoken in the clip, if any")] = "",
    tags: Tags = [],
) -> dict:
    """Save one moment of a video in the clip library file. Use the results of watch_clip, or the user's own words."""
    require("clips:write")
    a, b = section(start, end)
    info = run(youtube.details, run(youtube.video_id, video))  # the real title, not one the model remembers
    clip = run(clip_store.create, {**info, "start": a, "end": b, "title": title.strip(), "description": description.strip(), "spoken": spoken.strip(), "tags": clean_tags(tags)})
    return {"saved": brief(clip)}


@mcp.tool(annotations=READ)
def find_clips(
    query: Annotated[str, Field(description="Words to look for in titles, descriptions, speech, tags and channels. Leave empty for all clips.")] = "",
    tag: Annotated[str, Field(description="Only clips with this tag")] = "",
) -> dict:
    """List or search the saved clips, newest first. Use it to find a clip's id."""
    require("clips:read")
    found = run(clip_store.search, query, tag)
    return {"found": len(found), "clips": [brief(c) for c in found[:20]]}


@mcp.tool(annotations=READ)
def get_clip(clip_id: ClipId) -> dict:
    """Read one saved clip in full, with its description and spoken words."""
    require("clips:read")
    return run(clip_store.read, clip_id)


@mcp.tool(annotations=WRITE)
def update_clip(
    clip_id: ClipId,
    title: Title | None = None,
    description: Annotated[str | None, Field(max_length=600)] = None,
    tags: Annotated[list[str] | None, Field(max_length=6, description="The complete new list of tags. It replaces the old one.")] = None,
) -> dict:
    """Change the title, description or tags of a saved clip. Send only what changes."""
    require("clips:write")
    changes = {"title": title and title.strip(), "description": description, "tags": None if tags is None else clean_tags(tags)}
    changes = {k: v for k, v in changes.items() if v is not None}
    if not changes:
        raise ToolError("Nothing to change. Send a new title, description or tags.")
    return {"updated": brief(run(clip_store.update, clip_id, changes))}


@mcp.tool(annotations=DESTROY)
def delete_clip(clip_id: ClipId) -> dict:
    """Delete one clip from the library for good. Call find_clips first to be sure of the id."""
    require("clips:write")
    return {"deleted": brief(run(clip_store.delete, clip_id))}


# --- 3. The user interface, made with Prefab ---
@mcp.tool(annotations=READ, app=True)
def show_clip_library(query: Annotated[str, Field(description="Open the library with this search. Leave empty for all clips.")] = "") -> ToolResult:
    """Open the clip library for the user: a player, a searchable gallery and charts. Call it last, after any changes."""
    require("clips:read")
    data = run(library_data, query)
    page = f"{SITE}/library" + (f"?{urlencode({'q': query})}" if query else "")
    return ToolResult(
        content=f"The library is open for the user at {page} and shows {len(data['clips'])} of {data['total']} clips.",
        structured_content=build_dashboard(data, query),
    )


# The same dashboard as a normal page: Chrome does not let an extension's own page load it (lecture, part 10).
@mcp.custom_route("/library", methods=["GET"])
async def library_page(request: Request) -> HTMLResponse:
    q = request.query_params.get("q", "")[:100]
    try:
        return HTMLResponse(build_dashboard(library_data(q), q).html(renderer_mode="bundled"))
    except clip_store.LibraryBroken:
        return HTMLResponse("<h1>clip_library.json is damaged</h1><p>Repair it, or rename it to start a new library.</p>", status_code=500)


@mcp.custom_route("/player", methods=["GET"])
async def clip_player(request: Request) -> HTMLResponse:
    """The player inside the dashboard: it plays only the saved part of the video."""
    try:
        return HTMLResponse(player_page(clip_store.read(request.query_params.get("id", "")), request.query_params.get("auto") == "1"))
    except (clip_store.NotFound, clip_store.LibraryBroken):
        return HTMLResponse("<body style='background:#12121f;color:#eef0fa;font-family:system-ui'>This clip is no longer in the library.", status_code=404)


@mcp.custom_route("/api/library", methods=["GET"])
async def library_json(request: Request) -> JSONResponse:
    """Fresh data for the open dashboard: it asks when you search, and every few seconds."""
    try:
        return JSONResponse(library_data(request.query_params.get("q", "")[:100], request.query_params.get("tag", "")[:30]))
    except clip_store.LibraryBroken:
        return JSONResponse({"error": "clip_library.json is damaged"}, status_code=500)


if __name__ == "__main__":
    if "--stdio" in sys.argv:
        mcp.run(transport="stdio")
    else:
        print(f"Elevix clip server is running. Keep this window open.\n  Your library: {SITE}/library\n  To stop: close this window.", file=sys.stderr)
        # Only this computer can connect, and of all web origins only Elevix (an extension) and this site itself.
        mcp.run(
            transport="http", host=HOST, port=PORT, show_banner=False, stateless_http=True, json_response=True,
            host_origin_protection=True, allowed_hosts=[f"{HOST}:{PORT}", f"localhost:{PORT}"], allowed_origins=["chrome-extension://*", SITE],
        )
