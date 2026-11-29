import type {
  AgeGroup,
  Gender,
  Grade,
  MeetupScheduleDto,
  MemberDto,
  MemberRole,
} from "@/types/home";

/**
 * ELO 최저 레이팅 점수 (900점 미만으로는 하락하지 않도록 보장)
 */
export const MIN_ELO_SCORE = 900;

/**
 * 연령대별 랭킹 가점 테이블 (70대 이상 0점 기준, 한 구간 낮아질수록 +50점)
 */
export const AGE_GROUP_BONUS: Record<AgeGroup, number> = {
  UNDER_10: 300,
  "20S": 250,
  "30S": 200,
  "40S": 150,
  "50S": 100,
  "60S": 50,
  OVER_70: 0,
};

export function getAgeGroupBonus(ageGroup: AgeGroup): number {
  return AGE_GROUP_BONUS[ageGroup] ?? 0;
}

const MEMBER_ELOS_STORAGE_KEY = "dailyminton_member_elos";
const MEMBER_ELOS_PENDING_KEY = "dailyminton_member_elos_pending";

export function readLocalMemberElos(): Record<string, number> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(MEMBER_ELOS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function readPendingMemberEloIds(): Set<number> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(MEMBER_ELOS_PENDING_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.map(Number).filter((id) => Number.isInteger(id) && id > 0)
    );
  } catch {
    return new Set();
  }
}

export function saveLocalMemberElos(
  updates: Array<{ memberId: number; eloScore: number }>,
  markPending = true
): void {
  if (typeof window === "undefined" || updates.length === 0) return;
  try {
    const currentMap = readLocalMemberElos();
    const pendingSet = markPending ? readPendingMemberEloIds() : null;

    updates.forEach((u) => {
      currentMap[String(u.memberId)] = Math.max(
        MIN_ELO_SCORE,
        Math.round(u.eloScore)
      );
      if (pendingSet) {
        pendingSet.add(u.memberId);
      }
    });

    localStorage.setItem(MEMBER_ELOS_STORAGE_KEY, JSON.stringify(currentMap));
    if (pendingSet) {
      localStorage.setItem(
        MEMBER_ELOS_PENDING_KEY,
        JSON.stringify(Array.from(pendingSet))
      );
    }
  } catch {
    // ignore storage errors
  }
}

export function clearPendingMemberEloIds(memberIds: number[]): void {
  if (typeof window === "undefined" || memberIds.length === 0) return;
  try {
    const pendingSet = readPendingMemberEloIds();
    memberIds.forEach((id) => pendingSet.delete(id));
    localStorage.setItem(
      MEMBER_ELOS_PENDING_KEY,
      JSON.stringify(Array.from(pendingSet))
    );
  } catch {
    // ignore storage errors
  }
}

function readSessionRecoveredMemberElos(): Map<
  number,
  { eloScore: number; grade?: Grade }
> {
  const recovered = new Map<number, { eloScore: number; grade?: Grade }>();
  if (typeof window === "undefined") return recovered;

  try {
    const snapshots: Array<{
      updatedAt: number;
      players: Array<{
        memberId?: number;
        isGuest?: boolean;
        grade?: Grade;
        eloScore?: number;
        totalGameCount?: number;
        wins?: number;
        losses?: number;
      }>;
    }> = [];

    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith("dailyminton_session_state_")) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as {
        updatedAt?: number;
        players?: Array<{
          memberId?: number;
          isGuest?: boolean;
          grade?: Grade;
          eloScore?: number;
          totalGameCount?: number;
          wins?: number;
          losses?: number;
        }>;
      };
      if (parsed && Array.isArray(parsed.players)) {
        snapshots.push({
          updatedAt: Number(parsed.updatedAt) || 0,
          players: parsed.players,
        });
      }
    }

    snapshots.sort((a, b) => a.updatedAt - b.updatedAt);
    snapshots.forEach((snap) => {
      snap.players.forEach((p) => {
        const hasPlayed =
          (Number(p.totalGameCount) || 0) > 0 ||
          (Number(p.wins) || 0) > 0 ||
          (Number(p.losses) || 0) > 0;
        if (
          !p.isGuest &&
          typeof p.memberId === "number" &&
          hasPlayed &&
          typeof p.eloScore === "number" &&
          Number.isFinite(p.eloScore)
        ) {
          recovered.set(p.memberId, {
            eloScore: Math.max(MIN_ELO_SCORE, Math.round(p.eloScore)),
            grade: p.grade,
          });
        }
      });
    });
  } catch {
    // ignore storage errors
  }

  return recovered;
}

export function mergeMembersWithDbElos(dbMembers: MemberDto[]): MemberDto[] {
  const eloMap = readLocalMemberElos();
  const pendingSet = readPendingMemberEloIds();
  const sessionRecoveredMap = readSessionRecoveredMemberElos();
  const recoveredToCache: Array<{ memberId: number; eloScore: number }> = [];

  const merged = dbMembers.map((m) => {
    const baseElo = GRADE_BASE_ELO[m.grade] ?? 1200;
    const dbElo =
      typeof m.eloScore === "number" ? Math.round(m.eloScore) : undefined;
    const rawLocal = eloMap[String(m.id)];
    const localElo =
      typeof rawLocal === "number" ? Math.round(rawLocal) : undefined;
    const sessionRecovered = sessionRecoveredMap.get(m.id);
    const sessionElo =
      sessionRecovered &&
      (!sessionRecovered.grade || sessionRecovered.grade === m.grade)
        ? sessionRecovered.eloScore
        : undefined;

    let chosenScore: number;
    if (pendingSet.has(m.id) && typeof localElo === "number") {
      chosenScore = localElo;
    } else if (
      typeof localElo === "number" &&
      localElo !== baseElo &&
      dbElo === baseElo
    ) {
      chosenScore = localElo;
    } else if (typeof dbElo === "number" && dbElo !== baseElo) {
      chosenScore = dbElo;
      if (localElo === undefined || localElo === baseElo) {
        recoveredToCache.push({ memberId: m.id, eloScore: dbElo });
      }
    } else if (typeof sessionElo === "number" && sessionElo !== baseElo) {
      chosenScore = sessionElo;
      recoveredToCache.push({ memberId: m.id, eloScore: sessionElo });
    } else {
      chosenScore = localElo ?? dbElo ?? baseElo;
    }

    return {
      ...m,
      eloScore: Math.max(MIN_ELO_SCORE, Math.round(chosenScore)),
    };
  });

  if (recoveredToCache.length > 0) {
    saveLocalMemberElos(recoveredToCache, false);
  }

  return merged;
}

export const GRADE_BASE_ELO: Record<Grade, number> = {
  S: 1800,
  A: 1700,
  B: 1600,
  C: 1500,
  D: 1400,
  E: 1300,
  F: 1200,
  G: 1100,
};

/**
 * 급수 변경(승급 등) 시 ELO 계산 정책:
 * - 기존 누적 ELO가 새 급수 기본 점수보다 높으면 기존 누적 ELO 유지
 * - 기존 누적 ELO가 새 급수 기본 점수보다 낮으면 새 급수 기본 점수로 상향
 */
export function resolveEloAfterGradeChange(
  currentElo: number | undefined,
  nextGrade: Grade
): number {
  const nextBaseElo = GRADE_BASE_ELO[nextGrade] ?? 1200;
  const safeCurrent =
    typeof currentElo === "number" && Number.isFinite(currentElo)
      ? Math.round(currentElo)
      : nextBaseElo;
  return Math.max(MIN_ELO_SCORE, safeCurrent, nextBaseElo);
}

export const GRADE_SORT_ORDER: Record<Grade, number> = {
  S: 1,
  A: 2,
  B: 3,
  C: 4,
  D: 5,
  E: 6,
  F: 7,
  G: 8,
};

export const INITIAL_MEETUPS: MeetupScheduleDto[] = [
  {
    id: 1,
    title: "수요일",
    selectedDate: "2026-11-18",
    badgeDay: "11/18(수)",
    badgeTime: "오후 7:00",
    dateTimeText: "2026-11-18(수) 오후 7:00",
    location: "석곶체육공원",
    feeText: "입장료 무료 지정셔틀콕2개",
    currentParticipants: 16,
    maxParticipants: 16,
    participantIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
    availableCourtCount: 6,
    plannedCourts: [1, 2, 3, 4],
    participantAvatars: [
      "linear-gradient(135deg, #4b3f72 0%, #1f2041 100%)",
      "linear-gradient(135deg, #6b705c 0%, #3f4238 100%)",
      "linear-gradient(135deg, #d4a373 0%, #8d5b4c 100%)",
      "linear-gradient(135deg, #457b9d 0%, #1d3557 100%)",
    ],
    thumbnailTheme: "gymWindow",
  },
  {
    id: 2,
    title: "목요일",
    selectedDate: "2026-11-19",
    badgeDay: "11/19(목)",
    badgeTime: "오후 7:00",
    dateTimeText: "2026-11-19(목) 오후 7:00",
    location: "석곶체육공원",
    feeText: "입장료 무료 지정셔틀콕2개",
    currentParticipants: 1,
    maxParticipants: 16,
    participantIds: [3],
    availableCourtCount: 6,
    plannedCourts: [1, 2, 3],
    participantAvatars: ["linear-gradient(135deg, #4b3f72 0%, #1f2041 100%)"],
    thumbnailTheme: "gymWindow",
  },
  {
    id: 3,
    title: "금요일(게스트 남 1, 여 1)",
    selectedDate: "2026-11-20",
    badgeDay: "11/20(금)",
    badgeTime: "오후 7:00",
    dateTimeText: "2026-11-20(금) 오후 7:00",
    location: "석곶체육공원",
    feeText: "입장료 무료 지정셔틀콕2개",
    currentParticipants: 11,
    maxParticipants: 14,
    participantIds: [3, 53, 64, 4, 5, 7, 9, 11, 13, 15, 17],
    availableCourtCount: 6,
    plannedCourts: [1, 2, 3, 4],
    participantAvatars: [
      "linear-gradient(135deg, #4b3f72 0%, #1f2041 100%)",
      "linear-gradient(135deg, #6b705c 0%, #3f4238 100%)",
      "linear-gradient(135deg, #d4a373 0%, #8d5b4c 100%)",
      "linear-gradient(135deg, #457b9d 0%, #1d3557 100%)",
      "linear-gradient(135deg, #a8dadc 0%, #457b9d 100%)",
      "linear-gradient(135deg, #e76f51 0%, #9b2226 100%)",
      "linear-gradient(135deg, #2a9d8f 0%, #264653 100%)",
      "linear-gradient(135deg, #b5838d 0%, #6d6875 100%)",
      "linear-gradient(135deg, #588157 0%, #344e41 100%)",
      "linear-gradient(135deg, #f4a261 0%, #e76f51 100%)",
    ],
    thumbnailTheme: "gymWindow",
  },
  {
    id: 4,
    title: "11/29 꿀민턴 추가모집자",
    selectedDate: "2026-11-22",
    badgeDay: "11/22(일)",
    badgeTime: "오후 7:00",
    dateTimeText: "2026-11-22(일) 오후 7:00",
    location: "꿀민턴",
    feeText: "1/N",
    currentParticipants: 0,
    maxParticipants: 5,
    participantIds: [],
    availableCourtCount: 6,
    plannedCourts: [1, 2],
    participantAvatars: [],
    thumbnailTheme: "nightCourt",
  },
];

type RawMemberTuple = [
  name: string,
  nickname: string,
  grade: Grade,
  joinedAt: string,
  gender: Gender,
  role?: MemberRole,
  bio?: string,
];

const RAW_MEMBERS: RawMemberTuple[] = [
  ["김동진(A)", "김동진a", "F", "2024-05-15", "MALE"],
  ["유영훈", "유영훈", "E", "2024-08-28", "MALE"],
  ["한태호", "한태호", "C", "2025-03-14", "MALE", "LEADER", "."],
  ["강병운", "강병운", "S", "2026-10-31", "MALE", "MEMBER", "."],
  ["강세은", "강세은", "F", "2026-07-06", "FEMALE"],
  ["강승혁", "강승혁", "F", "2025-03-12", "MALE"],
  ["강인우", "강인우", "G", "2026-08-26", "FEMALE"],
  ["곽인혜", "곽인혜", "F", "2024-09-06", "FEMALE"],
  ["권수빈", "권수빈", "E", "2026-07-01", "FEMALE"],
  ["김경태", "김경태", "F", "2026-07-22", "MALE"],
  ["김경훈", "김경훈", "E", "2026-08-07", "MALE"],
  ["김동진(B)", "김동진b", "F", "2024-10-19", "MALE"],
  ["김문규", "김문규", "E", "2026-07-30", "MALE"],
  ["김민섭", "민섭", "F", "2026-04-21", "MALE"],
  ["김아라", "김아라", "F", "2026-05-05", "FEMALE"],
  ["김유찬", "김유찬", "F", "2025-11-01", "MALE"],
  ["김한나", "김한나", "E", "2026-07-01", "FEMALE"],
  ["김현종", "김현종", "G", "2025-01-09", "MALE"],
  ["김호영", "호영", "E", "2026-01-04", "MALE"],
  ["라영서", "라영서", "F", "2024-08-27", "FEMALE"],
  ["박경은", "박경은", "F", "2024-11-13", "FEMALE"],
  ["박소영", "박소영", "E", "2026-07-30", "FEMALE"],
  ["박종운", "박종운", "S", "2026-06-27", "MALE"],
  ["배민경", "굥", "G", "2025-02-28", "FEMALE"],
  ["배일환", "배일환", "G", "2026-06-09", "MALE"],
  ["백지현", "지현", "E", "2025-01-24", "FEMALE"],
  ["백현종", "백현종", "F", "2024-07-19", "MALE"],
  ["설성엽", "설성엽", "F", "2026-03-19", "MALE"],
  ["송주형", "송주형", "F", "2025-12-04", "MALE"],
  ["신인용", "신인용", "F", "2026-07-22", "MALE"],
  ["신제윤", "신제윤", "E", "2025-06-02", "MALE"],
  ["심지은", "심지은", "F", "2026-01-22", "FEMALE"],
  ["안세희", "안세희", "E", "2025-09-23", "FEMALE"],
  ["양진우", "양진우", "G", "2026-07-25", "MALE"],
  ["오도윤", "오도", "F", "2025-11-29", "MALE"],
  ["우영경", "우영경", "F", "2026-01-04", "FEMALE"],
  ["윤채원", "윤채원", "G", "2024-09-09", "FEMALE"],
  ["이건우", "이건우", "F", "2026-08-15", "MALE"],
  ["이도희", "이도희", "G", "2025-05-07", "FEMALE"],
  ["이동길", "이동길", "C", "2026-01-04", "MALE"],
  ["이이든", "이이든", "G", "2025-06-18", "MALE"],
  ["이진휘", "이진휘", "F", "2026-08-07", "MALE"],
  ["임유빈", "몽실", "E", "2026-05-27", "FEMALE"],
  ["임채영", "임채영", "F", "2026-07-14", "FEMALE"],
  ["임채효", "임채효", "F", "2026-07-14", "MALE"],
  ["장동혁", "동혁", "F", "2025-07-27", "MALE"],
  ["장재영", "장재영", "F", "2024-08-16", "MALE"],
  ["전수아", "수아", "G", "2026-06-19", "FEMALE"],
  ["전준영", "전준영", "C", "2025-12-20", "MALE"],
  ["정광진", "정광진", "F", "2026-02-03", "MALE"],
  ["정우석", "정우석", "F", "2026-07-03", "MALE"],
  ["정현수", "정현수", "C", "2026-01-22", "MALE"],
  ["조명환", "조명환", "F", "2025-03-27", "MALE", "ADMIN", "."],
  ["조장근", "조장근", "F", "2026-05-22", "MALE"],
  ["채성현", "채성현", "F", "2026-04-04", "MALE"],
  ["채희재", "채희재", "E", "2025-04-28", "FEMALE"],
  ["최가은", "최가은", "F", "2026-07-02", "FEMALE"],
  ["최성한", "최성한", "F", "2025-06-12", "MALE"],
  ["최지원", "최지원", "C", "2025-10-29", "FEMALE"],
  ["최현정", "최현정", "F", "2026-04-05", "FEMALE"],
  ["최호민", "최호민", "G", "2025-02-26", "MALE"],
  ["탁동인", "탁동인", "E", "2026-07-30", "MALE"],
  ["황찬영", "황찬영", "F", "2024-09-11", "MALE"],
  ["황현철", "황현철", "G", "2024-04-25", "MALE", "ADMIN", "."],
  ["박수찬", "박수찬", "G", "2026-10-08", "MALE", "MEMBER", "안녕하세요!"],
  ["이찬직", "이찬직", "E", "2026-10-03", "MALE"],
  ["나윤지", "나윤지", "G", "2026-09-29", "FEMALE"],
  ["유원상", "유원상", "D", "2026-09-02", "MALE"],
  [
    "이정훈",
    "이정훈",
    "D",
    "2026-10-23",
    "MALE",
    "MEMBER",
    "베드민턴 치고 싶어서 가입하게 되었습니다!",
  ],
  ["정연수", "정연수", "A", "2026-10-30", "MALE", "MEMBER", "."],
];

export function getAvatarGradientByGender(
  gender: Gender,
  role: MemberRole
): string {
  if (role === "LEADER") {
    return "linear-gradient(135deg, #f59e0b 0%, #b45309 100%)";
  }
  if (gender === "FEMALE") {
    return "linear-gradient(135deg, #ec4899 0%, #be185d 100%)";
  }
  return "linear-gradient(135deg, #38bdf8 0%, #1d4ed8 100%)";
}

export const INITIAL_MEMBERS: MemberDto[] = RAW_MEMBERS.map(
  (
    [name, nickname, grade, joinedAt, gender, role = "MEMBER", bio = "."],
    idx
  ) => ({
    id: idx + 1,
    name,
    nickname,
    role,
    gender,
    grade,
    ageGroup: "30S",
    bio,
    joinedAt,
    avatarGradient: getAvatarGradientByGender(gender, role),
    avatarEmoji: role === "LEADER" ? "🌸" : role === "ADMIN" ? "🔥" : "🏸",
  })
);
