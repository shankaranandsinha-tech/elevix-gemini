# Contract tests: the promises that the clip server makes to every agent.
# No LLM and no internet: YouTube and Gemini are replaced by small stand-ins, so the answers never change.
import asyncio
import json

import httpx
import pytest
from fastmcp import Client
from starlette.testclient import TestClient

import clip_server as server
import clip_store
import youtube

VIDEO = "https://www.youtube.com/watch?v=aqz-KE-bpKQ"
SEEN = {"title": "Rabbit wakes up", "description": "A big rabbit wakes up.", "spoken": "", "tags": ["rabbit", "cartoon"]}
CLIP = {"video": VIDEO, "start": "0:30", "end": "0:55", "title": "Rabbit wakes up", "tags": ["Rabbit", "#Funny"]}


@pytest.fixture(autouse=True)
def clean(tmp_path, monkeypatch):
    """Every test gets its own empty library, full permissions, and a YouTube and Gemini that work."""
    monkeypatch.setattr(clip_store, "DB", tmp_path / "clips.json")
    monkeypatch.setattr(youtube, "CACHE", tmp_path / "cache.json")
    monkeypatch.setattr(youtube, "details", lambda vid: {"video_id": vid, "video_title": "Big Buck Bunny", "channel": "Blender"})
    monkeypatch.setattr(youtube, "watch", lambda vid, a, b: SEEN)
    monkeypatch.setenv("CLIP_SCOPES", "clips:read clips:write")


def call(name, **args):
    async def go():
        async with Client(server.mcp) as client:  # in memory: no process, no port
            return await client.call_tool(name, args, raise_on_error=False)
    return asyncio.run(go())


def tools():
    async def go():
        async with Client(server.mcp) as client:
            return {t.name: t for t in await client.list_tools()}
    return asyncio.run(go())


def text(result):
    return result.content[0].text


def saved_clips():
    return call("find_clips").structured_content["clips"]


# 1. The shape: agents depend on these names and fields.
def test_tool_names_and_required_fields():
    found = tools()
    assert set(found) == {"get_video_details", "watch_clip", "save_clip", "find_clips", "get_clip", "update_clip", "delete_clip", "show_clip_library"}
    assert set(found["save_clip"].input_schema["required"]) == {"video", "start", "end", "title"}


def test_every_tool_that_changes_data_is_marked():
    """Elevix decides from this mark whether to show Approve and Decline."""
    must_ask = {name for name, tool in tools().items() if not tool.annotations.read_only_hint}
    assert must_ask == {"save_clip", "update_clip", "delete_clip"}


# 2. The file: create, read, update, delete.
def test_create_read_update_delete():
    clip_id = call("save_clip", **CLIP).structured_content["saved"]["id"]
    clip = call("get_clip", clip_id=clip_id).structured_content
    assert (clip["title"], clip["start"], clip["end"], clip["tags"], clip["channel"]) == ("Rabbit wakes up", 30, 55, ["rabbit", "funny"], "Blender")

    assert not call("update_clip", clip_id=clip_id, title="Good morning, rabbit").is_error
    clip = call("get_clip", clip_id=clip_id).structured_content
    assert (clip["title"], clip["tags"]) == ("Good morning, rabbit", ["rabbit", "funny"])  # only the title changed

    assert not call("delete_clip", clip_id=clip_id).is_error
    assert saved_clips() == []


def test_a_deleted_id_is_never_used_again():
    first = call("save_clip", **CLIP).structured_content["saved"]["id"]
    call("delete_clip", clip_id=first)
    assert call("save_clip", **CLIP).structured_content["saved"]["id"] != first


# 3. Permission: a read-only caller can look, but never change anything.
@pytest.mark.parametrize("name,args", [("save_clip", {**CLIP, "start": "1:00", "end": "1:10"}), ("update_clip", {"clip_id": "C-101", "title": "Changed"}), ("delete_clip", {"clip_id": "C-101"})])
def test_read_only_caller_is_refused(monkeypatch, name, args):
    call("save_clip", **CLIP)
    before = clip_store.DB.read_text(encoding="utf-8")
    monkeypatch.setenv("CLIP_SCOPES", "clips:read")
    result = call(name, **args)
    assert result.is_error and "Permission denied" in text(result) and "Tell the user" in text(result)
    assert clip_store.DB.read_text(encoding="utf-8") == before  # the file did not change at all
    assert len(saved_clips()) == 1  # reading still works


def test_the_token_decides_over_http():
    """The same rule for the real connection: no token, a viewer token and an agent token."""
    def save(client, token):
        body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "save_clip", "arguments": CLIP}}
        headers = {"Accept": "application/json, text/event-stream", **({"Authorization": f"Bearer {token}"} if token else {})}
        return client.post("/mcp", json=body, headers=headers)

    with TestClient(server.mcp.http_app(stateless_http=True, json_response=True), base_url="http://127.0.0.1:8765") as client:
        assert save(client, None).status_code == 401
        refused = save(client, "viewer-token").json()["result"]
        assert refused["isError"] and "Permission denied" in refused["content"][0]["text"]
        assert saved_clips() == []
        assert not save(client, "agent-token").json()["result"].get("isError")
        assert len(saved_clips()) == 1


# 4. Errors: each one tells the model what to do next.
def test_unknown_clip_points_to_find_clips():
    for result in (call("get_clip", clip_id="C-999"), call("delete_clip", clip_id="C-999")):
        assert result.is_error and "find_clips" in text(result)


def test_private_video_says_what_to_ask_for(monkeypatch):
    def refuse(vid, a, b):
        raise youtube.CannotWatch(vid)
    monkeypatch.setattr(youtube, "watch", refuse)
    result = call("watch_clip", video=VIDEO, start="0:10", end="0:30")
    assert result.is_error and "public video" in text(result) and "Do not try again" in text(result)


def test_rate_limit_offers_another_way(monkeypatch):
    def refuse(vid, a, b):
        raise youtube.RateLimited()
    monkeypatch.setattr(youtube, "watch", refuse)
    result = call("watch_clip", video=VIDEO, start="0:10", end="0:30")
    assert result.is_error and "wait a minute" in text(result) and "own words" in text(result)


def test_wrong_times_explain_the_fix():
    assert "later than start" in text(call("watch_clip", video=VIDEO, start="1:20", end="1:10"))
    assert "1:00 to 2:00" in text(call("watch_clip", video=VIDEO, start="1:00", end="5:00"))  # too long: suggests a part


def test_other_websites_are_not_videos():
    for link in ("https://example.com/watch?v=aqz-KE-bpKQ", "https://youtube.com.evil.example/watch?v=aqz-KE-bpKQ"):
        assert "not a link to a YouTube video" in text(call("get_video_details", video=link))


def test_the_same_moment_is_saved_once():
    call("save_clip", **CLIP)
    again = call("save_clip", **CLIP)
    assert again.is_error and "C-101" in text(again) and "update_clip" in text(again)
    assert len(saved_clips()) == 1


def test_a_damaged_file_is_never_overwritten():
    clip_store.DB.write_text("{ this is not json", encoding="utf-8")
    assert "damaged" in text(call("save_clip", **CLIP))
    assert clip_store.DB.read_text(encoding="utf-8") == "{ this is not json"


# 5. The screen: Prefab gets the clips, the model gets one short sentence.
def test_dashboard_shows_the_saved_clips():
    call("save_clip", **CLIP)
    result = call("show_clip_library")
    assert "1 of 1 clips" in text(result) and len(text(result)) < 200
    assert "Rabbit wakes up" in json.dumps(result.structured_content)


# 6. The secret: the Gemini key never reaches the model, even when Gemini refuses it.
def test_key_never_appears_in_an_error(monkeypatch):
    monkeypatch.undo()
    secret = "test-secret-key-1234567890"
    monkeypatch.setenv("GEMINI_API_KEY", secret)
    monkeypatch.setenv("CLIP_SCOPES", "clips:read")
    monkeypatch.setattr(youtube, "_read_cache", dict)
    monkeypatch.setattr(youtube, "details", lambda vid: {"video_id": vid, "video_title": "x", "channel": "y"})
    monkeypatch.setattr(httpx, "post", lambda url, **kw: httpx.Response(400, text=f"API key not valid: {secret}", request=httpx.Request("POST", url)))
    result = call("watch_clip", video=VIDEO, start="0:10", end="0:20")
    assert result.is_error and ".env" in text(result) and secret not in text(result)


# 7. The player in the dashboard gets exactly the saved part of the video.
def test_player_is_limited_to_the_clip():
    call("save_clip", **CLIP)
    with TestClient(server.mcp.http_app(stateless_http=True, json_response=True), base_url="http://127.0.0.1:8765") as client:
        page = client.get("/player?id=C-101")
        assert page.status_code == 200 and '{"video": "aqz-KE-bpKQ", "start": 30, "end": 55, "auto": false}' in page.text
        assert client.get("/player?id=C-999").status_code == 404
