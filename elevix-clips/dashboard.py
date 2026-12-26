# The clip library's screen, written in Python with Prefab (https://prefab.prefect.io).
# Everything that can change lives in the page's state under "lib", so a search, a tag or a clip
# that the agent has just saved redraws the cards, the numbers and the charts together.
from collections import Counter

from prefab_ui.actions import Fetch, OpenLink, SetInterval, SetState
from prefab_ui.app import PrefabApp
from prefab_ui.components import (
    H2, H3, Badge, Button, Card, CardContent, Column, DataTable, DataTableColumn, Div, Else, Embed, ForEach, Grid,
    GridItem, If, Image, Input, Metric, Muted, Row, Small, Tab, Tabs, Text,
)
from prefab_ui.components.charts import BarChart, ChartSeries, PieChart
from prefab_ui.rx import RESULT, Rx
from prefab_ui.themes import Theme

import clip_store

ELEVIX = Theme(
    mode="dark",
    accent="#8b5cf6",
    dark_css="""
      --background: #090912; --foreground: #eef0fa; --card: #12121f; --card-foreground: #eef0fa;
      --muted: #1b1b2c; --muted-foreground: #9aa0bb; --border: rgba(255,255,255,.10); --input: rgba(255,255,255,.16);
      --secondary: #1f1f33; --secondary-foreground: #dfe2f5;
      --chart-1: #22d3ee; --chart-2: #8b5cf6; --chart-3: #ec4899; --chart-4: #34d399; --chart-5: #fbbf24;
    """,
    css="""
      body { background: radial-gradient(900px 420px at 12% -8%, rgba(34,211,238,.16), transparent), radial-gradient(900px 480px at 92% -12%, rgba(236,72,153,.15), transparent), #090912; min-height: 100vh; }
      .elevix-title { background: linear-gradient(90deg,#22d3ee,#8b5cf6 55%,#ec4899); -webkit-background-clip: text; background-clip: text; color: transparent; }
      .clip-card { overflow: hidden; padding: 0; transition: transform .15s, border-color .15s; }
      .clip-card:hover { transform: translateY(-3px); border-color: rgba(139,92,246,.75); }
      .clip-thumb { position: relative; } .clip-thumb img { width: 100%; aspect-ratio: 16/9; object-fit: cover; display: block; }
      .clip-time { position: absolute; right: 8px; bottom: 8px; background: rgba(0,0,0,.8); border-radius: 6px; padding: 1px 7px; }
      .clip-player { display: block; aspect-ratio: 16/10.6; }
      .two-lines { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    """,
)


PLAYER = {"width": "100%", "sandbox": "allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox", "allow": "autoplay; fullscreen; encrypted-media; picture-in-picture"}


def clock(seconds: int) -> str:
    h, rest = divmod(seconds, 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02}:{s:02}" if h else f"{m}:{s:02}"


def _card(c: dict) -> dict:
    """One clip with the texts and links that the screen needs."""
    vid, a, b = c["video_id"], c["start"], c["end"]
    return {
        "id": c["id"], "title": c["title"], "description": c["description"], "spoken": c["spoken"], "tags": c["tags"],
        "video_title": c["video_title"], "channel": c["channel"], "when": f"{clock(a)} – {clock(b)}",
        "saved": c["saved_at"][:10], "tag_text": ", ".join(c["tags"]),
        "thumb": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
        "watch": f"https://www.youtube.com/watch?v={vid}&t={a}s",
        "embed": f"/player?id={c['id']}",  # plays only this part of the video (player.py)
    }


def library_data(query: str = "", tag: str = "") -> dict:
    everything = clip_store.search()
    clips = clip_store.search(query, tag)
    tags = Counter(t for c in clips for t in c["tags"])
    channels = Counter(c["channel"] for c in clips)
    total_seconds = sum(c["end"] - c["start"] for c in clips)
    return {
        "clips": [_card(c) for c in clips],
        "total": len(everything),
        "shown": len(clips),
        "seconds": f"{total_seconds} s" if total_seconds < 120 else clock(total_seconds),
        "channel_count": len(channels),
        "tag_count": len(tags),
        "all_tags": [t for t, _ in Counter(t for c in everything for t in c["tags"]).most_common(10)],
        "tag_chart": [{"tag": t, "clips": n} for t, n in tags.most_common(8)],
        "channel_chart": [{"channel": c, "clips": n} for c, n in channels.most_common(6)],
    }


def _load(q, tag) -> Fetch:
    return Fetch.get("/api/library", params={"q": q, "tag": tag}, on_success=[SetState("lib", RESULT), SetState("now", "{{ now ? now : $result.clips.0 }}")])


def build_dashboard(data: dict, query: str = "") -> PrefabApp:
    q, tag = Rx("q"), Rx("tag")
    state = {"lib": data, "q": query, "tag": "", "now": data["clips"][0] if data["clips"] else None, "playing": ""}
    # every 4 seconds: a clip that the agent saves appears by itself
    refresh = SetInterval(4000, on_tick=_load(q, tag))

    with PrefabApp(title="Elevix Clip Library", state=state, theme=ELEVIX, on_mount=refresh) as app:
        with Column(gap=6, css_class="p-6 max-w-7xl mx-auto"):
            # --- Title and search ---
            with Row(gap=4, align="center", justify="between", css_class="flex-wrap"):
                with Column(gap=0):
                    H2("Elevix Clip Library", css_class="elevix-title")
                    Muted("Moments that your agent watched, and you approved.")
                Input(
                    name="q", input_type="search", placeholder="Search what happens, what is said, or a tag…", css_class="w-96",
                    on_change=[SetState("q", "{{ $event }}"), _load("{{ $event }}", tag)],
                )
            with Row(gap=2, css_class="flex-wrap"):
                Button("All", size="xs", variant="{{ tag == '' ? 'default' : 'outline' }}", on_click=[SetState("tag", ""), _load(q, "")])
                with ForEach("lib.all_tags") as t:
                    Button(f"#{t}", size="xs", variant=f"{{{{ tag == {t.key} ? 'default' : 'outline' }}}}", on_click=[SetState("tag", t), _load(q, t)])

            with If("lib.total == 0"):
                with Card():
                    with CardContent(css_class="p-10 text-center"):
                        H3("No clips yet")
                        Muted("Open a YouTube video and tell Elevix Agent: “Save 0:30 to 0:55 of this video to my clip library.”")

            with Else():
                # --- The player and the numbers ---
                with Grid(columns=3, gap=5):
                    with GridItem(col_span=2):
                        with Card(css_class="clip-card"):
                            with If("now"):
                                Embed(url="{{ now.embed }}", height="440px", **PLAYER)
                                with Column(gap=2, css_class="p-4"):
                                    with Row(gap=2, align="center", justify="between"):
                                        H3("{{ now.title }}")
                                        Button("Open in YouTube", size="sm", variant="outline", icon="external-link", on_click=OpenLink("{{ now.watch }}"))
                                    Text("{{ now.description }}")
                                    with If("now.spoken"):
                                        Muted("“{{ now.spoken }}”", css_class="italic two-lines")
                                    Small("{{ now.id }} · {{ now.when }} · {{ now.video_title }} · {{ now.channel }}", css_class="text-muted-foreground")
                    with Grid(columns=2, gap=4, css_class="content-start"):
                        for label, value in [("Clips", "{{ lib.shown }}"), ("Total length", "{{ lib.seconds }}"), ("Channels", "{{ lib.channel_count }}"), ("Tags", "{{ lib.tag_count }}")]:
                            with Card():
                                with CardContent(css_class="p-4"):
                                    Metric(label=label, value=value)
                        with GridItem(col_span=2):
                            with Card():
                                with CardContent(css_class="p-4"):
                                    Muted("Clips per channel")
                                    PieChart(data="{{ lib.channel_chart }}", data_key="clips", name_key="channel", inner_radius=45, height=190, show_legend=True, animate=False)

                # --- Gallery, charts, table ---
                with Tabs(name="view", value="gallery", variant="line"):
                    with Tab("Gallery", value="gallery"):
                        with If("lib.shown == 0"):
                            Muted("No clip matches this search. Clear it to see all your clips.", css_class="p-6")
                        with Grid(min_column_width="250px", gap=4, css_class="pt-4"):
                            with ForEach("lib.clips") as c:
                                with Card(css_class="clip-card"):
                                    with If(f"playing == {c.id.key}"):
                                        Embed(url=f"{c.embed}&auto=1", height="auto", css_class="clip-player", **PLAYER)
                                    with Else():
                                        with Div(css_class="clip-thumb"):
                                            Image(src=c.thumb, alt=c.video_title)
                                            Small(c.when, css_class="clip-time")
                                    with Column(gap=2, css_class="p-4"):
                                        Text(c.title, css_class="font-semibold two-lines")
                                        Muted(c.description, css_class="two-lines")
                                        with Row(gap=1, css_class="flex-wrap"):
                                            with ForEach(c.tags) as word:
                                                Badge(word, variant="secondary")
                                        with Row(gap=2, align="center", justify="between"):
                                            # plays right here, on the card
                                            with If(f"playing == {c.id.key}"):
                                                Button("Close", size="sm", icon="x", variant="outline", on_click=SetState("playing", ""))
                                            with Else():
                                                Button("Play", size="sm", icon="play", on_click=[SetState("now", c), SetState("playing", c.id)])
                                            Small(c.id, css_class="text-muted-foreground")
                    with Tab("Insights", value="insights"):
                        with Card(css_class="mt-4"):
                            with CardContent(css_class="p-5"):
                                H3("What you save most")
                                BarChart(data="{{ lib.tag_chart }}", series=[ChartSeries(data_key="clips", label="Clips")], x_axis="tag", height=280, animate=False)
                    with Tab("Table", value="table"):
                        DataTable(
                            columns=[DataTableColumn(key=k, header=h, sortable=True) for k, h in (("id", "Id"), ("title", "Clip"), ("video_title", "Video"), ("when", "Time"), ("tag_text", "Tags"), ("saved", "Saved"))],
                            rows="{{ lib.clips }}",
                        )
    return app
