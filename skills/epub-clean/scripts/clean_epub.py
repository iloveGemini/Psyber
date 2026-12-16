#!/usr/bin/env python3
"""
Phase 2: Plan-driven lossless EPUB cleaner & repacker for Psyber bookshelf.
Zero third-party dependencies (Python 3 stdlib only).

Guarantees:
  - Source files are NEVER modified.
  - Only cleans rules explicitly confirmed in clean-plan.json.
  - Preserves inline rare-character / symbol images (never auto-deletes them).
  - Standard EPUB ZIP layout: mimetype first with ZIP_STORED, rest ZIP_DEFLATED.
  - Mandatory body text integrity gate: aborts output if kept body text loses
    unexpected characters beyond explicitly removed boundary watermarks.

Usage:
  python3 clean_epub.py --plan <clean-plan.json> --out-dir <clean_output_dir>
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
from pathlib import Path
from typing import Any
from urllib.parse import unquote

# Import shared constants/helpers from sibling inspect_epub.py
SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from inspect_epub import (  # noqa: E402
    BOUNDARY_WATERMARK_RE,
    DEFAULT_MAX_DROPPED_CHAPTER_CHARS,
    FONT_EXTS,
    FOOTNOTE_ICON_ALT_RE,
    FOOTNOTE_ICON_CLASS_RE,
    FOOTNOTE_ICON_SRC_RE,
    INLINE_CHAR_CLASS_RE,
    SpineHtmlInspector,
    compute_promo_char_ratio,
    decode_bytes,
    is_boundary_watermark_paragraph,
    is_toc_like_page,
    norm_zip_path,
    recommend_split_tags,
    resolve_href,
    strip_ns,
)

VOID_HTML_TAGS = frozenset(
    {
        "area", "base", "br", "col", "embed", "hr", "img", "input",
        "link", "meta", "param", "source", "track", "wbr", "image",
    }
)

# ── Text extraction for lossless integrity verification ──────────────────────


def extract_plain_nonws_text(xhtml: str) -> str:
    body_m = re.search(r"<body\b[^>]*>([\s\S]*?)</body>", xhtml, re.I)
    body = body_m.group(1) if body_m else xhtml
    body = re.sub(r"<!--[\s\S]*?-->", "", body)
    body = re.sub(r"<script\b[^>]*>[\s\S]*?</script>", "", body, flags=re.I)
    body = re.sub(r"<style\b[^>]*>[\s\S]*?</style>", "", body, flags=re.I)
    plain = html.unescape(re.sub(r"<[^>]+>", "", body))
    return re.sub(r"\s+", "", plain)


# ── XHTML cleaning transforms (strictly scoped) ──────────────────────────────


def parse_tag_attrs(attr_str: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for m in re.finditer(r'([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\')', attr_str):
        attrs[m.group(1).lower()] = html.unescape(m.group(2) if m.group(2) is not None else m.group(3) or "")
    return attrs


def is_safe_footnote_icon(attrs: dict[str, str], inside_note_anchor: bool = False) -> bool:
    cls = attrs.get("class", "")
    src = attrs.get("src", "")
    alt = attrs.get("alt", "")
    if INLINE_CHAR_CLASS_RE.search(cls):
        return False
    return bool(
        inside_note_anchor
        or FOOTNOTE_ICON_CLASS_RE.search(cls)
        or FOOTNOTE_ICON_SRC_RE.search(src)
        or (alt and FOOTNOTE_ICON_ALT_RE.match(alt.strip()))
    )


def replace_footnote_icons_in_xhtml(xhtml: str, replacement: str) -> tuple[str, int]:
    count = 0

    # 1. Anchor-wrapped footnote icons: <a ...><img .../></a> where <a> is a note link
    def repl_note_anchor(m: re.Match[str]) -> str:
        nonlocal count
        a_attrs = parse_tag_attrs(m.group(1))
        inner = m.group(2)
        a_cls = a_attrs.get("class", "")
        a_etype = a_attrs.get("epub:type", "")
        a_href = a_attrs.get("href", "")
        is_note_a = bool(
            FOOTNOTE_ICON_CLASS_RE.search(a_cls)
            or "noteref" in a_etype.lower()
            or "footnote" in a_href.lower()
            or "note" in a_cls.lower()
        )
        if not is_note_a:
            return m.group(0)
        # Only replace if inner contains an img and no substantive text
        img_m = re.search(r"<img\b([^>]*?)/?>", inner, re.I)
        if not img_m:
            return m.group(0)
        text_only = re.sub(r"<[^>]+>", "", inner).strip()
        if text_only:
            return m.group(0)
        img_attrs = parse_tag_attrs(img_m.group(1))
        if is_safe_footnote_icon(img_attrs, inside_note_anchor=True):
            count += 1
            # Preserve the footnote link; swap icon for text (strip nested <sup>)
            label = re.sub(r"</?sup\b[^>]*>", "", replacement)
            return f"<a{m.group(1)}>{label}</a>"
        return m.group(0)

    out = re.sub(r"<a\b([^>]*)>([\s\S]*?)</a>", repl_note_anchor, xhtml, flags=re.I)

    # 2. Standalone footnote icon <img> inside <p>
    def repl_standalone_img(m: re.Match[str]) -> str:
        nonlocal count
        attrs = parse_tag_attrs(m.group(1))
        if is_safe_footnote_icon(attrs, inside_note_anchor=False):
            count += 1
            return replacement
        return m.group(0)

    out = re.sub(r"<img\b([^>]*?)/?>", repl_standalone_img, out, flags=re.I)
    return out, count


def apply_glyph_replacements_in_xhtml(
    xhtml: str,
    chapter_zip_path: str,
    glyph_map_lower: dict[str, str],
) -> tuple[str, int, int, int, set[str]]:
    """
    Apply user-confirmed glyph_replacements to <img> tags in a chapter.
    Supported values:
      - "<Unicode text>" (1..16 chars): replace <img> with escaped text
      - "__mark_inline__": keep <img>, ensure class includes kindle-cn-inline-character
      - "" / "__keep__": leave untouched
    Returns (new_xhtml, replaced_count, added_nonws_chars, marked_inline_count, replaced_img_zip_paths_lower).
    """
    if not glyph_map_lower:
        return xhtml, 0, 0, 0, set()

    replaced_cnt = 0
    added_chars = 0
    marked_cnt = 0
    replaced_paths: set[str] = set()

    def repl_img(m: re.Match[str]) -> str:
        nonlocal replaced_cnt, added_chars, marked_cnt
        full_tag = m.group(0)
        attr_str = m.group(1)
        attrs = parse_tag_attrs(attr_str)
        src = attrs.get("src", "").strip()
        if not src:
            return full_tag
        target_zp = resolve_href(chapter_zip_path, src).lower()
        val = glyph_map_lower.get(target_zp)
        if not val or val == "__keep__":
            return full_tag
        if val == "__mark_inline__":
            cls = attrs.get("class", "")
            if "kindle-cn-inline-character" in cls.lower():
                return full_tag
            marked_cnt += 1
            if re.search(r'\bclass\s*=\s*(?:"[^"]*"|\'[^\']*\')', full_tag, re.I):
                return re.sub(
                    r'(\bclass\s*=\s*)(["\'])([^"\']*)\2',
                    lambda cm: f"{cm.group(1)}{cm.group(2)}{(cm.group(3) + ' kindle-cn-inline-character').strip()}{cm.group(2)}",
                    full_tag,
                    count=1,
                    flags=re.I,
                )
            return re.sub(r"\s*/?>$", lambda em: f' class="kindle-cn-inline-character"{em.group(0)}', full_tag, count=1)

        # Real Unicode replacement
        replaced_cnt += 1
        added_chars += len(re.sub(r"\s+", "", val))
        replaced_paths.add(target_zp)
        return html.escape(val)

    out = re.sub(r"<img\b([^>]*?)/?>", repl_img, xhtml, flags=re.I)
    return out, replaced_cnt, added_chars, marked_cnt, replaced_paths


def clean_boundary_watermarks_and_empty_p(
    xhtml: str,
    strip_watermarks: bool,
    strip_empty_p: bool,
) -> tuple[str, int, int, int]:
    """
    Returns (cleaned_xhtml, removed_watermark_count, removed_watermark_chars, removed_empty_p_count).
    Watermark removal is strictly limited to the first 2 and last 2 <p> elements of the file.
    """
    p_matches = list(re.finditer(r"<p\b[^>]*>[\s\S]*?</p>", xhtml, flags=re.I))
    if not p_matches:
        return xhtml, 0, 0, 0

    total_p = len(p_matches)
    edge_set = set(range(min(2, total_p))) | set(range(max(0, total_p - 2), total_p))

    removed_wm = 0
    removed_wm_chars = 0
    removed_empty = 0

    pieces: list[str] = []
    last_end = 0
    for idx, m in enumerate(p_matches):
        pieces.append(xhtml[last_end : m.start()])
        block = m.group(0)
        has_img = bool(re.search(r"<(?:img|image|svg)\b", block, re.I))
        plain = html.unescape(re.sub(r"<[^>]+>", "", block))
        plain_stripped = re.sub(r"\s+", " ", plain).strip()
        plain_nonws = re.sub(r"\s+", "", plain)

        if strip_empty_p and not plain_stripped and not has_img:
            removed_empty += 1
        elif (
            strip_watermarks
            and idx in edge_set
            and not has_img
            and is_boundary_watermark_paragraph(plain_stripped)
        ):
            removed_wm += 1
            removed_wm_chars += len(plain_nonws)
        else:
            pieces.append(block)
        last_end = m.end()

    pieces.append(xhtml[last_end:])
    return "".join(pieces), removed_wm, removed_wm_chars, removed_empty


# ── Optional lossless heading-based chapter splitting ────────────────────────

TAG_TOKEN_RE = re.compile(
    r"<!--[\s\S]*?-->"
    r"|<!\[CDATA\[[\s\S]*?\]\]>"
    r"|<script\b[^>]*>[\s\S]*?</script>"
    r"|<style\b[^>]*>[\s\S]*?</style>"
    r"|<(/?)([a-zA-Z][a-zA-Z0-9:_-]*)(\b[^>]*?)(/?)>",
    re.I,
)


def _slice_has_body_prose_or_media(raw_slice: str, ignore_headings: bool = False) -> bool:
    s = re.sub(r"<!--[\s\S]*?-->", "", raw_slice)
    if re.search(r"<(?:img|image|svg)\b", s, re.I):
        return True
    if ignore_headings:
        s = re.sub(r"<h[1-6]\b[^>]*>[\s\S]*?</h[1-6]>", "", s, flags=re.I)
    txt = html.unescape(re.sub(r"<[^>]+>", "", s))
    return bool(re.sub(r"\s+", "", txt))


def split_xhtml_by_headings(xhtml: str, split_tags: list[str]) -> list[dict[str, Any]]:
    """
    Losslessly split an oversized XHTML document along existing heading tags (e.g. ['h1'] or ['h2', 'h3']).
    Tracks open container tags (like <div class="calibre2">) so every split piece is valid XHTML.
    Merges empty preamble or consecutive parent+child headings (e.g. <h2>第一部</h2><h3>一</h3>) so no empty chapter is emitted.
    Verifies exact 0-char difference against source body text.
    """
    target_tags = {t.lower().strip() for t in split_tags if t.lower().strip() in ("h1", "h2", "h3")}
    if not target_tags:
        return []

    body_open_m = re.search(r"<body\b[^>]*>", xhtml, re.I)
    body_close_m = None
    for m in re.finditer(r"</body>", xhtml, re.I):
        body_close_m = m
    if not body_open_m or not body_close_m or body_close_m.start() <= body_open_m.end():
        return []

    head_prefix = xhtml[: body_open_m.end()]
    body_inner = xhtml[body_open_m.end() : body_close_m.start()]
    tail_suffix = xhtml[body_close_m.start() :]

    open_stack: list[tuple[str, str]] = []
    split_points: list[tuple[int, list[tuple[str, str]]]] = []

    for m in TAG_TOKEN_RE.finditer(body_inner):
        tag_name = m.group(2)
        if not tag_name:
            continue  # comment / script / style / CDATA
        t_low = tag_name.lower()
        is_close = bool(m.group(1))
        is_self_close = bool(m.group(4)) or t_low in VOID_HTML_TAGS

        if not is_close:
            if t_low in target_tags:
                split_points.append((m.start(), list(open_stack)))
            if not is_self_close:
                open_stack.append((t_low, m.group(0)))
        else:
            # Pop matching tag from stack
            for i in range(len(open_stack) - 1, -1, -1):
                if open_stack[i][0] == t_low:
                    del open_stack[i:]
                    break

    if len(split_points) < 2:
        return []

    # Build raw boundary list: (offset, stack_at_offset)
    boundaries: list[tuple[int, list[tuple[str, str]]]] = [(0, [])]
    for off, st in split_points:
        if off > boundaries[-1][0]:
            boundaries.append((off, st))
    boundaries.append((len(body_inner), list(open_stack)))

    # Convert to segments: [start_off, end_off, start_stack, end_stack]
    segments: list[list[Any]] = []
    for i in range(len(boundaries) - 1):
        s_off, s_st = boundaries[i]
        e_off, e_st = boundaries[i + 1]
        segments.append([s_off, e_off, s_st, e_st])

    # Merge empty preamble (segment 0 before first heading) into segment 1
    if len(segments) >= 2:
        seg0_raw = body_inner[segments[0][0] : segments[0][1]]
        if not _slice_has_body_prose_or_media(seg0_raw, ignore_headings=False):
            segments[1][0] = segments[0][0]
            segments[1][2] = segments[0][2]
            segments.pop(0)

    # Merge heading-only segments (e.g. <h2>第一部</h2> immediately followed by <h3>一</h3>) into the following segment
    merged: list[list[Any]] = []
    idx = 0
    while idx < len(segments):
        cur = segments[idx]
        while idx + 1 < len(segments) and not _slice_has_body_prose_or_media(
            body_inner[cur[0] : cur[1]], ignore_headings=True
        ):
            nxt = segments[idx + 1]
            cur = [cur[0], nxt[1], cur[2], nxt[3]]
            idx += 1
        merged.append(cur)
        idx += 1

    if len(merged) < 2:
        return []

    parts: list[dict[str, Any]] = []
    for seg in merged:
        s_off, e_off, s_st, e_st = seg
        raw_slice = body_inner[s_off:e_off]
        reopen = "".join(open_tag for _, open_tag in s_st)
        close = "".join(f"</{tag}>" for tag, _ in reversed(e_st))
        part_xhtml = head_prefix + reopen + raw_slice + close + tail_suffix
        ids = set(re.findall(r'\bid\s*=\s*["\']([^"\']+)["\']', raw_slice, re.I))
        hm = re.search(r"<h[1-3]\b[^>]*>([\s\S]*?)</h[1-3]>", raw_slice, re.I)
        title = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", hm.group(1)))).strip() if hm else ""
        parts.append({"xhtml": part_xhtml, "ids": ids, "title": title})

    # Strict 0-char lossless verification on the split itself
    orig_chars = len(extract_plain_nonws_text(xhtml))
    split_chars = sum(len(extract_plain_nonws_text(p["xhtml"])) for p in parts)
    if split_chars != orig_chars:
        raise ValueError(f"拆章字符守恒校验失败：拆前 {orig_chars} 字，拆后合计 {split_chars} 字")

    return parts


def make_relative_href(from_zip_path: str, to_zip_path: str) -> str:
    from_dir = os.path.dirname(from_zip_path)
    rel = os.path.relpath(to_zip_path, from_dir or ".").replace("\\", "/")
    return rel


def redirect_href_for_splits(
    doc_zip_path: str,
    raw_href: str,
    split_redirects: dict[str, dict[str, Any]],
) -> str:
    if not raw_href or not split_redirects:
        return raw_href
    if re.match(r"^(?:https?:|mailto:|data:|javascript:|#)", raw_href, re.I):
        return raw_href
    parts = raw_href.split("#", 1)
    path_part = parts[0]
    frag = parts[1] if len(parts) > 1 else ""
    target_zp = resolve_href(doc_zip_path, path_part).lower()
    info = split_redirects.get(target_zp)
    if not info:
        return raw_href
    new_zp = info["fragments"].get(frag, info["default"]) if frag else info["default"]
    rel = make_relative_href(doc_zip_path, new_zp)
    return f"{rel}#{frag}" if frag else rel


def rewrite_links_in_xhtml(xhtml: str, doc_zip_path: str, split_redirects: dict[str, dict[str, Any]]) -> str:
    if not split_redirects:
        return xhtml
    def repl_href(m: re.Match[str]) -> str:
        prefix, quote, val = m.group(1), m.group(2), m.group(3)
        new_val = redirect_href_for_splits(doc_zip_path, val, split_redirects)
        return f"{prefix}{quote}{new_val}{quote}"
    return re.sub(r'(\bhref\s*=\s*)(["\'])([^"\']+)\2', repl_href, xhtml, flags=re.I)


def rewrite_ncx_links(ncx_xml: str, ncx_zip_path: str, split_redirects: dict[str, dict[str, Any]]) -> str:
    if not split_redirects:
        return ncx_xml
    def repl_src(m: re.Match[str]) -> str:
        prefix, quote, val = m.group(1), m.group(2), m.group(3)
        new_val = redirect_href_for_splits(ncx_zip_path, val, split_redirects)
        return f"{prefix}{quote}{new_val}{quote}"
    return re.sub(r'(<content\b[^>]*\bsrc\s*=\s*)(["\'])([^"\']+)\2', repl_src, ncx_xml, flags=re.I)


# ── OPF & TOC rewriting ──────────────────────────────────────────────────────


def clean_description_text(raw: str) -> str:
    plain = html.unescape(re.sub(r"<[^>]+>", "\n", raw))
    lines = [re.sub(r"\s+", " ", ln).strip() for ln in plain.splitlines()]
    kept: list[str] = []
    for ln in lines:
        if not ln:
            continue
        if re.match(r"^(?:内容简介|编辑推荐|媒体推荐|【编辑推荐】|【内容简介】)[\s·•:：]*$", ln):
            continue
        if ln.startswith(("⭐", "★", "◆")):
            continue
        kept.append(ln)
    return "\n".join(kept)[:1500]


def rewrite_opf(
    opf_xml: str,
    clean_title: str,
    clean_creators: list[str],
    clean_desc: bool,
    dropped_idrefs: set[str],
    dropped_item_ids: set[str],
    opf_path: str = "",
    dropped_paths: set[str] | None = None,
    existing_paths: set[str] | None = None,
    split_item_replacements: dict[str, list[dict[str, str]]] | None = None,
    split_redirects: dict[str, dict[str, Any]] | None = None,
) -> str:
    out = opf_xml
    split_item_replacements = split_item_replacements or {}
    split_redirects = split_redirects or {}

    # 1. Replace <dc:title> (collapse multiple dc:title into one clean title)
    escaped_title = html.escape(clean_title)
    title_re = re.compile(r"<(?:[a-z0-9_-]+:)?title\b[^>]*>[\s\S]*?</(?:[a-z0-9_-]+:)?title>", re.I)
    title_matches = list(title_re.finditer(out))
    if title_matches:
        first = True
        def repl_title(_: re.Match[str]) -> str:
            nonlocal first
            if first:
                first = False
                return f"<dc:title>{escaped_title}</dc:title>"
            return ""
        out = title_re.sub(repl_title, out)

    # 2. Replace <dc:creator>
    if clean_creators:
        creator_re = re.compile(r"<(?:[a-z0-9_-]+:)?creator\b[^>]*>[\s\S]*?</(?:[a-z0-9_-]+:)?creator>", re.I)
        creator_tags = "\n    ".join(f"<dc:creator>{html.escape(c)}</dc:creator>" for c in clean_creators)
        first_c = True
        def repl_creator(_: re.Match[str]) -> str:
            nonlocal first_c
            if first_c:
                first_c = False
                return creator_tags
            return ""
        if creator_re.search(out):
            out = creator_re.sub(repl_creator, out)

    # 3. Clean <dc:description> if requested
    if clean_desc:
        desc_re = re.compile(r"(<(?:[a-z0-9_-]+:)?description\b[^>]*>)([\s\S]*?)(</(?:[a-z0-9_-]+:)?description>)", re.I)
        def repl_desc(m: re.Match[str]) -> str:
            cleaned = clean_description_text(m.group(2))
            return f"{m.group(1)}{html.escape(cleaned)}{m.group(3)}"
        out = desc_re.sub(repl_desc, out, count=1)

    # 4. Update <itemref> in <spine>: drop removed refs & expand split chapters in-place
    if dropped_idrefs or split_item_replacements:
        def repl_itemref(m: re.Match[str]) -> str:
            attrs = parse_tag_attrs(m.group(1))
            idref = attrs.get("idref", "")
            if idref in dropped_idrefs:
                return ""
            if idref in split_item_replacements:
                return "\n    ".join(f'<itemref idref="{html.escape(p["id"])}"/>' for p in split_item_replacements[idref])
            return m.group(0)
        out = re.sub(r"<itemref\b([^>]*?)/?>", repl_itemref, out, flags=re.I)

    # 5. Update <item> in <manifest>: drop removed items & expand split chapters in-place
    if dropped_item_ids or split_item_replacements:
        def repl_item(m: re.Match[str]) -> str:
            attrs = parse_tag_attrs(m.group(1))
            iid = attrs.get("id", "")
            if iid in split_item_replacements:
                mtype = attrs.get("media-type") or "application/xhtml+xml"
                return "\n    ".join(
                    f'<item id="{html.escape(p["id"])}" href="{html.escape(p["href"])}" media-type="{html.escape(mtype)}"/>'
                    for p in split_item_replacements[iid]
                )
            if iid in dropped_item_ids:
                return ""
            return m.group(0)
        out = re.sub(r"<item\b([^>]*?)/?>", repl_item, out, flags=re.I)

    # 6. Prune or redirect <guide> references
    if dropped_paths or existing_paths is not None or split_redirects:
        dropped_lower = {x.lower() for x in (dropped_paths or set())}
        existing_lower = {x.lower() for x in (existing_paths or set())}
        def repl_reference(m: re.Match[str]) -> str:
            attrs = parse_tag_attrs(m.group(1))
            href = attrs.get("href", "")
            if not href:
                return m.group(0)
            if split_redirects and opf_path:
                new_href = redirect_href_for_splits(opf_path, href, split_redirects)
                if new_href != href:
                    return re.sub(
                        r'(\bhref\s*=\s*)(["\'])([^"\']+)\2',
                        lambda hm: f"{hm.group(1)}{hm.group(2)}{new_href}{hm.group(2)}",
                        m.group(0),
                        count=1,
                        flags=re.I,
                    )
            target = resolve_href(opf_path, href) if opf_path else href.split("#")[0]
            if target in (dropped_paths or set()) or target.lower() in dropped_lower:
                return ""
            if existing_paths is not None and target not in existing_paths and target.lower() not in existing_lower:
                return ""
            return m.group(0)
        out = re.sub(r"<reference\b([^>]*?)/?>", repl_reference, out, flags=re.I)
        out = re.sub(r"<guide>\s*</guide>", "", out, flags=re.I)

    # Tidy excessive blank lines left by removals
    out = re.sub(r"\n{3,}", "\n\n", out)
    return out


def prune_nav_xhtml(nav_xml: str, nav_zip_path: str, dropped_paths: set[str]) -> str:
    def repl_li(m: re.Match[str]) -> str:
        blk = m.group(0)
        # Only prune leaf <li> (no nested <ol>)
        if re.search(r"<ol\b", blk, re.I):
            return blk
        am = re.search(r'<a\b[^>]*href=["\']([^"\']+)["\']', blk, re.I)
        if not am:
            return blk
        target = resolve_href(nav_zip_path, am.group(1))
        if target in dropped_paths or target.lower() in {p.lower() for p in dropped_paths}:
            return ""
        return blk
    return re.sub(r"<li\b[^>]*>(?:(?!</?li\b)[\s\S])*?</li>", repl_li, nav_xml, flags=re.I)


def prune_toc_ncx(ncx_xml: str, ncx_zip_path: str, dropped_paths: set[str]) -> str:
    dropped_lower = {p.lower() for p in dropped_paths}
    def repl_np(m: re.Match[str]) -> str:
        blk = m.group(0)
        # Only prune leaf navPoints (no nested navPoint)
        if len(re.findall(r"<navPoint\b", blk, re.I)) > 1:
            return blk
        cm = re.search(r'<content\b[^>]*src=["\']([^"\']+)["\']', blk, re.I)
        if not cm:
            return blk
        target = resolve_href(ncx_zip_path, cm.group(1))
        if target in dropped_paths or target.lower() in dropped_lower:
            return ""
        return blk
    return re.sub(r"<navPoint\b[^>]*>(?:(?!</?navPoint\b)[\s\S])*?</navPoint>", repl_np, ncx_xml, flags=re.I)


# ── Per-book execution ───────────────────────────────────────────────────────


def _is_dropped_chapter_safe_if_large(raw_html: str) -> bool:
    """Only allow auto-dropping a >1500-char spine doc without explicit allow_large_drop_indices
    if it is clearly a pure duplicate TOC page or dominated by promo text (>=55%)."""
    insp = SpineHtmlInspector()
    insp.feed(raw_html)
    full_text = re.sub(r"\s+", " ", "".join(insp.all_text_parts)).strip()
    char_count = len(full_text)
    sentence_punct = sum(full_text.count(c) for c in "。！？")
    first_h = insp.headings[0][1] if insp.headings else ""
    if is_toc_like_page(
        char_count=char_count,
        link_count=insp.link_count,
        link_chars=insp.link_chars,
        sentence_punct_count=sentence_punct,
        full_text=full_text,
        toc_title="",
        first_heading=first_h,
        near_edge=True,
    ):
        return True
    _, promo_ratio = compute_promo_char_ratio(insp.paragraphs, full_text, char_count)
    return promo_ratio >= 0.55


def _parse_split_requests(book_plan: dict[str, Any]) -> tuple[dict[int, list[str] | None], dict[str, list[str] | None]]:
    """Parse book_plan['split_oversized_chapters'] into (by_spine_idx, by_zip_path_lower)."""
    by_idx: dict[int, list[str] | None] = {}
    by_path: dict[str, list[str] | None] = {}
    for entry in book_plan.get("split_oversized_chapters") or []:
        if isinstance(entry, int):
            by_idx[entry] = None
        elif isinstance(entry, dict):
            tags = entry.get("split_tags")
            tags_norm = [str(t).lower().strip() for t in tags] if isinstance(tags, list) and tags else None
            if "spine_index" in entry and entry["spine_index"] is not None:
                by_idx[int(entry["spine_index"])] = tags_norm
            elif entry.get("zip_path"):
                by_path[norm_zip_path(str(entry["zip_path"])).lower()] = tags_norm
    return by_idx, by_path


def clean_single_book(book_plan: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    src_path = Path(book_plan["source_path"])
    out_filename = book_plan.get("output_filename") or src_path.name
    dst_path = out_dir / out_filename

    summary: dict[str, Any] = {
        "source_filename": src_path.name,
        "output_filename": out_filename,
        "status": "ok",
        "error": None,
        "src_size_mb": round(src_path.stat().st_size / (1024 * 1024), 2),
        "dst_size_mb": 0.0,
        "dropped_spine_count": 0,
        "stripped_fonts_count": 0,
        "replaced_footnote_icons": 0,
        "replaced_glyphs": 0,
        "marked_inline_glyphs": 0,
        "split_chapters_from": 0,
        "split_chapters_into": 0,
        "removed_watermarks": 0,
        "removed_empty_p": 0,
        "body_chars_before": 0,
        "body_chars_after": 0,
        "retention_ratio": 1.0,
    }

    if not book_plan.get("enabled", True):
        summary["status"] = "skipped"
        return summary

    if dst_path.resolve() == src_path.resolve():
        summary["status"] = "failed"
        summary["error"] = "安全拦截：输出路径与源文件路径相同，拒绝覆盖原件"
        return summary

    try:
        with zipfile.ZipFile(src_path, "r") as zin:
            names = zin.namelist()
            name_set = set(names)
            lower_map = {n.lower(): n for n in names}

            # Locate OPF
            opf_path = ""
            if "META-INF/container.xml" in name_set:
                container = ET.fromstring(zin.read("META-INF/container.xml"))
                for elem in container.iter():
                    if strip_ns(elem.tag) == "rootfile" and elem.attrib.get("full-path"):
                        opf_path = norm_zip_path(elem.attrib["full-path"])
                        break
            if not opf_path:
                opf_path = next((n for n in names if n.lower().endswith(".opf")), "")
            opf_actual = opf_path if opf_path in name_set else lower_map.get(opf_path.lower(), "")
            opf_xml, _ = decode_bytes(zin.read(opf_actual))
            opf_root = ET.fromstring(opf_xml.encode("utf-8"))

            manifest: dict[str, dict[str, str]] = {}
            spine_idrefs: list[str] = []
            cover_ids: set[str] = set()
            for elem in opf_root.iter():
                t = strip_ns(elem.tag)
                if t == "meta" and elem.attrib.get("name", "").lower() == "cover" and elem.attrib.get("content"):
                    cover_ids.add(elem.attrib["content"])
                elif t == "item":
                    iid = elem.attrib.get("id", "")
                    href = elem.attrib.get("href", "")
                    props = elem.attrib.get("properties", "")
                    if "cover-image" in props.split():
                        cover_ids.add(iid)
                    if iid and href:
                        manifest[iid] = {
                            "id": iid,
                            "href": href,
                            "zip_path": resolve_href(opf_actual, href),
                            "media_type": elem.attrib.get("media-type", ""),
                            "properties": props,
                        }
                elif t == "itemref":
                    if elem.attrib.get("linear", "yes").lower() != "no":
                        idref = elem.attrib.get("idref", "")
                        if idref:
                            spine_idrefs.append(idref)

            drop_indices = set(book_plan.get("drop_spine_indices") or [])
            allow_large_drop = set(book_plan.get("allow_large_drop_indices") or [])
            max_dropped_chars = int(book_plan.get("max_dropped_chapter_chars", DEFAULT_MAX_DROPPED_CHAPTER_CHARS))
            dropped_idrefs: set[str] = set()
            dropped_item_ids: set[str] = set()
            dropped_zip_paths: set[str] = set()
            kept_spine_entries: list[tuple[int, str, dict[str, str], str]] = []  # (si, idref, item, actual_zip_path)

            nav_paths: set[str] = set()
            ncx_paths: set[str] = set()

            for item in manifest.values():
                zp = item["zip_path"]
                actual = zp if zp in name_set else lower_map.get(zp.lower(), zp)
                if "nav" in item["properties"].split():
                    nav_paths.add(actual)
                if item["media_type"] == "application/x-dtbncx+xml" or item["href"].lower().endswith(".ncx"):
                    ncx_paths.add(actual)
                if book_plan.get("strip_fonts") and actual.lower().endswith(FONT_EXTS):
                    dropped_item_ids.add(item["id"])
                    dropped_zip_paths.add(actual)
                    summary["stripped_fonts_count"] += 1

            # Drop manifest items whose files are missing from the zip
            if book_plan.get("drop_missing_refs", True):
                for item in manifest.values():
                    zp = item["zip_path"]
                    if zp not in name_set and zp.lower() not in lower_map:
                        dropped_item_ids.add(item["id"])
                        dropped_zip_paths.add(zp)
                        summary["dropped_missing_refs"] = summary.get("dropped_missing_refs", 0) + 1
            # Drop orphan promo docs identified during inspection
            orphan_paths = set(book_plan.get("drop_orphan_promo_paths") or [])
            if orphan_paths:
                for item in manifest.values():
                    zp = item["zip_path"]
                    actual = zp if zp in name_set else lower_map.get(zp.lower(), zp)
                    if actual in orphan_paths or zp in orphan_paths:
                        dropped_item_ids.add(item["id"])
                        dropped_zip_paths.add(actual)
                        summary["dropped_orphan_promo"] = summary.get("dropped_orphan_promo", 0) + 1

            # Hard guard against accidentally dropping a substantive body chapter (e.g. Epilogue)
            for si, idref in enumerate(spine_idrefs):
                item = manifest.get(idref)
                if not item:
                    continue
                zp = item["zip_path"]
                actual = zp if zp in name_set else lower_map.get(zp.lower(), zp)
                if si in drop_indices or idref in dropped_item_ids:
                    if actual in name_set and si not in allow_large_drop and actual not in nav_paths:
                        raw_drop_html, _ = decode_bytes(zin.read(actual))
                        drop_chars = len(extract_plain_nonws_text(raw_drop_html))
                        if drop_chars > max_dropped_chars and not _is_dropped_chapter_safe_if_large(raw_drop_html):
                            summary["status"] = "failed_drop_guard"
                            summary["error"] = (
                                f"大章误删门禁拦截：拟删除的 #{si} `{actual}` 含 {drop_chars} 字"
                                f"（超过上限 {max_dropped_chars} 字且非纯目录/纯推广页）；"
                                f"请核对是否误删正文，确需删除请将 {si} 加入 allow_large_drop_indices"
                            )
                            return summary
                    dropped_idrefs.add(idref)
                    # Keep nav file in manifest if it's the EPUB3 navigation doc, only remove from spine
                    if actual not in nav_paths:
                        dropped_item_ids.add(item["id"])
                        dropped_zip_paths.add(actual)
                    summary["dropped_spine_count"] += 1
                else:
                    kept_spine_entries.append((si, idref, item, actual))

            # Also drop any unreferenced font files in zip if strip_fonts
            if book_plan.get("strip_fonts"):
                for n in names:
                    if n.lower().endswith(FONT_EXTS) and n not in dropped_zip_paths:
                        dropped_zip_paths.add(n)
                        summary["stripped_fonts_count"] += 1

            # Validate glyph_replacements map
            raw_glyph_map = book_plan.get("glyph_replacements") or {}
            glyph_map_lower: dict[str, str] = {}
            for k, v in raw_glyph_map.items():
                if not isinstance(v, str):
                    continue
                vv = v.strip()
                if not vv or vv == "__keep__":
                    continue
                if vv != "__mark_inline__" and len(vv) > 48:
                    summary["status"] = "failed"
                    summary["error"] = f"glyph_replacements 值过长（>48字），拒绝写入：{k} -> {vv[:24]}"
                    return summary
                glyph_map_lower[norm_zip_path(str(k)).lower()] = vv

            split_by_idx, split_by_path = _parse_split_requests(book_plan)

            # Process kept spine files in memory before writing so integrity gate runs first
            modified_files: dict[str, bytes] = {}
            added_files: dict[str, bytes] = {}
            split_item_replacements: dict[str, list[dict[str, str]]] = {}
            split_redirects: dict[str, dict[str, Any]] = {}
            used_manifest_ids = set(manifest.keys())
            used_zip_paths_lower = {n.lower() for n in names}

            total_before_chars = 0
            total_after_chars = 0
            total_wm_chars = 0
            total_added_glyph_chars = 0
            replaced_glyph_img_paths_lower: set[str] = set()
            fn_replacement = book_plan.get("footnote_replacement", "<sup>[注]</sup>")

            # Keep track of decoded cleaned HTML for kept chapters (needed for link rewriting & orphan glyph check)
            cleaned_docs: dict[str, str] = {}

            for si, idref, item, actual in kept_spine_entries:
                if actual not in name_set:
                    continue
                raw_html, _ = decode_bytes(zin.read(actual))
                before_chars = len(extract_plain_nonws_text(raw_html))
                cleaned_html = raw_html

                if book_plan.get("replace_footnote_icons"):
                    cleaned_html, fn_cnt = replace_footnote_icons_in_xhtml(cleaned_html, fn_replacement)
                    summary["replaced_footnote_icons"] += fn_cnt

                if glyph_map_lower:
                    cleaned_html, g_cnt, g_added, g_marked, g_paths = apply_glyph_replacements_in_xhtml(
                        cleaned_html, actual, glyph_map_lower
                    )
                    summary["replaced_glyphs"] += g_cnt
                    summary["marked_inline_glyphs"] += g_marked
                    total_added_glyph_chars += g_added
                    replaced_glyph_img_paths_lower.update(g_paths)

                cleaned_html, wm_cnt, wm_chars, empty_cnt = clean_boundary_watermarks_and_empty_p(
                    cleaned_html,
                    strip_watermarks=bool(book_plan.get("strip_boundary_watermarks")),
                    strip_empty_p=bool(book_plan.get("strip_empty_paragraphs")),
                )
                summary["removed_watermarks"] += wm_cnt
                summary["removed_empty_p"] += empty_cnt
                total_wm_chars += wm_chars

                # Optional P2 lossless heading split
                req_split = (si in split_by_idx) or (actual.lower() in split_by_path)
                if req_split:
                    req_tags = split_by_idx.get(si) if si in split_by_idx else split_by_path.get(actual.lower())
                    if not req_tags:
                        insp_h = SpineHtmlInspector()
                        insp_h.feed(cleaned_html)
                        hc: dict[str, int] = {}
                        for htag, _ in insp_h.headings:
                            hc[htag] = hc.get(htag, 0) + 1
                        req_tags = recommend_split_tags(hc)
                    parts = split_xhtml_by_headings(cleaned_html, req_tags or [])
                    if len(parts) >= 2:
                        base_dir = os.path.dirname(actual)
                        stem, ext = os.path.splitext(os.path.basename(actual))
                        new_items_meta: list[dict[str, str]] = []
                        frag_map: dict[str, str] = {}
                        after_split_chars = 0
                        for p_idx, part in enumerate(parts, 1):
                            # Pick unique zip path
                            cand_name = f"{stem}_part{p_idx:02d}{ext or '.xhtml'}"
                            cand_zp = f"{base_dir}/{cand_name}" if base_dir else cand_name
                            suf = 1
                            while cand_zp.lower() in used_zip_paths_lower:
                                cand_name = f"{stem}_part{p_idx:02d}_{suf}{ext or '.xhtml'}"
                                cand_zp = f"{base_dir}/{cand_name}" if base_dir else cand_name
                                suf += 1
                            used_zip_paths_lower.add(cand_zp.lower())

                            # Pick unique manifest id
                            cand_id = f"{idref}_p{p_idx:02d}"
                            id_suf = 1
                            while cand_id in used_manifest_ids:
                                cand_id = f"{idref}_p{p_idx:02d}_{id_suf}"
                                id_suf += 1
                            used_manifest_ids.add(cand_id)

                            cand_href = make_relative_href(opf_actual, cand_zp)
                            new_items_meta.append({"id": cand_id, "href": cand_href, "zip_path": cand_zp})
                            cleaned_docs[cand_zp] = part["xhtml"]
                            after_split_chars += len(extract_plain_nonws_text(part["xhtml"]))
                            for fid in part["ids"]:
                                frag_map.setdefault(fid, cand_zp)

                        split_item_replacements[idref] = new_items_meta
                        split_redirects[actual.lower()] = {
                            "default": new_items_meta[0]["zip_path"],
                            "fragments": frag_map,
                        }
                        dropped_zip_paths.add(actual)
                        summary["split_chapters_from"] += 1
                        summary["split_chapters_into"] += len(parts)
                        total_before_chars += before_chars
                        total_after_chars += after_split_chars
                        continue

                after_chars = len(extract_plain_nonws_text(cleaned_html))
                total_before_chars += before_chars
                total_after_chars += after_chars
                cleaned_docs[actual] = cleaned_html

            # Integrity gate: expected_min = (before - explicit_wm_chars + added_glyph_chars) * min_ratio
            min_ratio = float(book_plan.get("min_body_retention_ratio", 0.995))
            expected_after = max(1, total_before_chars - total_wm_chars + total_added_glyph_chars)
            retention_ratio = min(1.0, total_after_chars / expected_after) if total_before_chars > 0 else 1.0
            summary["body_chars_before"] = total_before_chars
            summary["body_chars_after"] = total_after_chars
            summary["retention_ratio"] = round(retention_ratio, 5)

            if retention_ratio < min_ratio:
                summary["status"] = "failed_integrity"
                summary["error"] = (
                    f"正文无损门禁拦截：保留率 {retention_ratio:.4%} 低于阈值 {min_ratio:.2%} "
                    f"(清洗前 {total_before_chars} 字，扣除水印 {total_wm_chars} 字，生僻字还原 +{total_added_glyph_chars} 字，清洗后 {total_after_chars} 字)"
                )
                return summary

            # Rewrite cross-chapter links if any chapter was split, then encode into modified/added buffers
            for doc_zp, doc_html in cleaned_docs.items():
                if split_redirects:
                    doc_html = rewrite_links_in_xhtml(doc_html, doc_zp, split_redirects)
                    cleaned_docs[doc_zp] = doc_html
                encoded = doc_html.encode("utf-8")
                if doc_zp in name_set:
                    modified_files[doc_zp] = encoded
                else:
                    added_files[doc_zp] = encoded

            # Drop orphaned glyph image files that were 100% replaced with Unicode text
            if replaced_glyph_img_paths_lower:
                still_referenced_lower: set[str] = set()
                # Check all remaining XHTML/HTML docs (both modified/added and untouched non-spine docs)
                for doc_zp, doc_html in cleaned_docs.items():
                    for m_img in re.finditer(r'<img\b[^>]*\bsrc\s*=\s*["\']([^"\']+)["\']', doc_html, re.I):
                        still_referenced_lower.add(resolve_href(doc_zp, m_img.group(1)).lower())
                for n in names:
                    if n in dropped_zip_paths or n in cleaned_docs:
                        continue
                    if n.lower().endswith((".xhtml", ".html", ".htm")):
                        t_html, _ = decode_bytes(zin.read(n))
                        for m_img in re.finditer(r'<img\b[^>]*\bsrc\s*=\s*["\']([^"\']+)["\']', t_html, re.I):
                            still_referenced_lower.add(resolve_href(n, m_img.group(1)).lower())

                for item in manifest.values():
                    if item["id"] in cover_ids:
                        continue
                    zp = item["zip_path"]
                    actual = zp if zp in name_set else lower_map.get(zp.lower(), zp)
                    if actual.lower() in replaced_glyph_img_paths_lower and actual.lower() not in still_referenced_lower:
                        dropped_item_ids.add(item["id"])
                        dropped_zip_paths.add(actual)

            # Rewrite OPF & TOCs
            final_existing_paths = (name_set - dropped_zip_paths) | set(added_files.keys())
            new_opf = rewrite_opf(
                opf_xml=opf_xml,
                clean_title=book_plan.get("clean_title") or src_path.stem,
                clean_creators=book_plan.get("clean_creators") or [],
                clean_desc=bool(book_plan.get("clean_description")),
                dropped_idrefs=dropped_idrefs,
                dropped_item_ids=dropped_item_ids,
                opf_path=opf_actual,
                dropped_paths=dropped_zip_paths,
                existing_paths=final_existing_paths,
                split_item_replacements=split_item_replacements,
                split_redirects=split_redirects,
            )
            modified_files[opf_actual] = new_opf.encode("utf-8")

            if dropped_zip_paths or split_redirects:
                # Paths truly dropped (excluding split originals which are redirected instead of pruned)
                truly_dropped_paths = {p for p in dropped_zip_paths if p.lower() not in split_redirects}
                for np in nav_paths:
                    if np in name_set and np not in dropped_zip_paths:
                        nav_txt, _ = decode_bytes(zin.read(np))
                        if split_redirects:
                            nav_txt = rewrite_links_in_xhtml(nav_txt, np, split_redirects)
                        if truly_dropped_paths:
                            nav_txt = prune_nav_xhtml(nav_txt, np, truly_dropped_paths)
                        modified_files[np] = nav_txt.encode("utf-8")
                for ncxp in ncx_paths:
                    if ncxp in name_set and ncxp not in dropped_zip_paths:
                        ncx_txt, _ = decode_bytes(zin.read(ncxp))
                        if split_redirects:
                            ncx_txt = rewrite_ncx_links(ncx_txt, ncxp, split_redirects)
                        if truly_dropped_paths:
                            ncx_txt = prune_toc_ncx(ncx_txt, ncxp, truly_dropped_paths)
                        modified_files[ncxp] = ncx_txt.encode("utf-8")

            # Optional: recompress oversized JPEG/PNG images (needs Pillow; skipped if absent)
            if book_plan.get("compress_images"):
                try:
                    import io as _io
                    from PIL import Image as _Image

                    for name in names:
                        if name in dropped_zip_paths or name in modified_files:
                            continue
                        if not re.search(r"\.(jpg|jpeg|png)$", name, re.I):
                            continue
                        data = zin.read(name)
                        if len(data) < 150_000:
                            continue
                        try:
                            im = _Image.open(_io.BytesIO(data))
                            if max(im.size) > 1200:
                                im.thumbnail((1200, 1200))
                            buf = _io.BytesIO()
                            if name.lower().endswith(".png") and im.mode in ("RGBA", "LA", "P"):
                                im.save(buf, "PNG", optimize=True)
                            else:
                                im.convert("RGB").save(buf, "JPEG", quality=78, optimize=True)
                            out_data = buf.getvalue()
                            # PNG->JPEG byte swap under .png name is invalid; only keep same-format wins
                            if len(out_data) < len(data) and (
                                name.lower().endswith((".jpg", ".jpeg")) or out_data.startswith(b"\x89PNG")
                            ):
                                modified_files[name] = out_data
                                summary["compressed_images"] = summary.get("compressed_images", 0) + 1
                        except Exception:
                            continue
                except ImportError:
                    summary["compress_images_skipped"] = "Pillow 未安装，已跳过图片压缩"

            # Write standard EPUB archive: mimetype FIRST with ZIP_STORED
            out_dir.mkdir(parents=True, exist_ok=True)
            with zipfile.ZipFile(dst_path, "w") as zout:
                if "mimetype" in name_set:
                    zout.writestr("mimetype", zin.read("mimetype"), compress_type=zipfile.ZIP_STORED)
                else:
                    zout.writestr("mimetype", b"application/epub+zip", compress_type=zipfile.ZIP_STORED)

                for name in names:
                    if name == "mimetype":
                        continue
                    if name in dropped_zip_paths:
                        continue
                    data = modified_files.get(name)
                    if data is None:
                        data = zin.read(name)
                    zout.writestr(name, data, compress_type=zipfile.ZIP_DEFLATED)

                for new_name in sorted(added_files.keys()):
                    zout.writestr(new_name, added_files[new_name], compress_type=zipfile.ZIP_DEFLATED)

            summary["dst_size_mb"] = round(dst_path.stat().st_size / (1024 * 1024), 2)
    except Exception as exc:
        summary["status"] = "failed"
        summary["error"] = f"{type(exc).__name__}: {exc}"

    return summary


def render_clean_report(results: list[dict[str, Any]]) -> str:
    lines = [
        "# EPUB 批量清洗报告",
        "",
        f"- 执行时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 总计：{len(results)} 本（成功 {sum(1 for r in results if r['status'] == 'ok')}，跳过 {sum(1 for r in results if r['status'] == 'skipped')}，失败 {sum(1 for r in results if r['status'] not in ('ok', 'skipped'))}）",
        "",
        "| # | 输出文件名 | 体积变化 | 踢杂章 | 剥字体 | 转脚注 | 还原生僻字 | 拆章 | 删水印 | 正文无损校验 |",
        "|---|---|---|---:|---:|---:|---:|---|---:|---|",
    ]
    for idx, r in enumerate(results, 1):
        if r["status"] == "ok":
            size_str = f"{r['src_size_mb']} → {r['dst_size_mb']} MB"
            chk = f"✅ {r['retention_ratio']*100:.2f}%"
        elif r["status"] == "skipped":
            size_str = "-"
            chk = "⏭️ 已跳过"
        else:
            size_str = f"{r['src_size_mb']} MB"
            chk = f"❌ {r['error']}"
        glyph_str = str(r.get("replaced_glyphs", 0))
        if r.get("marked_inline_glyphs"):
            glyph_str += f"(+{r['marked_inline_glyphs']}行内)"
        split_str = f"{r['split_chapters_from']}→{r['split_chapters_into']}" if r.get("split_chapters_from") else "-"
        lines.append(
            f"| {idx} | `{r['output_filename']}` | {size_str} | {r['dropped_spine_count']} | "
            f"{r['stripped_fonts_count']} | {r['replaced_footnote_icons']} | {glyph_str} | "
            f"{split_str} | {r['removed_watermarks']} | {chk} |"
        )
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Plan-driven lossless EPUB cleaner for Psyber bookshelf.")
    parser.add_argument("--plan", required=True, help="Path to confirmed clean-plan.json")
    parser.add_argument("--out-dir", required=True, help="Output directory for cleaned .epub files")
    args = parser.parse_args()

    plan_path = Path(args.plan).expanduser().resolve()
    if not plan_path.exists():
        print(f"Error: plan file not found: {plan_path}", file=sys.stderr)
        return 1

    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    books = plan.get("books") or []
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    results = [clean_single_book(b, out_dir) for b in books]
    report_path = out_dir / "clean-report.md"
    report_path.write_text(render_clean_report(results), encoding="utf-8")

    ok_cnt = sum(1 for r in results if r["status"] == "ok")
    fail_cnt = sum(1 for r in results if r["status"] not in ("ok", "skipped"))
    print(f"Cleaned {ok_cnt}/{len(results)} EPUB(s) (failed: {fail_cnt}).")
    print(f"  Report: {report_path}")
    return 0 if fail_cnt == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
