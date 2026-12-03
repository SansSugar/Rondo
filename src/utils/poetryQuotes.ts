export interface PoetryQuote {
  line1: string;
  trans1?: string;
  focusLine: string;
  focusTrans?: string;
  line3: string;
  trans3?: string;
  author: string;
}

export interface IdlePoeticTheme {
  /** 槽位 1：中文主标题 */
  title: string;
  /** 槽位 2：西文副标题 */
  subtitle: string;
  /** 槽位 3：西语/拉丁语短标签 */
  badge: string;
}

/** 未载入曲目时唱片机下方展示的空闲主题列表。 */
export const IDLE_POETIC_THEMES: IdlePoeticTheme[] = [
  {
    title: "琴弦在无人处渴望",
    subtitle: "Where silent strings await the wind",
    badge: "OPUS", // 拉丁语：乐章 / 杰作
  },
  {
    title: "向孤独赠以一抹音",
    subtitle: "A gentle tone gifted unto solitude",
    badge: "ALMA", // 西班牙语：灵魂 / 心神
  },
  {
    title: "夜色如水银般流淌",
    subtitle: "Night descends like shimmering quicksilver",
    badge: "SONIDO", // 西班牙语：声音 / 原音
  },
  {
    title: "在寂静与回声之间",
    subtitle: "Between silence and resonance all flows",
    badge: "AURA", // 西语/拉丁：灵韵 / 气韵
  },
  {
    title: "让旋律拥抱静默",
    subtitle: "Let melody embrace the quietude",
    badge: "ECO", // 西班牙语：回声 / 共鸣
  },
  {
    title: "于无声处听见世界",
    subtitle: "Hearing the universe within stillness",
    badge: "SONUS", // 拉丁语：纯音之源
  },
  {
    title: "时间在乐声中静止",
    subtitle: "Time stands still amidst passing chords",
    badge: "TIEMPO", // 西班牙语：时间 / 节拍
  },
  {
    title: "雕像在呼吸与沉静",
    subtitle: "Statues breathing in ancient silence",
    badge: "OPUS", // 拉丁语：作品
  },
  {
    title: "生命是清醒的漫游",
    subtitle: "A lucid journey upon gentle breezes",
    badge: "ALMA", // 西班牙语：心魂
  },
  {
    title: "万物都在回声苏醒",
    subtitle: "All creations awaken in echoing notes",
    badge: "ECO", // 西班牙语：回声
  },
];

export const IDLE_THEME_STORAGE_KEY = "rondo_idle_poetic_theme";

export function getRandomIdlePoeticTheme(): IdlePoeticTheme {
  const index = Math.floor(Math.random() * IDLE_POETIC_THEMES.length);
  return IDLE_POETIC_THEMES[index];
}

export function getStoredIdlePoeticTheme(): IdlePoeticTheme {
  try {
    const raw = localStorage.getItem(IDLE_THEME_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<IdlePoeticTheme>;
      if (
        typeof parsed?.title === "string" &&
        typeof parsed?.subtitle === "string" &&
        typeof parsed?.badge === "string"
      ) {
        return {
          title: parsed.title,
          subtitle: parsed.subtitle,
          badge: parsed.badge,
        };
      }
    }
  } catch {
    // 忽略本地存储读取异常，回退默认诗意主题
  }
  return IDLE_POETIC_THEMES[0];
}

/** 向后兼容：仅含主标题的空闲文案列表。 */
export const IDLE_TITLE_QUOTES: string[] = IDLE_POETIC_THEMES.map((t) => t.title);

export function getRandomIdleTitle(): string {
  return getRandomIdlePoeticTheme().title;
}

/** 空闲状态下歌词区展示的诗歌库（已去除冒号与破折号以适应居中排版）。 */
export const POETRY_QUOTES: PoetryQuote[] = [
  {
    line1: "你这听者的神殿在无边寂静中悄然升起",
    trans1: "A temple in the listening heart arose in quietness",
    focusLine: "雕像在呼吸而柱石正沉静如初",
    focusTrans: "The statues breathing and the pillars resting in silence",
    line3: "你这立于途中的时间与回响",
    trans3: "You standing on the path of time and resonance",
    author: "里尔克 · 《致奥尔弗斯十四行诗》",
  },
  {
    line1: "岁月不审而光阴正悄悄漫延",
    trans1: "Time flows gently without judging the world",
    focusLine: "旋律的悠远来自岁月的沉静",
    focusTrans: "The resonance of melody springs from the stillness of years",
    line3: "生命是一场清醒的漫游且听风吟",
    trans3: "Life is a lucid wandering, listen to the murmur of wind",
    author: "木心 · 《即兴判断》",
  },
  {
    line1: "人类在微小的球体上睡眠并且醒来",
    trans1: "On this delicate sphere mortals slumber and awaken",
    focusLine: "在寂静与回声之间万物正轻轻流淌",
    focusTrans: "Between silence and echo all creations flow in gentle grace",
    line3: "向两亿光年的孤独赠以一抹旋律",
    trans3: "Gifting two billion light-years of solitude with a passing chord",
    author: "谷川俊太郎 · 《二十亿光年的孤独》",
  },
  {
    line1: "沉浸在柔和的微风里唤醒幽香",
    trans1: "Stealing and giving odour upon a bank of violets",
    focusLine: "如果音乐是爱的食粮那么奏下去吧",
    focusTrans: "If music be the food of love, play on",
    line3: "让旋律满溢直到心灵为之陶醉",
    trans3: "Give me excess of it that the listening soul may wonder",
    author: "莎士比亚 · 《第十二夜》",
  },
  {
    line1: "我们在大地的胸膛上寻找不可言说的宁静",
    trans1: "We wander upon earth seeking unuttered stillness",
    focusLine: "音乐是灵魂在无声世界里的低语",
    focusTrans: "Music is the whisper of the soul in a quiet universe",
    line3: "它融化了心底的冰霜唤醒无尽遐想",
    trans3: "It softens the winters of mind and awakens eternal reverie",
    author: "纪伯伦 · 《沙与沫》",
  },
  {
    line1: "只有在流逝的光阴中时间才被征服",
    trans1: "Only through time time is conquered",
    focusLine: "你就是音乐只要乐声还在回响",
    focusTrans: "You are the music while the melody still echoes",
    line3: "在静止的光点里那是舞蹈所在",
    trans3: "At the still point of turning world, there dance is",
    author: "T.S. 艾略特 · 《四首四重奏》",
  },
  {
    line1: "夜色如水银般从群星之间倾泻而下",
    trans1: "Night descends like quicksilver from the distant stars",
    focusLine: "琴弦在无人触碰时也怀揣着渴望",
    focusTrans: "Strings yearn for touch even in the quietest hours",
    line3: "每一个音符都通向不可抵达的彼岸",
    trans3: "Every note leads to an unreached horizon",
    author: "博尔赫斯 · 《老虎的金黄》",
  },
  {
    line1: "在看不见的城市上空飞翔着古老的旋律",
    trans1: "Ancient melodies float above the invisible cities",
    focusLine: "记忆不是过去的影子而是正在发生的乐章",
    focusTrans: "Memory is not a shadow but a movement taking place",
    line3: "风把声音送向每一个渴望停留的窗台",
    trans3: "The wind delivers resonance to every awaiting windowsill",
    author: "卡尔维诺 · 《看不见的城市》",
  },
];

export function getRandomPoetry(): PoetryQuote {
  const index = Math.floor(Math.random() * POETRY_QUOTES.length);
  return POETRY_QUOTES[index];
}
