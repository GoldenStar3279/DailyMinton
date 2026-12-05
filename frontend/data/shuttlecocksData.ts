export type DesignatedShuttlecockTag = "기본 지정콕" | "지정콕";

export interface DesignatedShuttlecockItem {
  name: string;
  tag: DesignatedShuttlecockTag;
  desc?: string;
}

export interface PersistedDesignatedShuttlecocks {
  shuttlecocks: DesignatedShuttlecockItem[];
  updatedAt: number;
}

export const DESIGNATED_SHUTTLECOCKS_STORAGE_KEY =
  "dailyminton_designated_shuttlecocks_v1";

export const DEFAULT_DESIGNATED_SHUTTLECOCKS: DesignatedShuttlecockItem[] = [
  {
    name: "삼화더블랙",
    tag: "기본 지정콕",
    desc: "내구성과 비행 안정성이 우수한 메인 지정구",
  },
  {
    name: "삼화900",
    tag: "지정콕",
    desc: "정모 호환 제출 가능 지정구",
  },
  {
    name: "KBB79",
    tag: "지정콕",
    desc: "정모 호환 제출 가능 지정구",
  },
  {
    name: "보본365",
    tag: "지정콕",
    desc: "정모 호환 제출 가능 지정구",
  },
  {
    name: "닉텐블랙",
    tag: "지정콕",
    desc: "정모 호환 제출 가능 지정구",
  },
];

function resolveDefaultDesc(tag: DesignatedShuttlecockTag): string {
  return tag === "기본 지정콕"
    ? "내구성과 비행 안정성이 우수한 메인 지정구"
    : "정모 호환 제출 가능 지정구";
}

/**
 * 지정콕 목록을 공백·대소문자 중복 없이 정규화합니다.
 * 빈 배열(`[]`)도 의도적으로 전체 삭제된 유효 상태로 보존합니다.
 */
export function normalizeDesignatedShuttlecockList(
  raw: unknown
): DesignatedShuttlecockItem[] {
  if (!Array.isArray(raw)) {
    return DEFAULT_DESIGNATED_SHUTTLECOCKS.map((item) => ({ ...item }));
  }

  const seenNames = new Set<string>();
  const normalized: DesignatedShuttlecockItem[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as {
      name?: unknown;
      tag?: unknown;
      desc?: unknown;
    };
    const rawName =
      typeof candidate.name === "string" ? candidate.name.trim() : "";
    if (!rawName) continue;

    const dedupKey = rawName.toLowerCase();
    if (seenNames.has(dedupKey)) continue;
    seenNames.add(dedupKey);

    const tag: DesignatedShuttlecockTag =
      candidate.tag === "기본 지정콕" ? "기본 지정콕" : "지정콕";
    const desc =
      typeof candidate.desc === "string" && candidate.desc.trim().length > 0
        ? candidate.desc.trim()
        : resolveDefaultDesc(tag);

    normalized.push({
      name: rawName,
      tag,
      desc,
    });
  }

  return normalized;
}

export function readLocalDesignatedShuttlecocks(): PersistedDesignatedShuttlecocks | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(DESIGNATED_SHUTTLECOCKS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      shuttlecocks?: unknown;
      updatedAt?: unknown;
    } | null;
    if (!parsed || !Array.isArray(parsed.shuttlecocks)) return null;
    const updatedAt = Number(parsed.updatedAt);
    return {
      shuttlecocks: normalizeDesignatedShuttlecockList(parsed.shuttlecocks),
      updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export function saveLocalDesignatedShuttlecocks(
  payload: PersistedDesignatedShuttlecocks
): void {
  if (typeof window === "undefined") return;
  try {
    const normalized: PersistedDesignatedShuttlecocks = {
      shuttlecocks: normalizeDesignatedShuttlecockList(payload.shuttlecocks),
      updatedAt:
        Number.isFinite(payload.updatedAt) && payload.updatedAt > 0
          ? payload.updatedAt
          : Date.now(),
    };
    localStorage.setItem(
      DESIGNATED_SHUTTLECOCKS_STORAGE_KEY,
      JSON.stringify(normalized)
    );
  } catch {
    // ignore storage quota / private mode errors
  }
}
