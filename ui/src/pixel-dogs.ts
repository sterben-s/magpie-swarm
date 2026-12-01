import { escapeHtml, getModelFamily, ModelFamily } from './utils';

export type DogBreed =
  | 'schnauzer'
  | 'corgi'
  | 'shiba'
  | 'husky'
  | 'collie'
  | 'samoyed'
  | 'golden'
  | 'beagle'
  | 'frenchie';

export type DogVisualState = 'working' | 'idle' | 'done' | 'error';

export interface DogSpec {
  id: string;
  name: string;
  breed: DogBreed;
  isCoordinator: boolean;
  family: ModelFamily;
  accentHex: string;
  collarHex: string;
  collarHiHex: string;
}

const BREED_LIST: DogBreed[] = [
  'corgi',
  'shiba',
  'husky',
  'collie',
  'samoyed',
  'golden',
  'beagle',
  'frenchie',
];

const BREED_STYLE: Record<
  DogBreed,
  { accentHex: string; collarHex: string; collarHiHex: string }
> = {
  schnauzer: { accentHex: '#D9A74A', collarHex: '#2563EB', collarHiHex: '#60A5FA' },
  corgi: { accentHex: '#FACC15', collarHex: '#2563EB', collarHiHex: '#60A5FA' },
  shiba: { accentHex: '#F97316', collarHex: '#DC2626', collarHiHex: '#F87171' },
  husky: { accentHex: '#38BDF8', collarHex: '#1D4ED8', collarHiHex: '#60A5FA' },
  collie: { accentHex: '#10B981', collarHex: '#059669', collarHiHex: '#34D399' },
  samoyed: { accentHex: '#F472B6', collarHex: '#EC4899', collarHiHex: '#F9A8D4' },
  golden: { accentHex: '#F59E0B', collarHex: '#0EA5E9', collarHiHex: '#38BDF8' },
  beagle: { accentHex: '#D97706', collarHex: '#C026D3', collarHiHex: '#E879F9' },
  frenchie: { accentHex: '#A855F7', collarHex: '#EAB308', collarHiHex: '#FDE047' },
};

const COLLAR_BY_FAMILY: Record<ModelFamily, string> = {
  gemini: '#2563EB',
  codex: '#0D9488',
  workbuddy: '#D97706',
  claude: '#7C3AED',
  neutral: '#E11D48',
};

function hashString(input: string): number {
  let h = 7;
  for (const ch of input) {
    h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  }
  return h;
}

export function resolveDogSpec(
  memberId: string,
  memberName?: string,
  model?: string,
  harness?: string
): DogSpec {
  const cleanId = (memberId || memberName || 'worker').trim();
  const isCoordinator =
    cleanId.toLowerCase() === 'coordinator' || (harness || '').toLowerCase() === 'antigravity';
  const family = getModelFamily(model, harness);
  const h = hashString(cleanId);
  const breed: DogBreed = isCoordinator ? 'schnauzer' : BREED_LIST[h % BREED_LIST.length];
  const st = BREED_STYLE[breed];
  const collarHex = st.collarHex || COLLAR_BY_FAMILY[family];

  return {
    id: cleanId,
    name: memberName || cleanId,
    breed,
    isCoordinator,
    family,
    accentHex: st.accentHex,
    collarHex,
    collarHiHex: st.collarHiHex,
  };
}

export function normalizeDogState(rawState?: string): DogVisualState {
  const s = (rawState || '').toLowerCase().trim();
  if (s === 'working' || s === 'running' || s === 'in_progress' || s === 'busy') return 'working';
  if (s === 'error' || s === 'failed' || s === 'blocked' || s === 'stuck') return 'error';
  if (s === 'done' || s === 'completed' || s === 'success') return 'done';
  return 'idle';
}

const COORD_TILE_PATTERN = encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24'><path d='M12 2l9 5v10l-9 5-9-5V7z' fill='none' stroke='rgba(255,255,255,0.06)' stroke-width='1.1'/></svg>"
).replace(/'/g, '%27');

export function dogTileBgStyle(spec: DogSpec): string {
  if (spec.isCoordinator) {
    return `background:#1C1B22 url('data:image/svg+xml,${COORD_TILE_PATTERN}')`;
  }
  return `background:color-mix(in srgb, ${spec.accentHex} 20%, var(--sw-card, #ffffff))`;
}

interface BreedPalette {
  ol: string;
  hi: string;
  mid: string;
  sh: string;
  belly: string;
  ear: string;
  saddle?: string;
  eye?: string;
  nose: string;
}

const BREED_PALETTES: Record<DogBreed, BreedPalette> = {
  // Coordinator：椒盐灰雪纳瑞
  schnauzer: {
    ol: '#181C24',
    hi: '#CBD5E1',
    mid: '#8E9AAF',
    sh: '#5C677D',
    belly: '#F1F5F9',
    ear: '#475569',
    saddle: '#64748B',
    nose: '#0F172A',
  },
  // 1. 柯基：明黄橘毛 + 白胸腹 + 小蓝项圈
  corgi: {
    ol: '#4A2511',
    hi: '#FFE066',
    mid: '#F59E0B',
    sh: '#D97706',
    belly: '#FFFFFF',
    ear: '#EA580C',
    nose: '#29150B',
  },
  // 2. 柴犬：赤橘毛 + 白脸颊 + 翘卷尾 + 红项圈
  shiba: {
    ol: '#451A03',
    hi: '#FF9E5E',
    mid: '#F97316',
    sh: '#C2410C',
    belly: '#FFF7ED',
    ear: '#C2410C',
    nose: '#271206',
  },
  // 3. 哈士奇：冰蓝灰黑背 + 经典白脸 + 冰蓝眼
  husky: {
    ol: '#0F172A',
    hi: '#93C5FD',
    mid: '#64748B',
    sh: '#334155',
    belly: '#FFFFFF',
    ear: '#1E293B',
    saddle: '#1E293B',
    eye: '#38BDF8',
    nose: '#0F172A',
  },
  // 4. 边牧：经典黑白奶牛花纹 + 半垂耳 + 翠绿项圈
  collie: {
    ol: '#111827',
    hi: '#374151',
    mid: '#1F2937',
    sh: '#111827',
    belly: '#FFFFFF',
    ear: '#111827',
    saddle: '#111827',
    nose: '#090D16',
  },
  // 5. 萨摩耶：雪白蓬松毛球 + 粉红领结
  samoyed: {
    ol: '#334155',
    hi: '#FFFFFF',
    mid: '#F8FAFC',
    sh: '#DCE6F2',
    belly: '#FFFFFF',
    ear: '#E2E8F0',
    nose: '#1E293B',
  },
  // 6. 金毛：暖金黄长毛 + 标志性大垂耳 + 天蓝项圈
  golden: {
    ol: '#4A2B0E',
    hi: '#FDE68A',
    mid: '#F59E0B',
    sh: '#B45309',
    belly: '#FEF3C7',
    ear: '#D97706',
    nose: '#29150B',
  },
  // 7. 比格犬：奶油白 + 棕红 + 黑背三花 + 大垂耳 + 紫红项圈
  beagle: {
    ol: '#2D1A10',
    hi: '#F59E0B',
    mid: '#D97706',
    sh: '#B45309',
    belly: '#FFF8F0',
    ear: '#9A3412',
    saddle: '#292524',
    nose: '#1C1917',
  },
  // 8. 法斗：浅紫粉可爱犬 + 蝙蝠耳 + 金黄项圈
  frenchie: {
    ol: '#3B0764',
    hi: '#E9D5FF',
    mid: '#C084FC',
    sh: '#9333EA',
    belly: '#FDF4FF',
    ear: '#7E22CE',
    nose: '#2E1065',
  },
};

/**
 * 经典侧身/四分之三侧身四足像素小狗（24×24）：
 * - 朝左：明显向前探出的吻部（x=1..4）+ 黑鼻头，头部（x=4..11），躯干（x=8..18），四条小腿与爪子（y=17..21），翘起摇摆尾巴（x=18..22）
 * - 无任何横向条纹背心，仅用单色项圈/小领结与犬种自然毛色区分
 * - working: 四足迈步小跑 + 尾巴欢快摇摆 + 眨眼/微光
 * - idle: 经典狗狗坐姿（后腿坐地、前腿直撑、抬头闭眼打盹 + zZ）
 */
function drawPixelDog(
  canvas: HTMLCanvasElement,
  spec: DogSpec,
  state: DogVisualState,
  frame: 0 | 1
): void {
  const W = 24;
  const H = 24;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, H);

  const P = BREED_PALETTES[spec.breed];
  const px = (x: number, y: number, col: string) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    ctx.fillStyle = col;
    ctx.fillRect(x, y, 1, 1);
  };
  const hline = (x0: number, x1: number, y: number, col: string) => {
    for (let x = x0; x <= x1; x++) px(x, y, col);
  };
  const rect = (x0: number, y0: number, x1: number, y1: number, col: string) => {
    for (let y = y0; y <= y1; y++) hline(x0, x1, y, col);
  };

  const sitting = state === 'idle' || state === 'done';
  const dy = state === 'working' && frame === 1 ? -1 : 0;

  // 地面影子
  hline(5, 18, 22, 'rgba(15, 23, 42, 0.14)');

  // =========================================================================
  // 1. 经典侧身头部 + 向前探出吻部 + 黑鼻头（头部 x=4..11, 吻部 x=1..5）
  // =========================================================================
  // 头顶轮廓与填充
  hline(6, 10, 4 + dy, P.ol);
  px(5, 5 + dy, P.ol);
  px(11, 5 + dy, P.ol);
  px(4, 6 + dy, P.ol);
  px(12, 6 + dy, P.ol);
  px(4, 7 + dy, P.ol);
  px(12, 7 + dy, P.ol);

  // 向前探出的吻部/口鼻轮廓（x=1..4, y=8..11）
  hline(2, 4, 7 + dy, P.ol);
  px(1, 8 + dy, P.ol);
  px(1, 9 + dy, P.ol);
  px(1, 10 + dy, P.ol);
  hline(2, 5, 11 + dy, P.ol);

  // 头部毛色填充
  hline(6, 10, 5 + dy, P.hi);
  rect(5, 6 + dy, 11, 9 + dy, P.mid);
  hline(5, 11, 6 + dy, P.hi);
  rect(4, 8 + dy, 11, 11 + dy, P.mid);

  // 吻部填充（多数犬种口鼻为浅色/白色，雪纳瑞为花白胡须）
  const snoutCol =
    spec.breed === 'shiba' ||
    spec.breed === 'corgi' ||
    spec.breed === 'husky' ||
    spec.breed === 'collie' ||
    spec.breed === 'beagle' ||
    spec.breed === 'schnauzer' ||
    spec.breed === 'samoyed'
      ? P.belly
      : P.hi;
  rect(2, 8 + dy, 5, 10 + dy, snoutCol);
  if (spec.breed === 'corgi' || spec.breed === 'shiba' || spec.breed === 'husky') {
    // 面颊白毛延伸
    rect(4, 9 + dy, 7, 11 + dy, P.belly);
  }
  if (spec.breed === 'collie') {
    // 边牧额前白鼻梁
    px(5, 6 + dy, P.belly);
    px(5, 7 + dy, P.belly);
  }
  if (spec.breed === 'schnauzer') {
    // 雪纳瑞浓白眉 + 标志性垂坠白胡须
    hline(5, 7, 6 + dy, P.belly);
    rect(2, 9 + dy, 5, 12 + dy, P.belly);
    px(3, 12 + dy, P.ol);
    px(4, 12 + dy, P.ol);
  }

  // 黑鼻头 + 腮红 + 嘴角微笑
  px(1, 8 + dy, P.nose);
  px(2, 8 + dy, P.nose);
  px(2, 10 + dy, P.ol);
  px(6, 9 + dy, 'rgba(255, 110, 145, 0.58)');

  // 眼睛（working/done 亮晶晶大眼；idle 闭眼小憩）
  if (state === 'idle') {
    hline(5, 6, 8 + dy, P.ol);
  } else {
    px(5, 7 + dy, '#FFFFFF');
    px(6, 7 + dy, P.eye || P.ol);
    px(5, 8 + dy, P.eye || P.ol);
    px(6, 8 + dy, P.ol);
  }

  // =========================================================================
  // 2. 清晰立耳 / 垂耳 / 蝙蝠耳 + 总控雪纳瑞金色皇冠
  // =========================================================================
  const earHop = state === 'working' && frame === 1 ? -1 : 0;
  if (spec.breed === 'golden' || spec.breed === 'beagle') {
    // 标志性大垂耳（沿侧脸垂落到 y=11）
    hline(8, 10, 5 + dy, P.ol);
    rect(8, 6 + dy, 11, 10 + dy, P.ear);
    px(11, 6 + dy, P.ol);
    px(11, 7 + dy, P.ol);
    px(11, 8 + dy, P.ol);
    px(11, 9 + dy, P.ol);
    px(11, 10 + dy, P.ol);
    px(8, 7 + dy, P.ol);
    px(8, 8 + dy, P.ol);
    px(8, 9 + dy, P.ol);
    hline(9, 10, 11 + dy, P.ol);
  } else if (spec.breed === 'frenchie') {
    // 大蝙蝠立耳
    px(8, 1 + dy, P.ol);
    px(9, 1 + dy, P.ol);
    px(7, 2 + dy, P.ol);
    px(10, 2 + dy, P.ol);
    px(7, 3 + dy, P.ol);
    px(10, 3 + dy, P.ol);
    rect(8, 2 + dy, 9, 4 + dy, P.ear);
    px(9, 3 + dy, P.belly);
  } else if (spec.breed === 'collie') {
    // 边牧半垂耳（耳尖向前微微折下）
    px(8, 3 + dy, P.ol);
    px(9, 2 + dy, P.ol);
    px(10, 3 + dy, P.ol);
    px(7, 4 + dy, P.ol);
    px(9, 3 + dy, P.ear);
    px(9, 4 + dy, P.ear);
    px(10, 4 + dy, P.ear);
  } else {
    // 大尖立耳（柯基特大立耳 / 柴犬 / 哈士奇 / 萨摩耶 / 雪纳瑞）
    const earH = spec.breed === 'corgi' ? 3 : 2;
    px(9, 4 - earH + dy + earHop, P.ol);
    px(8, 5 - earH + dy + earHop, P.ol);
    px(10, 5 - earH + dy + earHop, P.ol);
    rect(9, 5 - earH + dy + earHop, 10, 4 + dy, P.ear);
    px(8, 4 + dy, P.ol);
    px(11, 4 + dy, P.ol);
    px(9, 4 + dy, P.belly);
  }

  // Coordinator 雪纳瑞金色小皇冠（带高光与红宝石）
  if (spec.isCoordinator) {
    const g1 = '#F7CE5B';
    const g2 = '#FFF3B0';
    const g3 = '#C98A2B';
    hline(5, 9, 3 + dy, g1);
    px(5, 2 + dy, g2);
    px(7, 2 + dy, g2);
    px(9, 2 + dy, g2);
    px(7, 1 + dy, g2);
    px(5, 3 + dy, g3);
    px(9, 3 + dy, g3);
    px(7, 3 + dy, '#E4566A');
  }

  // =========================================================================
  // 3. 躯干 + 四条小腿与爪子 + 项圈/领结 + 翘尾
  // =========================================================================
  if (sitting) {
    // 【经典狗狗坐姿】：前胸挺立、前腿直撑、后腿弯坐着地（绝不压扁！）
    // 颈部与倾斜背部
    px(12, 8 + dy, P.ol);
    px(13, 10, P.ol);
    px(14, 11, P.ol);
    px(15, 12, P.ol);
    px(16, 13, P.ol);
    px(17, 14, P.ol);
    rect(18, 15, 18, 19, P.ol);
    px(17, 20, P.ol);

    // 胸前轮廓
    px(6, 12, P.ol);
    rect(5, 13, 5, 17, P.ol);

    // 坐姿躯干填充
    rect(7, 11, 12, 16, P.mid);
    rect(8, 12, 15, 18, P.mid);
    rect(11, 13, 17, 19, P.mid);
    hline(12, 15, 12, P.hi);
    rect(15, 14, 17, 18, P.sh);

    // 特殊花纹（三花比格黑背 / 哈士奇背鞍 / 边牧奶牛背 / 白胸腹）
    if (P.saddle) {
      rect(12, 12, 16, 15, P.saddle);
    }
    // 胸口自然浅色腹毛（无横条纹！）
    rect(6, 13, 8, 17, P.belly);
    if (spec.breed === 'beagle' || spec.breed === 'collie' || spec.breed === 'corgi') {
      rect(7, 14, 9, 17, P.belly);
    }

    // 简洁单色项圈（斜挂于脖颈）或萨摩耶粉红小领结
    hline(6, 11, 11, spec.collarHex);
    hline(7, 12, 12, spec.collarHiHex);
    if (spec.breed === 'samoyed') {
      px(6, 12, '#EC4899');
      px(7, 12, '#F9A8D4');
      px(8, 12, '#EC4899');
      px(7, 13, '#DB2777');
    } else {
      px(6, 12, '#FFE066');
    }

    // 直撑的前两条小腿与爪子（x=6..9, y=17..21）
    const legCol =
      spec.breed === 'corgi' || spec.breed === 'collie' || spec.breed === 'beagle' || spec.breed === 'husky'
        ? P.belly
        : P.mid;
    rect(6, 16, 7, 20, legCol);
    px(5, 18, P.ol);
    px(5, 19, P.ol);
    px(5, 20, P.ol);
    hline(5, 7, 21, P.ol);
    // 另一侧略错开的前腿
    rect(9, 17, 10, 20, P.sh);
    px(8, 18, P.ol);
    px(8, 19, P.ol);
    px(8, 20, P.ol);
    hline(8, 10, 21, P.ol);

    // 弯坐着地的后腿与后爪（x=13..17, y=16..21）
    rect(13, 16, 16, 19, P.sh);
    rect(12, 19, 14, 20, legCol);
    px(11, 20, P.ol);
    hline(12, 16, 21, P.ol);
  } else {
    // 【经典四足站立/小跑姿态】：水平背部 + 明显四条小腿 + 迈步动效
    // 背部与胸腹轮廓
    hline(12, 17, 11 + dy, P.ol);
    px(18, 12 + dy, P.ol);
    px(19, 13 + dy, P.ol);
    rect(19, 14 + dy, 19, 16 + dy, P.ol);
    px(6, 12 + dy, P.ol);
    px(5, 13 + dy, P.ol);
    rect(5, 14 + dy, 5, 16 + dy, P.ol);
    hline(9, 14, 17 + dy, P.ol);

    // 躯干填充
    rect(6, 12 + dy, 18, 16 + dy, P.mid);
    hline(11, 17, 12 + dy, P.hi);
    hline(9, 15, 16 + dy, P.sh);

    if (P.saddle) {
      rect(12, 12 + dy, 17, 15 + dy, P.saddle);
    }

    // 胸口与肚子自然浅色毛
    rect(6, 13 + dy, 8, 16 + dy, P.belly);
    if (spec.breed === 'corgi' || spec.breed === 'shiba' || spec.breed === 'beagle' || spec.breed === 'collie') {
      hline(9, 14, 16 + dy, P.belly);
    }

    // 简洁单色项圈 / 萨摩耶小领结
    hline(6, 11, 11 + dy, spec.collarHex);
    hline(7, 11, 12 + dy, spec.collarHiHex);
    if (spec.breed === 'samoyed') {
      px(5, 12 + dy, '#EC4899');
      px(6, 12 + dy, '#F9A8D4');
      px(7, 12 + dy, '#EC4899');
    } else {
      px(6, 12 + dy, '#FFE066');
    }

    // 四条小腿与爪子（working 双帧交替迈步！）
    const legCol =
      spec.breed === 'corgi' || spec.breed === 'collie' || spec.breed === 'beagle' || spec.breed === 'husky'
        ? P.belly
        : P.mid;
    const legY0 = 17 + dy;
    const shortLeg = spec.breed === 'corgi' ? 1 : 0; // 柯基小短腿

    if (frame === 0) {
      // 前左腿向前跨出、前右腿微收；后左腿向后蹬、后右腿向前
      rect(5, legY0, 6, 20 - shortLeg, legCol);
      px(4, 19 - shortLeg, P.ol);
      hline(4, 6, 21 - shortLeg, P.ol);
      px(7, legY0, P.ol);

      rect(9, legY0, 10, 19 - shortLeg, P.sh);
      hline(9, 10, 20 - shortLeg, P.ol);

      rect(14, legY0, 15, 20 - shortLeg, legCol);
      hline(14, 15, 21 - shortLeg, P.ol);

      rect(17, legY0, 18, 19 - shortLeg, P.sh);
      px(19, 18 - shortLeg, P.ol);
      hline(17, 19, 20 - shortLeg, P.ol);
    } else {
      // 交替迈步帧
      rect(7, legY0, 8, 20 - shortLeg, legCol);
      hline(6, 8, 21 - shortLeg, P.ol);

      rect(9, legY0, 10, 19 - shortLeg, P.sh);
      hline(9, 10, 20 - shortLeg, P.ol);

      rect(13, legY0, 14, 19 - shortLeg, P.sh);
      hline(13, 14, 20 - shortLeg, P.ol);

      rect(16, legY0, 17, 20 - shortLeg, legCol);
      hline(16, 17, 21 - shortLeg, P.ol);
    }
  }

  // =========================================================================
  // 4. 屁股后翘起的小尾巴（按犬种造型 + 摇摆动效）
  // =========================================================================
  const wag = frame === 1 ? 1 : 0;
  const tailBaseY = sitting ? 15 : 12 + dy;

  if (spec.breed === 'corgi') {
    // 柯基毛球小短尾
    px(19, tailBaseY, P.ol);
    px(20, tailBaseY - wag, P.hi);
    px(20, tailBaseY + 1 - wag, P.belly);
    px(21, tailBaseY - wag, P.ol);
  } else if (spec.breed === 'shiba' || spec.breed === 'husky' || spec.breed === 'samoyed') {
    // 蓬松大卷尾（翘在屁股上方）
    rect(18, tailBaseY - 2 - wag, 20, tailBaseY, P.mid);
    px(19, tailBaseY - 3 - wag, P.ol);
    px(20, tailBaseY - 3 - wag, P.ol);
    px(21, tailBaseY - 2 - wag, P.ol);
    px(21, tailBaseY - 1 - wag, P.ol);
    px(19, tailBaseY - 1 - wag, P.belly);
  } else {
    // 翘起活泼长尾（金毛/边牧/比格/雪纳瑞/法斗）
    const tailLen = spec.breed === 'frenchie' || spec.breed === 'schnauzer' ? 2 : 3;
    for (let k = 1; k <= tailLen; k++) {
      const tx = 18 + k;
      const ty = tailBaseY - k + (wag ? 1 : 0);
      px(tx, ty - 1, P.ol);
      px(tx, ty, k === tailLen && spec.breed === 'collie' ? P.belly : P.hi);
      px(tx, ty + 1, P.ol);
    }
  }

  // =========================================================================
  // 5. 状态气泡（idle zZ / working 奔跑闪星 / error 红感叹号 / done 小绿星）
  // =========================================================================
  if (state === 'idle') {
    const zCol = '#94A3B8';
    if (frame === 0) {
      hline(17, 19, 5, zCol);
      px(18, 6, zCol);
      hline(17, 19, 7, zCol);
    } else {
      hline(19, 22, 2, zCol);
      px(21, 3, zCol);
      px(20, 4, zCol);
      hline(19, 22, 5, zCol);
    }
  } else if (state === 'working' && frame === 1) {
    px(21, 4, spec.collarHiHex);
    px(22, 5, '#FFE066');
    px(20, 5, '#FFE066');
  } else if (state === 'error') {
    const errCol = frame === 0 ? '#EF4444' : '#F97316';
    px(20, 2, errCol);
    px(20, 3, errCol);
    px(20, 4, errCol);
    px(20, 6, errCol);
  } else if (state === 'done' && frame === 0) {
    const okCol = '#63984F';
    px(19, 4, okCol);
    px(20, 5, okCol);
    px(21, 4, okCol);
    px(22, 3, okCol);
  }
}

const spriteCanvasCache = new Map<string, HTMLCanvasElement>();
const spriteDataUrlCache = new Map<string, string>();

function getDogCanvas(spec: DogSpec, state: DogVisualState, frame: 0 | 1): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const key = `${spec.id}\0${spec.breed}\0${spec.collarHex}\0${state}\0${frame}`;
  let cv = spriteCanvasCache.get(key);
  if (!cv) {
    if (spriteCanvasCache.size > 1024) spriteCanvasCache.clear();
    cv = document.createElement('canvas');
    drawPixelDog(cv, spec, state, frame);
    spriteCanvasCache.set(key, cv);
  }
  return cv;
}

function blitDog(dst: HTMLCanvasElement, spec: DogSpec, state: DogVisualState, frame: 0 | 1): void {
  const src = getDogCanvas(spec, state, frame);
  if (!src) return;
  if (dst.width !== src.width) dst.width = src.width;
  if (dst.height !== src.height) dst.height = src.height;
  const ctx = dst.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, src.width, src.height);
  ctx.drawImage(src, 0, 0);
}

export function getDogImageSrc(
  memberId: string,
  memberName?: string,
  model?: string,
  harness?: string,
  state: DogVisualState = 'done'
): string {
  const spec = resolveDogSpec(memberId, memberName, model, harness);
  const key = `${spec.id}\0${spec.breed}\0${spec.collarHex}\0${state}`;
  let url = spriteDataUrlCache.get(key);
  if (!url) {
    const cv = getDogCanvas(spec, state, 0);
    if (!cv || typeof cv.toDataURL !== 'function') return '';
    try {
      url = cv.toDataURL();
    } catch {
      return '';
    }
    if (spriteDataUrlCache.size > 512) spriteDataUrlCache.clear();
    spriteDataUrlCache.set(key, url);
  }
  return url;
}

export function dogSpriteMarkup(
  memberId: string,
  state: DogVisualState,
  memberName?: string,
  model?: string,
  harness?: string
): string {
  const spec = resolveDogSpec(memberId, memberName, model, harness);
  return `<span class="dogbox" data-state="${escapeHtml(state)}"><span class="dogwrap" data-dog-id="${escapeHtml(spec.id)}" data-dog-name="${escapeHtml(spec.name)}" data-dog-model="${escapeHtml(model || '')}" data-dog-harness="${escapeHtml(harness || '')}" data-state="${escapeHtml(state)}"><canvas></canvas><canvas></canvas></span></span>`;
}

export function paintDogSprites(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('.dogwrap').forEach((wrap) => {
    const canvases = wrap.querySelectorAll('canvas');
    if (canvases.length < 2) return;
    const spec = resolveDogSpec(
      wrap.dataset.dogId || 'worker',
      wrap.dataset.dogName,
      wrap.dataset.dogModel,
      wrap.dataset.dogHarness
    );
    const st = normalizeDogState(wrap.dataset.state);
    blitDog(canvases[0], spec, st, 0);
    blitDog(canvases[1], spec, st, 1);
  });
}

export function snapDogs(root: ParentNode): void {
  if (typeof window === 'undefined') return;
  const dpr = window.devicePixelRatio || 1;
  const boxes = Array.from(root.querySelectorAll<HTMLElement>('.dogbox'));
  if (!boxes.length) return;
  const coords = boxes.map((box) => {
    const r = box.getBoundingClientRect();
    const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(box.style.transform || '');
    return {
      x: r.left - (m ? Number(m[1]) : 0),
      y: r.top - (m ? Number(m[2]) : 0),
    };
  });
  boxes.forEach((box, idx) => {
    const fx = (coords[idx].x * dpr) % 1;
    const fy = (coords[idx].y * dpr) % 1;
    const dx = (fx > 0.5 ? 1 - fx : -fx) / dpr;
    const dy = (fy > 0.5 ? 1 - fy : -fy) / dpr;
    box.style.transform =
      Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01 ? `translate(${dx}px,${dy}px)` : '';
  });
}
