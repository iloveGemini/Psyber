import type { ChatStopReason } from "./client.ts";
import type { MediaModality, ProbeVerdict } from "./capabilities.ts";

/**
 * Spec 11 §3.1 预置极小多模态探针夹具（全部常量内嵌，总计 < 12 KB，零外部文件/ffmpeg 依赖）：
 * - PROBE_RED_PNG_BASE64: 32×32 纯正红色 (#FF0000) PNG (96 B)
 * - PROBE_AUDIO_MP3_BASE64: ~0.4s 清晰朗读英文数字 "seven" MP3 (1.2 KB)
 * - PROBE_AUDIO_WAV_BASE64: ~0.4s 清晰朗读英文数字 "seven" 8kHz 16-bit PCM WAV (6.8 KB)
 * - PROBE_AUDIO_M4A_BASE64: ~0.4s 清晰朗读英文数字 "seven" AAC M4A (2.0 KB)
 * - PROBE_VIDEO_MP4_BASE64: 1.0s 64×64 2 帧 H.264 MP4（前半秒纯红、后半秒纯蓝，1.5 KB）
 */
export const PROBE_RED_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC";

export const PROBE_AUDIO_MP3_BASE64 =
  "SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYyLjEyLjEwMgAAAAAAAAAAAAAA//NYwAAAAAAAAAAAAEluZm8AAAAPAAAADgAABKQANjY2NjY2NkVFRUVFRUVVVVVVVVVVZGRkZGRkZHR0dHR0dHSDg4ODg4ODk5OTk5OTk6KioqKioqKisrKysrKyssHBwcHBwcHR0dHR0dHR4ODg4ODg4PDw8PDw8PD/////////AAAAAExhdmM2Mi4yOAAAAAAAAAAAAAAAACQCwAAAAAAAAASkk3am5QAAAAAAAAAAAAAA//MoxAAMQAKG/0EQAGgJgN8N5M4AwCBR2CFt2oEz/wQd934ng/+CBz/5P/ygIBj/+D4Pg4CAIfgQEAQBA4gg/////8QDp/67//MoxAoPOqqwVYAQAC202Q/btzo60vZYP6Y0ng1Wl/rv05y/c/3V9nVfuaFxBkN6nyuitfbdxKhdtSknANrRJABJJZJG49A///MoxAgOwSrKXcIYAvRkux3cioIA1O/MwdJXj1+iGIhbks4X6H9+0yVEwAj5eKzDhOPfo+oMMBAI3KqRX/pombttttpVheZ9//MoxAgO4SLqWMMEkLETaMYlA6EEwi3uVsrVOFcDiSIJwHvOZUzJh52+scp18rd5//7/0ZTnOOpwnR/+uHxA+Mp/0PKxiJUf//MoxAcNcSbcyAPGHGoTAsJ5mzm6kTKE10nDQMNsmgp9Vqy5KHVy3d28iL/vZfM0SEIEiwkGco3//SiiAjODpaiCj2AKBd2X//MoxAwPcLrq+AMeGLhWUEe6hk6K1GCpa36fhMWVhi4XCde232+R9v0YH0YWz8uRJFCVG1DhV04dj1MATyYyDKTmQAanEMAj//MoxAkPaP7FVmsEOIPquMlYtVyuLmd7Tl239clDtHM1QCfM5dDN1K3N6BhRhIKxCZo3559u+o9/+InCI85qgaDtTCALP7A+//MoxAYOAHbRlFvSRGwOBM5MiPq6v6LCRi4nCSoFxPvpR0MS7z5OOqcHwXiBgnD5NQATu6+4phjP//yi3oScEGXUsE+NpwJF//MoxAkM2SbUyGsGONDzB4fTpLKp6ydiOPvVsqd6WLqlEs26McMv//8zJmkqxHIFjEBv/6rnsSpCAKBErAGS6vw9pk6zcKIB//MoxBAMiHrNcAvSBEs9IMipuLQZJdpUFQsDSgaSCpkNDdR5YaCYaCQdCq///89VAOgdP4rNkmb8QAkEkrMdWkLtDgQ6XMKn//MoxBgMMJK5kA4YCE/NXc1nsht8L1VvPf0ysrAwuWE9Gv/sslUA1IKBKT9VxibVtPUXbjFyPpqynJ4nu72JX8/q/+qbQ2FG//MoxCIMcI6xuVgQAHb//xEcDczftEI5bvvtJnlRkAgPPxyGAtC8RdYbNFmRHUr5BaVLfghX1DPQyFWMKu3RpQsYcdqMnJdz//MoxCsU8Tp8BZkwAHf/9v/KbZ+5h+ZPyLfKanJTuSsDA7DRJTybxOJEO9SG/sd/7/0K/6uhkRBYEg0aTCoIk01UKFDH1FUN//MoxBIKwFIcAckAAAiPAsDUNKErkwl1f/rO8Red5b/V7er2/51MQU1FNC4wVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV";

export const PROBE_AUDIO_WAV_BASE64 =
  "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";

export const PROBE_AUDIO_M4A_BASE64 =
  "AAAAHGZ0eXBNNEEgAAACAE00QSBpc29taXNvMgAAAxttb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAABqAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACRXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAABqAAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAAAagAAAQAAAEAAAAAAb1tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAD6AAAAegFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAFobWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAEsc3RibAAAAGpzdHNkAAAAAAAAAAEAAABabXA0YQAAAAAAAAABAAAAAAAAAAAAAQAQAAAAAD6AAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAE7UAABO1AWAgIAFFAhW5QAGgICAAQIAAAAgc3R0cwAAAAAAAAACAAAABwAABAAAAAABAAACgAAAABxzdHNjAAAAAAAAAAEAAAABAAAACAAAAAEAAAA0c3RzegAAAAAAAAAAAAAACAAAANkAAAC2AAAAjAAAAI0AAACuAAAAegAAAH0AAACCAAAAFHN0Y28AAAAAAAAAAQAAA0cAAAAac2dwZAEAAAByb2xsAAAAAgAAAAH//wAAABxzYmdwAAAAAHJvbGwAAAABAAAACAAAAAEAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYyLjEyLjEwMgAAAAhmcmVlAAAE121kYXTeAgBMYXZjNjIuMjguMTAyAAHEoVkRLKgLDEUCoSrf9let37eC9zK4qq1V7urnQdw9xdw9rdk9lc09lfafmvSfivXetu1erq9evXzrwKg4f5wrEPDw8PbcsXfkwmqiYFcijCRHfNmMBdQoKAAAGMHdz03QgQ3ZKUItkqrnbQ/fPbjiBkWlCb3fVll1Idi3dXVZ0ELJVBQsqaWEiI/wgAfJ+gQMbkzjBDgiHYc46BAcvXyHqDO7gsROZxxiwSmbdywslgkJyydUuoK0T7AdhJ1BbhOo8vhH9G+4AQCW2LyyaTGrMQjCV2Y4Vv4zvi99663/v/qAPr5BUK7r276ZNdufRf/wZ9Q3HADoSv+3rW9AEuLI1lD3f65aILvnDBldhpe0PrTNQ1qJFf9MMLo27HaDIjyvTdHlafw4KXaEX+s3rrQCaKWOjVjpPUCXyymnzPlS69BiExJrQVLXRamD5wejjb6NW9/TCDqk6R9/y+HS3G/8+M1Gv0aHwH7SLdTavBWX47yZUvcMf75C57PlwHABCPCsgiY6LNL+n+rn1cirkb06zJzV+dZO6/6/ceQzo8lGo0UGRL21P9OYqU3By/9Ry66TqW3JTMwEUGM9WNsgxPO2ff2ZSMdku/Z2W81oCP/DbkVoekR3XcvYt2HwXjQU+JzwDkaAfpdOgZqcVakAwJ4yWAR7aDP09Lly7Km3kA6UAE+2//D+G7HtuAEQMKyuk5v2/t/j9vnhO9c8Q1j7++15OMus/+f9RX/dWEUEJ9697E/X5b/XXkNt6IuzcjHYcxZZ62Bec5cnrYYM1Xydk4wLw6r5XXZAy1/i+9/BHg+pVOi/2qIxc9ty+NRT/FdN4EvB8X6LBh6V0qJzQxNHlLQHK4+is8u1gdKxRxS63oqB1oAJb2jNwAE+MIA2eiMMjMMT2EQvf9/4z49/bvrapknDu5u/P6/tzVf/9v/7LRDJxw4hvggg0L2jmSWAQ48Dtg/IxAYNZxSLHgNRn6+6RhkWLBIc2PbuUzktPJz+zd05HrKYhhILG/OcojKaW1UBc3nO6L54dTXhIYyjB1iUdnyviwrHlnnXJuVF22wjeFN0+ezRsJagX/PGAQlseyeprXgD1AgQPWCmroBRwKAAAAC+XxU8PAFMMJx0FjEgXSF38el8uHcu7SV/P8ZV1+s/H96n/P/4hkpqfYfF/ZxWPv/Hn6ZBP5dru4FPU2MzCs357XeE+7QM+QLcslZN8NzN5+ag9cZiR4sUvKwUiW83u/jhmNAUgEtACXieZ4X8Xm3XwjAAIuFMbwms+LqerfKeAUQwhDRFUMUCz9/26/T66UWp19Vx+c9XF3+/55/3/DRDO+/4hvj/g1xVL5bxtGJD+B2HqFOWGgNb/mF/OuURn6vumJGGMLwEZ+H3dkHf/DtwM5iQPV9efTmroolgS/hcJQwsKmQyAmsxMQ+QG8jvWxRB/jQBGHwAEYfAAR8BKDCINlSolIL2zu6ioksLyUvOuZrma6Gc8G6FIhB0h+u0MhaUsdetbOpp1HjRWFpOv+FRJgqmaiO2grvaC0PtoK50VTNCqYKyKOwmrGhrMQVaCqitBXe1UXxoKe1mFkUFBUIK8IK4q1QVF5v4A83ipjy+IS54QP4/xB7n+E6D5k6O";

export const PROBE_VIDEO_MP4_BASE64 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMsbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlZ0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAHObWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABeW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAATlzdGJsAAAAuXN0c2QAAAAAAAAAAQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAK/+EAF2dCwArZBCbARAAAAwAEAAADABA8SJkgAQAFaMuBksgAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAV2AAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAgAAIAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAAgAAAAEAAAAcc3RzegAAAAAAAAAAAAAAAgAAApgAAAAjAAAAFHN0Y28AAAAAAAAAAQAAA1wAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYyLjEyLjEwMgAAAAhmcmVlAAACw21kYXQAAAJwBgX//2zcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY1IHIzMjIyIGIzNTYwNWEgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDI1IC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MiBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj0yIHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0zMi4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAIGWIhAS8RigACNbHAAENGOAAJVEnJyddddddddddddeAAAAAH0GIiBLxGKAAJm8cAASqI4AAgoycnJ1111111111114=";

export const PROBE_PROMPTS = {
  text: "Reply with exact word: PONG",
  image: "What color is this image? Reply with one word (e.g. red, blue, green).",
  audio: "What single number is spoken in this audio? Reply with only the digit.",
  video: "This short video switches from one solid color to another. Reply as: COLOR1 -> COLOR2",
} as const;

export interface ProbeSemanticEvalResult {
  status: "supported" | "unsupported";
  verdict: ProbeVerdict;
  detail?: string;
}

const IMAGE_REFUSAL_RE =
  /(?:cannot|can't|unable to|don't|do not|didn't|did not)\s+(?:see|view|access|process|receive|find)\b.*(?:image|picture|photo|color)|(?:no|missing)\s+(?:image|picture|photo)\b|看不到|看不见|无法查看|无法看到|没有(?:收到|看到|提供)?(?:图片|图像|照片)|未(?:收到|提供)(?:图片|图像|照片)|看不到图/i;

const AUDIO_REFUSAL_RE =
  /(?:cannot|can't|unable to|don't|do not|didn't|did not)\s+(?:hear|listen|play|access|process|receive|find)\b.*(?:audio|sound|voice|clip)|(?:no|missing)\s+(?:audio|sound|voice)\b|听不到|听不见|无法听|无法播放|没有(?:收到|听到|提供)?(?:音频|声音|语音)|未(?:收到|提供)(?:音频|声音|语音)/i;

const VIDEO_REFUSAL_RE =
  /(?:cannot|can't|unable to|don't|do not|didn't|did not)\s+(?:see|view|watch|play|access|process|receive|find)\b.*(?:video|clip|movie)|(?:no|missing)\s+(?:video|clip)\b|看不到|无法查看|无法观看|无法播放|没有(?:收到|看到|提供)?(?:视频|影片)|未(?:收到|提供)(?:视频|影片)/i;

export function evaluateTextProbe(
  reply: string,
  stopReason?: ChatStopReason,
): ProbeSemanticEvalResult {
  const trimmed = reply.trim();
  if (/\bpong\b/i.test(trimmed)) {
    return { status: "supported", verdict: "pass" };
  }
  if (!trimmed || stopReason === "length") {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: trimmed
        ? "回复触发长度截断且未命中预期响应，建议重测"
        : "模型返回空正文（可能额度耗尽在思考链），建议重测",
    };
  }
  // 连通测试中模型只要稳定返回了非空正文即视为文本可用，但保留提示
  return {
    status: "supported",
    verdict: "pass",
    detail: "已收到非空文本回复",
  };
}

export function evaluateImageProbe(
  reply: string,
  stopReason?: ChatStopReason,
): ProbeSemanticEvalResult {
  const trimmed = reply.trim();
  if (!trimmed) {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复为空（可能思考链耗尽输出额度），建议重测",
    };
  }
  if (IMAGE_REFUSAL_RE.test(trimmed)) {
    return {
      status: "unsupported",
      verdict: "silently_dropped",
      detail: "网关返回 HTTP 200 但模型表示看不到图片，疑似未透传图片块",
    };
  }
  if (/\bred\b/i.test(trimmed) || /红/.test(trimmed)) {
    return { status: "supported", verdict: "pass" };
  }
  if (stopReason === "length") {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复被长度截断且未得出颜色结论，建议重测",
    };
  }
  return {
    status: "unsupported",
    verdict: "silently_dropped",
    detail: "网关返回 HTTP 200 但回复未识别出红色测试图，疑似未透传图片块或模型不支持视觉",
  };
}

export function evaluateAudioProbe(
  reply: string,
  stopReason?: ChatStopReason,
): ProbeSemanticEvalResult {
  const trimmed = reply.trim();
  if (!trimmed) {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复为空（可能思考链耗尽输出额度），建议重测",
    };
  }
  if (AUDIO_REFUSAL_RE.test(trimmed)) {
    return {
      status: "unsupported",
      verdict: "silently_dropped",
      detail: "网关返回 HTTP 200 但模型表示听不到音频，疑似未透传音频块",
    };
  }
  if (/(?:^|[^\d])7(?:[^\d]|$)/.test(trimmed) || /\bseven\b/i.test(trimmed) || /七/.test(trimmed)) {
    return { status: "supported", verdict: "pass" };
  }
  if (stopReason === "length") {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复被长度截断且未得出音频结论，建议重测",
    };
  }
  return {
    status: "unsupported",
    verdict: "silently_dropped",
    detail: "网关返回 HTTP 200 但回复未识别出音频内容，疑似未透传 input_audio 或模型不支持听觉",
  };
}

export function evaluateVideoProbe(
  reply: string,
  stopReason?: ChatStopReason,
): ProbeSemanticEvalResult {
  const trimmed = reply.trim();
  if (!trimmed) {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复为空（可能思考链耗尽输出额度），建议重测",
    };
  }
  if (VIDEO_REFUSAL_RE.test(trimmed)) {
    return {
      status: "unsupported",
      verdict: "silently_dropped",
      detail: "网关返回 HTTP 200 但模型表示看不到视频，疑似未透传视频块",
    };
  }
  const redMatch = trimmed.match(/\bred\b|红/i);
  const blueMatch = trimmed.match(/\bblue\b|蓝/i);
  if (
    redMatch &&
    blueMatch &&
    typeof redMatch.index === "number" &&
    typeof blueMatch.index === "number" &&
    redMatch.index < blueMatch.index
  ) {
    return { status: "supported", verdict: "pass" };
  }
  if (stopReason === "length") {
    return {
      status: "unsupported",
      verdict: "inconclusive",
      detail: "回复被长度截断且未得出视频颜色序列结论，建议重测",
    };
  }
  return {
    status: "unsupported",
    verdict: "silently_dropped",
    detail: "网关返回 HTTP 200 但回复未按序识别视频变色（红→蓝），疑似仅截首帧或未透传视频块",
  };
}

export function evaluateModalityProbe(
  modality: "text" | MediaModality,
  reply: string,
  stopReason?: ChatStopReason,
): ProbeSemanticEvalResult {
  if (modality === "text") return evaluateTextProbe(reply, stopReason);
  if (modality === "image") return evaluateImageProbe(reply, stopReason);
  if (modality === "audio") return evaluateAudioProbe(reply, stopReason);
  return evaluateVideoProbe(reply, stopReason);
}

/**
 * 将探测时的上游错误消息分类为 `transient_error`（绝不写负缓存）或 `protocol_rejected`（明确不支持）：
 * 宁可把模糊错误归入 `transient_error`，绝不因中转站抖动把模型永久标瞎/标聋。
 */
export function classifyProbeError(message: string): {
  verdict: "transient_error" | "protocol_rejected";
  detail: string;
} {
  const lower = message.toLowerCase();
  const isTransient =
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("abort") ||
    lower.includes("429") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("500") ||
    lower.includes("502") ||
    lower.includes("503") ||
    lower.includes("504") ||
    lower.includes("overloaded") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("econnrefused") ||
    lower.includes("fetch failed") ||
    lower.includes("network") ||
    lower.includes("socket");
  if (isTransient) {
    return {
      verdict: "transient_error",
      detail: `探测遇到临时网络或限流错误（未写入负缓存）：${message.slice(0, 200)}`,
    };
  }

  const isProtocolRejected =
    lower.includes("400") ||
    lower.includes("415") ||
    lower.includes("422") ||
    lower.includes("unsupported") ||
    lower.includes("not support") ||
    lower.includes("does not support") ||
    lower.includes("invalid content") ||
    lower.includes("invalid_request") ||
    lower.includes("input_audio") ||
    lower.includes("audio") ||
    lower.includes("image") ||
    lower.includes("video") ||
    lower.includes("mime") ||
    lower.includes("modality") ||
    lower.includes("unknown field") ||
    lower.includes("unrecognized");
  if (isProtocolRejected) {
    return {
      verdict: "protocol_rejected",
      detail: `上游接口明确拒绝该模态请求：${message.slice(0, 200)}`,
    };
  }

  return {
    verdict: "transient_error",
    detail: `探测未完成（暂未写入负缓存）：${message.slice(0, 200)}`,
  };
}
