/**
 * 位置与手机专注态的语义别名归一化映射：
 * - 放在 core/ 供 perception/（信号入库）与 mood/（触发器规则匹配）共享，保持两模块间零耦合；
 * - 避免模型在 schedule.triggers 里写中文“在家”而信号侧落盘英文 "home" 导致 value_mismatch。
 */

export interface SemanticAliasEntry {
  value: string;
  label: string;
}

export const TRANSIENT_PLACE_VALUES: ReadonlySet<string> = new Set(["out", "transit"]);

export const PLACE_ALIASES: Readonly<Record<string, SemanticAliasEntry>> = {
  home: { value: "home", label: "在家" },
  家: { value: "home", label: "在家" },
  在家: { value: "home", label: "在家" },
  家里: { value: "home", label: "在家" },
  work: { value: "work", label: "公司" },
  office: { value: "work", label: "公司" },
  公司: { value: "work", label: "公司" },
  办公室: { value: "work", label: "公司" },
  out: { value: "out", label: "外出" },
  outside: { value: "out", label: "外出" },
  外出: { value: "out", label: "外出" },
  外面: { value: "out", label: "外出" },
  transit: { value: "transit", label: "路上" },
  commute: { value: "transit", label: "路上" },
  路上: { value: "transit", label: "路上" },
  通勤: { value: "transit", label: "路上" },
};

export const PHONE_FOCUS_ALIASES: Readonly<Record<string, SemanticAliasEntry>> = {
  off: { value: "off", label: "未开启专注" },
  none: { value: "off", label: "未开启专注" },
  关闭: { value: "off", label: "未开启专注" },
  work: { value: "work", label: "工作专注" },
  工作: { value: "work", label: "工作专注" },
  工作专注: { value: "work", label: "工作专注" },
  driving: { value: "driving", label: "驾驶专注" },
  驾驶: { value: "driving", label: "驾驶专注" },
  开车: { value: "driving", label: "驾驶专注" },
  驾驶专注: { value: "driving", label: "驾驶专注" },
  sleep: { value: "sleep", label: "睡眠专注" },
  睡眠: { value: "sleep", label: "睡眠专注" },
  睡眠专注: { value: "sleep", label: "睡眠专注" },
  personal: { value: "personal", label: "个人专注" },
  个人: { value: "personal", label: "个人专注" },
  个人专注: { value: "personal", label: "个人专注" },
  dnd: { value: "dnd", label: "勿扰" },
  勿扰: { value: "dnd", label: "勿扰" },
};

function normalizeFromAliases(
  raw: string,
  aliases: Readonly<Record<string, SemanticAliasEntry>>,
  customLabel?: string,
): SemanticAliasEntry | null {
  const cleaned = raw.trim().slice(0, 32);
  if (!cleaned) return null;
  const hit = aliases[cleaned.toLowerCase()] ?? aliases[cleaned];
  if (hit) {
    return {
      value: hit.value,
      label: customLabel?.trim().slice(0, 24) || hit.label,
    };
  }
  return {
    value: cleaned.toLowerCase().replace(/\s+/g, "_"),
    label: customLabel?.trim().slice(0, 24) || cleaned,
  };
}

/** 将位置输入归一化为标准语义 value 与展示 label；空输入返回 null */
export function normalizeSemanticPlace(
  raw: string,
  customLabel?: string,
): SemanticAliasEntry | null {
  return normalizeFromAliases(raw, PLACE_ALIASES, customLabel);
}

/** 将手机专注态输入归一化为标准语义 value 与展示 label；空输入返回 null */
export function normalizePhoneFocus(
  raw: string,
  customLabel?: string,
): SemanticAliasEntry | null {
  return normalizeFromAliases(raw, PHONE_FOCUS_ALIASES, customLabel);
}

/** 根据触发器事件域将 match.value / signal.value 归一化为可比对的标准语义值 */
export function normalizeTriggerMatchValue(eventType: string, raw: string): string {
  const trimmed = raw.trim().slice(0, 32);
  if (!trimmed) return "";
  if (eventType.startsWith("place.")) {
    return normalizeSemanticPlace(trimmed)?.value ?? trimmed.toLowerCase();
  }
  if (eventType.startsWith("phone.")) {
    return normalizePhoneFocus(trimmed)?.value ?? trimmed.toLowerCase();
  }
  return trimmed.toLowerCase();
}
