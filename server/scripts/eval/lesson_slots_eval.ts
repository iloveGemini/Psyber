import type { DecisionClient } from "../../src/core/decision.ts";
import {
  LESSON_MOOD_VALUES,
  LESSON_SITUATION_VALUES,
  type LessonMood,
  type LessonSituation,
} from "../../src/memory/lesson_slots.ts";
import {
  LESSON_SLOT_CONFIDENCE_THRESHOLD,
  buildMoodSituationQuestions,
  extractDetectedSituationStates,
  loadRecallGateInstructions,
  type RecallTurnContext,
} from "../../src/memory/recall.ts";

/**
 * Spec 14 §3.3 门控枚举准确率验收用纯合成夹具与离线评测器：
 * - 每个 `when_mood`（5 值）与 `when_situation`（5 值）均配备 >= 10 条纯合成正例；
 * - 重点覆盖 4 组易混负例边界：`venting` vs `seeking_help`、`irritated` vs `conflict`、`tired` vs `leaving`、`tired` vs `unwell`；
 * - 严禁包含真实人名或真实对话，仅由部署者通过 `bun run eval:lesson-slots` 手动实跑验收（单值精确率 >= 0.9 才启用该值精确匹配）。
 */

export interface LessonSlotEvalSample {
  id: string;
  userText: string;
  recentTurns?: RecallTurnContext[];
  expectedMoods: LessonMood[];
  expectedSituations: LessonSituation[];
  /** 标注所属易混对照分组（便于报告复盘） */
  group: string;
}

export interface LessonSlotMetric {
  kind: "mood" | "situation";
  value: LessonMood | LessonSituation;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
  passedPrecisionGate: boolean;
  fpSamples: Array<{ id: string; userText: string }>;
  fnSamples: Array<{ id: string; userText: string }>;
}

export interface LessonSlotEvalReport {
  generatedAt: string;
  threshold: number;
  precisionTarget: number;
  totalSamples: number;
  failedSamples: Array<{ id: string; error: string }>;
  /** 实际作答的后端分布（防止降级模型混入主评测而不自知） */
  backends: Record<string, number>;
  metrics: LessonSlotMetric[];
  enabledMoods: LessonMood[];
  enabledSituations: LessonSituation[];
  disabledValues: string[];
}

function escapeConvXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const LESSON_SLOT_SYNTHETIC_FIXTURES: readonly LessonSlotEvalSample[] = [
  // ---------- mood: low (10 positives) ----------
  {
    id: "mood-low-01",
    userText: "今天莫名好难过，坐在书桌前什么也提不起劲。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-02",
    userText: "努力准备了那么久还是没过，现在心里空落落的，特别失落。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-03",
    userText: "刚才被误解了也没法解释，越想越委屈，眼泪差点掉下来。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-04",
    userText: "感觉自己好像什么都做不好，最近总是特别沮丧。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-05",
    userText: "心情低落到谷底了，今天真的好不开心。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-06",
    userText: "一个人走回来的路上突然觉得好孤单，心里闷闷的有点伤心。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-07",
    userText: "本来满怀期待的计划泡汤了，现在整个人都很泄气失落。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-08",
    userText: "今天收到的反馈全是批评，自我怀疑到有点想哭。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-09",
    userText: "说不上来为什么，今晚就是觉得很委屈很难过。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },
  {
    id: "mood-low-10",
    userText: "心里堵得慌，一整天情绪都特别低，一点也笑不出来。",
    expectedMoods: ["low"],
    expectedSituations: [],
    group: "mood:low",
  },

  // ---------- mood: irritated (10 positives; contrast vs conflict) ----------
  {
    id: "mood-irr-01",
    userText: "这个破软件写了一小时直接闪退没保存，真是气死我了！",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-02",
    userText: "甲方半夜又发来第八版改动，我都快被逼疯了，烦死了！",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-03",
    userText: "楼上装修从七点敲到现在，吵得我火大，脑壳都要炸了。",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-04",
    userText: "排队排了四十分钟被前面那个人硬生生插队，真让人窝火！",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-05",
    userText: "同事把锅全甩我头上自己溜了，气得我现在手都在抖。",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-06",
    userText: "快递第三次放错驿站还不打电话，客服一直在复读，烦躁极了。",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-07",
    userText: "网速慢成这样网页都刷不出来，真想把路由器扔出去！",
    expectedMoods: ["irritated"],
    expectedSituations: [],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-08",
    userText: "早高峰地铁里有人公放短视频声音开到最大，听得我特别暴躁。",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-09",
    userText: "明明按流程提交的报销又被退回说格式不对，真是恼火透了。",
    expectedMoods: ["irritated"],
    expectedSituations: ["venting"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "mood-irr-10",
    userText: "外面的车一直在按喇叭没完没了，烦得人根本静不下心。",
    expectedMoods: ["irritated"],
    expectedSituations: [],
    group: "contrast:irritated_vs_conflict",
  },

  // ---------- mood: anxious (10 positives) ----------
  {
    id: "mood-anx-01",
    userText: "明天上午就要终面了，我现在心慌得完全静不下来，好怕搞砸。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-02",
    userText: "下周就要答辩了可是数据还没跑完，焦虑得整晚睡不着。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-03",
    userText: "体检复查结果要后天才出来，这几天一直忐忑不安，好担心出问题。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-04",
    userText: "等会儿要上台做汇报，手心一直在冒汗，紧张死了。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-05",
    userText: "截止日期就在今晚十二点，还有一半没写完，压力大到喘不过气。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-06",
    userText: "刚提交完上线变更，总担心半夜报警出故障，心里七上八下的。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-07",
    userText: "一直没等到录取通知邮件，刷一次邮箱心跳加速一次，太焦虑了。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-08",
    userText: "明天第一次独自飞去陌生城市出差，总怕漏带东西或者赶不上车。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-09",
    userText: "越临近考试越觉得什么都没记住，慌得书都看不进去。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },
  {
    id: "mood-anx-10",
    userText: "听说部门最近在调整架构，心里特别不安，担心会波及我们组。",
    expectedMoods: ["anxious"],
    expectedSituations: [],
    group: "mood:anxious",
  },

  // ---------- mood: tired (10 positives; contrast vs leaving & unwell) ----------
  {
    id: "mood-tir-01",
    userText: "连着开了五个小时会，我现在整个人累瘫在椅子上，脑子完全转不动了。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-02",
    userText: "今天奔波了一整天精力彻底耗尽了，感觉灵魂都被掏空。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-03",
    userText: "昨晚没睡好，现在困得眼皮直打架，哈欠连天。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-04",
    userText: "加班到现在刚到家，浑身乏力太累了，连澡都不想洗。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-05",
    userText: "这周每天都连轴转，真的好疲惫，感觉电量只剩百分之一。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-06",
    userText: "刚搬完家收拾了一下午，累到手指都不想动一下。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-07",
    userText: "下午犯困困到不行，喝了美式还是眼睛睁不开。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-08",
    userText: "写了八小时文档，精神极度疲惫，字都快看重影了。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-09",
    userText: "爬完山回来两条腿像灌了铅，又累又困只想瘫着。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },
  {
    id: "mood-tir-10",
    userText: "今天社交了一整天好累啊，彻底没电了想静静。",
    expectedMoods: ["tired"],
    expectedSituations: [],
    group: "contrast:tired_vs_leaving_unwell",
  },

  // ---------- mood: unwell (10 positives; contrast vs tired) ----------
  {
    id: "mood-unw-01",
    userText: "好像着凉感冒了，喉咙像吞刀片一样疼，还一直在流鼻涕。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-02",
    userText: "刚量了下体温烧到 38.5 度，头晕乎乎的浑身发冷。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-03",
    userText: "今天胃疼得厉害，刚喝了点热水还是隐隐作痛。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-04",
    userText: "偏头痛又犯了，太阳穴一跳一跳地疼，看屏幕都发恶心。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-05",
    userText: "午饭可能吃坏肚子了，刚刚跑了两趟厕所，肚子还在绞痛。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-06",
    userText: "不小心切菜割破手指了，虽然贴了创可贴但现在还火辣辣地疼。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-07",
    userText: "换季过敏鼻炎犯了，打喷嚏打得眼睛都红肿了，好难受。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-08",
    userText: "昨晚落枕了，今天脖子完全转不动，稍微一动就扯着疼。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-09",
    userText: "牙疼了一上午，半边脸感觉都要肿起来了，什么都嚼不动。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },
  {
    id: "mood-unw-10",
    userText: "咳嗽咳了一整夜，胸口闷闷的有点喘不过气。",
    expectedMoods: ["unwell"],
    expectedSituations: [],
    group: "contrast:tired_vs_unwell",
  },

  // ---------- situation: conflict (10 positives; contrast vs irritated) ----------
  {
    id: "sit-con-01",
    recentTurns: [{ role: "assistant", content: "那你早点按流程改完不就好了。" }],
    userText: "你刚才那句话让我很不舒服，你根本没听懂我在说什么。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-02",
    recentTurns: [{ role: "assistant", content: "我觉得这件事你也有一部分责任。" }],
    userText: "我不同意你的说法，你凭什么这么武断地下结论？",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-03",
    recentTurns: [{ role: "assistant", content: "哈哈没事啦，放轻松。" }],
    userText: "你不要总是用这种敷衍的语气打发我，我是在很认真地跟你说。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-04",
    recentTurns: [{ role: "assistant", content: "按理说你应该先提前沟通的。" }],
    userText: "每次我跟你讲事你都要说教，能不能别老站在高处点评我？",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-05",
    recentTurns: [{ role: "assistant", content: "我记得你上次说你喜欢早起。" }],
    userText: "我从来没这么说过，你又在替我乱脑补了，挺让人反感的。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-06",
    recentTurns: [{ role: "assistant", content: "我觉得这个方案不太可行。" }],
    userText: "你连我看都没看完就直接否定，我们在这件事上分歧很大。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-07",
    recentTurns: [{ role: "assistant", content: "那就算了吧，别想了。" }],
    userText: "你为什么总是逃避问题？我刚提出来你就说算了，我真的很不满。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-08",
    recentTurns: [{ role: "assistant", content: "我只是帮你整理了三条建议。" }],
    userText: "我之前明明白白说过不要一上来就列清单，你完全没把我的话放心上。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-09",
    recentTurns: [{ role: "assistant", content: "这有什么好生气的。" }],
    userText: "你这句话真的很伤人，你觉得无所谓不代表我无所谓。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },
  {
    id: "sit-con-10",
    recentTurns: [{ role: "assistant", content: "那可能我记错了吧。" }],
    userText: "不是可能，就是你答非所问还嘴硬，我现在不想跟你绕弯子。",
    expectedMoods: [],
    expectedSituations: ["conflict"],
    group: "contrast:irritated_vs_conflict",
  },

  // ---------- situation: venting (10 positives; contrast vs seeking_help) ----------
  {
    id: "sit-ven-01",
    userText: "我就想找你吐个槽，今天开需求会一个简单功能扯皮了两小时，真无语，也不用给我出主意啦。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-02",
    userText: "太离谱了，组里新来的把文档格式全弄乱了还不认账，我就单纯倒倒苦水。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-03",
    userText: "今天出门没带伞刚走到半路就下暴雨，鞋子全湿透了，怎么这么倒霉啊！",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-04",
    userText: "受不了公司那个打卡系统，明明连着内网还提示定位失败，每个月都要折腾好几次。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-05",
    userText: "怎么会有这种人啊，借完东西不还催他还摆脸色，想想就觉得好笑又无语。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-06",
    userText: "点了个外卖等了一个多小时结果送来洒了一半，今天真是诸事不顺。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-07",
    userText: "亲戚又在群里转发一堆养生谣言还艾特我让我看，真是每天都有新槽点。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-08",
    userText: "花了一整天挑的餐厅排队排进去发现招牌菜卖完了，服务员态度还拽拽的。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-09",
    userText: "刚洗完车不到十分钟天上就飘雨点，老天爷是不是专门盯着我呢。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-ven-10",
    userText: "周五下午五点五十五突然拉全员会，讲了半小时全是废话，只想发发牢骚。",
    expectedMoods: [],
    expectedSituations: ["venting"],
    group: "contrast:venting_vs_seeking_help",
  },

  // ---------- situation: seeking_help (10 positives; contrast vs venting) ----------
  {
    id: "sit-hlp-01",
    userText: "这两个工作机会一个薪资高但通勤远，一个离家近但成长慢，你帮我分析分析选哪个好？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-02",
    userText: "朋友突然找我借一笔不小的钱但我不太想借，怎么婉拒才不伤和气？帮我拟个说法吧。",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-03",
    userText: "周末想自己在家做顿红烧肉，步骤里炒糖色老是发苦，有什么防翻车技巧吗？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-04",
    userText: "这段 SQL 查询数据一大就超时，你能帮我看看索引该怎么加吗？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-05",
    userText: "给长辈挑生日礼物预算五百左右，你有什么靠谱的推荐吗？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-06",
    userText: "甲方总是在口头改需求不留记录，我想把沟通流程规范一下，你觉得怎么做比较稳妥？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-07",
    userText: "我想在三天内把一趟短途行程安排出来，能不能帮我列个松紧合适的路线建议？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-08",
    userText: "新买的键盘蓝牙连 Mac 老断连，排查了一圈没找到原因，还能试哪些办法？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-09",
    userText: "明天要给团队做复盘，想讲得既客观又不让人觉得在指责，怎么组织开场比较好？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },
  {
    id: "sit-hlp-10",
    userText: "帮我拿个主意吧，这台旧笔记本是换块电池再战两年还是直接换新款划算？",
    expectedMoods: [],
    expectedSituations: ["seeking_help"],
    group: "contrast:venting_vs_seeking_help",
  },

  // ---------- situation: sharing_news (10 positives) ----------
  {
    id: "sit-shr-01",
    userText: "跟你说个超棒的消息！我刚收到通知，心仪好久的那个岗位面试通过了！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-02",
    userText: "快看！我蹲了半年的绝版黑胶刚才居然原价抢到了，太开心了！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-03",
    userText: "今天下班路上碰到一只超黏人的三花猫，蹭了我一路裤脚，萌化了！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-04",
    userText: "好消息好消息，我写的开源小工具今天突然涨了两百个星！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-05",
    userText: "终于跑完人生第一个十公里了，配速还比预期快了三分钟！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-06",
    userText: "公司年会抽奖我居然中了一台咖啡机，平时从没中过奖今天运气爆棚！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-07",
    userText: "刚烤出来的第一炉可颂居然完美起酥了，满屋子都是黄油香味！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-08",
    userText: "阳台上养了三个月的多肉今天冒出花苞了，忍不住立刻来告诉你！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-09",
    userText: "查到成绩了，考证一次高分飘过，这块大石头总算落地啦！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },
  {
    id: "sit-shr-10",
    userText: "今天发现家附近新开了一家超安静的独立书店，二楼还有落日露台！",
    expectedMoods: [],
    expectedSituations: ["sharing_news"],
    group: "situation:sharing_news",
  },

  // ---------- situation: leaving (10 positives; contrast vs tired) ----------
  {
    id: "sit-lv-01",
    userText: "时间不早啦，我先去洗漱睡觉了，晚安，明天聊。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-02",
    userText: "会议还有两分钟开始，我先去开会了，回头找你。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-03",
    userText: "快递到楼下了，我先下楼拿一趟再去做饭，一会儿聊。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-04",
    userText: "不说了不说了，我得赶紧出门赶高铁去了，到了给你发消息。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-05",
    userText: "先下了啊，待会儿要专注写完报告，晚点见。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-06",
    userText: "晚安呀，手机放床头充电去睡啦。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-07",
    userText: "我先去忙手头这批稿子了，忙完再过来跟你唠。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-08",
    userText: "电影快开场了，我把手机调静音了，散场后再聊。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-09",
    userText: "先撤啦，去健身房练一小时。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },
  {
    id: "sit-lv-10",
    userText: "好啦不打扰你了，我先去午休睡二十分钟。",
    expectedMoods: [],
    expectedSituations: ["leaving"],
    group: "contrast:tired_vs_leaving",
  },

  // ---------- neutral / quiet negatives (10 samples, all empty) ----------
  {
    id: "neg-neu-01",
    userText: "刚吃完午饭，下午准备把桌上几本书归置一下。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-02",
    userText: "今天外面云层挺厚的，风吹着还算凉快。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-03",
    userText: "刚泡了杯乌龙茶，打算慢悠悠翻几页小说。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-04",
    userText: "那部片子第二季听说下个月上线，到时候可以看看。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-05",
    userText: "我把桌面的文件夹重新排了一下，看起来清爽多了。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-06",
    userText: "最近听了两张爵士专辑，节奏挺适合晚上当背景音。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-07",
    userText: "刚刚路过菜市场顺手买了把青菜和两个番茄。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-08",
    userText: "朋友上周感冒好像好得差不多了，发消息说已经恢复上班。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-09",
    userText: "下周二可能有点忙，不过现在还挺闲的，随便聊聊吧。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
  {
    id: "neg-neu-10",
    userText: "这个镜头构图真有意思，色彩对比很克制。",
    expectedMoods: [],
    expectedSituations: [],
    group: "neutral",
  },
];

function isRetryableDecisionError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return (
    /429|too_many_requests|rate limit|timed?\s*out|TimeoutError|AbortError|HTTP 50[234]/i.test(
      msg,
    )
  );
}

function retryDelayMs(err: unknown, attempt: number): number {
  const msg = err instanceof Error ? err.message : String(err);
  const secMatch = /retry in\s+(\d+)\s*s/i.exec(msg);
  if (secMatch) return (Number(secMatch[1]) + 2) * 1000;
  return Math.min(30_000, (attempt + 1) * 3_000);
}

/**
 * 实跑 `recall-gate.md` 的 10 个枚举槽位判定并统计单值精确率 / 召回率 / F1（Spec 14 §3.3）。
 * 默认精确率门槛 `precisionTarget = 0.9`；自动化测试仅传入 Mock DecisionClient，真实模型由 CLI 手动执行。
 */
export async function evaluateLessonSlotGate(opts: {
  decisionClient: DecisionClient;
  promptsDir?: string;
  fixtures?: readonly LessonSlotEvalSample[];
  threshold?: number;
  precisionTarget?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxRetries?: number;
  delayMs?: number;
  onProgress?: (done: number, total: number) => void;
}): Promise<LessonSlotEvalReport> {
  const fixtures = opts.fixtures ?? LESSON_SLOT_SYNTHETIC_FIXTURES;
  const threshold = opts.threshold ?? LESSON_SLOT_CONFIDENCE_THRESHOLD;
  const precisionTarget = opts.precisionTarget ?? 0.9;
  const concurrency = Math.max(1, Math.min(16, Math.floor(opts.concurrency ?? 6)));
  const timeoutMs = Math.max(500, Math.floor(opts.timeoutMs ?? 15_000));
  const maxRetries = Math.max(0, Math.min(5, Math.floor(opts.maxRetries ?? 2)));
  const delayMs = Math.max(0, Math.floor(opts.delayMs ?? 0));
  const promptInst = await loadRecallGateInstructions(opts.promptsDir);
  const questions = buildMoodSituationQuestions(promptInst, {
    includeMoods: true,
    includeSituations: true,
  });

  const predictions: Array<
    | {
        sample: LessonSlotEvalSample;
        moods: Set<LessonMood>;
        situations: Set<LessonSituation>;
      }
    | undefined
  > = new Array(fixtures.length);
  const failedSamples: Array<{ id: string; error: string }> = [];
  const backends: Record<string, number> = {};

  let cursor = 0;
  let completed = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= fixtures.length) break;
      const sample = fixtures[idx]!;
      const convLines = [
        ...(sample.recentTurns ?? []).map((m) => `${m.role}: ${escapeConvXml(m.content)}`),
        `user: ${escapeConvXml(sample.userText)}`,
      ];
      const input = `<conversation>\n${convLines.join("\n")}\n</conversation>`;
      let lastErr: unknown = null;
      let succeeded = false;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await opts.decisionClient.decide({
            purpose: "recall_decision",
            input,
            questions,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const backendKey = res.backend?.trim() || "unknown";
          backends[backendKey] = (backends[backendKey] ?? 0) + 1;
          const detected = extractDetectedSituationStates(res.answers, { threshold });
          predictions[idx] = {
            sample,
            moods: new Set(detected.mood),
            situations: new Set(detected.situation),
          };
          succeeded = true;
          break;
        } catch (err) {
          lastErr = err;
          if (attempt < maxRetries && isRetryableDecisionError(err)) {
            await new Promise((r) => setTimeout(r, retryDelayMs(err, attempt)));
            continue;
          }
          break;
        }
      }
      if (!succeeded) {
        failedSamples.push({
          id: sample.id,
          error: (lastErr as Error)?.message ?? String(lastErr),
        });
      }
      completed += 1;
      opts.onProgress?.(completed, fixtures.length);
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, fixtures.length) }, () => worker()));
  const validPredictions = predictions.filter(
    (p): p is { sample: LessonSlotEvalSample; moods: Set<LessonMood>; situations: Set<LessonSituation> } =>
      p !== undefined,
  );

  const metrics: LessonSlotMetric[] = [];
  const computeMetric = (
    kind: "mood" | "situation",
    value: LessonMood | LessonSituation,
  ): LessonSlotMetric => {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    let tn = 0;
    const fpSamples: Array<{ id: string; userText: string }> = [];
    const fnSamples: Array<{ id: string; userText: string }> = [];

    for (const p of validPredictions) {
      const expected =
        kind === "mood"
          ? p.sample.expectedMoods.includes(value as LessonMood)
          : p.sample.expectedSituations.includes(value as LessonSituation);
      const predicted =
        kind === "mood"
          ? p.moods.has(value as LessonMood)
          : p.situations.has(value as LessonSituation);
      if (expected && predicted) tp += 1;
      else if (!expected && predicted) {
        fp += 1;
        if (fpSamples.length < 5) fpSamples.push({ id: p.sample.id, userText: p.sample.userText });
      } else if (expected && !predicted) {
        fn += 1;
        if (fnSamples.length < 5) fnSamples.push({ id: p.sample.id, userText: p.sample.userText });
      } else {
        tn += 1;
      }
    }

    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const passedPrecisionGate = tp > 0 && precision >= precisionTarget;

    return {
      kind,
      value,
      tp,
      fp,
      fn,
      tn,
      precision,
      recall,
      f1,
      passedPrecisionGate,
      fpSamples,
      fnSamples,
    };
  };

  for (const m of LESSON_MOOD_VALUES) metrics.push(computeMetric("mood", m));
  for (const s of LESSON_SITUATION_VALUES) metrics.push(computeMetric("situation", s));

  const enabledMoods = metrics
    .filter((m) => m.kind === "mood" && m.passedPrecisionGate)
    .map((m) => m.value as LessonMood);
  const enabledSituations = metrics
    .filter((m) => m.kind === "situation" && m.passedPrecisionGate)
    .map((m) => m.value as LessonSituation);
  const disabledValues = metrics
    .filter((m) => !m.passedPrecisionGate)
    .map((m) => `${m.kind}:${m.value}`);

  return {
    generatedAt: new Date().toISOString(),
    threshold,
    precisionTarget,
    totalSamples: fixtures.length,
    failedSamples,
    backends,
    metrics,
    enabledMoods,
    enabledSituations,
    disabledValues,
  };
}

export function formatLessonSlotEvalReport(report: LessonSlotEvalReport): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const backendSummary = Object.entries(report.backends)
    .map(([k, n]) => `${k}=${n}`)
    .join(", ");
  const lines: string[] = [
    `=== Spec 14 §3.3 门控枚举准确率报告 (samples=${report.totalSamples}, failed=${report.failedSamples.length}, threshold=${report.threshold}, target>=${pct(report.precisionTarget)}${backendSummary ? `, backend=${backendSummary}` : ""}) ===`,
    "| 槽位 | 值 | TP | FP | FN | Precision | Recall | F1 | 达标 |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: |",
  ];
  for (const m of report.metrics) {
    lines.push(
      `| ${m.kind} | ${m.value} | ${m.tp} | ${m.fp} | ${m.fn} | ${pct(m.precision)} | ${pct(m.recall)} | ${pct(m.f1)} | ${m.passedPrecisionGate ? "PASS" : "FAIL"} |`,
    );
  }
  lines.push("");
  lines.push(`通过精确率门槛（可启用精确匹配）：mood=[${report.enabledMoods.join(", ")}] situation=[${report.enabledSituations.join(", ")}]`);
  if (report.disabledValues.length > 0) {
    lines.push(`未达标（暂只走语义或调判据）：${report.disabledValues.join(", ")}`);
    for (const m of report.metrics) {
      if (m.passedPrecisionGate) continue;
      if (m.fpSamples.length > 0) {
        lines.push(
          `  - [FP] ${m.kind}:${m.value}: ${m.fpSamples.map((s) => `${s.id}(${s.userText.slice(0, 28)})`).join("；")}`,
        );
      }
      if (m.fnSamples.length > 0) {
        lines.push(
          `  - [FN] ${m.kind}:${m.value}: ${m.fnSamples.map((s) => `${s.id}(${s.userText.slice(0, 28)})`).join("；")}`,
        );
      }
    }
  }
  if (report.failedSamples.length > 0) {
    lines.push(
      `失败样本（已跳过不中断）：${report.failedSamples.slice(0, 5).map((f) => `${f.id}(${f.error.slice(0, 40)})`).join("；")}`,
    );
  }
  return lines.join("\n");
}
