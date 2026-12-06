import base64
import gzip
import importlib.util
import io
import json
import re
import sys
import tempfile
import time
import tkinter as tk
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw, ImageGrab

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "telegram_card.py"
spec = importlib.util.spec_from_file_location("telegram_card", SCRIPT)
card = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = card
spec.loader.exec_module(card)


class CardTests(unittest.TestCase):
    def test_exact_supported_urls(self):
        for url, kind, identifier in (
            ("https://www.bilibili.com/opus/12345?share=1", "dynamic", "12345"),
            ("https://t.bilibili.com/12345", "dynamic", "12345"),
            ("https://www.bilibili.com/video/BV1xx411c7mD", "bili_video", "BV1xx411c7mD"),
            ("https://twitter.com/person/status/12345?s=20", "tweet", "12345"),
            ("https://youtu.be/abcdefghijk", "youtube", "abcdefghijk"),
            ("https://www.youtube.com/shorts/abcdefghijk", "youtube", "abcdefghijk"),
            ("https://www.youtube.com/live/abcdefghijk", "youtube", "abcdefghijk"),
            ("https://live.bilibili.com/12345?broadcast_type=0", "bili_live", "12345"),
            ("https://www.twitch.tv/Person", "twitch_live", "person"),
            ("https://www.twitch.tv/videos/12345?t=1h", "twitch_vod", "12345"),
        ):
            with self.subTest(url=url):
                self.assertEqual(card.post_target(url)[:2], (kind, identifier))
        for url in ("file:///secret", "https://x.com.evil.test/a/status/12345", "https://x.com:8443/a/status/12345",
                    "https://x.com@evil.test/a/status/12345", "https://www.youtube.com/@person",
                    "https://www.twitch.tv/directory", "https://www.twitch.tv.evil.test/person"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                card.post_target(url)

    def test_opus_content_and_identity(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Author", "pub_ts": "1795867200"},
            "module_dynamic": {"major": {"opus": {"title": "Heading", "summary": {"text": "Real body"}, "pics": []}}},
        }}}}
        with patch.object(card, "get_json", return_value=raw) as get:
            post = card.fetch_post("https://www.bilibili.com/opus/12345")
            self.assertIn("features=itemOpusStyle", get.call_args.args[1])
            self.assertEqual((post.author, post.title, post.text), ("Author", "Heading", "Real body"))
            self.assertEqual(post.event, "新动态")
            self.assertTrue(post.published.startswith("2026-11-28"))
            raw["data"]["item"]["id_str"] = "other"
            with self.assertRaisesRegex(ValueError, "different post"):
                card.fetch_post(post.url)

    def test_bilibili_repost_has_explicit_badge_original_author_and_keeps_emoji(self):
        code = "[original emoji]"
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Reposter"}, "module_dynamic": {"desc": {"text": "Repost comment"}},
        }, "orig": {"modules": {
            "module_author": {"name": "Original author"},
            "module_dynamic": {"desc": {"text": f"Original body {code}", "rich_text_nodes": [
                {"orig_text": code, "emoji": {"icon_url": "https://images.test/emote.png"}},
            ]}},
        }}}}}
        encoded = io.BytesIO()
        Image.new("RGBA", (32, 32), "red").save(encoded, "PNG")
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "read_url", return_value=encoded.getvalue()):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertEqual(post.event, "转发动态")
        self.assertEqual(post.author, "Reposter")
        self.assertEqual(post.text, f"Repost comment\n\n【转发自：Original author】\nOriginal body {code}")
        self.assertTrue(post.caption.startswith("【转发动态】 Reposter"))
        self.assertIn(code, post.emojis)
        self.assertEqual(post.warnings, [])

        with patch.object(card, "paint_text", wraps=card.paint_text) as paint:
            image = card.render_card(post)
        painted = [(call.args[1], call.args[2]) for call in paint.call_args_list]
        self.assertIn(((card.PADDING, 168), "Repost comment"), painted)
        self.assertIn(((card.PADDING + 18, 240), post.repost_label), painted)
        self.assertIn(((card.PADDING + 18, 278), f"Original body {code}"), painted)
        self.assertEqual(image.getpixel((card.PADDING + 8, 240)), (247, 245, 247))
        post.text = f"Edited comment\n\n{post.repost_label}\nEdited original"
        card.render_card(post)
        post.text = "Edited comment without the original label"
        with self.assertRaisesRegex(ValueError, "Keep the original repost label"):
            card.render_card(post)

    def test_repost_frame_wraps_and_truncates_long_original(self):
        label = "【转发原文】"
        post = card.Post("https://t.bilibili.com/12345", "B站动态", "转发动态", "Author",
                         text=label + "\n" + ("Original text " * 1000), repost_label=label)
        with patch.object(card, "paint_text", wraps=card.paint_text) as paint:
            card.render_card(post)
        original_lines = [call.args[2] for call in paint.call_args_list if call.args[1][0] == card.PADDING + 18]
        self.assertEqual(original_lines[0], label)
        self.assertEqual(original_lines[-1], "… 内容过长，请查看原文")
        self.assertLessEqual(len(original_lines), card.MAX_LINES)
        self.assertTrue(all(card.text_width(line, card.card_font(26)) <= card.WIDTH - card.PADDING * 2 - 36
                            for line in original_lines))

    def test_bilibili_repost_is_labeled_even_when_original_is_unavailable(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "type": "DYNAMIC_TYPE_FORWARD", "modules": {
            "module_author": {"name": "Reposter"}, "module_dynamic": {"desc": {"text": "Repost comment"}},
        }, "orig": None}}}
        with patch.object(card, "get_json", return_value=raw):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertEqual(post.event, "转发动态")
        self.assertEqual(post.text, "Repost comment")
        self.assertEqual(post.warnings, ["Reposted original content is unavailable."])

    def test_repost_original_image_is_inside_frame_and_comment_cover_stays_outside(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "type": "DYNAMIC_TYPE_FORWARD", "modules": {
            "module_author": {"name": "Reposter"}, "module_dynamic": {"desc": {"text": "Comment"}, "major": {
                "draw": {"items": [{"src": "https://images.test/comment.png"}]},
            }},
        }, "orig": {"modules": {
            "module_author": {"name": "Original"},
            "module_dynamic": {"major": {"opus": {"summary": {"text": "Original text"},
                                                   "pics": [{"url": "https://images.test/original.png"}]}}},
        }}}}}
        def image(_opener, url, *_args, **_kwargs):
            return Image.new("RGB", (200, 100), "red" if "original" in url else "blue") if url else None
        with patch.object(card, "get_json", return_value=raw), patch.object(card, "image_from_url", side_effect=image):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertEqual(post.repost_cover.getpixel((0, 0)), (255, 0, 0))
        self.assertEqual(post.cover.getpixel((0, 0)), (0, 0, 255))
        rendered = card.render_card(post)
        red_y, blue_y = 0, 0
        for y in range(rendered.height):
            pixel = rendered.getpixel((450, y))
            if pixel == (255, 0, 0):
                red_y = y
            if pixel == (0, 0, 255) and not blue_y:
                blue_y = y
        self.assertGreater(red_y, 0)
        self.assertGreater(blue_y, red_y)
        self.assertEqual(rendered.getpixel((card.PADDING + 8, red_y)), (247, 245, 247))
        self.assertEqual(rendered.getpixel((card.PADDING + 8, blue_y)), (255, 255, 255))

    def test_repost_without_original_text_still_renders_image_and_reports_download_failures(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "type": "DYNAMIC_TYPE_FORWARD", "modules": {
            "module_author": {"name": "Reposter"}, "module_dynamic": {"desc": {"text": "Comment"}},
        }, "orig": {"modules": {"module_author": {"name": "Original"}, "module_dynamic": {
            "major": {"draw": {"items": [{"src": "https://images.test/original.png"}]}}
        }}}}}}
        encoded = io.BytesIO()
        Image.new("RGB", (8, 8), "red").save(encoded, "PNG")
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "read_url", return_value=encoded.getvalue()):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertIn(post.repost_label, post.text)
        self.assertEqual(post.repost_cover.size, (8, 8))
        self.assertIsNotNone(card.render_card(post))
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "read_url", side_effect=RuntimeError("Image blocked")):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertIsNone(post.repost_cover)
        self.assertTrue(any("Image blocked" in warning for warning in post.warnings))
        self.assertIsNotNone(card.render_card(post))

    def test_repost_video_uses_original_video_cover_and_title(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "type": "DYNAMIC_TYPE_FORWARD", "modules": {
            "module_author": {"name": "Reposter"}, "module_dynamic": {"desc": {"text": "Comment"}},
        }, "orig": {"modules": {"module_author": {"name": "Original"}, "module_dynamic": {
            "major": {"archive": {"title": "Original video", "cover": "https://images.test/video.jpg"}}
        }}}}}}
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "image_from_url", return_value=Image.new("RGB", (8, 8))) as image:
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertIn("Original video", post.text)
        self.assertEqual(post.repost_cover.size, (8, 8))
        self.assertTrue(any(call.args[1] == "https://images.test/video.jpg" for call in image.call_args_list))

    def test_bilibili_http_gif_picture_is_fetched_over_https(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Author"},
            "module_dynamic": {"major": {"opus": {"summary": {"text": "Image post"},
                                                   "pics": [{"url": "http://i0.hdslb.com/bfs/new_dyn/picture.gif"}]}}},
        }}}}
        encoded = io.BytesIO()
        Image.new("RGB", (4, 3), "red").save(
            encoded, "GIF", save_all=True, append_images=[Image.new("RGB", (4, 3), "blue")], duration=100, loop=0)
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card.urllib.request.OpenerDirector, "open") as opened:
            opened.return_value.__enter__.return_value.read.return_value = encoded.getvalue()
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertIsNotNone(post.cover)
        self.assertEqual(opened.call_args.args[0].full_url, "https://i0.hdslb.com/bfs/new_dyn/picture.gif")
        self.assertEqual(post.cover.getpixel((0, 0)), (255, 0, 0))
        self.assertEqual(post.warnings, [])

    def test_empty_bilibili_response_is_not_a_card(self):
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Author"}, "module_dynamic": {"major": {"draw": {"items": []}}},
        }}}}
        with patch.object(card, "get_json", return_value=raw), self.assertRaisesRegex(ValueError, "readable content"):
            card.fetch_post("https://t.bilibili.com/12345")

    def test_bilibili_video_metadata_and_identity(self):
        raw = {"code": 0, "data": {"bvid": "BV1xx411c7mD", "title": "Video title", "desc": "Description",
                                  "owner": {"name": "Author"}, "pubdate": 1795867200}}
        with patch.object(card, "get_json", return_value=raw):
            post = card.fetch_post("https://www.bilibili.com/video/BV1xx411c7mD")
            self.assertEqual((post.author, post.title, post.text), ("Author", "Video title", "Description"))
            raw["data"]["bvid"] = "other"
            with self.assertRaisesRegex(ValueError, "different video"):
                card.fetch_post(post.url)

    def test_bilibili_video_api_412_uses_compressed_public_page_and_checks_identity(self):
        video = {"bvid": "BV1S9kYzYEnZ", "title": "Video title", "desc": "Description &amp; details",
                 "owner": {"name": "Author"}, "pubdate": 1795867200}
        status = 412
        with patch.object(card.urllib.request.OpenerDirector, "open") as opened:
            response = opened.return_value
            response.__enter__.return_value.headers = {"Content-Encoding": "gzip"}

            def serve(request, **_kwargs):
                if request.full_url.startswith("https://api.bilibili.com/"):
                    raise card.urllib.error.HTTPError(request.full_url, status, "API rejected", {}, None)
                return response

            def set_page():
                page = "window.__INITIAL_STATE__=" + json.dumps({"videoData": video}) + ";"
                response.__enter__.return_value.read.return_value = gzip.compress(page.encode())

            opened.side_effect = serve
            set_page()
            post = card.fetch_post("https://www.bilibili.com/video/BV1S9kYzYEnZ/")
            self.assertEqual((post.author, post.title, post.text), ("Author", "Video title", "Description & details"))
            self.assertTrue(any("412" in warning and "public video page" in warning for warning in post.warnings))
            video["bvid"] = "other"
            set_page()
            with self.assertRaisesRegex(ValueError, "different video"):
                card.fetch_post(post.url)
            status = 403
            with self.assertRaisesRegex(RuntimeError, "403"):
                card.fetch_post(post.url)
            self.assertTrue(opened.call_args.args[0].full_url.startswith("https://api.bilibili.com/"))

    def test_gzip_response_still_enforces_decoded_size_limit(self):
        with patch.object(card.urllib.request.OpenerDirector, "open") as opened:
            response = opened.return_value.__enter__.return_value
            response.headers = {"Content-Encoding": "gzip"}
            response.read.return_value = gzip.compress(b"x" * (10 * 1024 * 1024 + 1))
            with self.assertRaisesRegex(ValueError, "larger than 10 MiB"):
                card.read_url(card.opener_for(""), "https://www.bilibili.com/video/BV1S9kYzYEnZ",
                              "https://www.bilibili.com/")

    def test_public_x_text_and_quote(self):
        raw = {"id_str": "12345", "user": {"name": "Author"}, "text": "Hello &amp; goodbye",
               "created_at": "2026-11-28T12:00:00Z", "quoted_tweet": {"text": "Quote"}}
        with patch.object(card, "get_json", return_value=raw) as get:
            post = card.fetch_post("https://x.com/person/status/12345")
            self.assertIn("cdn.syndication.twimg.com/tweet-result", get.call_args.args[1])
            self.assertEqual(post.text, "Hello & goodbye\n\n[引用] Quote")
            self.assertNotEqual(post.published, "未知")
            raw["id_str"] = "other"
            with self.assertRaisesRegex(ValueError, "public post"):
                card.fetch_post(post.url)

    def test_youtube_metadata_without_media_download(self):
        with patch.object(card, "YoutubeDL") as downloader, \
                patch.object(card, "read_url", side_effect=RuntimeError("Fixture cover unavailable")):
            extractor = downloader.return_value.__enter__.return_value
            extractor.extract_info.return_value = {"id": "abcdefghijk", "uploader": "Author", "title": "Video",
                                                   "description": "Body", "upload_date": "20261128"}
            post = card.fetch_post("https://youtu.be/abcdefghijk")
            extractor.extract_info.assert_called_once_with(post.url, download=False)
            self.assertEqual(post.text, "Body")
            self.assertEqual(post.title, "Video")
            self.assertTrue(post.published.startswith("≈"))
            self.assertEqual(post.stream_status, "")
            self.assertIsNone(post.start_ts)
            self.assertEqual(post.warnings, ["Cover: Fixture cover unavailable"])
            extractor.extract_info.return_value["id"] = "other"
            with self.assertRaisesRegex(ValueError, "requested video"):
                card.fetch_post(post.url)

    def test_youtube_live_title_preserves_original_instead_of_download_timestamp(self):
        original = "Live show 2026-12-06 03:00"
        warnings = []
        with card.YoutubeDL({
            "quiet": True, "ignore_no_formats_error": True,
            "logger": card.SimpleNamespace(debug=lambda _message: None, warning=warnings.append, error=warnings.append),
        }) as processor:
            data = processor.process_video_result({
                "id": "abcdefghijk", "title": original, "uploader": "Author",
                "is_live": True, "live_status": "is_live", "formats": [],
            }, download=False)
        self.assertNotEqual(data["title"], original)
        with patch.object(card, "YoutubeDL") as downloader, \
                patch.object(card, "read_url", side_effect=RuntimeError("Fixture page unavailable")):
            downloader.return_value.__enter__.return_value.extract_info.return_value = data
            post = card.fetch_post("https://youtu.be/abcdefghijk")
        self.assertEqual(post.title, original)

    def test_image_error_is_visible_and_png_is_full_size(self):
        post = card.Post("https://t.bilibili.com/12345", "B站动态", "新动态", "测试人员",
                         title="标题⏰", text="第一行💫\n第二行", cover=Image.new("RGB", (1200, 300), "red"))
        with patch.object(card, "read_url", side_effect=RuntimeError("Blocked image")):
            self.assertIsNone(card.image_from_url(card.opener_for(""), "https://images.test/a.png", post, "Cover"))
        self.assertEqual(post.warnings, ["Cover: Blocked image"])
        image = card.render_card(post)
        encoded = io.BytesIO()
        image.save(encoded, "PNG")
        encoded.seek(0)
        with Image.open(encoded) as png:
            self.assertEqual(png.format, "PNG")
            self.assertEqual(png.width, 900)
            self.assertGreater(png.height, 400)
        lines = card.wrap_body("很长的正文 " * 2000, card.card_font(26))
        self.assertEqual(len(lines), 96)
        self.assertIn("内容过长", lines[-1])
        self.assertTrue(all(card.text_width(line, card.card_font(26)) <= 744 for line in lines))

    def test_decorative_symbols_have_visible_glyphs_without_replacing_real_emoji(self):
        font = card.card_font(26)
        for part, selected in card.text_runs("☆──✧─⊹─➤", font):
            for character in part:
                glyph, missing = selected.getmask(character), selected.getmask("\uffff")
                self.assertNotEqual((glyph.size, bytes(glyph)), (missing.size, bytes(missing)), character)
        emoji_font = card.card_font(26, True)
        self.assertTrue(all(selected is emoji_font for _part, selected in card.text_runs("⏰💫", font)))
        lines = card.wrap_body("☆──✧─⊹─居谷地，见繁星─✧──☆ ➤bilibili " * 30, font)
        self.assertTrue(all(card.text_width(line, font) <= 744 for line in lines))

    def test_custom_emoji_are_downloaded_once_and_drawn_inline_with_transparency(self):
        code = "[眠眠兔收藏集_魔法]"
        emoji = {"orig_text": code, "emoji": {"icon_url": "https://images.test/emote.png"}}
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Author"},
            "module_dynamic": {"desc": {"rich_text_nodes": [emoji]}, "major": {"opus": {
                "summary": {"text": code * 2, "rich_text_nodes": [emoji, emoji]},
            }}},
        }}}}
        icon = Image.new("RGBA", (32, 32))
        ImageDraw.Draw(icon).rectangle((8, 8, 23, 23), fill=(240, 10, 20, 255))
        encoded = io.BytesIO()
        icon.save(encoded, "PNG")
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "read_url", return_value=encoded.getvalue()) as read:
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertEqual(list(post.emojis), [code])
        read.assert_called_once()
        self.assertEqual(post.emojis[code].getpixel((0, 0)), (0, 0, 0, 0))
        image = card.render_card(post)
        self.assertEqual(image.getpixel((94, 187)), (240, 10, 20))
        self.assertEqual(image.getpixel((126, 187)), (240, 10, 20))
        self.assertEqual(image.getpixel((78, 171)), (255, 255, 255))
        self.assertEqual(post.warnings, [])

    def test_custom_emoji_wrap_as_one_token_and_failed_images_keep_the_code(self):
        code = "[眠眠兔收藏集_魔法]"
        font = card.card_font(26)
        prefix = "字" * int(744 / card.text_width("字", font))
        emojis = {code: Image.new("RGBA", (32, 32), "red")}
        self.assertEqual(card.wrap_body(prefix + code, font, emojis), [prefix, code])
        self.assertEqual(card.text_width(code, font, emojis), 32)
        raw = {"code": 0, "data": {"item": {"id_str": "12345", "modules": {
            "module_author": {"name": "Author"},
            "module_dynamic": {"major": {"opus": {"summary": {"text": code, "rich_text_nodes": [
                {"text": code, "emoji": {"icon_url": "https://images.test/emote.png"}},
            ]}}}},
        }}}}
        with patch.object(card, "get_json", return_value=raw), \
                patch.object(card, "read_url", side_effect=RuntimeError("HTTP 403")):
            post = card.fetch_post("https://t.bilibili.com/12345")
        self.assertEqual(post.emojis, {})
        self.assertEqual(post.text, code)
        self.assertEqual(post.warnings, [f"Emoji {code}: HTTP 403"])

    def test_native_window_fetch_edit_save_and_failed_fetch(self):
        root = tk.Tk()
        root.withdraw()
        try:
            app = card.CardApp(root)
            app.url.set("https://t.bilibili.com/12345")
            post = card.Post(app.url.get(), "B站动态", "新动态", "Author", text="Body")

            def wait_for_fetch():
                deadline = time.monotonic() + 3
                while app.busy and time.monotonic() < deadline:
                    root.update()
                    time.sleep(0.01)
                root.update()
                self.assertFalse(app.busy)

            with patch.object(card, "fetch_post", return_value=post):
                app.fetch()
                wait_for_fetch()
            self.assertIsNotNone(app.image)
            self.assertFalse(app.save_button.instate(["disabled"]))
            app.author.set("Edited author")
            self.assertIsNone(app.image)
            self.assertTrue(app.copy_all_button.instate(["disabled"]))
            self.assertTrue(app.save_button.instate(["disabled"]))
            app.generate()
            app.text.delete("1.0", "end")
            app.text.insert("1.0", "Edited body")
            root.update()
            self.assertIsNone(app.image)
            app.generate()
            root.update()
            self.assertIsNotNone(app.image)
            cache = SCRIPT.parents[1] / ".cache"
            cache.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(dir=cache) as directory:
                path = str(Path(directory) / "card.png")
                with patch.object(card.filedialog, "asksaveasfilename", return_value=path):
                    app.save()
                with Image.open(path) as png:
                    self.assertEqual(png.width, 900)
            app.url.set("https://t.bilibili.com/54321")
            self.assertIsNone(app.post)
            with patch.object(card, "fetch_post", side_effect=RuntimeError("Blocked request")), \
                    patch.object(card.messagebox, "showerror") as errors:
                app.fetch()
                wait_for_fetch()
                errors.assert_called_once()
                self.assertEqual(app.status.get(), "Blocked request")
                self.assertTrue(app.save_button.instate(["disabled"]))
                self.assertIsNone(app.image)
            with patch.object(root, "clipboard_clear", side_effect=tk.TclError("Clipboard unavailable")), \
                    patch.object(card.messagebox, "showerror") as errors:
                app.post = post
                app.generate()
                app.copy_caption()
                self.assertIn("Clipboard unavailable", app.status.get())
                errors.assert_called_once()
            with patch.object(card, "copy_card_to_clipboard") as copy:
                app.copy_everything()
                copy.assert_called_once_with(root.winfo_id(), app.image, app.post.caption)
            with patch.object(card, "copy_card_to_clipboard", side_effect=OSError("Clipboard locked")), \
                    patch.object(card.messagebox, "showerror") as errors:
                app.copy_everything()
                self.assertEqual(app.status.get(), "Clipboard locked")
                errors.assert_called_once()
        finally:
            for callback in root.tk.call("after", "info"):
                root.after_cancel(callback)
            root.destroy()

    def test_stream_time_calculations_and_unknown_times(self):
        start = 1795867200
        post = card.Post("https://www.youtube.com/watch?v=abcdefghijk", "YouTube", "", "Author", title="Stream")
        card.set_stream_times(post, "ended", start, start + 7200, duration=60, now=start + 10000)
        self.assertEqual(post.duration, 7200, "Actual broadcast timestamps must override edited replay length")
        self.assertFalse(post.end_approx)
        card.set_stream_times(post, "ended", start, duration=1800, now=start + 10000)
        self.assertEqual(post.end_ts, start + 1800)
        self.assertTrue(post.end_approx)
        self.assertTrue(any("≈" in line for line in post.footer))
        post = card.Post(post.url, "YouTube", "", "Author", title="Stream")
        card.set_stream_times(post, "ended", end=start + 7200, duration=7200, now=start + 10000)
        self.assertEqual(post.start_ts, start)
        self.assertTrue(post.start_approx)
        card.set_stream_times(post, "live", start, now=start + 123)
        self.assertEqual(post.duration, 123)
        self.assertIsNone(post.end_ts)
        card.set_stream_times(post, "upcoming", start + 20000, duration=7200, now=start)
        self.assertIsNone(post.duration)
        self.assertTrue(any("计划开播" in line for line in post.footer))
        card.set_stream_times(post, "ended", now=start)
        self.assertIsNone(post.start_ts)
        self.assertIsNone(post.end_ts)
        self.assertIn("结束时间：未知", post.footer)

    def test_ongoing_stream_shows_capture_elapsed_time_and_hides_end(self):
        start = 1795867200
        post = card.Post("https://live.bilibili.com/12345", "B站直播", "", "Author", title="Stream")
        card.set_stream_times(post, "live", start, duration=999, now=start + 123)
        self.assertEqual(post.footer, ["直播状态：直播中", f"开播时间：{card.published_time(start)}", "已播：00:02:03"])
        self.assertNotIn("结束时间", post.caption)
        self.assertIn("已播：00:02:03", post.caption)
        card.set_stream_times(post, "ended", start, start + 123, now=start + 200)
        self.assertIn(f"结束时间：{card.published_time(start + 123)}", post.footer)
        self.assertIn("直播时长：00:02:03", post.footer)
        card.set_stream_times(post, "live", now=start + 200)
        self.assertNotIn("已播", post.caption)

    def test_bilibili_live_start_uses_beijing_time_and_offline_has_no_invented_end(self):
        room = {"code": 0, "data": {"room_id": 12345, "uid": 123, "live_status": 1, "title": "Live title",
                                  "live_time": "2026-11-28 20:00:00", "description": "<p>Live &lt;text&gt;</p>"}}
        anchor = {"code": 0, "data": {"info": {"uname": "Author"}}}
        with patch.object(card, "get_json", side_effect=lambda _opener, url, *_args: room if "get_info" in url else anchor):
            post = card.fetch_post("https://live.bilibili.com/12345")
            self.assertEqual(post.stream_status, "live")
            self.assertEqual(post.start_ts, datetime(2026, 11, 28, 12, tzinfo=timezone.utc).timestamp())
            self.assertEqual(post.text, "Live <text>")
            self.assertIsNone(post.end_ts)
            room["data"]["live_status"] = 0
            offline = card.fetch_post(post.url)
            self.assertEqual(offline.stream_status, "offline")
            self.assertIsNone(offline.end_ts)
            self.assertIsNone(offline.duration)
            room["data"]["live_status"] = 2
            self.assertEqual(card.fetch_post(post.url).stream_status, "round")
            room["data"]["room_id"] = 999
            with self.assertRaisesRegex(ValueError, "different live room"):
                card.fetch_post(post.url)

    def test_youtube_broadcast_times_are_not_upload_times(self):
        start = 1795867200
        player = {"videoDetails": {"videoId": "abcdefghijk"}, "microformat": {"playerMicroformatRenderer": {
            "liveBroadcastDetails": {"startTimestamp": "2026-11-28T12:00:00Z", "endTimestamp": "2026-11-28T14:00:00Z"},
        }}}
        icon = io.BytesIO()
        Image.new("RGB", (3, 3)).save(icon, "PNG")
        with patch.object(card, "YoutubeDL") as downloader, patch.object(card, "read_url") as read:
            extractor = downloader.return_value.__enter__.return_value
            extractor.extract_info.return_value = {"id": "abcdefghijk", "uploader": "Author", "title": "Replay",
                                                   "live_status": "was_live", "timestamp": start + 10000, "duration": 1800}
            read.side_effect = lambda _opener, url, *_args: (
                ("var ytInitialPlayerResponse = " + json.dumps(player) + ";").encode() if "/watch?" in url else icon.getvalue()
            )
            post = card.fetch_post("https://youtu.be/abcdefghijk")
            self.assertEqual(post.start_ts, start)
            self.assertEqual(post.end_ts, start + 7200)
            self.assertEqual(post.duration, 7200)
            self.assertFalse(post.end_approx)
            self.assertIn("结束时间", post.caption)
            extractor.extract_info.return_value["release_timestamp"] = start

            def unavailable_timing_page(_opener, url, *_args):
                if "/watch?" in url:
                    raise RuntimeError("Timing page blocked")
                return icon.getvalue()

            read.side_effect = unavailable_timing_page
            post = card.fetch_post(post.url)
            self.assertEqual(post.end_ts, start + 1800)
            self.assertTrue(post.end_approx)
            self.assertTrue(any("Timing page blocked" in warning for warning in post.warnings))

    def test_twitch_vod_estimates_from_creation_not_publication_and_detects_recording(self):
        video = {"id": "12345", "title": "Replay", "createdAt": "2026-11-28T12:00:00Z",
                 "publishedAt": "2026-12-01T12:00:00Z", "lengthSeconds": 7200, "broadcastType": "ARCHIVE",
                 "previewThumbnailURL": "https://images.test/thumb0-{width}x{height}.jpg",
                 "owner": {"login": "person", "displayName": "Author", "stream": None}}
        icon = io.BytesIO()
        Image.new("RGB", (3, 3)).save(icon, "PNG")
        with patch.object(card, "get_json", return_value={"data": {"video": video}}), \
                patch.object(card, "read_url", return_value=icon.getvalue()) as read:
            post = card.fetch_post("https://www.twitch.tv/videos/12345")
            self.assertEqual(read.call_args.args[1], "https://images.test/thumb0-640x360.jpg")
            self.assertIsNotNone(post.cover)
            self.assertEqual(post.start_ts, 1795867200)
            self.assertEqual(post.end_ts, 1795867200 + 7200)
            self.assertTrue(post.start_approx)
            self.assertTrue(post.end_approx)
            video["owner"]["stream"] = {"createdAt": video["createdAt"], "archiveVideo": {"id": "12345"}}
            recording = card.fetch_post(post.url)
            self.assertEqual(recording.stream_status, "live")
            self.assertIsNone(recording.end_ts)
            self.assertFalse(recording.start_approx)
            video["broadcastType"] = "HIGHLIGHT"
            video["owner"]["stream"] = None
            highlight = card.fetch_post(post.url)
            self.assertIsNone(highlight.start_ts)
            self.assertIsNone(highlight.end_ts)

    def test_twitch_channel_live_and_offline_and_wrong_identity(self):
        user = {"login": "person", "displayName": "Author", "stream": {
            "id": "12345", "title": "Live title", "createdAt": "2026-11-28T12:00:00Z"}}
        with patch.object(card, "get_json", return_value={"data": {"user": user}}):
            live = card.fetch_post("https://www.twitch.tv/person")
            self.assertEqual(live.stream_status, "live")
            self.assertEqual(live.start_ts, 1795867200)
            self.assertIsNone(live.end_ts)
            user["stream"] = None
            offline = card.fetch_post(live.url)
            self.assertEqual(offline.stream_status, "offline")
            self.assertIsNone(offline.start_ts)
            user["login"] = "other"
            with self.assertRaisesRegex(ValueError, "different channel"):
                card.fetch_post(live.url)

    def test_live_footer_rendering_and_readonly_editor_restore_for_posts(self):
        root = tk.Tk()
        root.withdraw()
        try:
            app = card.CardApp(root)
            post = card.Post("https://youtu.be/abcdefghijk", "YouTube", "", "Author", title="Ended stream")
            card.set_stream_times(post, "ended", 1795867200, 1795874400)
            app.results.put(post)
            with patch.object(card, "paint_text", wraps=card.paint_text) as paint:
                app.poll()
            painted = [call.args[2] for call in paint.call_args_list]
            self.assertTrue(all(line in painted for line in post.footer))
            self.assertTrue(app.published_entry.instate(["readonly"]))
            self.assertEqual(app.published.get(), card.published_time(post.start_ts))
            self.assertFalse(app.copy_all_button.instate(["disabled"]))
            ordinary = card.Post("https://t.bilibili.com/12345", "B站动态", "新动态", "Author", text="Body")
            app.results.put(ordinary)
            app.poll()
            self.assertTrue(app.published_entry.instate(["!readonly", "!disabled"]))
            app.published.set("Edited publication time")
            self.assertTrue(app.copy_all_button.instate(["disabled"]))
        finally:
            for callback in root.tk.call("after", "info"):
                root.after_cancel(callback)
            root.destroy()

    def test_combined_clipboard_contains_png_dib_unicode_and_valid_html_offsets(self):
        image = Image.new("RGB", (4, 3), (12, 34, 56))
        caption = "【直播】 Author💫\nhttps://example.test/?x=1&y=2"
        payloads = card.clipboard_payloads(image, caption)
        self.assertEqual(payloads[13].decode("utf-16-le"), caption + "\0")
        self.assertEqual(payloads[8][:4], (40).to_bytes(4, "little"))
        with Image.open(io.BytesIO(payloads["PNG"])) as png:
            self.assertEqual(png.size, (4, 3))
            self.assertEqual(png.getpixel((0, 0)), (12, 34, 56))
        rich = payloads["HTML Format"]
        offsets = {name.decode(): int(value) for name, value in re.findall(
            rb"(StartHTML|EndHTML|StartFragment|EndFragment):(\d+)", rich)}
        fragment = rich[offsets["StartFragment"]:offsets["EndFragment"]].decode("utf-8")
        self.assertIn("Author💫", fragment)
        self.assertIn("&amp;y=2", fragment)
        self.assertEqual(base64.b64decode(re.search(r"base64,([^\" ]+)", fragment)[1]), payloads["PNG"])
        self.assertTrue(rich[offsets["StartHTML"]:offsets["EndHTML"]].startswith(b"<html>"))
        self.assertEqual(rich[offsets["EndHTML"]:], b"\0")

    def test_real_windows_clipboard_retains_image_caption_and_html_together(self):
        root = tk.Tk()
        root.withdraw()
        try:
            image = Image.new("RGB", (4, 3), (12, 34, 56))
            caption = "【直播】 Author💫\nhttps://example.test/stream"
            card.copy_card_to_clipboard(root.winfo_id(), image, caption)
            root.update()
            self.assertEqual(root.clipboard_get(), caption)
            copied = ImageGrab.grabclipboard()
            self.assertIsInstance(copied, Image.Image)
            self.assertEqual(copied.size, image.size)
            self.assertEqual(copied.getpixel((0, 0)), (12, 34, 56))
            user32 = card.ctypes.WinDLL("user32", use_last_error=True)
            user32.IsClipboardFormatAvailable.argtypes = [card.wintypes.UINT]
            user32.IsClipboardFormatAvailable.restype = card.wintypes.BOOL
            user32.RegisterClipboardFormatW.argtypes = [card.wintypes.LPCWSTR]
            user32.RegisterClipboardFormatW.restype = card.wintypes.UINT
            self.assertTrue(user32.IsClipboardFormatAvailable(user32.RegisterClipboardFormatW("PNG")))
            self.assertTrue(user32.IsClipboardFormatAvailable(user32.RegisterClipboardFormatW("HTML Format")))
        finally:
            root.destroy()


if __name__ == "__main__":
    unittest.main()
