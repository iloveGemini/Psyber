#!/usr/bin/env python3
"""
Synthetic regression tests for skills/epub-clean (zero external dependencies).
Run:
  python3 -m unittest discover -s skills/epub-clean/tests -v
"""

from __future__ import annotations

import struct
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import clean_epub  # noqa: E402
import inspect_epub  # noqa: E402


def make_png(width: int, height: int) -> bytes:
    """Create a minimal PNG header + dummy bytes with exact pixel dimensions."""
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr_data = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    ihdr = struct.pack(">I", len(ihdr_data)) + b"IHDR" + ihdr_data + b"\x00\x00\x00\x00"
    iend = struct.pack(">I", 0) + b"IEND" + b"\x00\x00\x00\x00"
    return sig + ihdr + iend


def build_synthetic_epub(
    dst: Path,
    *,
    title: str = "合成测试书",
    creators: list[str] | None = None,
    spine_docs: list[tuple[str, str, str]],  # (id, href, xhtml)
    extra_items: list[tuple[str, str, str, bytes]] | None = None,  # (id, href, media_type, data)
    ncx_navpoints: str | None = None,
    has_cover_item: bool = True,
) -> Path:
    creators = creators or ["测试作者"]
    extra_items = list(extra_items or [])
    if has_cover_item and not any(iid == "cover-img" for iid, _, _, _ in extra_items):
        extra_items.append(("cover-img", "Images/cover.png", "image/png", make_png(600, 800)))

    manifest_lines = []
    if ncx_navpoints is not None:
        manifest_lines.append('<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>')
    for iid, href, _ in spine_docs:
        manifest_lines.append(f'<item id="{iid}" href="{href}" media-type="application/xhtml+xml"/>')
    for iid, href, mtype, _ in extra_items:
        prop = ' properties="cover-image"' if iid == "cover-img" else ""
        manifest_lines.append(f'<item id="{iid}" href="{href}" media-type="{mtype}"{prop}/>')

    spine_lines = [f'<itemref idref="{iid}"/>' for iid, _, _ in spine_docs]
    creator_lines = "\n    ".join(f"<dc:creator>{c}</dc:creator>" for c in creators)
    spine_attr = ' toc="ncx"' if ncx_navpoints is not None else ""

    opf = f"""<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>{title}</dc:title>
    {creator_lines}
  </metadata>
  <manifest>
    {"".join(manifest_lines)}
  </manifest>
  <spine{spine_attr}>
    {"".join(spine_lines)}
  </spine>
</package>
"""
    container = """<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
"""
    with zipfile.ZipFile(dst, "w") as z:
        z.writestr("mimetype", b"application/epub+zip", compress_type=zipfile.ZIP_STORED)
        z.writestr("META-INF/container.xml", container.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        z.writestr("OEBPS/content.opf", opf.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        if ncx_navpoints is not None:
            ncx = f"""<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <navMap>{ncx_navpoints}</navMap>
</ncx>
"""
            z.writestr("OEBPS/toc.ncx", ncx.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        for _, href, xhtml in spine_docs:
            z.writestr(f"OEBPS/{href}", xhtml.encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        for _, href, _, data in extra_items:
            z.writestr(f"OEBPS/{href}", data, compress_type=zipfile.ZIP_DEFLATED)
    return dst


def make_prose(prefix: str, repeat: int = 30) -> str:
    return "".join(f"<p>{prefix}第{i}段，晨风吹过安静的巷口，阳光慢慢铺满石板路。</p>" for i in range(1, repeat + 1))


class TestEpubCleanRegressions(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_p0_epilogue_with_trailing_promo_kept_and_drop_guard_blocks_large_body(self) -> None:
        """P0-1: Epilogue with trailing promo paragraph must NEVER be auto-dropped;
        only its trailing watermark paragraph is stripped, and manual drop of >1500-char body is blocked by guard."""
        promo_tail = (
            "<p>本书由“整理小组”整理，如果你不知道读什么书或者想获得更多免费电子书请加小编微信或QQ：10000000 "
            "也可以关注微信公众号名称：测试书单 id：test-book-list "
            "为了方便书友朋友找书和看书，小编自己做了一个电子书下载网站，网站名称：示例书库 "
            "网址：http://example.invalid/books 欢迎大家分享给喜欢读书的朋友，更多免费电子书请扫码关注公众号查看完整书单。</p>"
        )
        pure_promo_doc = (
            "<html><body>"
            "<p>如果你不知道读什么书，就关注这个微信号。</p>"
            "<p>公众号名称：示例书单 公众号ID：test-123</p>"
            "<p>免费电子书下载网站：http://example.invalid</p>"
            "<p>扫码关注公众号即可查看全部书单。</p>"
            "</body></html>"
        )
        epilogue_doc = f"<html><body><h1>尾声</h1>{make_prose('尾声告别', 85)}<p>〔全书完〕</p>{promo_tail}</body></html>"
        epub = build_synthetic_epub(
            self.root / "epilogue.epub",
            spine_docs=[
                ("cover", "Text/cover.xhtml", '<html><body><p><img src="../Images/cover.png" alt=""/></p></body></html>'),
                ("cip", "Text/p01.xhtml", "<html><body><p>图书在版编目（CIP）数据 示例书/作者著. ISBN 978-7-0000-0000-0 版权所有 侵权必究</p></body></html>"),
                ("promo1", "Text/ad1.xhtml", pure_promo_doc),
                ("ch1", "Text/ch1.xhtml", f"<html><body><h1>第一章</h1>{make_prose('第一章', 60)}</body></html>"),
                ("ch2", "Text/ch2.xhtml", f"<html><body><h1>第二章</h1>{make_prose('第二章', 60)}</body></html>"),
                ("ch3", "Text/ch3.xhtml", f"<html><body><h1>第三章</h1>{make_prose('第三章', 60)}</body></html>"),
                ("ch4", "Text/ch4.xhtml", f"<html><body><h1>第四章</h1>{make_prose('第四章', 60)}</body></html>"),
                ("epilogue", "Text/epilogue.xhtml", epilogue_doc),
                ("colophon", "Text/colophon.xhtml", '<html><body><p>新浪微博@示例出版 微信公众号_示例出版</p><p>产品经理 | 占位甲 出品人 | 占位乙</p><p><img alt="QRcode" src="../Images/cover.png"/>诚邀关注微信公众号</p></body></html>'),
                ("promo2", "Text/ad2.xhtml", pure_promo_doc),
            ],
        )

        report = inspect_epub.inspect_single_epub(epub)
        plan = {"source_path": report["source_path"], "source_filename": report["source_filename"], **report["plan_defaults"]}

        # Epilogue (#7) MUST NOT be dropped; cover/cip/promo1/colophon/promo2 MUST be dropped
        self.assertNotIn(7, plan["drop_spine_indices"])
        for junk_idx in (0, 1, 2, 8, 9):
            self.assertIn(junk_idx, plan["drop_spine_indices"])
        # Trailing long promo paragraph in epilogue (>240 chars, >=3 signals) IS detected as boundary watermark
        self.assertTrue(any(w["spine_index"] == 7 for w in report["noise"]["boundary_watermarks"]))
        self.assertFalse(report["quality"]["recommend_skip"])

        # Clean succeeds with 100% integrity and preserves epilogue prose while stripping trailing watermark
        out_dir = self.root / "out"
        res = clean_epub.clean_single_book(plan, out_dir)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["removed_watermarks"], 1)
        with zipfile.ZipFile(out_dir / plan["output_filename"]) as zout:
            ep_txt = zout.read("OEBPS/Text/epilogue.xhtml").decode("utf-8")
            self.assertIn("尾声告别第1段", ep_txt)
            self.assertNotIn("example.invalid", ep_txt)

        # Hard drop guard: manually forcing epilogue (#7, >1500 chars) into drop_spine_indices MUST be blocked
        bad_plan = {**plan, "drop_spine_indices": sorted(set(plan["drop_spine_indices"]) | {7})}
        blocked = clean_epub.clean_single_book(bad_plan, self.root / "out_blocked")
        self.assertEqual(blocked["status"], "failed_drop_guard")
        self.assertIn("大章误删门禁拦截", blocked["error"])

    def test_p0_multivolume_numbering_and_colophon_tail_no_false_positives(self) -> None:
        """P0-2: Multi-volume restarted chapter numbers & date/note tail lines must not false-flag quality."""
        epub = build_synthetic_epub(
            self.root / "volumes.epub",
            spine_docs=[
                ("v1", "Text/v1.xhtml", "<html><body><h1>卷一</h1></body></html>"),
                ("v1c1", "Text/v1c1.xhtml", f"<html><body><h1>第一章</h1>{make_prose('卷一章一', 40)}</body></html>"),
                ("v1c2", "Text/v1c2.xhtml", f"<html><body><h1>第二章</h1>{make_prose('卷一章二', 40)}</body></html>"),
                ("v1c3", "Text/v1c3.xhtml", f"<html><body><h1>第三章</h1>{make_prose('卷一章三', 40)}</body></html>"),
                ("v2toc", "Text/v2toc.xhtml", "<html><body><p>目录</p>" + "".join(f'<p><a href="v2c{i}.xhtml">第{i}章</a></p>' for i in range(1, 9)) + "<p>返回总目录</p></body></html>"),
                ("v2cov", "Text/v2cov.xhtml", '<html><body><div><img alt="cover1" src="../Images/cover.png"/></div></body></html>'),
                ("v2", "Text/v2.xhtml", "<html><body><h1>卷二</h1></body></html>"),
                ("v2c1", "Text/v2c1.xhtml", f"<html><body><h1>第一章</h1>{make_prose('卷二章一', 40)}</body></html>"),
                ("v2c2", "Text/v2c2.xhtml", f"<html><body><h1>第二章</h1>{make_prose('卷二章二', 40)}</body></html>"),
                (
                    "v2c3",
                    "Text/v2c3.xhtml",
                    f"<html><body><h1>第三章</h1>{make_prose('卷二章三', 40)}"
                    "<p>[1] 补注说明。——原编者注</p>"
                    "<p>第一稿：一九八七年秋天至冬天 第二稿：一九八八年春天至夏天</p>"
                    "</body></html>",
                ),
            ],
        )
        report = inspect_epub.inspect_single_epub(epub)
        self.assertEqual(report["quality"]["flags"], [])
        self.assertFalse(report["quality"]["recommend_skip"])
        # Mid-book volume TOC (#4) and part cover (#5) auto-dropped
        self.assertIn(4, report["plan_defaults"]["drop_spine_indices"])
        self.assertIn(5, report["plan_defaults"]["drop_spine_indices"])

    def test_p0_and_p2_glyph_detection_export_and_replacement(self) -> None:
        """P0-3 + P2-1: High-res explicit glyph (175x200) and square glyph (157x157) must NOT be hidden as illustrations;
        glyph_replacements replaces Unicode chars, marks inline, and removes orphaned replaced image files."""
        glyph_dir = self.root / "glyphs"
        epub = build_synthetic_epub(
            self.root / "glyphs.epub",
            spine_docs=[
                (
                    "ch1",
                    "Text/ch1.xhtml",
                    f"<html><body><h1>第一章</h1>{make_prose('引文', 150)}"
                    '<p>好在这些青年都来自山乡圪<img alt="01" class="kindle-cn-inline-character" src="../Images/g_big.png"/>里。</p>'
                    '<p>每月所得可以<img alt="alt" class="calibre6" src="../Images/g_sq.png"/>口，勉强维持生计。</p>'
                    '<p>段内正文大插图<img alt="风景" class="photo" src="../Images/big_photo.png"/>继续。</p>'
                    "</body></html>",
                ),
            ],
            extra_items=[
                ("g_big", "Images/g_big.png", "image/png", make_png(175, 200)),
                ("g_sq", "Images/g_sq.png", "image/png", make_png(157, 157)),
                ("big_photo", "Images/big_photo.png", "image/png", make_png(800, 600)),
            ],
        )

        report = inspect_epub.inspect_single_epub(epub, glyph_root_dir=glyph_dir)
        im = report["inline_images"]
        self.assertEqual(im["unique_glyph_count"], 2)
        self.assertEqual(im["illustration_count"], 1)
        ug_paths = {ug["image_zip_path"]: ug for ug in im["unique_glyphs"]}
        self.assertIn("OEBPS/Images/g_big.png", ug_paths)
        self.assertIn("OEBPS/Images/g_sq.png", ug_paths)
        self.assertTrue(Path(ug_paths["OEBPS/Images/g_big.png"]["export_path"]).exists())
        self.assertIn("【🖼】", ug_paths["OEBPS/Images/g_big.png"]["contexts"][0])

        # Apply P2 glyph_replacements: Unicode replacement + __mark_inline__
        plan = {"source_path": report["source_path"], "source_filename": report["source_filename"], **report["plan_defaults"]}
        plan["glyph_replacements"] = {
            "OEBPS/Images/g_big.png": "𡎚",
            "OEBPS/Images/g_sq.png": "__mark_inline__",
        }
        out_dir = self.root / "out_glyph"
        res = clean_epub.clean_single_book(plan, out_dir)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["replaced_glyphs"], 1)
        self.assertEqual(res["marked_inline_glyphs"], 1)
        with zipfile.ZipFile(out_dir / plan["output_filename"]) as zout:
            names = set(zout.namelist())
            ch1_txt = zout.read("OEBPS/Text/ch1.xhtml").decode("utf-8")
            self.assertIn("山乡圪𡎚里。", ch1_txt)
            self.assertIn('class="calibre6 kindle-cn-inline-character"', ch1_txt)
            # Replaced orphan glyph file removed, kept __mark_inline__ glyph preserved
            self.assertNotIn("OEBPS/Images/g_big.png", names)
            self.assertIn("OEBPS/Images/g_sq.png", names)

    def test_p2_lossless_heading_split_with_container_div_and_nested_ncx(self) -> None:
        """P2-2: Lossless splitting preserves 100% characters, reopens outer <div>,
        merges consecutive <h2>+<h3> headings without empty chapters, and redirects NCX anchors."""
        big_chapter = (
            '<?xml version="1.0" encoding="utf-8"?>'
            '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>合集</title></head>'
            '<body><div class="wrap"><div class="empty"></div>'
            '<h2 id="p1">第一部</h2>'
            '<h3 id="p1-1">一</h3>'
            f'{make_prose("第一部第一节", 450)}'
            '<h3 id="p1-2">二</h3>'
            f'{make_prose("第一部第二节", 450)}'
            '<h2 id="p2">第二部</h2>'
            '<h3 id="p2-1">一</h3>'
            f'{make_prose("第二部第一节", 450)}'
            "</div></body></html>"
        )
        ncx_pts = """
    <navPoint id="np1" playOrder="1">
      <navLabel><text>第一部</text></navLabel>
      <content src="Text/big.xhtml#p1"/>
      <navPoint id="np2" playOrder="2">
        <navLabel><text>一</text></navLabel>
        <content src="Text/big.xhtml#p1-1"/>
      </navPoint>
      <navPoint id="np3" playOrder="3">
        <navLabel><text>二</text></navLabel>
        <content src="Text/big.xhtml#p1-2"/>
      </navPoint>
    </navPoint>
    <navPoint id="np4" playOrder="4">
      <navLabel><text>第二部</text></navLabel>
      <content src="Text/big.xhtml#p2"/>
    </navPoint>
"""
        epub = build_synthetic_epub(
            self.root / "oversized.epub",
            spine_docs=[("big", "Text/big.xhtml", big_chapter)],
            ncx_navpoints=ncx_pts,
        )

        report = inspect_epub.inspect_single_epub(epub)
        self.assertEqual(len(report["spine_summary"]["oversized_chapters"]), 1)
        oc = report["spine_summary"]["oversized_chapters"][0]
        self.assertEqual(oc["recommended_split_tags"], ["h2", "h3"])

        plan = {"source_path": report["source_path"], "source_filename": report["source_filename"], **report["plan_defaults"]}
        plan["split_oversized_chapters"] = [{"spine_index": 0, "split_tags": ["h2", "h3"]}]

        out_dir = self.root / "out_split"
        res = clean_epub.clean_single_book(plan, out_dir)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["split_chapters_from"], 1)
        # <h2>第一部</h2>+<h3>一</h3> merged -> 3 non-empty chapters total!
        self.assertEqual(res["split_chapters_into"], 3)
        self.assertEqual(res["retention_ratio"], 1.0)

        with zipfile.ZipFile(out_dir / plan["output_filename"]) as zout:
            names = set(zout.namelist())
            self.assertNotIn("OEBPS/Text/big.xhtml", names)
            for i in (1, 2, 3):
                p_name = f"OEBPS/Text/big_part0{i}.xhtml"
                self.assertIn(p_name, names)
                html_i = zout.read(p_name).decode("utf-8")
                # Every split chapter properly has matching <div class="wrap">...</div>
                self.assertIn('<div class="wrap">', html_i)
                self.assertIn("</div></body>", html_i)
            ncx_out = zout.read("OEBPS/toc.ncx").decode("utf-8")
            self.assertIn("Text/big_part01.xhtml#p1", ncx_out)
            self.assertIn("Text/big_part02.xhtml#p1-2", ncx_out)
            self.assertIn("Text/big_part03.xhtml#p2", ncx_out)

    def test_p1_long_toc_and_front_pure_image_dropped_while_translator_bio_kept(self) -> None:
        """P1-2 + P2-3: >800-char TOC page and leading pure-image title page are auto-dropped;
        translator bio with minor editor credits stays review_keep."""
        long_toc = "<html><body><p>目录</p>" + "".join(
            f'<p><a href="ch{i}.xhtml">第{i}章 一段稍微长一点用来超过八百字阈值的测试章节标题名称示例</a></p>'
            for i in range(1, 35)
        ) + "</body></html>"
        translator_bio = (
            "<html><body><p>译者简介</p>"
            "<p>测试译者，长期从事外国文学翻译与研究，译著丰富，深受读者喜爱。</p>"
            "<p>出品人：占位甲</p><p>责任编辑：占位乙</p>"
            "<p>ePub: builder@example.invalid</p></body></html>"
        )
        epub = build_synthetic_epub(
            self.root / "p1.epub",
            spine_docs=[
                ("cover", "Text/cover.xhtml", '<html><body><p><img src="../Images/cover.png" alt=""/></p></body></html>'),
                ("frontpic", "Text/part0000.xhtml", '<html><body><div><img src="../Images/cover.png" alt=""/></div></body></html>'),
                ("tocpage", "Text/part0001.xhtml", long_toc),
                ("bio", "Text/bio.xhtml", translator_bio),
                ("ch1", "Text/ch1.xhtml", f"<html><body><h1>第一章</h1>{make_prose('正文', 120)}</body></html>"),
            ],
        )
        report = inspect_epub.inspect_single_epub(epub)
        drops = set(report["plan_defaults"]["drop_spine_indices"])
        self.assertIn(0, drops)
        self.assertIn(1, drops)
        self.assertIn(2, drops)
        self.assertNotIn(3, drops)
        self.assertEqual(len(report["noise"]["boundary_watermarks"]), 1)
        self.assertEqual(report["noise"]["boundary_watermarks"][0]["spine_index"], 3)


if __name__ == "__main__":
    unittest.main()
