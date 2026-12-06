"""Standalone Tkinter post-to-PNG generator. Run: python scripts\\telegram_card.py."""

from __future__ import annotations

import base64
import ctypes
import gzip
import html
import http.cookiejar
import io
import json
import math
import os
import queue
import re
import struct
import threading
import tkinter as tk
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field, replace
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from tkinter import filedialog, messagebox, ttk
from types import SimpleNamespace

from PIL import Image, ImageDraw, ImageFont, ImageOps, ImageTk, UnidentifiedImageError
from yt_dlp import YoutubeDL
from yt_dlp.jsinterp import js_number_to_string

WIDTH, PADDING, MAX_LINES = 900, 78, 96
CUSTOM_EMOJI_SIZE = 32
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
EMOJI = re.compile(r"[\u2300-\u27ff\U0001f000-\U0001faff](?:\ufe0f|[\U0001f3fb-\U0001f3ff]|\u200d[\u2300-\u27ff\U0001f000-\U0001faff])*")


@dataclass
class Post:
    url: str
    source: str
    event: str
    author: str
    title: str = ""
    text: str = ""
    published: str = "未知"
    cover: Image.Image | None = None
    avatar: Image.Image | None = None
    warnings: list[str] = field(default_factory=list)
    emojis: dict[str, Image.Image] = field(default_factory=dict)
    stream_status: str = ""
    start_ts: float | None = None
    end_ts: float | None = None
    duration: float | None = None
    start_approx: bool = False
    end_approx: bool = False
    timing_note: str = ""
    repost_label: str = ""
    repost_cover: Image.Image | None = None

    @property
    def footer(self) -> list[str]:
        if not self.stream_status:
            return [f"发布时间：{self.published}"]
        status = {"live": "直播中", "ended": "已下播", "upcoming": "待开播", "offline": "未开播",
                  "round": "轮播中", "replay": "直播回放", "unknown": "未知"}[self.stream_status]
        start_label = "计划开播" if self.stream_status == "upcoming" else (
            "上次开播" if self.stream_status == "offline" else "开播时间"
        )
        lines = [f"直播状态：{status}", f"{start_label}：{published_time(self.start_ts, self.start_approx)}"]
        if self.stream_status not in ("live", "upcoming"):
            lines.append(f"结束时间：{published_time(self.end_ts, self.end_approx)}")
        if self.duration is not None:
            label = "已播" if self.stream_status == "live" else (
                "回放参考时长" if self.start_approx or self.end_approx or self.stream_status in ("replay", "unknown") else "直播时长"
            )
            seconds = int(self.duration)
            lines.append(f"{label}：{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}")
        if self.timing_note:
            lines.append(self.timing_note)
        return lines

    @property
    def caption(self) -> str:
        return "\n".join([f"【{self.event}】 {self.author}", *(self.footer if self.stream_status else []), self.url])


def post_target(value: str) -> tuple[str, str, str]:
    url = urllib.parse.urlsplit(value.strip())
    if url.scheme != "https" or url.username or url.password or url.port:
        raise ValueError("Use a public HTTPS post link.")
    host, path = url.hostname, url.path.rstrip("/")
    if host == "t.bilibili.com" and re.fullmatch(r"/\d+", path):
        return "dynamic", path[1:], f"https://t.bilibili.com{path}"
    if host == "www.bilibili.com":
        if match := re.fullmatch(r"/opus/(\d+)", path):
            return "dynamic", match[1], f"https://www.bilibili.com{path}"
        if match := re.fullmatch(r"/video/(BV[A-Za-z0-9]+|av\d+)", path):
            return "bili_video", match[1], f"https://www.bilibili.com{path}"
    if host == "live.bilibili.com" and re.fullmatch(r"/\d+", path):
        return "bili_live", path[1:], f"https://live.bilibili.com{path}"
    if host in ("twitch.tv", "www.twitch.tv"):
        if match := re.fullmatch(r"/videos/(\d+)", path):
            return "twitch_vod", match[1], f"https://www.twitch.tv{path}"
        if re.fullmatch(r"/[A-Za-z0-9_]{1,25}", path) and path[1:].lower() not in (
            "videos", "directory", "downloads", "search", "settings", "login", "signup",
        ):
            return "twitch_live", path[1:].lower(), f"https://www.twitch.tv{path.lower()}"
    if host in ("x.com", "www.x.com", "twitter.com", "www.twitter.com"):
        if match := re.fullmatch(r"/([A-Za-z0-9_]+)/status/(\d+)", path):
            return "tweet", match[2], f"https://x.com{path}"
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"):
        video_id = path[1:] if host == "youtu.be" else (
            urllib.parse.parse_qs(url.query).get("v", [""])[0] if path == "/watch"
            else (path.split("/")[-1] if re.fullmatch(r"/(?:shorts|live)/[^/]+", path) else "")
        )
        if re.fullmatch(r"[\w-]{11}", video_id):
            return "youtube", video_id, f"https://www.youtube.com/watch?v={video_id}"
    raise ValueError("Supported: Bilibili posts/videos/live rooms, X posts, YouTube videos/streams, Twitch streams/VODs. Expand short links first.")


def opener_for(cookie_file: str) -> urllib.request.OpenerDirector:
    if not cookie_file:
        return urllib.request.build_opener()
    cookies = http.cookiejar.MozillaCookieJar(cookie_file)
    cookies.load(ignore_discard=True)
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))


def read_url(opener: urllib.request.OpenerDirector, url: str, referer: str,
             body: bytes | None = None, headers: dict[str, str] | None = None) -> bytes:
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https" or parsed.username or parsed.password:
        raise ValueError("Content and image URLs must use HTTPS.")
    request = urllib.request.Request(url, data=body, headers={"User-Agent": UA, "Referer": referer, **(headers or {})})
    try:
        with opener.open(request, timeout=20) as response:
            content = response.read(10 * 1024 * 1024 + 1)
            if len(content) <= 10 * 1024 * 1024 and response.headers.get("Content-Encoding", "").lower() == "gzip":
                with gzip.GzipFile(fileobj=io.BytesIO(content)) as decoded:
                    content = decoded.read(10 * 1024 * 1024 + 1)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        if isinstance(error, urllib.error.HTTPError):
            error.close()
        raise RuntimeError(f"Request failed ({url}): {error}") from error
    if len(content) > 10 * 1024 * 1024:
        raise ValueError(f"Response is larger than 10 MiB ({url}).")
    return content


def get_json(opener: urllib.request.OpenerDirector, url: str, referer: str,
             body: bytes | None = None, headers: dict[str, str] | None = None) -> dict:
    data = json.loads(read_url(opener, url, referer, body, headers))
    if not isinstance(data, dict):
        raise ValueError(f"Unexpected JSON response ({url}).")
    return data


def image_from_url(opener: urllib.request.OpenerDirector, url: str, post: Post, label: str,
                   transparent: bool = False) -> Image.Image | None:
    if not url:
        return None
    url = "https:" + url if url.startswith("//") else url
    url = re.sub(r"^http://", "https://", url)
    try:
        with Image.open(io.BytesIO(read_url(opener, url, post.url))) as image:
            image.load()
            return ImageOps.exif_transpose(image).convert("RGBA" if transparent else "RGB")
    except (RuntimeError, ValueError, OSError, UnidentifiedImageError, Image.DecompressionBombError) as error:
        post.warnings.append(f"{label}: {error}")
        return None


def published_time(value: str | int | float | None, approximate: bool = False) -> str:
    if not value:
        return "未知"
    if isinstance(value, str) and re.fullmatch(r"\d{9,10}", value):
        value = int(value)
    try:
        date = datetime.fromtimestamp(value).astimezone() if isinstance(value, (int, float)) else (
            datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone()
        )
    except (ValueError, OverflowError, OSError):
        return "未知"
    return ("≈" if approximate else "") + date.strftime("%Y-%m-%d %H:%M")


def stream_timestamp(value: str | int | float | None, zone: timezone = timezone.utc) -> float | None:
    if not value or value == "0000-00-00 00:00:00":
        return None
    try:
        if isinstance(value, (int, float)) or re.fullmatch(r"\d{9,10}(?:\.\d+)?", value):
            result = float(value)
        else:
            if ":" not in value:
                return None
            date = datetime.fromisoformat(value.replace("Z", "+00:00"))
            result = (date.replace(tzinfo=zone) if date.tzinfo is None else date).timestamp()
        return result if math.isfinite(result) and result >= 946684800 else None
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def set_stream_times(post: Post, status: str, start: float | None = None, end: float | None = None,
                     duration: float | None = None, now: float | None = None, start_approx: bool = False) -> None:
    now = datetime.now().timestamp() if now is None else now
    post.stream_status, post.start_approx, post.end_approx = status, start_approx, False
    post.event = {"live": "直播开播", "ended": "已下播", "upcoming": "直播预告", "offline": "未开播",
                  "round": "轮播中", "replay": "直播回放", "unknown": "直播信息"}[status]
    if duration is not None and (not math.isfinite(duration) or duration < 0):
        post.warnings.append("Invalid stream duration; duration is unknown.")
        duration = None
    if start is not None and start > now and status != "upcoming":
        post.warnings.append("Reported stream start is in the future; start is unknown.")
        start = None
    if end is not None and (end > now or (start is not None and end < start)):
        post.warnings.append("Invalid stream end timestamp; end is unknown.")
        end = None
    if status == "live":
        end = None
        duration = now - start if start is not None else None
    elif status == "upcoming":
        end = duration = None
    elif status in ("ended", "replay"):
        if start is not None and end is not None:
            duration = end - start
        elif duration is not None and start is not None and start + duration <= now:
            end, post.end_approx = start + duration, True
            post.timing_note = post.timing_note or "结束时间按开播时间 + 回放时长估算，可能不是整场直播。"
        elif duration is not None and end is not None and end - duration >= 946684800:
            start, post.start_approx = end - duration, True
            post.timing_note = "开播时间按结束时间 − 回放时长估算，可能不是整场直播。"
    post.start_ts, post.end_ts, post.duration = start, end, duration


def bilibili_data(opener: urllib.request.OpenerDirector, url: str, referer: str) -> dict:
    response = get_json(opener, url, referer)
    if response.get("code") != 0 or not response.get("data"):
        raise ValueError(f"Bilibili: {response.get('message', 'No content')}. Try a cookies file if login is required.")
    return response["data"]


def bilibili_dynamic_cover(major: dict) -> str:
    opus, draw, archive = major.get("opus") or {}, major.get("draw") or {}, major.get("archive") or {}
    pictures = opus.get("pics") or (opus.get("summary") or {}).get("pics") or draw.get("items") or draw.get("pics") or []
    if pictures:
        return pictures[0].get("url") or pictures[0].get("src") or pictures[0].get("img_url") or ""
    return archive.get("cover") or archive.get("pic") or (major.get("live") or {}).get("cover") or ""


def bilibili_video_data(opener: urllib.request.OpenerDirector, api_url: str, url: str) -> tuple[dict, list[str]]:
    try:
        return bilibili_data(opener, api_url, url), []
    except RuntimeError as error:
        if not isinstance(error.__cause__, urllib.error.HTTPError) or error.__cause__.code != 412:
            raise
        page = read_url(opener, url, url).decode("utf-8")
        match = re.search(r"window\.__INITIAL_STATE__\s*=\s*(\{)", page)
        if match is None:
            raise ValueError(f"Bilibili video metadata is unavailable on the public page ({url}).") from error
        state, _ = json.JSONDecoder().raw_decode(page[match.start(1):])
        video = state.get("videoData") if isinstance(state, dict) else None
        if not isinstance(video, dict) or not video:
            raise ValueError(f"Bilibili video metadata is unavailable on the public page ({url}).") from error
        video["desc"] = html.unescape(video.get("desc") or "")
        return video, [f"{error}; using public video page metadata."]


def youtube_stream_times(post: Post, data: dict, opener: urllib.request.OpenerDirector) -> None:
    status = {"is_live": "live", "is_upcoming": "upcoming", "was_live": "ended", "post_live": "ended"}.get(data.get("live_status"))
    if not status and not data.get("was_live") and data.get("media_type") != "livestream":
        return
    status = status or ("ended" if data.get("was_live") else "unknown")
    start, end = stream_timestamp(data.get("release_timestamp")), None
    try:
        page = read_url(opener, post.url, post.url).decode("utf-8")
        player = None
        for match in re.finditer(r'(?:ytInitialPlayerResponse\s*=\s*|"ytInitialPlayerResponse"\s*:\s*)(\{)', page):
            candidate, _ = json.JSONDecoder().raw_decode(page[match.start(1):])
            if isinstance(candidate, dict) and (candidate.get("videoDetails") or {}).get("videoId") == data["id"]:
                player = candidate
                break
        if player is None:
            raise ValueError("YouTube broadcast timing metadata is unavailable.")
        live = ((player.get("microformat") or {}).get("playerMicroformatRenderer") or {}).get("liveBroadcastDetails") or (
            (player.get("playabilityStatus") or {}).get("liveBroadcastDetails") or {}
        )
        start = stream_timestamp(live.get("startTimestamp")) or start
        end = stream_timestamp(live.get("endTimestamp"))
        if end is not None:
            status = "ended"
        elif live.get("isLiveNow") is True or (player.get("videoDetails") or {}).get("isLive") is True:
            status = "live"
    except (RuntimeError, ValueError, UnicodeError) as error:
        post.warnings.append(f"Stream timing: {error}")
    set_stream_times(post, status, start, end, data.get("duration"))


def twitch_post(opener: urllib.request.OpenerDirector, kind: str, identifier: str, url: str) -> Post:
    owner_fields = "login displayName profileImageURL(width:150) stream { createdAt archiveVideo { id } }"
    selection = f'user(login:{json.dumps(identifier)}) {{ {owner_fields} stream {{ id title createdAt previewImageURL(width:900,height:500) }} }}' if kind == "twitch_live" else (
        f'video(id:{json.dumps(identifier)}) {{ id title description createdAt lengthSeconds broadcastType previewThumbnailURL owner {{ {owner_fields} }} }}'
    )
    data = get_json(opener, "https://gql.twitch.tv/gql", url, json.dumps({"query": f"query {{ {selection} }}"}).encode(),
                    {"Content-Type": "application/json", "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko"})
    if data.get("errors"):
        raise ValueError("Twitch: " + "; ".join(error.get("message", "GraphQL error") for error in data["errors"]))
    result = (data.get("data") or {}).get("user" if kind == "twitch_live" else "video")
    if not result:
        raise ValueError("Twitch channel/video is unavailable.")
    owner = result if kind == "twitch_live" else result.get("owner") or {}
    if (owner.get("login", "").lower() != identifier if kind == "twitch_live" else result.get("id") != identifier):
        raise ValueError("Twitch returned a different channel/video.")
    current = owner.get("stream") or {}
    post = Post(url, "Twitch", "", owner.get("displayName", ""))
    if kind == "twitch_live":
        post.title = current.get("title", "") if current else "频道当前未开播"
        set_stream_times(post, "live" if current else "offline", stream_timestamp(current.get("createdAt")))
        cover = current.get("previewImageURL", "")
    else:
        post.title, post.text = result.get("title", ""), result.get("description") or ""
        recording = (current.get("archiveVideo") or {}).get("id") == identifier
        archive = result.get("broadcastType") == "ARCHIVE"
        post.timing_note = "按回放建立时间及长度估算，剪辑或缺失片段可能影响整场起止时间。" if archive and not recording else (
            "该视频不是完整直播存档，无法还原整场直播起止时间。" if not archive else ""
        )
        start = stream_timestamp(current.get("createdAt") if recording else result.get("createdAt")) if archive else None
        set_stream_times(post, "live" if recording else "ended" if archive else "replay", start,
                         duration=result.get("lengthSeconds"), start_approx=archive and not recording)
        cover = (result.get("previewThumbnailURL") or "").replace("{width}", "640").replace("{height}", "360")
    post.cover = image_from_url(opener, cover, post, "Cover")
    post.avatar = image_from_url(opener, owner.get("profileImageURL", ""), post, "Avatar")
    if not post.author.strip() or not post.title.strip():
        raise ValueError("Twitch did not return the stream author/title.")
    return post


def fetch_post(value: str, cookie_file: str = "") -> Post:
    kind, post_id, url = post_target(value)
    opener = opener_for(cookie_file)
    cover_url = avatar_url = repost_cover_url = ""
    emoji_urls: dict[str, str] = {}
    if kind.startswith("twitch_"):
        return twitch_post(opener, kind, post_id, url)
    if kind == "bili_live":
        room = bilibili_data(opener, f"https://api.live.bilibili.com/room/v1/Room/get_info?room_id={post_id}", url)
        if post_id not in (str(room.get("room_id")), str(room.get("short_id"))):
            raise ValueError("Bilibili returned a different live room.")
        if room.get("live_status") not in (0, 1, 2):
            raise ValueError("Bilibili live status is unavailable.")
        anchor = bilibili_data(opener, f"https://api.live.bilibili.com/live_user/v1/Master/info?uid={room['uid']}", url).get("info") or {}
        post = Post(url, "B站直播", "", anchor.get("uname", ""), room.get("title", ""),
                    html.unescape(re.sub(r"<[^>]*>", "", re.sub(r"(?i)<br\s*/?>", "\n", room.get("description") or ""))))
        status = {0: "offline", 1: "live", 2: "round"}[room["live_status"]]
        start = stream_timestamp(room.get("live_start_time") or room.get("live_time"), timezone(timedelta(hours=8))) if status != "round" else None
        set_stream_times(post, status, start)
        if status in ("offline", "round"):
            post.timing_note = "直播间接口不提供历史结束时间；请使用回放链接查询往期直播。"
        cover_url, avatar_url = room.get("user_cover") or room.get("keyframe") or "", anchor.get("face", "")
    elif kind in ("dynamic", "bili_video"):
        query = f"id={post_id}&features=itemOpusStyle" if kind == "dynamic" else (
            f"bvid={post_id}" if post_id.startswith("BV") else f"aid={post_id[2:]}"
        )
        endpoint = "x/polymer/web-dynamic/v1/detail" if kind == "dynamic" else "x/web-interface/view"
        api_url = f"https://api.bilibili.com/{endpoint}?{query}"
        if kind == "bili_video":
            data, warnings = bilibili_video_data(opener, api_url, url)
            if (data.get("bvid") if post_id.startswith("BV") else str(data.get("aid"))) != (
                post_id if post_id.startswith("BV") else post_id[2:]
            ):
                raise ValueError("Bilibili returned a different video.")
            owner = data.get("owner") or {}
            post = Post(url, "B站", "新视频", owner.get("name", ""), data.get("title", ""), data.get("desc", ""),
                        published_time(data.get("pubdate")))
            post.warnings.extend(warnings)
            cover_url, avatar_url = data.get("pic", ""), owner.get("face", "")
        else:
            data = bilibili_data(opener, api_url, url)
            item = data.get("item") or {}
            if item.get("id_str") != post_id:
                raise ValueError("Bilibili returned a different post.")
            modules = item.get("modules") or {}
            author, dynamic = modules.get("module_author") or {}, modules.get("module_dynamic") or {}
            major, desc = dynamic.get("major") or {}, dynamic.get("desc") or {}
            opus, archive = major.get("opus") or {}, major.get("archive") or {}
            summary = opus.get("summary") or {}
            emoji_nodes = [*(desc.get("rich_text_nodes") or []), *(summary.get("rich_text_nodes") or [])]
            text = desc.get("text") or summary.get("text") or summary.get("content") or ""
            title = opus.get("title") or archive.get("title") or ""
            repost = bool(item.get("orig")) or item.get("type") == "DYNAMIC_TYPE_FORWARD"
            post = Post(url, "B站动态", "转发动态" if repost else "新动态", author.get("name", ""), title, text,
                        published_time(author.get("pub_ts")))
            cover_url = bilibili_dynamic_cover(major)
            avatar_url = author.get("face", "")
            if item.get("orig"):
                original = item["orig"].get("modules", {})
                original_author = (original.get("module_author") or {}).get("name", "")
                original_dynamic = original.get("module_dynamic") or {}
                original_major = original_dynamic.get("major") or {}
                original_opus = original_major.get("opus") or {}
                repost_cover_url = bilibili_dynamic_cover(original_major)
                emoji_nodes.extend((original_dynamic.get("desc") or {}).get("rich_text_nodes") or [])
                emoji_nodes.extend((original_opus.get("summary") or {}).get("rich_text_nodes") or [])
                original_text = (original_dynamic.get("desc") or {}).get("text") or (
                    original_opus.get("summary") or {}
                ).get("text") or original_opus.get("title") or (original_major.get("archive") or {}).get("title") or ""
                if original_text or repost_cover_url:
                    label = f"【转发自：{original_author}】" if original_author else "【转发原文】"
                    post.repost_label = label
                    original_body = "\n".join(part for part in (label, original_text) if part)
                    post.text = "\n\n".join(part for part in (post.text, original_body) if part)
            elif repost:
                post.warnings.append("Reposted original content is unavailable.")
            for node in emoji_nodes:
                emoji = node.get("emoji") or {}
                code = node.get("orig_text") or node.get("text") or emoji.get("text")
                if code and emoji.get("icon_url"):
                    emoji_urls.setdefault(code, emoji["icon_url"])
    elif kind == "tweet":
        token = js_number_to_string((int(post_id) / 1e15) * math.pi, 36).replace("0", "").replace(".", "")
        data = get_json(opener, f"https://cdn.syndication.twimg.com/tweet-result?id={post_id}&token={token}", url)
        if str(data.get("id_str", "")) != post_id:
            raise ValueError("X did not return this public post. Private/deleted or unavailable embeds cannot be fetched.")
        user = data.get("user") or {}
        post = Post(url, "X", "新推文", user.get("name", ""), text=html.unescape(data.get("text", "")),
                    published=published_time(data.get("created_at")))
        for link in (data.get("entities") or {}).get("urls") or []:
            if link.get("url") and link.get("expanded_url"):
                post.text = post.text.replace(link["url"], link["expanded_url"])
        quote = data.get("quoted_tweet") or {}
        if quote.get("text"):
            post.text += "\n\n[引用] " + html.unescape(quote["text"])
        media = data.get("photos") or data.get("mediaDetails") or []
        cover_url = (media[0].get("url") or media[0].get("media_url_https") or "") if media else ""
        avatar_url = user.get("profile_image_url_https", "")
        if data.get("isTruncated"):
            post.warnings.append("X returned truncated embed text; open the original link for the full post.")
    else:
        warnings: list[str] = []
        options: dict[str, object] = {
            "quiet": True, "skip_download": True, "noplaylist": True, "socket_timeout": 20,
            "retries": 0, "extractor_retries": 0, "ignore_no_formats_error": True,
            "logger": SimpleNamespace(debug=lambda _message: None, warning=warnings.append, error=warnings.append),
        }
        if cookie_file:
            options["cookiefile"] = cookie_file
        with YoutubeDL(options) as downloader:
            data = downloader.extract_info(url, download=False)
        if not isinstance(data, dict) or data.get("id") != post_id:
            raise ValueError("YouTube did not return the requested video.")
        timestamp = data.get("timestamp") or data.get("release_timestamp")
        published = published_time(timestamp)
        if not timestamp and data.get("upload_date"):
            published = published_time(datetime.strptime(data["upload_date"], "%Y%m%d").isoformat(), True)
        post = Post(url, "YouTube", "新视频", data.get("uploader") or data.get("channel") or "",
                    data.get("fulltitle") or data.get("title", ""), data.get("description", ""), published)
        post.warnings.extend(warnings)
        youtube_stream_times(post, data, opener)
        cover_url = f"https://i.ytimg.com/vi/{post_id}/hqdefault.jpg"
    if not post.author.strip() or not (post.text.strip() or post.title.strip() or cover_url):
        raise ValueError("The requested post has no author or readable content.")
    post.cover = image_from_url(opener, cover_url, post, "Cover")
    post.avatar = image_from_url(opener, avatar_url, post, "Avatar")
    post.repost_cover = image_from_url(opener, repost_cover_url, post, "Repost image")
    for code, icon_url in emoji_urls.items():
        icon = image_from_url(opener, icon_url, post, f"Emoji {code}", transparent=True)
        if icon is not None:
            post.emojis[code] = icon
    return post


@lru_cache(maxsize=16)
def card_font(size: int, emoji: bool = False, symbols: bool = False) -> ImageFont.FreeTypeFont:
    fonts = Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"
    for name in (("seguisym.ttf",) if symbols else ("seguiemj.ttf",) if emoji else ("msyh.ttc", "msjh.ttc", "simhei.ttf")):
        if (fonts / name).is_file():
            return ImageFont.truetype(str(fonts / name), size)
    if symbols:
        raise RuntimeError("The Windows Segoe UI Symbol font is required to render these special characters.")
    if emoji:
        raise RuntimeError("The Windows Segoe UI Emoji font is required to render emoji.")
    raise RuntimeError("A Chinese-compatible Windows font is required (Microsoft YaHei, JhengHei, or SimHei).")


@lru_cache(maxsize=8)
def font_codepoints(face: str) -> frozenset[int]:
    gdi = ctypes.WinDLL("gdi32", use_last_error=True)
    for name, arguments, result in (
        ("CreateCompatibleDC", [wintypes.HDC], wintypes.HDC),
        ("CreateFontW", [ctypes.c_int] * 5 + [wintypes.DWORD] * 8 + [wintypes.LPCWSTR], wintypes.HANDLE),
        ("SelectObject", [wintypes.HDC, wintypes.HANDLE], wintypes.HANDLE),
        ("GetFontUnicodeRanges", [wintypes.HDC, ctypes.c_void_p], wintypes.DWORD),
        ("DeleteObject", [wintypes.HANDLE], wintypes.BOOL),
        ("DeleteDC", [wintypes.HDC], wintypes.BOOL),
    ):
        function = getattr(gdi, name)
        function.argtypes, function.restype = arguments, result
    dc = gdi.CreateCompatibleDC(None)
    if not dc:
        raise RuntimeError(f"Cannot create a font coverage context for {face}.")
    handle = None
    try:
        handle = gdi.CreateFontW(0, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 0, 0, face)
        if not handle:
            raise RuntimeError(f"Cannot open font coverage for {face}.")
        previous = gdi.SelectObject(dc, handle)
        if not previous or previous == ctypes.c_void_p(-1).value:
            raise RuntimeError(f"Cannot select font coverage for {face}.")
        size = gdi.GetFontUnicodeRanges(dc, None)
        if not size:
            raise RuntimeError(f"Cannot read font coverage for {face}.")
        coverage = ctypes.create_string_buffer(size)
        if not gdi.GetFontUnicodeRanges(dc, coverage):
            raise RuntimeError(f"Cannot read font coverage for {face}.")
        points: set[int] = set()
        for index in range(struct.unpack_from("<I", coverage, 12)[0]):
            start, count = struct.unpack_from("<HH", coverage, 16 + index * 4)
            points.update(range(start, start + count))
        return frozenset(points)
    finally:
        dc_deleted = gdi.DeleteDC(dc)
        font_deleted = not handle or gdi.DeleteObject(handle)
        if not dc_deleted or not font_deleted:
            raise RuntimeError(f"Cannot release font coverage resources for {face}.")


@lru_cache(maxsize=4096)
def fallback_font(text: str, preferred: ImageFont.FreeTypeFont, base: ImageFont.FreeTypeFont) -> ImageFont.FreeTypeFont:
    # GDI reports BMP coverage; preserve existing astral emoji-cluster routing.
    if any(ord(character) > 0xffff for character in text):
        return preferred
    points = {ord(character) for character in text if unicodedata.category(character) not in ("Cc", "Cf", "Mn", "Me")}
    for candidate in (preferred, base):
        if points.issubset(font_codepoints(candidate.getname()[0])):
            return candidate
    symbols = card_font(base.size, symbols=True)
    if points.issubset(font_codepoints(symbols.getname()[0])):
        return symbols
    raise RuntimeError("No supported Windows font for " + ", ".join(f"U+{point:04X}" for point in sorted(points)))


def text_runs(text: str, font: ImageFont.FreeTypeFont, emojis: dict[str, Image.Image] | None = None
              ) -> list[tuple[str, ImageFont.FreeTypeFont | Image.Image]]:
    icons = emojis or {}
    codes = [re.escape(code) for code in sorted(icons, key=len, reverse=True) if code]
    pattern = re.compile("|".join([*codes, EMOJI.pattern])) if codes else EMOJI
    runs, start = [], 0

    def append(part: str, selected: ImageFont.FreeTypeFont | Image.Image) -> None:
        if runs and runs[-1][1] is selected and not isinstance(selected, Image.Image):
            runs[-1] = (runs[-1][0] + part, selected)
        else:
            runs.append((part, selected))

    def append_plain(part: str) -> None:
        for character in part:
            append(character, fallback_font(character, font, font))

    for match in pattern.finditer(text):
        if match.start() > start:
            append_plain(text[start:match.start()])
        if match[0] in icons:
            append(match[0], icons[match[0]])
        else:
            append(match[0], fallback_font(match[0], card_font(font.size, True), font))
        start = match.end()
    if start < len(text):
        append_plain(text[start:])
    return runs


def run_width(text: str, selected: ImageFont.FreeTypeFont | Image.Image) -> float:
    return CUSTOM_EMOJI_SIZE if isinstance(selected, Image.Image) else selected.getlength(text)


def text_width(text: str, font: ImageFont.FreeTypeFont, emojis: dict[str, Image.Image] | None = None) -> float:
    return sum(run_width(part, selected) for part, selected in text_runs(text, font, emojis))


def paint_text(image: Image.Image, position: tuple[int, int], text: str, font: ImageFont.FreeTypeFont, fill: str,
               emojis: dict[str, Image.Image] | None = None) -> None:
    draw = ImageDraw.Draw(image)
    x: float = position[0]
    y = position[1]
    for part, selected in text_runs(text, font, emojis):
        if isinstance(selected, Image.Image):
            icon = ImageOps.contain(selected, (CUSTOM_EMOJI_SIZE, CUSTOM_EMOJI_SIZE)).convert("RGBA")
            image.paste(icon, (round(x + (CUSTOM_EMOJI_SIZE - icon.width) / 2),
                               y + (38 - icon.height) // 2), icon)
        else:
            draw.text((x, y), part, font=selected, fill=fill, embedded_color=True)
        x += run_width(part, selected)


def wrap_body(text: str, font: ImageFont.FreeTypeFont, emojis: dict[str, Image.Image] | None = None,
              width: int = WIDTH - PADDING * 2, max_lines: int = MAX_LINES) -> list[str]:
    lines = []
    for paragraph in text.split("\n"):
        line = ""
        for part, selected in text_runs(paragraph, font, emojis):
            for token in ([part] if isinstance(selected, Image.Image) else part):
                if line and text_width(line + token, font, emojis) > width:
                    lines.append(line)
                    line = ""
                    if len(lines) >= max_lines:
                        return lines[:max_lines - 1] + ["… 内容过长，请查看原文"]
                line += token
        lines.append(line)
        if len(lines) > max_lines:
            return lines[:max_lines - 1] + ["… 内容过长，请查看原文"]
    return lines


def render_card(post: Post) -> Image.Image:
    if not post.author.strip() or not (post.title.strip() or post.text.strip() or post.cover):
        raise ValueError("Enter an author and content before generating a card.")
    font = card_font(26)
    body = post.text if post.title and post.title in post.text else "\n\n".join(
        part for part in (post.title, post.text) if part
    )
    original_lines = []
    if post.repost_label:
        marker = re.search(rf"(?m)^{re.escape(post.repost_label)}$", body)
        if marker is None:
            raise ValueError("Keep the original repost label in Content so the quoted text can be identified.")
        comment = body[:marker.start()].rstrip()
        lines = wrap_body(comment, font, post.emojis, max_lines=MAX_LINES - 1) if comment else []
        original_lines = wrap_body(body[marker.start():], font, post.emojis,
                                   width=WIDTH - PADDING * 2 - 36, max_lines=MAX_LINES - len(lines))
    else:
        lines = wrap_body(body or "（无文字内容）", font, post.emojis)
    cover = ImageOps.contain(post.cover, (WIDTH - PADDING * 2, 600)) if post.cover else None
    repost_cover = ImageOps.contain(post.repost_cover, (WIDTH - PADDING * 2 - 36, 600)) if post.repost_cover else None
    box_top = 168 + len(lines) * 38 + (16 if lines and original_lines else 0)
    box_height = len(original_lines) * 38 + 36 if original_lines else 0
    if repost_cover and original_lines:
        box_height += repost_cover.height + 16
    image_top = box_top + box_height + 24
    footer_top = image_top + (cover.height + 24 if cover else 0)
    footer_font = card_font(21)
    footer = [line for detail in post.footer for line in wrap_body(detail, footer_font)]
    image = Image.new("RGB", (WIDTH, max(260, footer_top + len(footer) * 32 + 70)), "#fff1ec")
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((36, 36, WIDTH - 36, image.height - 36), 32, fill="white")
    if post.avatar:
        avatar = ImageOps.fit(post.avatar, (70, 70))
        mask = Image.new("L", (70, 70))
        ImageDraw.Draw(mask).ellipse((0, 0, 69, 69), fill=255)
        image.paste(avatar, (77, 69), mask)
    else:
        draw.ellipse((77, 69, 147, 139), fill="#f9dce6")
        draw.text((112, 104), post.author[:1], font=card_font(29), anchor="mm", fill="#c54e78")
    name = post.author
    name_font = card_font(28)
    while text_width(name, name_font) > 360:
        name = name[:-1]
    paint_text(image, (165, 70), name, name_font, "#20202a")
    draw.text((165, 109), post.source, font=card_font(21), fill="#bf5677")
    badge_font = card_font(22)
    badge_width = min(250, int(badge_font.getlength(post.event)) + 34)
    left = WIDTH - PADDING - badge_width
    repost = post.event == "转发动态"
    draw.rounded_rectangle((left, 84, WIDTH - PADDING, 120), 18, fill="#f9dce6" if repost else "#f0eff3")
    draw.text((left + 17, 89), post.event, font=badge_font, fill="#c54e78" if repost else "#686875")
    for index, line in enumerate(lines):
        paint_text(image, (PADDING, 168 + index * 38), line, font, "#263247", post.emojis)
    if original_lines:
        draw.rounded_rectangle((PADDING, box_top, WIDTH - PADDING, box_top + box_height),
                               16, fill="#f7f5f7", outline="#e5dce2", width=2)
        for index, line in enumerate(original_lines):
            paint_text(image, (PADDING + 18, box_top + 18 + index * 38), line, font, "#263247", post.emojis)
        if repost_cover:
            mask = Image.new("L", repost_cover.size)
            ImageDraw.Draw(mask).rounded_rectangle((0, 0, repost_cover.width - 1, repost_cover.height - 1), 16, fill=255)
            image.paste(repost_cover, ((WIDTH - repost_cover.width) // 2, box_top + 18 + len(original_lines) * 38 + 16), mask)
    if cover:
        mask = Image.new("L", cover.size)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, cover.width - 1, cover.height - 1), 22, fill=255)
        image.paste(cover, ((WIDTH - cover.width) // 2, image_top), mask)
    for index, line in enumerate(footer):
        paint_text(image, (PADDING, footer_top + index * 32), line, footer_font, "#73737d")
    return image


def clipboard_payloads(image: Image.Image, caption: str) -> dict[str | int, bytes]:
    png, bitmap = io.BytesIO(), io.BytesIO()
    image.save(png, "PNG")
    image.convert("RGB").save(bitmap, "BMP")
    encoded_image = base64.b64encode(png.getvalue()).decode("ascii")
    prefix = b"<html><body><!--StartFragment-->"
    fragment = f'<img src="data:image/png;base64,{encoded_image}" alt="Card"><pre>{html.escape(caption)}</pre>'.encode("utf-8")
    suffix = b"<!--EndFragment--></body></html>"
    template = "Version:1.0\r\nStartHTML:{:010d}\r\nEndHTML:{:010d}\r\nStartFragment:{:010d}\r\nEndFragment:{:010d}\r\n"
    start = len(template.format(0, 0, 0, 0).encode("ascii"))
    header = template.format(start, start + len(prefix + fragment + suffix),
                             start + len(prefix), start + len(prefix + fragment)).encode("ascii")
    return {"HTML Format": header + prefix + fragment + suffix + b"\0", "PNG": png.getvalue(),
            8: bitmap.getvalue()[14:], 13: (caption + "\0").encode("utf-16-le")}


def copy_card_to_clipboard(owner: int, image: Image.Image, caption: str) -> None:
    if os.name != "nt":
        raise OSError("Copy everything requires the Windows clipboard. Use Save PNG and Copy caption instead.")
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    for name, arguments, result in (
        ("OpenClipboard", [wintypes.HWND], wintypes.BOOL),
        ("EmptyClipboard", [], wintypes.BOOL), ("CloseClipboard", [], wintypes.BOOL),
        ("RegisterClipboardFormatW", [wintypes.LPCWSTR], wintypes.UINT),
        ("SetClipboardData", [wintypes.UINT, wintypes.HANDLE], wintypes.HANDLE),
    ):
        function = getattr(user32, name)
        function.argtypes, function.restype = arguments, result
    for name, arguments, result in (
        ("GlobalAlloc", [wintypes.UINT, ctypes.c_size_t], wintypes.HANDLE),
        ("GlobalLock", [wintypes.HANDLE], ctypes.c_void_p),
        ("GlobalUnlock", [wintypes.HANDLE], wintypes.BOOL),
        ("GlobalFree", [wintypes.HANDLE], wintypes.HANDLE),
    ):
        function = getattr(kernel32, name)
        function.argtypes, function.restype = arguments, result
    allocated = []
    try:
        for name, payload in clipboard_payloads(image, caption).items():
            format_id = user32.RegisterClipboardFormatW(name) if isinstance(name, str) else name
            if not format_id:
                raise ctypes.WinError(ctypes.get_last_error())
            handle = kernel32.GlobalAlloc(2, len(payload))
            if not handle:
                raise ctypes.WinError(ctypes.get_last_error())
            allocated.append([format_id, handle])
            pointer = kernel32.GlobalLock(handle)
            if not pointer:
                raise ctypes.WinError(ctypes.get_last_error())
            ctypes.memmove(pointer, payload, len(payload))
            ctypes.set_last_error(0)
            if not kernel32.GlobalUnlock(handle) and ctypes.get_last_error():
                raise ctypes.WinError(ctypes.get_last_error())
        if not user32.OpenClipboard(owner):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not user32.EmptyClipboard():
                raise ctypes.WinError(ctypes.get_last_error())
            for item in allocated:
                if not user32.SetClipboardData(item[0], item[1]):
                    error = ctypes.WinError(ctypes.get_last_error())
                    user32.EmptyClipboard()
                    raise error
                item[1] = None  # Windows owns successfully transferred handles.
        finally:
            if not user32.CloseClipboard():
                raise ctypes.WinError(ctypes.get_last_error())
    finally:
        for _format, handle in allocated:
            if handle:
                kernel32.GlobalFree(handle)


class CardApp:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.post: Post | None = None
        self.image: Image.Image | None = None
        self.results: queue.Queue[Post | Exception] = queue.Queue()
        self.busy = False
        root.title("Telegram Card - Python")
        root.geometry("1100x780")
        left, right = ttk.Frame(root, padding=16), ttk.Frame(root, padding=16)
        left.pack(side="left", fill="both")
        right.pack(side="right", fill="both", expand=True)
        self.url, self.cookies, self.author, self.title, self.published = (tk.StringVar() for _ in range(5))
        self.controls = []
        for label, variable in (("Post URL", self.url), ("Cookies file (optional, Netscape format)", self.cookies)):
            ttk.Label(left, text=label).pack(anchor="w")
            entry = ttk.Entry(left, textvariable=variable, width=48)
            entry.pack(fill="x", pady=(0, 8))
            self.controls.append(entry)
        self.button(left, "Choose cookies file", self.choose_cookies)
        self.button(left, "Fetch post", self.fetch)
        for label, variable in (("Author", self.author), ("Title", self.title), ("Published time", self.published)):
            field_label = ttk.Label(left, text=label)
            field_label.pack(anchor="w", pady=(8, 0))
            entry = ttk.Entry(left, textvariable=variable)
            entry.pack(fill="x")
            self.controls.append(entry)
            variable.trace_add("write", self.invalidate)
            if variable is self.published:
                self.published_label, self.published_entry = field_label, entry
        ttk.Label(left, text="Content").pack(anchor="w", pady=(8, 0))
        self.text = tk.Text(left, width=48, height=14, wrap="word")
        self.text.pack(fill="both", expand=True)
        self.text.bind("<<Modified>>", self.text_changed)
        self.controls.append(self.text)
        self.button(left, "Update preview", self.generate)
        self.save_button = self.button(left, "Save PNG", self.save)
        self.caption_button = self.button(left, "Copy caption + link", self.copy_caption)
        self.copy_all_button = self.button(left, "Copy everything (PNG + caption)", self.copy_everything)
        self.preview = ttk.Label(right, anchor="center")
        self.preview.pack(fill="both", expand=True)
        self.status = tk.StringVar(value="Paste a post or stream link from Bilibili, X, YouTube, or Twitch. No monitor or bot token needed.")
        ttk.Label(right, textvariable=self.status, wraplength=480).pack(fill="x", pady=12)
        self.url.trace_add("write", self.url_changed)
        self.invalidate()
        root.after(100, self.poll)

    def button(self, parent: ttk.Frame, text: str, command) -> ttk.Button:
        button = ttk.Button(parent, text=text, command=command)
        button.pack(fill="x", pady=4)
        self.controls.append(button)
        return button

    def invalidate(self, *_args) -> None:
        self.image = None
        if hasattr(self, "preview"):
            self.preview.configure(image="")
            self.save_button.configure(state="disabled")
            self.caption_button.configure(state="disabled")
            self.copy_all_button.configure(state="disabled")

    def url_changed(self, *_args) -> None:
        self.post = None
        self.invalidate()

    def text_changed(self, _event) -> None:
        if self.text.edit_modified():
            self.invalidate()
            self.text.edit_modified(False)

    def choose_cookies(self) -> None:
        path = filedialog.askopenfilename(title="Select Netscape cookies file", filetypes=[("Cookies", "*.txt"), ("All files", "*")])
        if path:
            self.cookies.set(path)

    def fetch(self) -> None:
        if self.busy:
            return
        self.invalidate()
        self.post = None
        url, cookies = self.url.get(), self.cookies.get()
        self.busy = True
        for control in self.controls:
            control.configure(state="disabled")
        self.status.set("Fetching post metadata and images...")

        def worker():
            try:
                self.results.put(fetch_post(url, cookies))
            except Exception as error:
                self.results.put(error)

        threading.Thread(target=worker, daemon=True).start()

    def poll(self) -> None:
        try:
            result = self.results.get_nowait()
        except queue.Empty:
            pass
        else:
            self.busy = False
            for control in self.controls:
                control.configure(state="normal")
            if isinstance(result, Exception):
                self.invalidate()
                self.show_error(result)
            else:
                self.post = result
                self.author.set(result.author)
                self.title.set(result.title)
                self.published.set(published_time(result.start_ts, result.start_approx) if result.stream_status else result.published)
                self.published_label.configure(text="Start time (read-only)" if result.stream_status else "Published time")
                self.published_entry.configure(state="readonly" if result.stream_status else "normal")
                self.text.delete("1.0", "end")
                self.text.insert("1.0", result.text)
                self.text.edit_modified(False)
                self.generate()
        self.root.after(100, self.poll)

    def generate(self) -> None:
        try:
            if self.post is None:
                raise ValueError("Fetch a post first.")
            self.post = replace(self.post, author=self.author.get().strip(), title=self.title.get().strip(),
                                text=self.text.get("1.0", "end-1c").strip(), published=self.published.get().strip() or "未知")
            self.image = render_card(self.post)
            preview = self.image.copy()
            preview.thumbnail((500, 650))
            self.photo = ImageTk.PhotoImage(preview)
            self.preview.configure(image=self.photo)
            self.save_button.configure(state="normal")
            self.caption_button.configure(state="normal")
            self.copy_all_button.configure(state="normal")
            self.status.set("Card ready. Copy everything, or save PNG and copy the caption separately." +
                            ("\nWarnings:\n" + "\n".join(self.post.warnings) if self.post.warnings else ""))
        except Exception as error:
            self.invalidate()
            self.show_error(error)

    def save(self) -> None:
        if self.image is None:
            self.show_error(ValueError("Update the preview before saving."))
            return
        path = filedialog.asksaveasfilename(defaultextension=".png", initialfile="telegram-card.png", filetypes=[("PNG", "*.png")])
        if path:
            try:
                self.image.save(path, "PNG")
                self.status.set(f"PNG saved: {path}")
            except OSError as error:
                self.show_error(error)

    def copy_caption(self) -> None:
        if self.image is None or self.post is None:
            self.show_error(ValueError("Update the preview before copying."))
            return
        try:
            self.root.clipboard_clear()
            self.root.clipboard_append(self.post.caption)
            self.status.set("Caption and link copied. Keep this window open until pasted.")
        except tk.TclError as error:
            self.show_error(error)

    def copy_everything(self) -> None:
        if self.image is None or self.post is None:
            self.show_error(ValueError("Update the preview before copying."))
            return
        try:
            copy_card_to_clipboard(self.root.winfo_id(), self.image, self.post.caption)
            self.status.set("PNG and caption/link copied. The receiving app decides whether one paste includes both.")
        except (OSError, tk.TclError) as error:
            self.show_error(error)

    def show_error(self, error: Exception) -> None:
        self.status.set(str(error))
        messagebox.showerror("Card generation failed", str(error))


if __name__ == "__main__":
    window = tk.Tk()
    CardApp(window)
    window.mainloop()
