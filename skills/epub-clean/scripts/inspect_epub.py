#!/usr/bin/env python3
"""
Phase 1: Read-only EPUB diagnostic inspector for Psyber bookshelf.
Zero third-party dependencies (Python 3 stdlib only).

Usage:
  python3 inspect_epub.py <input_file_or_dir> [--out-dir ./epub-inspect-out]
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import unquote

# ── Constants aligned with Psyber book_parser.ts ─────────────────────────────

PSYBER_MAX_INLINE_IMAGES = 200
PSYBER_MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024
PSYBER_MAX_TOTAL_UNCOMPRESSED = 150 * 1024 * 1024
OVERSIZED_CHAPTER_CHARS = 30_000
SHORT_CHAPTER_CHARS = 500

FONT_EXTS = (".ttf", ".otf", ".woff", ".woff2")
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".gif", ".webp", ".svg")

EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
URL_RE = re.compile(r"(?:https?://|www\.)\S+", re.IGNORECASE)

# Strong promotional / watermark patterns (used ONLY on junk pages & chapter boundary paragraphs)
BOUNDARY_WATERMARK_RE = re.compile(
    r"(?:"
    r"本书由.{0,24}(?:整理|制作|扫描|录入|校对|出品|提供|分享)"
    r"|(?:整理|制作|排版|录入|校对)[\s:：]+.{0,20}(?:电子书|论坛|博客|公众号|微信|QQ)"
    r"|关注.{0,16}(?:微信|公众号|微博|小红书|抖音)"
    r"|诚邀关注.{0,20}(?:公众号|微信|微博)"
    r"|微信公众号[_\s:：]"
    r"|新浪微博@"
    r"|扫码.{0,16}(?:关注|领取|下载|加群)"
    r"|仅供(?:个人)?(?:学习|试读|交流|参考)"
    r"|请(?:于|在)?24小时内删除"
    r"|Kindle电子书制作"
    r"|z-?lib(?:rary)?\.|1lib\.|epubee|kindle伴侣|书伴|sobooks|pdfbook"
    r"|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"
    r"|(?:https?://|www\.)\S+"
    r")",
    re.IGNORECASE,
)

# Marketing title noise patterns
TITLE_SQUARE_PROMO_RE = re.compile(r"【[^】]{4,}】")
TITLE_PAREN_PROMO_KEYWORDS = (
    "豆瓣", "推荐", "畅销", "评分", "奥斯卡", "诺贝尔", "茅盾", "雨果", "星云",
    "原著", "同名", "电影", "出品", "重磅", "译文", "理想国", "新课标", "改变",
    "必读", "经典", "纪念版", "精装", "典藏", "全集", "插图版", "珍藏版", "译作",
)
FILENAME_SITE_SUFFIX_RE = re.compile(
    r"\s*\((?:[^)]*(?:z-lib|1lib|libgen|anna|epubee|书伴)[^)]*)\)\s*$",
    re.IGNORECASE,
)

# Footnote / decorative icon hints (Class A: safe to replace/remove)
FOOTNOTE_ICON_CLASS_RE = re.compile(
    r"(?:footnote|noteref|duokan-footnote|design-icon|note-icon|endnote)",
    re.IGNORECASE,
)
FOOTNOTE_ICON_SRC_RE = re.compile(
    r"(?:^|/)(?:note|footnote|zhushi|zhu|endnote|bk|icon)[_-]?\d*\.(?:png|gif|jpg|jpeg|svg)$",
    re.IGNORECASE,
)
FOOTNOTE_ICON_ALT_RE = re.compile(r"^(?:note|注|注释|脚注|footnote|\*|\d+)$", re.IGNORECASE)

# Explicit inline character / symbol hints (Class B: NEVER auto-delete)
# Aligned with server/src/extensions/hub/book_parser.ts
INLINE_CHAR_CLASS_RE = re.compile(
    r"(?:kindle-cn-inline-character|inline[-_](?:char|character|glyph|hanzi|zi)|zy-inline-char|\binline\b)",
    re.IGNORECASE,
)

# Junk page classifiers
JUNK_TITLE_AUTO_DROP = (
    "版权", "版权信息", "版权页", "copyright", "制作说明", "电子书制作",
    "目录", "总目录", "contents", "landmarks", "封面", "cover", "titlepage", "书名页",
    "扉页", "广告", "推广", "更多好书", "精彩试读", "推荐阅读",
)
JUNK_TITLE_REVIEW_KEEP = (
    "献词", "题献", "dedication", "序", "序言", "前言", "自序", "译序",
    "译者序", "代序", "引子", "楔子", "导读", "导言", "作者简介", "译者简介",
    "后记", "跋", "尾声", "附录", "人物表",
)
PROTECTED_BODY_TITLE_RE = re.compile(
    r"(?:尾声|后记|译后记|跋|番外|引子|楔子|序曲|序幕|终章|结局|第\s*[0-9一二三四五六七八九十百千]+\s*[章节回部卷篇])",
    re.IGNORECASE,
)
JUNK_FILENAME_AUTO_DROP_RE = re.compile(
    r"(?:^|/)(?:cover|frontcover|backcover|back|titlepage|copyright|designpage|colophon|toc|nav|landmarks|ad|promo)\b",
    re.IGNORECASE,
)
COLOPHON_KEYWORDS = (
    "ISBN", "责任编辑", "出版发行", "开本", "印张", "定价", "版次", "书号",
    "Digital Lab", "电子版制作", "电子书制作", "产品经理", "书籍设计", "出品人",
    "封面设计", "装帧设计", "媒介推广", "后期制作",
)
DEFAULT_MAX_DROPPED_CHAPTER_CHARS = 1500


def strip_ns(tag: str) -> str:
    return tag.split("}", 1)[1] if "}" in tag else tag


def norm_zip_path(p: str) -> str:
    p = p.replace("\\", "/").lstrip("/")
    parts: list[str] = []
    for seg in p.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if parts:
                parts.pop()
        else:
            parts.append(seg)
    return "/".join(parts)


def resolve_href(base_file: str, href: str) -> str:
    no_hash = href.split("#", 1)[0].split("?", 1)[0]
    decoded = unquote(no_hash)
    base_dir = os.path.dirname(base_file)
    return norm_zip_path(f"{base_dir}/{decoded}" if base_dir else decoded)


def decode_bytes(raw: bytes) -> tuple[str, str]:
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw[3:].decode("utf-8", errors="replace"), "utf-8-bom"
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le", errors="replace"), "utf-16-le"
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be", errors="replace"), "utf-16-be"
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        try:
            return raw.decode("gb18030"), "gb18030"
        except UnicodeDecodeError:
            return raw.decode("utf-8", errors="replace"), "unknown"


# ── Metadata cleaning heuristics ─────────────────────────────────────────────


def propose_clean_title(titles: list[str], fallback_filename: str) -> tuple[str, list[str]]:
    issues: list[str] = []
    if not titles:
        base = Path(fallback_filename).stem
        issues.append("OPF 缺失 dc:title，回退文件名")
        raw = base
    else:
        raw = titles[0].strip()
        if len(titles) > 1:
            issues.append(f"OPF 含多个 dc:title（疑似合集）：{titles}")

    cleaned = raw
    # Strip 【...】 marketing slogans
    if TITLE_SQUARE_PROMO_RE.search(cleaned):
        issues.append("书名含【】营销腰封")
        cleaned = TITLE_SQUARE_PROMO_RE.sub("", cleaned).strip()

    # Strip trailing promotional (...) or （...）
    paren_re = re.compile(r"\s*[（(]([^）)]+)[）)]\s*$")
    while True:
        m = paren_re.search(cleaned)
        if not m:
            break
        inner = m.group(1)
        if len(inner) >= 10 or any(kw in inner for kw in TITLE_PAREN_PROMO_KEYWORDS):
            issues.append(f"书名含营销/书系括号后缀：({inner[:30]})")
            cleaned = cleaned[: m.start()].strip()
        else:
            break

    # Clean stray whitespace or trailing punctuation
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" -—·：:")
    if not cleaned:
        cleaned = raw
    return cleaned, issues


def normalize_nationality_brackets(text: str) -> str:
    # Convert （法）/【法】/〔法〕/(法) at start or after separator to [法]
    return re.sub(r"[（(【〔]([\u4e00-\u9fff]{1,4})[）)】〕]\s*", r"[\1] ", text)


def propose_clean_creators(creators: list[str]) -> tuple[list[str], list[str]]:
    issues: list[str] = []
    cleaned_list: list[str] = []
    seen: set[str] = set()

    for raw in creators:
        c = raw.strip()
        if not c:
            continue
        if EMAIL_RE.search(c):
            issues.append(f"作者栏混入邮箱：{c}")
            c = EMAIL_RE.sub("", c).strip(" /;,，；")
            if not c:
                continue
        if URL_RE.search(c):
            issues.append(f"作者栏混入网址：{c}")
            c = URL_RE.sub("", c).strip(" /;,，；")
            if not c:
                continue

        # Detect unclosed parens
        if (c.count("（") != c.count("）")) or (c.count("(") != c.count(")")):
            issues.append(f"作者栏括号未闭合：{c}")
            # Remove broken English parenthetical fragments like （Camus，A.
            c = re.sub(r"[（(][A-Za-z.,，\s]+(?=[著译；;]|$)", "", c)

        # Strip trailing English-name parenthetical: 石黑一雄（Kazuo Ishiguro） -> 石黑一雄
        c2 = re.sub(r"\s*[（(][A-Za-z][A-Za-z .,'-]*[）)]\s*$", "", c).strip()
        if c2 != c:
            issues.append(f"作者栏含英文名括号后缀：{c}")
            c = c2
        # Split "作者著；译者甲，译者乙译" / "作者, 译: 译者" into separate creators
        parts = [x.strip() for x in re.split(r"[；;]", c) if x.strip()]
        expanded: list[str] = []
        for part in parts:
            m_tr = re.search(r"[,，、]?\s*译\s*[:：]\s*(.+)$", part)
            if m_tr and len(part[: m_tr.start()].strip()) >= 2:
                expanded.append(part[: m_tr.start()].strip(" ,，"))
                expanded.extend(x.strip() for x in re.split(r"[，、,]", m_tr.group(1)) if x.strip())
                issues.append(f"作者栏混排译者，已拆分：{c}")
            elif part.endswith("译") and len(part) > 2 and parts.index(part) > 0:
                expanded.extend(x.strip() for x in re.split(r"[，、,]", part[:-1]) if x.strip())
                issues.append(f"作者栏混排译者，已拆分：{c}")
            elif part.endswith("著") and len(part) > 2:
                expanded.append(part[:-1].strip())
            else:
                expanded.append(part)
        for c in expanded:
            norm = normalize_nationality_brackets(c)
            if norm != c:
                issues.append("作者国籍括号格式不统一（建议统一为 [国籍]）")
            c = re.sub(r"\s+", " ", norm).strip()
            if "•" in c:
                c = c.replace("•", "·")
            key = c.lower()
            if c and key not in seen:
                seen.add(key)
                cleaned_list.append(c)

    return cleaned_list, issues


def inspect_description(descriptions: list[str]) -> tuple[bool, list[str], str]:
    if not descriptions:
        return False, [], ""
    raw = descriptions[0]
    issues: list[str] = []
    if re.search(r"<[a-zA-Z]+[^>]*>", raw):
        issues.append("简介含 HTML 富文本标签")
    if any(kw in raw for kw in ("编辑推荐", "媒体推荐", "内容简介", "⭐", "★", "豆瓣")):
        issues.append("简介含推广推荐语或抓取模板")
    plain = re.sub(r"<[^>]+>", " ", raw)
    plain = html.unescape(re.sub(r"\s+", " ", plain)).strip()
    if len(plain) > 1500:
        issues.append(f"简介超长（{len(plain)} 字，Psyber 会截断至 1500 字）")
    return bool(issues), issues, plain[:140]


def make_safe_filename(title: str) -> str:
    safe = re.sub(r'[\\/:*?"<>|]+', " ", title).strip()
    safe = re.sub(r"\s+", " ", safe)
    return f"{safe or 'untitled'}.epub"


# ── XHTML Inspector ──────────────────────────────────────────────────────────


class SpineHtmlInspector(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.in_body = False
        self.ignore_depth = 0
        self.in_p = False
        self.in_a = False
        self.a_is_note = False
        self.in_heading_tag: str | None = None

        self.cur_p_parts: list[str] = []
        self.cur_p_imgs: list[dict[str, Any]] = []
        self.paragraphs: list[str] = []
        self.inline_imgs: list[dict[str, Any]] = []
        self.headings: list[tuple[str, str]] = []
        self.cur_heading_parts: list[str] = []

        self.all_text_parts: list[str] = []
        self.img_count = 0
        self.svg_image_count = 0
        self.img_meta: list[dict[str, str]] = []
        self.empty_p_count = 0
        self.fullwidth_indent_p = 0
        self.has_ruby = False
        self.link_count = 0
        self.link_chars = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        ad = {k.lower(): (v or "") for k, v in attrs}
        if t == "body":
            self.in_body = True
            return
        if t in ("script", "style"):
            self.ignore_depth += 1
            return
        if not self.in_body or self.ignore_depth > 0:
            return

        if t == "p":
            self.in_p = True
            self.cur_p_parts = []
            self.cur_p_imgs = []
        elif t in ("h1", "h2", "h3"):
            self.in_heading_tag = t
            self.cur_heading_parts = []
        elif t == "a":
            self.in_a = True
            if ad.get("href"):
                self.link_count += 1
            cls = ad.get("class", "")
            etype = ad.get("epub:type", "")
            href = ad.get("href", "")
            self.a_is_note = bool(
                FOOTNOTE_ICON_CLASS_RE.search(cls)
                or "noteref" in etype.lower()
                or "footnote" in href.lower()
                or "note" in cls.lower()
            )
        elif t == "img":
            self.img_count += 1
            src = ad.get("src", "")
            alt = ad.get("alt", "")
            cls = ad.get("class", "")
            self.img_meta.append({"src": src, "alt": alt, "class": cls})
            if self.in_p:
                marker_idx = len(self.cur_p_imgs)
                self.cur_p_parts.append(f"\uE000IMG{marker_idx}\uE000")
                self.cur_p_imgs.append(
                    {
                        "src": src,
                        "alt": alt,
                        "class": cls,
                        "in_note_link": self.in_a and self.a_is_note,
                        "marker": f"\uE000IMG{marker_idx}\uE000",
                    }
                )
        elif t == "image":
            self.svg_image_count += 1
            self.img_meta.append({"src": ad.get("xlink:href", ad.get("href", "")), "alt": "", "class": ""})
        elif t == "ruby":
            self.has_ruby = True

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "body":
            self.in_body = False
            return
        if t in ("script", "style"):
            self.ignore_depth = max(0, self.ignore_depth - 1)
            return
        if not self.in_body or self.ignore_depth > 0:
            return

        if t == "a":
            self.in_a = False
            self.a_is_note = False
        elif t in ("h1", "h2", "h3") and self.in_heading_tag == t:
            htxt = re.sub(r"\s+", " ", "".join(self.cur_heading_parts)).strip()
            if htxt:
                self.headings.append((t, htxt[:80]))
            self.in_heading_tag = None
        elif t == "p" and self.in_p:
            raw_with_markers = "".join(self.cur_p_parts)
            raw_txt = re.sub(r"\uE000IMG\d+\uE000", "", raw_with_markers)
            stripped = re.sub(r"\s+", " ", raw_txt).strip()
            if not stripped and not self.cur_p_imgs:
                self.empty_p_count += 1
            else:
                if raw_txt.startswith("\u3000\u3000"):
                    self.fullwidth_indent_p += 1
                if stripped:
                    self.paragraphs.append(stripped)
                if self.cur_p_imgs and len(stripped) > 0:
                    norm_marked = re.sub(r"\s+", " ", raw_with_markers).strip()
                    for im in self.cur_p_imgs:
                        marker = im.pop("marker", "")
                        # Build a tightly-framed context snippet showing exact 【🖼】 position
                        if marker and marker in norm_marked:
                            pos = norm_marked.find(marker)
                            before = re.sub(r"\uE000IMG\d+\uE000", "【🖼】", norm_marked[max(0, pos - 30) : pos])
                            after = re.sub(
                                r"\uE000IMG\d+\uE000",
                                "【🖼】",
                                norm_marked[pos + len(marker) : pos + len(marker) + 30],
                            )
                            ctx = f"{before}【🖼】{after}".strip()
                        else:
                            ctx = stripped[:90]
                        kind, explicit_inline = classify_inline_img(im)
                        self.inline_imgs.append(
                            {
                                **im,
                                "classification": kind,
                                "explicit_inline": explicit_inline,
                                "context": ctx,
                            }
                        )
            self.in_p = False

    def handle_data(self, data: str) -> None:
        if not self.in_body or self.ignore_depth > 0:
            return
        self.all_text_parts.append(data)
        if self.in_a:
            self.link_chars += len(re.sub(r"\s+", "", data))
        if self.in_p:
            self.cur_p_parts.append(data)
        if self.in_heading_tag:
            self.cur_heading_parts.append(data)


def classify_inline_img(im: dict[str, Any]) -> tuple[str, bool]:
    """Return (classification, is_explicit_inline_class)."""
    cls = im.get("class", "")
    src = im.get("src", "")
    alt = im.get("alt", "")
    if INLINE_CHAR_CLASS_RE.search(cls):
        return "inline_char_or_symbol", True
    if (
        im.get("in_note_link")
        or FOOTNOTE_ICON_CLASS_RE.search(cls)
        or FOOTNOTE_ICON_SRC_RE.search(src)
        or (alt and FOOTNOTE_ICON_ALT_RE.match(alt.strip()))
    ):
        return "footnote_icon", False
    return "inline_char_or_symbol", False


def is_likely_inline_glyph_by_geometry(dims: tuple[int, int] | None, size_bytes: int) -> bool:
    """Distinguish rare-char / inline symbol images from genuine body illustrations.
    True for:
      - Short inline strips (height <= 64px, e.g. inline musical notation / symbols)
      - Compact roughly-square glyph bitmaps (<= 240x240px, aspect ratio 0.45..2.2, <= 32KB)
    """
    if not dims:
        return True
    w, h = dims
    if h <= 64:
        return True
    if w <= 240 and h <= 240 and size_bytes <= 32_768:
        ratio = w / max(1, h)
        if 0.45 <= ratio <= 2.2:
            return True
    return False


def image_dimensions(raw: bytes) -> tuple[int, int] | None:
    """Parse pixel dimensions from PNG/GIF/JPEG/WebP headers (stdlib only)."""
    try:
        if raw.startswith(b"\x89PNG") and len(raw) >= 24:
            return int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")
        if raw[:6] in (b"GIF87a", b"GIF89a") and len(raw) >= 10:
            return int.from_bytes(raw[6:8], "little"), int.from_bytes(raw[8:10], "little")
        if raw.startswith(b"\xff\xd8"):
            i = 2
            while i + 9 < len(raw):
                if raw[i] != 0xFF:
                    i += 1
                    continue
                marker = raw[i + 1]
                if marker in (0xC0, 0xC1, 0xC2):
                    h = int.from_bytes(raw[i + 5 : i + 7], "big")
                    w = int.from_bytes(raw[i + 7 : i + 9], "big")
                    return w, h
                seg_len = int.from_bytes(raw[i + 2 : i + 4], "big")
                i += 2 + seg_len
        if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP" and len(raw) >= 30:
            if raw[12:16] == b"VP8X":
                w = int.from_bytes(raw[24:27], "little") + 1
                h = int.from_bytes(raw[27:30], "little") + 1
                return w, h
    except Exception:
        return None
    return None


PROMO_SIGNAL_KEYWORDS = (
    "公众号", "微信公众号", "微信号", "新浪微博@", "加小编", "免费电子书",
    "电子书下载", "关注小编", "诚邀关注", "扫码", "书单", "周读网",
    "QRcode", "Kindle电子书制作",
)


def promo_signal_count(text: str) -> int:
    hits = len(BOUNDARY_WATERMARK_RE.findall(text))
    hits += sum(1 for kw in PROMO_SIGNAL_KEYWORDS if kw in text)
    return hits


def is_boundary_watermark_paragraph(plain_stripped: str) -> bool:
    """Shared predicate for inspect & clean: detect promo/watermark paragraphs at chapter edges."""
    n = len(plain_stripped)
    if n == 0 or n > 450:
        return False
    if not BOUNDARY_WATERMARK_RE.search(plain_stripped):
        return False
    if n <= 240:
        return True
    # Longer promo block (241..450 chars) requires multiple independent promo signals
    return promo_signal_count(plain_stripped) >= 3


def compute_promo_char_ratio(paragraphs: list[str], full_text: str, char_count: int) -> tuple[int, float]:
    """Estimate fraction of page characters belonging to promotional/watermark content."""
    if char_count <= 0:
        return 0, 0.0
    units = paragraphs if paragraphs else [full_text]
    promo_chars = 0
    for u in units:
        if BOUNDARY_WATERMARK_RE.search(u) or promo_signal_count(u) >= 2:
            promo_chars += len(u)
    return promo_chars, min(1.0, promo_chars / max(1, char_count))


def is_toc_like_page(
    char_count: int,
    link_count: int,
    link_chars: int,
    sentence_punct_count: int,
    full_text: str,
    toc_title: str,
    first_heading: str,
    near_edge: bool,
) -> bool:
    """Detect in-book duplicate TOC pages (including >800-char TOCs and mid-book volume TOCs)."""
    if char_count <= 0 or char_count > 6000:
        return False
    if sentence_punct_count > 2:
        return False
    head24 = full_text[:24].strip().lower()
    tail24 = full_text[-24:].strip().lower()
    label = f"{toc_title} {first_heading}".strip().lower()
    has_toc_cue = (
        head24.startswith(("目录", "总目录", "目 录", "contents", "table of contents"))
        or "目录" in label
        or "contents" in label
        or "返回总目录" in tail24
        or "返回目录" in tail24
    )
    if not has_toc_cue:
        return False
    link_ratio = link_chars / max(1, len(re.sub(r"\s+", "", full_text)))
    if near_edge and (link_count >= 3 or char_count < 2500):
        return True
    # Mid-book volume TOC (e.g. 平凡的世界 卷一/卷三/卷五目录)
    if link_count >= 6 and link_ratio >= 0.65:
        return True
    return False


def is_cip_or_colophon_page(full_text: str, char_count: int, sentence_punct_count: int) -> bool:
    """Detect CIP copyright pages and publisher production/colophon cards."""
    if char_count <= 0 or char_count >= 1400:
        return False
    if "图书在版编目" in full_text or re.search(r"[（(]CIP[）)]", full_text, re.I):
        return True
    if "版权所有" in full_text and ("侵权必究" in full_text or "ISBN" in full_text.upper() or char_count < 800):
        return True
    colophon_hits = sum(1 for kw in COLOPHON_KEYWORDS if kw.lower() in full_text.lower())
    if colophon_hits >= 2 and sentence_punct_count <= 5:
        return True
    return False


def classify_spine_item(
    spine_idx: int,
    total_spine: int,
    zip_path: str,
    toc_title: str,
    first_heading: str,
    char_count: int,
    img_count: int,
    svg_image_count: int,
    full_text: str,
    is_nav: bool,
    promo_hits: int = 0,
    promo_char_ratio: float = 0.0,
    link_count: int = 0,
    link_chars: int = 0,
    sentence_punct_count: int = 0,
    img_meta: list[dict[str, str]] | None = None,
    body_started: bool = False,
    prev_was_toc: bool = False,
) -> tuple[str, str]:
    """Return (disposition, reason): 'auto_drop' | 'review_keep' | 'body'."""
    label_combined = f"{toc_title} {first_heading}".strip().lower()
    fname = os.path.basename(zip_path).lower()
    near_edge = spine_idx < 8 or spine_idx >= max(0, total_spine - 4)
    img_meta = img_meta or []
    img_has_cover_hint = any(
        "cover" in f"{im.get('alt', '')} {im.get('src', '')}".lower()
        for im in img_meta
    )
    img_has_qr_hint = any(
        "qr" in f"{im.get('alt', '')} {im.get('src', '')}".lower()
        for im in img_meta
    )

    if is_nav and not toc_title:
        return "auto_drop", "EPUB3 导航目录页"

    if char_count == 0 and img_count == 0 and svg_image_count == 0:
        return "auto_drop", "纯空白页"

    # Pure-image pages (0 chars)
    if char_count == 0 and (img_count > 0 or svg_image_count > 0):
        if near_edge and (JUNK_FILENAME_AUTO_DROP_RE.search(zip_path) or spine_idx == 0 or spine_idx == total_spine - 1):
            return "auto_drop", "纯图片封面/封底页（OPF 封面不受影响）"
        if not body_started and spine_idx < 6:
            return "auto_drop", "前导纯图片扉页/装饰页（可在计划中改回保留）"
        if img_has_cover_hint or prev_was_toc:
            return "auto_drop", "纯图片分部封面/插页（可在计划中改回保留）"
        if near_edge:
            return "review_keep", "纯图片插页（请确认是否为正文插图）"
        return "body", ""

    # Duplicate in-book TOC pages (anywhere in book, not limited to 800 chars)
    if is_toc_like_page(
        char_count=char_count,
        link_count=link_count,
        link_chars=link_chars,
        sentence_punct_count=sentence_punct_count,
        full_text=full_text,
        toc_title=toc_title,
        first_heading=first_heading,
        near_edge=near_edge,
    ):
        return "auto_drop", "杂章页（书内重复目录页）"

    # CIP copyright / publisher colophon cards near edges
    # (Skip if explicitly titled as review_keep like 作者简介/译者简介/序言 unless hard CIP/copyright cue exists)
    head12 = full_text[:12].strip().lower()
    is_review_keep_title = any(
        kw in label_combined or head12.startswith(kw)
        for kw in JUNK_TITLE_REVIEW_KEEP
    )
    has_hard_cip = bool(
        "图书在版编目" in full_text
        or re.search(r"[（(]CIP[）)]", full_text, re.I)
        or ("版权所有" in full_text and "侵权必究" in full_text)
    )
    if near_edge and (not is_review_keep_title or has_hard_cip) and is_cip_or_colophon_page(
        full_text, char_count, sentence_punct_count
    ):
        return "auto_drop", "杂章页（版权/CIP/出品信息页）"

    # Trailing/leading publisher promo card with QR code
    if near_edge and not is_review_keep_title and char_count < 400 and (img_has_qr_hint or promo_hits >= 2):
        return "auto_drop", "短推广/出版方宣传页"

    if near_edge and char_count < 800:
        for kw in JUNK_TITLE_AUTO_DROP:
            if kw in label_combined or kw in fname:
                return "auto_drop", f"杂章页（命中：{kw}）"
        if JUNK_FILENAME_AUTO_DROP_RE.search(zip_path):
            return "auto_drop", f"杂章文件名（{os.path.basename(zip_path)}）"
        for kw in JUNK_TITLE_REVIEW_KEEP:
            if kw in label_combined or head12.startswith(kw):
                return "review_keep", f"前置/后置辅助页（{kw}，默认保留）"
        if BOUNDARY_WATERMARK_RE.search(full_text) and char_count < 400:
            return "auto_drop", "短推广/制作说明页"
        if char_count < 250 and spine_idx < 6:
            return "review_keep", f"前导极短页（{char_count} 字，请确认）"

    # Whole-chapter promo page near book edges:
    # - For short promo pages (<= 600 chars, >= 3 promo signals), drop directly unless protected body title.
    # - For longer pages (601..4000 chars), MUST be dominated by promo text (promo_char_ratio >= 0.55)
    #   and MUST NOT carry a protected body chapter title (like 尾声 / 后记 / 第N章).
    if (
        near_edge
        and total_spine > 6
        and char_count < 4000
        and promo_hits >= 3
        and not is_review_keep_title
        and not PROTECTED_BODY_TITLE_RE.search(label_combined)
        and (char_count <= 600 or promo_char_ratio >= 0.55)
    ):
        return "auto_drop", f"整章推广页（推广占比 {promo_char_ratio:.0%}，信号 {promo_hits} 处）"

    return "body", ""


# ── EPUB parsing & inspection ────────────────────────────────────────────────


def _walk_ncx_navpoints(elem: ET.Element, ncx_zip_path: str, toc_titles: dict[str, str]) -> None:
    for child in elem:
        if strip_ns(child.tag) != "navPoint":
            continue
        label = ""
        src = ""
        for sub in child:
            st = strip_ns(sub.tag)
            if st == "navLabel":
                for t in sub:
                    if strip_ns(t.tag) == "text" and t.text:
                        label = re.sub(r"\s+", " ", t.text).strip()
                        break
            elif st == "content":
                src = sub.attrib.get("src", "")
        if label and src:
            target = resolve_href(ncx_zip_path, src)
            toc_titles.setdefault(target, label)
        # Recurse into nested navPoints
        _walk_ncx_navpoints(child, ncx_zip_path, toc_titles)


def parse_toc_titles(
    z: zipfile.ZipFile,
    name_set: set[str],
    lower_map: dict[str, str],
    manifest: dict[str, dict[str, str]],
) -> tuple[dict[str, str], str | None]:
    toc_titles: dict[str, str] = {}
    nav_zip_path: str | None = None

    # 1. EPUB3 nav
    for item in manifest.values():
        if "nav" in item["properties"].split():
            nav_zip_path = item["zip_path"]
            actual = nav_zip_path if nav_zip_path in name_set else lower_map.get(nav_zip_path.lower())
            if actual:
                txt, _ = decode_bytes(z.read(actual))
                toc_nav = re.search(
                    r'<nav\b[^>]*epub:type\s*=\s*["\'][^"\']*toc[^"\']*["\'][^>]*>([\s\S]*?)</nav>',
                    txt,
                    re.I,
                )
                scope = toc_nav.group(1) if toc_nav else txt
                for m in re.finditer(r'<a\b[^>]*href=["\']([^"\']+)["\'][^>]*>([\s\S]*?)</a>', scope, re.I):
                    href, inner = m.group(1), m.group(2)
                    label = html.unescape(re.sub(r"<[^>]+>", "", inner)).strip()
                    label = re.sub(r"\s+", " ", label)
                    if label:
                        target = resolve_href(actual, href)
                        toc_titles.setdefault(target, label)
            break

    # 2. EPUB2 ncx fallback (XML tree walk handles nested <navPoint> without skipping)
    for item in manifest.values():
        if item["media_type"] == "application/x-dtbncx+xml" or item["href"].lower().endswith(".ncx"):
            zp = item["zip_path"]
            actual = zp if zp in name_set else lower_map.get(zp.lower())
            if actual:
                txt, _ = decode_bytes(z.read(actual))
                parsed_xml = False
                try:
                    root = ET.fromstring(txt.encode("utf-8"))
                    for elem in root.iter():
                        if strip_ns(elem.tag) == "navMap":
                            _walk_ncx_navpoints(elem, actual, toc_titles)
                            parsed_xml = True
                            break
                except ET.ParseError:
                    parsed_xml = False
                if not parsed_xml:
                    # Regex fallback: inspect each <navPoint> opening up to the next <navPoint or </navPoint>
                    for m in re.finditer(r"<navPoint\b[^>]*>((?:(?!</?navPoint\b)[\s\S])*)", txt, re.I):
                        blk = m.group(1)
                        tm = re.search(r"<text>([\s\S]*?)</text>", blk, re.I)
                        cm = re.search(r'<content\b[^>]*src=["\']([^"\']+)["\']', blk, re.I)
                        if tm and cm:
                            label = html.unescape(re.sub(r"<[^>]+>", "", tm.group(1))).strip()
                            label = re.sub(r"\s+", " ", label)
                            if label:
                                target = resolve_href(actual, cm.group(1))
                                toc_titles.setdefault(target, label)
            break

    return toc_titles, nav_zip_path


CN_NUM = {"一":1,"二":2,"三":3,"四":4,"五":5,"六":6,"七":7,"八":8,"九":9,"十":10,
          "十一":11,"十二":12,"十三":13,"十四":14,"十五":15,"十六":16,"十七":17,"十八":18,"十九":19,"二十":20}

TAIL_NON_PROSE_RE = re.compile(
    r"(?:"
    r"——\s*(?:原注|原编者注|编者注|译注|译者注|作者注)"
    r"|^\s*(?:\[\d+\]|（\d+）|\(\d+\)|①|②|③|④|⑤|⑥|⑦|⑧|⑨|⑩)"
    r"|^\s*[〔\[（(]?\s*(?:全书完|完|全文完|剧终|终)\s*[〕\]）)]?\s*$"
    r"|(?:第一稿|第二稿|第三稿|初稿|定稿|完稿|修订|写作时间|作于|写于|译于)\s*[:：]?"
    r"|(?:19|20)\d{2}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*日)?"
    r"|[一二三四五六七八九〇零]{4}\s*年(?:\s*[一二三四五六七八九十]+(?:月|春|夏|秋|冬))?"
    r"|^\s*于[\u4e00-\u9fff]{1,8}\s*$"
    r"|^\s*(?:文末|作家榜经典文库|经典文库|编后|尾声)\s*$"
    r")",
    re.IGNORECASE,
)


def parse_cn_int(tok: str) -> int | None:
    if tok.isdigit():
        return int(tok)
    if tok in CN_NUM:
        return CN_NUM[tok]
    m2 = re.fullmatch(r"([二三四五六七八九])十([一二三四五六七八九])?", tok)
    if m2:
        return CN_NUM[m2.group(1)] * 10 + (CN_NUM[m2.group(2)] if m2.group(2) else 0)
    m3 = re.fullmatch(r"([一二三四五六七八九])百(?:零?([一二三四五六七八九]))?(?:十([一二三四五六七八九])?)?", tok)
    if m3:
        val = CN_NUM[m3.group(1)] * 100
        if "十" in tok:
            tens = CN_NUM[m3.group(2)] if m3.group(2) else 0
            ones = CN_NUM[m3.group(3)] if m3.group(3) else 0
            val += tens * 10 + ones
        elif m3.group(2):
            val += CN_NUM[m3.group(2)]
        return val
    return None


def chapter_number_with_tier(title: str) -> tuple[str, int] | None:
    """Return (tier, number) where tier is 'part' (卷/部/篇) or 'chapter' (章/节/回)."""
    m_ch = re.search(r"第\s*([0-9]+|[一二三四五六七八九十百零]+)\s*([章节回])", title)
    if m_ch:
        n = parse_cn_int(m_ch.group(1))
        if n is not None:
            return ("chapter", n)
    m_part = re.search(r"(?:第\s*([0-9]+|[一二三四五六七八九十]+)\s*[部卷篇]|(?:卷|部)\s*([0-9]+|[一二三四五六七八九十]+))", title)
    if m_part:
        tok = m_part.group(1) or m_part.group(2)
        n = parse_cn_int(tok)
        if n is not None:
            return ("part", n)
    return None


def chapter_number(title: str) -> int | None:
    res = chapter_number_with_tier(title)
    return res[1] if res else None


def find_last_substantive_prose_tail(tail_paragraphs: list[str], fallback_tail: str) -> str:
    """Walk backwards from the end of the last body chapter, skipping footnotes,
    colophon dates, signatures, and boundary watermarks, to check true prose ending."""
    for p in reversed(tail_paragraphs):
        s = p.strip()
        if not s:
            continue
        if is_boundary_watermark_paragraph(s):
            continue
        if len(s) <= 120 and TAIL_NON_PROSE_RE.search(s):
            continue
        # Short pure signature / imprint line with no sentence commas
        if len(s) <= 22 and not any(c in s for c in "，、；。！？"):
            continue
        return s
    return fallback_tail.rstrip()


def recommend_split_tags(heading_counts: dict[str, int]) -> list[str]:
    """Choose best existing heading tags for optional lossless splitting."""
    h1 = heading_counts.get("h1", 0)
    h2 = heading_counts.get("h2", 0)
    h3 = heading_counts.get("h3", 0)
    if h1 >= 2:
        return ["h1"]
    if h2 >= 2 and h3 >= 2:
        return ["h2", "h3"]
    if h2 >= 2:
        return ["h2"]
    if h3 >= 2:
        return ["h3"]
    return []


def assess_quality(
    spine_reports: list[dict[str, Any]],
    missing_spine_files: list[str],
    garbage_chars: int,
    total_chars: int,
    unique_glyph_count: int,
) -> tuple[list[str], bool]:
    """Flag resources that are themselves rotten: truncated, gappy, garbled.
    Returns (flags, recommend_skip). Conservative: only strong signals skip."""
    flags: list[str] = []
    body = [x for x in spine_reports if x["disposition"] in ("body", "review_keep") and x["char_count"] > 200]
    if missing_spine_files:
        flags.append(f"正文章节文件缺失 {len(missing_spine_files)} 个（{', '.join(missing_spine_files[:3])}），内容不完整")
    if body:
        head = body[0]["preview"].lstrip()
        if head and head[0] in "，。、；：！？）」』…—":
            flags.append("疑似缺头：正文开头是半句话（以标点续接）")
        tail_prose = find_last_substantive_prose_tail(
            body[-1].get("tail_paragraphs") or [],
            body[-1].get("tail", ""),
        )
        if tail_prose and tail_prose[-1] not in "。！？…”」』）】.!?—～~":
            flags.append("疑似缺尾：正文结尾没有收束标点，像被截断")

    # Chapter numbering checks segmented by volume/part restarts (e.g. 卷一 第一章..五十四章, 卷三 第一章..)
    segments: list[list[int]] = []
    cur_seg: list[int] = []
    for x in spine_reports:
        if x["disposition"] == "auto_drop":
            continue
        title = x["toc_title"] or x["first_heading"]
        info = chapter_number_with_tier(title)
        if not info:
            continue
        tier, n = info
        if tier == "part":
            if cur_seg:
                segments.append(cur_seg)
                cur_seg = []
            continue
        # Restarting at chapter 1 after a multi-chapter sequence starts a new volume segment
        if n == 1 and cur_seg and max(cur_seg) >= 2:
            segments.append(cur_seg)
            cur_seg = [n]
        else:
            cur_seg.append(n)
    if cur_seg:
        segments.append(cur_seg)

    all_gaps: list[int] = []
    all_dups: list[int] = []
    for seg in segments:
        if len(seg) < 3:
            continue
        expected = set(range(min(seg), max(seg) + 1))
        all_gaps.extend(sorted(expected - set(seg)))
        all_dups.extend(sorted({n for n in seg if seg.count(n) > 1}))
    if all_gaps:
        flags.append(f"章节编号缺号：缺第 {sorted(set(all_gaps))[:6]} 章/节，疑似缺章")
    if all_dups:
        flags.append(f"章节编号重复：第 {sorted(set(all_dups))[:6]} 章/节出现多次，疑似拼接错乱")

    # Duplicate body chapters (same preview + length)
    seen: dict[tuple[int, str], int] = {}
    dup_chapters = 0
    for x in body:
        key = (x["char_count"], x["preview"][:40])
        if key in seen:
            dup_chapters += 1
        seen[key] = 1
    if dup_chapters:
        flags.append(f"正文章节内容重复 {dup_chapters} 处，疑似拼接版")
    # Garbled text signals (OCR/encoding rot)
    if total_chars > 0 and garbage_chars / total_chars > 0.0005:
        flags.append(f"乱码/缺字符号占比偏高（{garbage_chars} 个 �/□），疑似 OCR 或编码损坏")
    if unique_glyph_count >= 20:
        flags.append(f"去重后生僻字图片达 {unique_glyph_count} 种，缺字严重，阅读体验差")
    if total_chars < 3000:
        flags.append(f"正文总字数仅 {total_chars}，疑似残本/试读版")
    hard = any(any(k in flag for k in ("文件缺失", "缺号", "乱码", "残本")) for flag in flags)
    soft = sum(1 for flag in flags if any(k in flag for k in ("缺头", "缺尾", "重复", "缺字严重")))
    return flags, bool(hard or soft >= 2)


def inspect_single_epub(epub_path: Path, glyph_root_dir: Path | None = None) -> dict[str, Any]:
    size_bytes = epub_path.stat().st_size
    result: dict[str, Any] = {
        "source_path": str(epub_path.resolve()),
        "source_filename": epub_path.name,
        "size_mb": round(size_bytes / (1024 * 1024), 2),
        "error": None,
    }

    try:
        with zipfile.ZipFile(epub_path, "r") as z:
            names = z.namelist()
            name_set = set(names)
            lower_map = {n.lower(): n for n in names}

            # Zip & asset stats
            total_uncompressed = sum(z.getinfo(n).file_size for n in names)
            fonts = [
                {"path": n, "size_bytes": z.getinfo(n).file_size}
                for n in names
                if n.lower().endswith(FONT_EXTS)
            ]
            imgs = [
                {"path": n, "size_bytes": z.getinfo(n).file_size}
                for n in names
                if n.lower().endswith(IMAGE_EXTS)
            ]
            oversized_imgs = [im for im in imgs if im["size_bytes"] > PSYBER_MAX_SINGLE_IMAGE_BYTES]

            # CSS checks
            vertical_css = False
            for n in names:
                if n.lower().endswith(".css"):
                    css_txt, _ = decode_bytes(z.read(n))
                    if "vertical-rl" in css_txt or "writing-mode" in css_txt:
                        vertical_css = True
                        break

            # Locate OPF
            opf_path = ""
            if "META-INF/container.xml" in name_set:
                container = ET.fromstring(z.read("META-INF/container.xml"))
                for elem in container.iter():
                    if strip_ns(elem.tag) == "rootfile" and elem.attrib.get("full-path"):
                        opf_path = norm_zip_path(elem.attrib["full-path"])
                        break
            if not opf_path:
                opf_path = next((n for n in names if n.lower().endswith(".opf")), "")
            if not opf_path:
                result["error"] = "找不到 .opf 清单文件"
                return result

            opf_actual = opf_path if opf_path in name_set else lower_map.get(opf_path.lower(), "")
            opf_txt, opf_enc = decode_bytes(z.read(opf_actual))
            opf_root = ET.fromstring(opf_txt.encode("utf-8"))

            meta: dict[str, list[str]] = {
                "title": [],
                "creator": [],
                "description": [],
                "publisher": [],
                "language": [],
            }
            manifest: dict[str, dict[str, str]] = {}
            spine_idrefs: list[str] = []
            cover_id_meta: str | None = None

            for elem in opf_root.iter():
                t = strip_ns(elem.tag)
                if t in meta and elem.text and elem.text.strip():
                    meta[t].append(elem.text.strip())
                elif t == "meta":
                    if elem.attrib.get("name", "").lower() == "cover" and elem.attrib.get("content"):
                        cover_id_meta = elem.attrib["content"]
                elif t == "item":
                    iid = elem.attrib.get("id", "")
                    href = elem.attrib.get("href", "")
                    if iid and href:
                        manifest[iid] = {
                            "id": iid,
                            "href": href,
                            "zip_path": resolve_href(opf_actual, href),
                            "media_type": elem.attrib.get("media-type", ""),
                            "properties": elem.attrib.get("properties", ""),
                        }
                elif t == "itemref":
                    if elem.attrib.get("linear", "yes").lower() != "no":
                        idref = elem.attrib.get("idref", "")
                        if idref:
                            spine_idrefs.append(idref)

            # Cover presence check
            has_cover = any("cover-image" in m["properties"].split() for m in manifest.values())
            if not has_cover and cover_id_meta and cover_id_meta in manifest:
                has_cover = True
            if not has_cover:
                has_cover = any(
                    m["media_type"].startswith("image/") and "cover" in f"{m['id']} {m['href']}".lower()
                    for m in manifest.values()
                )

            toc_titles, nav_zip_path = parse_toc_titles(z, name_set, lower_map, manifest)

            # Manifest items pointing at files that do not exist in the zip
            missing_refs = [
                {"id": m["id"], "href": m["href"], "zip_path": m["zip_path"]}
                for m in manifest.values()
                if m["zip_path"] not in name_set and m["zip_path"].lower() not in lower_map
            ]
            # Orphan XHTML docs (in manifest, not in spine) that are pure promo pages
            spine_id_set = set(spine_idrefs)
            orphan_promo: list[dict[str, Any]] = []
            for m in manifest.values():
                if m["id"] in spine_id_set:
                    continue
                if "html" not in m["media_type"] and not m["href"].lower().endswith((".xhtml", ".html", ".htm")):
                    continue
                zp = m["zip_path"]
                actual = zp if zp in name_set else lower_map.get(zp.lower())
                if not actual or actual == nav_zip_path:
                    continue
                txt, _ = decode_bytes(z.read(actual))
                plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", txt)).strip()
                if len(plain) < 4000 and promo_signal_count(plain) >= 3:
                    orphan_promo.append({"id": m["id"], "zip_path": actual, "char_count": len(plain)})

            # Metadata proposals (compute early so glyph export dir can use clean title slug)
            clean_title, title_issues = propose_clean_title(meta["title"], epub_path.name)
            clean_creators, creator_issues = propose_clean_creators(meta["creator"])
            desc_dirty, desc_issues, desc_preview = inspect_description(meta["description"])

            # Inspect spine items
            spine_reports: list[dict[str, Any]] = []
            footnote_icons: list[dict[str, Any]] = []
            inline_illustrations: list[dict[str, Any]] = []
            inline_char_warnings: list[dict[str, Any]] = []
            unique_glyphs_map: dict[str, dict[str, Any]] = {}
            boundary_watermarks: list[dict[str, Any]] = []
            oversized_chapters: list[dict[str, Any]] = []
            non_utf8_files: list[str] = []
            missing_spine_files: list[str] = []
            body_texts: list[tuple[int, str, str]] = []  # (spine_idx, title, full_text)
            garbage_chars = 0
            total_empty_p = 0
            total_fw_indent = 0
            body_started = False
            prev_was_toc = False

            for si, idref in enumerate(spine_idrefs):
                m = manifest.get(idref)
                if not m:
                    continue
                zp = m["zip_path"]
                actual = zp if zp in name_set else lower_map.get(zp.lower())
                if not actual:
                    missing_spine_files.append(zp)
                    continue

                raw_html, enc = decode_bytes(z.read(actual))
                if enc not in ("utf-8", "utf-8-bom"):
                    non_utf8_files.append(f"{actual} ({enc})")

                insp = SpineHtmlInspector()
                insp.feed(raw_html)
                full_text = re.sub(r"\s+", " ", "".join(insp.all_text_parts)).strip()
                char_count = len(full_text)
                toc_t = toc_titles.get(actual, "")
                first_h = insp.headings[0][1] if insp.headings else ""
                preview = full_text[:80]
                sentence_punct = sum(full_text.count(c) for c in "。！？")
                promo_hits = promo_signal_count(full_text)
                _, promo_char_ratio = compute_promo_char_ratio(insp.paragraphs, full_text, char_count)

                disp, reason = classify_spine_item(
                    spine_idx=si,
                    total_spine=len(spine_idrefs),
                    zip_path=actual,
                    toc_title=toc_t,
                    first_heading=first_h,
                    char_count=char_count,
                    img_count=insp.img_count,
                    svg_image_count=insp.svg_image_count,
                    full_text=full_text,
                    is_nav=(nav_zip_path is not None and actual == nav_zip_path),
                    promo_hits=promo_hits,
                    promo_char_ratio=promo_char_ratio,
                    link_count=insp.link_count,
                    link_chars=insp.link_chars,
                    sentence_punct_count=sentence_punct,
                    img_meta=insp.img_meta,
                    body_started=body_started,
                    prev_was_toc=prev_was_toc,
                )

                prev_was_toc = disp == "auto_drop" and "目录" in reason
                if disp == "body" and char_count >= 500:
                    body_started = True

                spine_reports.append(
                    {
                        "spine_index": si,
                        "idref": idref,
                        "zip_path": actual,
                        "toc_title": toc_t,
                        "first_heading": first_h,
                        "char_count": char_count,
                        "para_count": len(insp.paragraphs),
                        "img_count": insp.img_count + insp.svg_image_count,
                        "disposition": disp,
                        "reason": reason,
                        "preview": preview,
                        "tail": full_text[-60:],
                        "tail_paragraphs": insp.paragraphs[-8:],
                    }
                )
                garbage_chars += full_text.count("\ufffd") + full_text.count("□")
                # Sampling pool: real prose only (exclude TOC-like pages: almost no sentence punctuation)
                punct = sum(full_text.count(c) for c in "。！？；")
                if disp == "body" and char_count > 800 and punct >= char_count / 200:
                    body_texts.append((si, toc_t or first_h, full_text))

                total_empty_p += insp.empty_p_count
                total_fw_indent += insp.fullwidth_indent_p

                # Only collect body-level diagnostics for kept chapters
                if disp != "auto_drop":
                    for im in insp.inline_imgs:
                        img_actual = None
                        dims = None
                        img_bytes_len = 0
                        if im.get("src"):
                            img_path = resolve_href(actual, im["src"])
                            img_actual = img_path if img_path in name_set else lower_map.get(img_path.lower())
                            if img_actual:
                                img_raw = z.read(img_actual)
                                img_bytes_len = len(img_raw)
                                dims = image_dimensions(img_raw[:65536])
                                im["image_zip_path"] = img_actual
                                if dims:
                                    im["dimensions"] = list(dims)
                        # Reclassify ONLY non-explicit-class inline images that are clearly large illustrations.
                        # Explicit inline-char classes (e.g. kindle-cn-inline-character, class="inline") NEVER get reclassified!
                        if (
                            im["classification"] == "inline_char_or_symbol"
                            and not im.get("explicit_inline")
                            and dims
                            and not is_likely_inline_glyph_by_geometry(dims, img_bytes_len)
                        ):
                            im["classification"] = "illustration"

                        entry = {"spine_index": si, "zip_path": actual, **im}
                        if im["classification"] == "footnote_icon":
                            footnote_icons.append(entry)
                        elif im["classification"] == "illustration":
                            inline_illustrations.append(entry)
                        else:
                            inline_char_warnings.append(entry)
                            g_key = img_actual or im.get("src", "")
                            if g_key not in unique_glyphs_map:
                                unique_glyphs_map[g_key] = {
                                    "image_zip_path": g_key,
                                    "src_sample": im.get("src", ""),
                                    "class": im.get("class", ""),
                                    "alt": im.get("alt", ""),
                                    "explicit_inline": bool(im.get("explicit_inline")),
                                    "dimensions": list(dims) if dims else None,
                                    "count": 0,
                                    "contexts": [],
                                    "export_path": None,
                                }
                            ug = unique_glyphs_map[g_key]
                            ug["count"] += 1
                            ctx_val = im.get("context", "")
                            if ctx_val and len(ug["contexts"]) < 3 and ctx_val not in ug["contexts"]:
                                ug["contexts"].append(ctx_val)

                    # Boundary watermark check: ONLY first 2 and last 2 paragraphs
                    if insp.paragraphs:
                        edge_indices = sorted(
                            set(
                                list(range(min(2, len(insp.paragraphs))))
                                + list(range(max(0, len(insp.paragraphs) - 2), len(insp.paragraphs)))
                            )
                        )
                        for pi in edge_indices:
                            ptxt = insp.paragraphs[pi]
                            if is_boundary_watermark_paragraph(ptxt):
                                boundary_watermarks.append(
                                    {
                                        "spine_index": si,
                                        "zip_path": actual,
                                        "para_position": "head" if pi < 2 else "tail",
                                        "text": ptxt[:120],
                                    }
                                )

                    if char_count >= OVERSIZED_CHAPTER_CHARS:
                        h_counts: dict[str, int] = {}
                        for htag, _ in insp.headings:
                            h_counts[htag] = h_counts.get(htag, 0) + 1
                        rec_tags = recommend_split_tags(h_counts)
                        oversized_chapters.append(
                            {
                                "spine_index": si,
                                "zip_path": actual,
                                "char_count": char_count,
                                "internal_headings_count": len(insp.headings),
                                "heading_counts_by_level": h_counts,
                                "recommended_split_tags": rec_tags,
                                "sample_headings": [h[1] for h in insp.headings[:8]],
                            }
                        )

            # Export deduplicated glyph images for visual identification (read-only copy)
            unique_glyphs = sorted(unique_glyphs_map.values(), key=lambda x: (-x["count"], x["image_zip_path"]))
            if unique_glyphs and glyph_root_dir is not None:
                book_slug = re.sub(r'[\\/:*?"<>|\s]+', "_", clean_title).strip("_") or "book"
                book_glyph_dir = glyph_root_dir / book_slug
                book_glyph_dir.mkdir(parents=True, exist_ok=True)
                for g_idx, ug in enumerate(unique_glyphs, 1):
                    g_zip = ug["image_zip_path"]
                    actual_img = g_zip if g_zip in name_set else lower_map.get(g_zip.lower())
                    if actual_img:
                        base_name = re.sub(r"[^A-Za-z0-9._-]+", "_", os.path.basename(actual_img))
                        out_img = book_glyph_dir / f"{g_idx:02d}_{base_name}"
                        out_img.write_bytes(z.read(actual_img))
                        ug["export_path"] = str(out_img)

            # Spot-check samples: early / middle / late body chapters, ~500 chars each
            spot_samples: list[dict[str, Any]] = []
            if body_texts:
                picks = sorted({0, len(body_texts) // 2, len(body_texts) - 1})
                for pi in picks:
                    si_, title_, text_ = body_texts[pi]
                    start = max(0, len(text_) // 3)
                    spot_samples.append(
                        {"spine_index": si_, "chapter_title": title_, "excerpt": text_[start : start + 500]}
                    )
            quality_flags, recommend_skip = assess_quality(
                spine_reports,
                missing_spine_files,
                garbage_chars,
                sum(s["char_count"] for s in spine_reports if s["disposition"] != "auto_drop"),
                len(unique_glyphs),
            )
            drop_indices = [s["spine_index"] for s in spine_reports if s["disposition"] == "auto_drop"]
            review_keep_items = [s for s in spine_reports if s["disposition"] == "review_keep"]
            font_total_mb = round(sum(f["size_bytes"] for f in fonts) / (1024 * 1024), 2)
            splittable_oversized = [oc for oc in oversized_chapters if oc.get("recommended_split_tags")]

            # Strip verbose tail_paragraphs from JSON summary items to keep inspect-raw.json tidy
            for sr in spine_reports:
                sr.pop("tail_paragraphs", None)

            result.update(
                {
                    "opf_path": opf_actual,
                    "metadata": {
                        "raw_titles": meta["title"],
                        "proposed_title": clean_title,
                        "title_issues": title_issues,
                        "raw_creators": meta["creator"],
                        "proposed_creators": clean_creators,
                        "creator_issues": creator_issues,
                        "publisher": meta["publisher"][0] if meta["publisher"] else "",
                        "has_cover": has_cover,
                        "description_dirty": desc_dirty,
                        "description_issues": desc_issues,
                        "description_preview": desc_preview,
                    },
                    "proposed_filename": make_safe_filename(clean_title),
                    "spine_summary": {
                        "total_spine": len(spine_reports),
                        "auto_drop_count": len(drop_indices),
                        "review_keep_count": len(review_keep_items),
                        "body_count": sum(1 for s in spine_reports if s["disposition"] == "body"),
                        "total_chars": sum(s["char_count"] for s in spine_reports),
                        "auto_drop_items": [s for s in spine_reports if s["disposition"] == "auto_drop"],
                        "review_keep_items": review_keep_items,
                        "oversized_chapters": oversized_chapters,
                    },
                    "quality": {"flags": quality_flags, "recommend_skip": recommend_skip},
                    "spot_check_samples": spot_samples,
                    "missing_refs": missing_refs,
                    "orphan_promo": orphan_promo,
                    "inline_images": {
                        "illustration_count": len(inline_illustrations),
                        "footnote_icon_count": len(footnote_icons),
                        "footnote_icon_samples": footnote_icons[:5],
                        "inline_char_warning_count": len(inline_char_warnings),
                        "unique_glyph_count": len(unique_glyphs),
                        "unique_glyphs": unique_glyphs,
                        "inline_char_warning_samples": inline_char_warnings[:5],
                    },
                    "noise": {
                        "boundary_watermarks": boundary_watermarks,
                        "empty_p_count": total_empty_p,
                        "fullwidth_indent_p": total_fw_indent,
                        "vertical_css": vertical_css,
                        "non_utf8_files": non_utf8_files,
                    },
                    "assets": {
                        "font_count": len(fonts),
                        "font_total_mb": font_total_mb,
                        "image_count": len(imgs),
                        "oversized_image_count": len(oversized_imgs),
                        "total_uncompressed_mb": round(total_uncompressed / (1024 * 1024), 2),
                        "exceeds_psyber_img_limit": len(imgs) > PSYBER_MAX_INLINE_IMAGES,
                        "exceeds_psyber_unzip_limit": total_uncompressed > PSYBER_MAX_TOTAL_UNCOMPRESSED,
                    },
                    "plan_defaults": {
                        "enabled": not recommend_skip,
                        "recommend_skip": recommend_skip,
                        "quality_flags": quality_flags,
                        "clean_title": clean_title,
                        "clean_creators": clean_creators,
                        "clean_description": desc_dirty,
                        "output_filename": make_safe_filename(clean_title),
                        "drop_spine_indices": drop_indices,
                        "allow_large_drop_indices": [],
                        "max_dropped_chapter_chars": DEFAULT_MAX_DROPPED_CHAPTER_CHARS,
                        "replace_footnote_icons": len(footnote_icons) > 0,
                        "footnote_replacement": "<sup>[注]</sup>",
                        "glyph_replacements": {ug["image_zip_path"]: "" for ug in unique_glyphs},
                        "glyph_candidates": [
                            {
                                "image_zip_path": ug["image_zip_path"],
                                "export_path": ug["export_path"],
                                "count": ug["count"],
                                "dimensions": ug["dimensions"],
                                "class": ug["class"],
                                "contexts": ug["contexts"],
                            }
                            for ug in unique_glyphs
                        ],
                        "split_oversized_chapters": [],
                        "oversized_split_candidates": [
                            {
                                "spine_index": oc["spine_index"],
                                "zip_path": oc["zip_path"],
                                "char_count": oc["char_count"],
                                "recommended_split_tags": oc["recommended_split_tags"],
                                "heading_counts_by_level": oc["heading_counts_by_level"],
                                "sample_headings": oc["sample_headings"],
                            }
                            for oc in splittable_oversized
                        ],
                        "strip_boundary_watermarks": len(boundary_watermarks) > 0,
                        "strip_empty_paragraphs": total_empty_p > 0,
                        "strip_fonts": len(fonts) > 0,
                        "drop_missing_refs": len(missing_refs) > 0,
                        "drop_orphan_promo_paths": [o["zip_path"] for o in orphan_promo],
                        "compress_images": False,
                        # Only true decision items block one-click mode;
                        # review_keep pages default to keep and are just listed.
                        "needs_review": bool(unique_glyphs or len(meta["title"]) > 1 or recommend_skip),
                        "min_body_retention_ratio": 0.995,
                    },
                }
            )
    except Exception as exc:
        result["error"] = f"{type(exc).__name__}: {exc}"

    return result


def render_markdown_report(books: list[dict[str, Any]], input_label: str) -> str:
    lines: list[str] = [
        "# EPUB 入库前体检报告",
        "",
        f"- 扫描时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 扫描目标：`{input_label}`（共 {len(books)} 本）",
        "",
        "## 一、总览体检表",
        "",
        "| # | 拟清洗书名 | 原大小 | 元数据问题 | 杂章(拟删/待定) | 超长单章 | 行内图(脚注/生僻字⚠️) | 内嵌字体 |",
        "|---|---|---:|---|---:|---:|---:|---:|",
    ]

    for idx, b in enumerate(books, 1):
        if b.get("error"):
            lines.append(f"| {idx} | {b['source_filename']} | {b['size_mb']} MB | ❌ {b['error']} | - | - | - | - |")
            continue
        m = b["metadata"]
        s = b["spine_summary"]
        im = b["inline_images"]
        a = b["assets"]
        meta_flags = len(m["title_issues"]) + len(m["creator_issues"]) + (1 if m["description_dirty"] else 0)
        meta_str = f"{meta_flags} 项" if meta_flags else "干净"
        if not m["has_cover"]:
            meta_str += " / 缺封面"
        over_str = f"{len(s['oversized_chapters'])} 章" if s["oversized_chapters"] else "无"
        ug_cnt = im.get("unique_glyph_count", 0)
        if im["inline_char_warning_count"] > 0:
            img_str = f"{im['footnote_icon_count']} / {im['inline_char_warning_count']}({ug_cnt}种) ⚠️"
        else:
            img_str = f"{im['footnote_icon_count']} / 0"
        font_str = f"{a['font_total_mb']} MB" if a["font_count"] else "无"
        lines.append(
            f"| {idx} | {m['proposed_title']} | {b['size_mb']} MB | {meta_str} | "
            f"{s['auto_drop_count']} / {s['review_keep_count']} | {over_str} | {img_str} | {font_str} |"
        )

    skip_books = [(i, b) for i, b in enumerate(books, 1) if b.get("quality", {}).get("recommend_skip")]
    if skip_books:
        lines.append("")
        lines.append("## ⚠️ 建议不要导入（资源本身质量差）")
        lines.append("")
        for idx, b in skip_books:
            lines.append(f"- **{idx}. {b['metadata']['proposed_title']}**：{'；'.join(b['quality']['flags'])}")
        lines.append("")
        lines.append("以上书籍在清洗计划中默认 `enabled=false`（跳过），除非用户明确要求保留。")
    lines.append("")
    lines.append("## 二、逐书详情与需确认项")
    lines.append("")

    for idx, b in enumerate(books, 1):
        lines.append(f"### {idx}. {b.get('metadata', {}).get('proposed_title', b['source_filename'])}")
        lines.append("")
        if b.get("error"):
            lines.append(f"- ❌ 解析失败：{b['error']}")
            lines.append("")
            continue

        m = b["metadata"]
        s = b["spine_summary"]
        im = b["inline_images"]
        n = b["noise"]
        a = b["assets"]

        lines.append(f"- **原文件**：`{b['source_filename']}`（{b['size_mb']} MB）→ 拟输出：`{b['proposed_filename']}`")
        lines.append(f"- **书名**：`{m['raw_titles']}` → **`{m['proposed_title']}`**")
        if m["title_issues"]:
            lines.append(f"  - 提示：{'；'.join(m['title_issues'])}")
        lines.append(f"- **作者**：`{m['raw_creators']}` → **`{m['proposed_creators']}`**")
        if m["creator_issues"]:
            lines.append(f"  - 提示：{'；'.join(m['creator_issues'])}")
        if m["description_issues"]:
            lines.append(f"- **简介问题**：{'；'.join(m['description_issues'])}")
        if not m["has_cover"]:
            lines.append("- ⚠️ **缺少封面图**：OPF 中未检测到封面声明")

        if s["auto_drop_items"]:
            drop_desc = ", ".join(
                f"#{x['spine_index']} `{os.path.basename(x['zip_path'])}` ({x['char_count']}字: {x['reason']})"
                for x in s["auto_drop_items"]
            )
            lines.append(f"- **拟自动剔除杂章（{s['auto_drop_count']}）**：{drop_desc}")
        if s["review_keep_items"]:
            keep_desc = ", ".join(
                f"#{x['spine_index']} `{os.path.basename(x['zip_path'])}` ({x['char_count']}字: {x['toc_title'] or x['first_heading'] or x['preview'][:20]})"
                for x in s["review_keep_items"]
            )
            lines.append(f"- **默认保留待确认页（{s['review_keep_count']}）**：{keep_desc}")
        if s["oversized_chapters"]:
            for oc in s["oversized_chapters"]:
                split_hint = ""
                if oc.get("recommended_split_tags"):
                    split_hint = f"，可按 `{oc['recommended_split_tags']}` 无损拆章"
                lines.append(
                    f"- ⚠️ **超长单章**：#{oc['spine_index']} `{os.path.basename(oc['zip_path'])}` "
                    f"共 {oc['char_count']} 字（内部含 {oc['internal_headings_count']} 个 h1-h3 标题：{oc['sample_headings']}{split_hint}）"
                )
        if im["footnote_icon_count"] > 0:
            lines.append(
                f"- **脚注/装饰行内图（{im['footnote_icon_count']} 处，拟转 `<sup>[注]</sup>`）**："
                f"示例 `{im['footnote_icon_samples'][0]['src']}`"
            )
        if im["inline_char_warning_count"] > 0:
            u_glyphs = im.get("unique_glyphs") or []
            lines.append(
                f"- ⚠️ **疑似生僻字/符号行内图（共 {im['inline_char_warning_count']} 处，去重 {len(u_glyphs)} 种，严禁自动删除）**："
            )
            for ug in u_glyphs[:10]:
                dim_s = f"{ug['dimensions'][0]}×{ug['dimensions'][1]}px" if ug.get("dimensions") else "未知尺寸"
                exp_s = f"，预览图 `{ug['export_path']}`" if ug.get("export_path") else ""
                ctx_s = ug["contexts"][0] if ug.get("contexts") else ""
                lines.append(
                    f"  - `{ug['image_zip_path']}`（{ug['count']} 次，{dim_s}，class=`{ug['class']}`{exp_s}）：「{ctx_s}」"
                )
            if len(u_glyphs) > 10:
                lines.append(f"  - …其余 {len(u_glyphs) - 10} 种见 `clean-plan.json` 的 `glyph_candidates`")
        if n["boundary_watermarks"]:
            lines.append(f"- **边界水印命中（{len(n['boundary_watermarks'])} 处）**：")
            for w in n["boundary_watermarks"][:4]:
                lines.append(f"  - #{w['spine_index']} ({w['para_position']}): 「{w['text']}」")
        if b.get("quality", {}).get("flags"):
            mark = "⛔ 建议不要导入" if b["quality"]["recommend_skip"] else "质量提醒"
            lines.append(f"- **{mark}**：{'；'.join(b['quality']['flags'])}")
        if b.get("missing_refs"):
            lines.append(
                f"- ⚠️ **清单引用缺失文件（{len(b['missing_refs'])} 处，拟清理引用）**："
                + ", ".join(f"`{x['href']}`" for x in b["missing_refs"])
            )
        if b.get("orphan_promo"):
            lines.append(
                f"- **游离推广页（{len(b['orphan_promo'])} 个，不在阅读顺序内，拟剔除）**："
                + ", ".join(f"`{os.path.basename(x['zip_path'])}`" for x in b["orphan_promo"])
            )
        if a["font_count"] > 0:
            lines.append(f"- **内嵌字体瘦身**：{a['font_count']} 个字体文件，合计 {a['font_total_mb']} MB（拟剥离）")
        if n["vertical_css"] or n["non_utf8_files"] or a["exceeds_psyber_img_limit"]:
            flags = []
            if n["vertical_css"]:
                flags.append("含竖排 CSS")
            if n["non_utf8_files"]:
                flags.append(f"非 UTF-8 文件 {len(n['non_utf8_files'])} 个")
            if a["exceeds_psyber_img_limit"]:
                flags.append(f"插图数 {a['image_count']} 超出 Psyber 200 张上限")
            lines.append(f"- **兼容性提醒**：{'；'.join(flags)}")
        lines.append("")

    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only EPUB diagnostic scanner for Psyber bookshelf.")
    parser.add_argument("input", help="Path to an .epub file or directory containing .epub files")
    parser.add_argument("--out-dir", default="./epub-inspect-out", help="Directory for report and plan JSON")
    args = parser.parse_args()

    in_path = Path(args.input).expanduser().resolve()
    if not in_path.exists():
        print(f"Error: path not found: {in_path}", file=sys.stderr)
        return 1

    if in_path.is_file():
        epubs = [in_path]
    else:
        epubs = sorted(p for p in in_path.iterdir() if p.is_file() and p.suffix.lower() == ".epub")

    if not epubs:
        print(f"Error: no .epub files found in {in_path}", file=sys.stderr)
        return 1

    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    glyph_root_dir = out_dir / "glyphs"

    reports = [inspect_single_epub(p, glyph_root_dir=glyph_root_dir) for p in epubs]

    # Build clean-plan.json
    plan = {
        "schema_version": 2,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "books": [
            {
                "source_path": r["source_path"],
                "source_filename": r["source_filename"],
                **(r["plan_defaults"] if not r.get("error") else {"enabled": False, "error": r["error"]}),
            }
            for r in reports
        ],
    }

    plan_path = out_dir / "clean-plan.json"
    report_path = out_dir / "inspect-report.md"
    raw_path = out_dir / "inspect-raw.json"

    plan_path.write_text(json.dumps(plan, ensure_ascii=False, indent=2), encoding="utf-8")
    sample_lines = [
        "# 抽检样本（供 agent 阅读判断文字质量）",
        "",
        "每本书取前/中/后三处正文节选。逐本判断：错别字与 OCR 错误密度、语句是否通顺、",
        "繁简是否混排、段落是否重复错乱。结论分 优 / 良 / 差；判「差」的列入建议不要导入，",
        "并把 clean-plan.json 中该书 enabled 改为 false。注意：刻意的错别字（如《献给阿尔吉侬的花束》",
        "主角日记）、方言、意识流写法不算质量问题。",
        "",
    ]
    for idx, r in enumerate(reports, 1):
        if r.get("error"):
            continue
        sample_lines.append(f"## {idx}. {r['metadata']['proposed_title']}")
        sample_lines.append("")
        for smp in r.get("spot_check_samples", []):
            sample_lines.append(f"### 样本（第 {smp['spine_index']} 章 {smp['chapter_title']}）")
            sample_lines.append("")
            sample_lines.append(smp["excerpt"])
            sample_lines.append("")
    (out_dir / "spot-check-samples.md").write_text("\n".join(sample_lines), encoding="utf-8")
    raw_path.write_text(json.dumps(reports, ensure_ascii=False, indent=2), encoding="utf-8")
    report_path.write_text(render_markdown_report(reports, in_path.name), encoding="utf-8")

    print(f"Scanned {len(reports)} EPUB(s).")
    print(f"  Report:  {report_path}")
    print(f"  Plan:    {plan_path}")
    print(f"  Raw:     {raw_path}")
    print(f"  Samples: {out_dir / 'spot-check-samples.md'}")
    if glyph_root_dir.exists() and any(glyph_root_dir.iterdir()):
        print(f"  Glyphs:  {glyph_root_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
