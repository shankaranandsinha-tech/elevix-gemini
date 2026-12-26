# The clip library: create, read, update and delete clips in one local file, clip_library.json.
# This file knows nothing about MCP or AI. It only looks after the data.
import json
import os
import threading
from datetime import datetime
from pathlib import Path

DB = Path(os.environ.get("CLIP_DB", Path(__file__).parent / "clip_library.json"))
_lock = threading.Lock()  # two tool calls must not write the file at the same moment


class NotFound(Exception):
    """There is no clip with this id."""


class Duplicate(Exception):
    """This part of this video is already in the library."""

    def __init__(self, clip: dict):
        super().__init__(clip["id"])
        self.clip = clip


class LibraryBroken(Exception):
    """The file exists but cannot be read. We never overwrite it, so nothing is lost."""


def _load() -> dict:
    if not DB.exists():
        return {"next_id": 101, "clips": []}
    try:
        data = json.loads(DB.read_text(encoding="utf-8"))
        if not isinstance(data["next_id"], int) or not isinstance(data["clips"], list):
            raise ValueError("wrong shape")
        return data
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise LibraryBroken(str(e)) from e


def _save(data: dict) -> None:
    # Write a new file first, then swap it in: a crash can't leave a half-written library.
    temp = DB.with_suffix(".tmp")
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(temp, DB)


def _find(data: dict, clip_id: str) -> dict:
    for clip in data["clips"]:
        if clip["id"] == clip_id:
            return clip
    raise NotFound(clip_id)


def create(clip: dict) -> dict:
    with _lock:
        data = _load()
        for old in data["clips"]:
            if (old["video_id"], old["start"], old["end"]) == (clip["video_id"], clip["start"], clip["end"]):
                raise Duplicate(old)
        new = {"id": f"C-{data['next_id']}", **clip, "saved_at": datetime.now().isoformat(timespec="seconds")}
        data["next_id"] += 1  # an id is never used twice, even after a delete
        data["clips"].append(new)
        _save(data)
        return new


def read(clip_id: str) -> dict:
    with _lock:
        return _find(_load(), clip_id)


def search(query: str = "", tag: str = "") -> list[dict]:
    """Newest first. Every word of the query must appear somewhere in the clip."""
    with _lock:
        clips = _load()["clips"]
    words = query.lower().split()

    def matches(c: dict) -> bool:
        text = " ".join([c["id"], c["title"], c["description"], c["spoken"], c["video_title"], c["channel"], *c["tags"]]).lower()
        return all(w in text for w in words) and (not tag or tag.lower() in c["tags"])

    return [c for c in reversed(clips) if matches(c)]


def update(clip_id: str, changes: dict) -> dict:
    with _lock:
        data = _load()
        clip = _find(data, clip_id)
        clip.update(changes)
        _save(data)
        return clip


def delete(clip_id: str) -> dict:
    with _lock:
        data = _load()
        clip = _find(data, clip_id)
        data["clips"].remove(clip)
        _save(data)
        return clip
