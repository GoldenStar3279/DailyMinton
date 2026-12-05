import { getAgeGroupBonus, GRADE_BASE_ELO, MIN_ELO_SCORE } from "@/data/membersData";
import type {
  AgeGroup,
  Gender,
  Grade,
  MemberRole,
  MonthlyRankingItemDto,
  MonthlyRankingSummaryDto,
} from "@/types/home";

export interface MonthlyRankingSourceMember {
  id: number;
  name: string;
  nickname: string;
  role: MemberRole;
  gender: Gender;
  grade: Grade;
  ageGroup: AgeGroup;
  joinedAt: string; // YYYY-MM-DD
  eloScore?: number;
}

export function getKstNowParts(now = new Date()): {
  todayDate: string;
  monthKey: string;
  snapshotDate: string;
} {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const todayDate = formatter.format(now); // YYYY-MM-DD
  const monthKey = todayDate.slice(0, 7); // YYYY-MM
  return {
    todayDate,
    monthKey,
    snapshotDate: `${monthKey}-01`,
  };
}

export function isValidMonthKey(value: string | null | undefined): value is string {
  return typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

export function getAdjacentMonthKey(monthKey: string, deltaMonths: number): string {
  const [rawY, rawM] = monthKey.split("-").map(Number);
  const totalMonths = rawY * 12 + (rawM - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}`;
}

export function formatKoreanMonth(monthKey: string): string {
  if (!isValidMonthKey(monthKey)) return monthKey;
  const [y, m] = monthKey.split("-");
  return `${y}년 ${Number(m)}월`;
}

export function formatShortJoinedDate(joinedAt: string): string {
  if (!joinedAt || joinedAt.length < 10) return joinedAt;
  const parts = joinedAt.slice(0, 10).split("-");
  if (parts.length !== 3) return joinedAt;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

/**
 * 월별 시작/종료 ELO 맵을 받아 전체 회원의 월간 ELO 상승폭·공동 순위·요약 통계를 산출합니다.
 * - 승급으로 인한 ELO 상향분은 endElo에 반영되어 월간 상승폭에 포함됩니다.
 * - 동점일 경우 공동 순위(1, 1, 3...)로 계산합니다.
 */
export function buildMonthlyRankingItemsAndSummary(params: {
  members: MonthlyRankingSourceMember[];
  targetMonth: string;
  isCurrentMonth: boolean;
  startSnapshotEloMap: Map<number, number>;
  endSnapshotEloMap?: Map<number, number>;
}): {
  items: MonthlyRankingItemDto[];
  summary: MonthlyRankingSummaryDto;
} {
  const {
    members,
    targetMonth,
    isCurrentMonth,
    startSnapshotEloMap,
    endSnapshotEloMap,
  } = params;

  const monthStartDate = `${targetMonth}-01`;

  const eligibleMembers = members.filter((m) => {
    const joinedMonth = (m.joinedAt || "").slice(0, 7);
    if (!joinedMonth || !isValidMonthKey(joinedMonth)) return true;
    return joinedMonth <= targetMonth;
  });

  const enriched = eligibleMembers.map((m) => {
    const baseGradeElo = GRADE_BASE_ELO[m.grade] ?? 1200;
    const liveElo = Math.max(
      MIN_ELO_SCORE,
      Math.round(m.eloScore ?? baseGradeElo)
    );
    const isNewMemberThisMonth =
      typeof m.joinedAt === "string" && m.joinedAt.slice(0, 10) >= monthStartDate;

    const snapshotStart = startSnapshotEloMap.get(m.id);
    const startElo =
      typeof snapshotStart === "number"
        ? Math.max(MIN_ELO_SCORE, Math.round(snapshotStart))
        : isNewMemberThisMonth
          ? Math.max(MIN_ELO_SCORE, baseGradeElo)
          : liveElo;

    const snapshotEnd = !isCurrentMonth
      ? endSnapshotEloMap?.get(m.id)
      : undefined;
    const endElo =
      typeof snapshotEnd === "number"
        ? Math.max(MIN_ELO_SCORE, Math.round(snapshotEnd))
        : liveElo;

    const eloDelta = endElo - startElo;
    const ageBonus = getAgeGroupBonus(m.ageGroup);

    return {
      memberId: m.id,
      name: m.name,
      nickname: m.nickname,
      role: m.role,
      gender: m.gender,
      grade: m.grade,
      ageGroup: m.ageGroup,
      joinedAt: (m.joinedAt || "").slice(0, 10),
      isNewMemberThisMonth,
      startElo,
      endElo,
      eloDelta,
      ageBonus,
      rankingScore: endElo + ageBonus,
    };
  });

  enriched.sort((a, b) => {
    if (b.eloDelta !== a.eloDelta) return b.eloDelta - a.eloDelta;
    if (b.endElo !== a.endElo) return b.endElo - a.endElo;
    return a.name.localeCompare(b.name, "ko");
  });

  const items: MonthlyRankingItemDto[] = [];
  for (let idx = 0; idx < enriched.length; idx++) {
    const cur = enriched[idx];
    const prev = idx > 0 ? items[idx - 1] : null;
    const rank = prev && prev.eloDelta === cur.eloDelta ? prev.rank : idx + 1;
    items.push({ ...cur, rank });
  }

  let improvedCount = 0;
  let declinedCount = 0;
  let unchangedCount = 0;
  let newMemberCount = 0;

  items.forEach((item) => {
    if (item.eloDelta > 0) improvedCount++;
    else if (item.eloDelta < 0) declinedCount++;
    else unchangedCount++;
    if (item.isNewMemberThisMonth) newMemberCount++;
  });

  const topPositive = items.find((item) => item.eloDelta > 0) ?? null;

  return {
    items,
    summary: {
      totalCount: items.length,
      changedCount: improvedCount + declinedCount,
      improvedCount,
      declinedCount,
      unchangedCount,
      newMemberCount,
      topDelta: topPositive ? topPositive.eloDelta : 0,
      topMemberName: topPositive ? topPositive.name : null,
    },
  };
}

/**
 * 이름 또는 닉네임 기준으로 회원 검색어 일치 여부를 판별합니다.
 */
export function matchesMemberSearchKeyword(
  name: string,
  nickname: string | undefined,
  rawKeyword: string
): boolean {
  const keyword = rawKeyword.trim().toLowerCase();
  if (!keyword) return true;
  return (
    name.toLowerCase().includes(keyword) ||
    Boolean(nickname && nickname.toLowerCase().includes(keyword))
  );
}
