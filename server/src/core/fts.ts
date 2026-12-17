const STOPWORDS = new Set([
  // 第一层：常见中文虚词、代词、高频对话填充词与时间虚词（2-gram 口径）
  "我们",
  "你们",
  "他们",
  "她们",
  "自己",
  "今天",
  "昨天",
  "前天",
  "明天",
  "刚才",
  "现在",
  "最近",
  "上次",
  "之前",
  "以前",
  "以后",
  "后来",
  "什么",
  "怎么",
  "为什",
  "还是",
  "可以",
  "就是",
  "已经",
  "这个",
  "那个",
  "一个",
  "一下",
  "一点",
  "一些",
  "觉得",
  "感觉",
  "好像",
  "其实",
  "真的",
  "有点",
  "这样",
  "那样",
  "不是",
  "没有",
  "因为",
  "所以",
  "如果",
  "但是",
  "然后",
  "而且",
  "或者",
  "应该",
  "可能",
  "时候",
  "东西",
  "事情",
  "意思",
  "知道",
  "记得",
  "还记",
  // 常见英文虚词
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "have",
  "what",
  "when",
  "about",
  "just",
  "your",
  "you",
]);

/**
 * 零原生扩展依赖的 CJK 2-gram + 英文数字词元切分器，解决 SQLite unicode61 不切中文的问题。
 */
export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  const normalized = text.normalize("NFKC");

  // 1. 英文与数字连续串
  for (const m of normalized.matchAll(/[a-z0-9]+/gi)) {
    tokens.push(m[0].toLowerCase());
  }

  // 2. 连续汉字段：单字保留，≥2 字输出全部相邻 2-gram
  for (const m of normalized.matchAll(/\p{Script=Han}+/gu)) {
    const seg = m[0];
    const chars = Array.from(seg);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    }
  }

  // 3. 日文假名与韩文音节段
  for (const m of normalized.matchAll(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    const chars = Array.from(m[0]);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    }
  }

  return tokens.join(" ");
}

/** 提取去重后的 FTS 词元数组（保持出现顺序） */
export function extractFtsTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tokenizeForFts(text).split(/\s+/)) {
    if (t.length > 0 && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

export function isBaseFtsStopword(token: string): boolean {
  return STOPWORDS.has(token);
}

export interface BuildSafeFtsQueryOptions {
  /** 第二/三层动态停用词（如双方称呼 2-gram、高 DF 词元），仅在查询侧过滤 */
  extraStopTokens?: ReadonlySet<string>;
}

function formatFtsOrExpr(tokens: readonly string[]): string | null {
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * 将用户输入转为安全的 FTS5 MATCH 表达式（每个词元双引号包裹防保留字语法错，OR 拼接）。
 * 支持停用词安全退化：
 * 1) 优先过滤通用虚词 + extraStopTokens；
 * 2) 若过滤后为空（如整句只剩称呼/高 DF 词），退化为仅过滤通用虚词；
 * 3) 若整句全为通用虚词，返回 null，避免纯停用词制造 FTS 噪声。
 */
export function buildSafeFtsQuery(
  query: string,
  opts?: BuildSafeFtsQueryOptions,
): string | null {
  const allTokens = extractFtsTokens(query);
  if (allTokens.length === 0) return null;

  const extra = opts?.extraStopTokens;
  if (extra && extra.size > 0) {
    const strict = allTokens.filter((t) => !STOPWORDS.has(t) && !extra.has(t));
    if (strict.length > 0) return formatFtsOrExpr(strict);
  }

  const baseFiltered = allTokens.filter((t) => !STOPWORDS.has(t));
  if (baseFiltered.length > 0) return formatFtsOrExpr(baseFiltered);

  return null;
}
