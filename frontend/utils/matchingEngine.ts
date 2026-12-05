import type { Grade, MemberPreferenceDto } from "@/types/home";
import type {
  ConfirmedMatchHistoryEntry,
  HardBlockPoolThresholds,
  MatchDecisionLogCandidate,
  MatchDecisionLogEntry,
  MatchGame,
  MatchType,
  SessionPlayer,
} from "@/types/session";

const GRADE_ORDER_LIST: Grade[] = ["S", "A", "B", "C", "D", "E", "F", "G"];

/**
 * 1단계 우선 매칭 및 예약매칭 4순위에서 사용하는 단계적 실력 편차(groupSpread) 확장 허용폭
 * - 가장 좁은 200점부터 탐색하고, 후보가 하나도 없을 때만 250 -> 300 -> 350점 순으로 확장
 */
export const STEPWISE_SPREAD_THRESHOLDS = [200, 250, 300, 350] as const;

/**
 * [명세 3번] 대기 풀(대기+휴식 포함 매칭 가능 인원) 전체 인원수에 따른 최근 동반자 하드 블록 동적 완화 기본 임계값
 * - 12명 미만: 하드 블록 기준을 직전 2경기(gap <= 2)에서 직전 1경기(gap <= 1)로 자동 축소
 * - 8명 미만: 하드 블록을 완전 해제(gap <= 0)하고 소프트 페널티만 적용
 */
export const DEFAULT_HARD_BLOCK_THRESHOLDS: HardBlockPoolThresholds = {
  reduceToOneGameBelow: 12,
  disableBelow: 8,
};

/**
 * 매칭 결정 로그 보존 기간: 90일 (밀리초)
 */
export const DECISION_LOG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * 동급수 기준 남성 +2급수 가점 (1급수 = ELO 100점 기준 -> 남성 +200점 가점)
 */
export const MALE_GRADE_BONUS_ELO = 200;

/**
 * 대기 풀(대기+휴식 포함 매칭 가능 인원) 규모에 따라 동적으로 적용할 하드 블록 gap(2 | 1 | 0)을 반환합니다.
 */
export function resolveDynamicHardBlockGap(
  activeEligiblePoolSize: number,
  thresholds: HardBlockPoolThresholds = DEFAULT_HARD_BLOCK_THRESHOLDS
): number {
  if (activeEligiblePoolSize < thresholds.disableBelow) {
    return 0; // 8명 미만: 하드 블록 완전 해제 (소프트 페널티만 적용)
  }
  if (activeEligiblePoolSize < thresholds.reduceToOneGameBelow) {
    return 1; // 12명 미만: 하드 블록 기준을 2경기 -> 1경기로 자동 축소
  }
  return 2; // 12명 이상: 직전 2경기 이내(gap <= 2) 하드 블록
}

/**
 * 화면 표시용 보정 급수 산출 (남성의 경우 본래 급수보다 2단계 상향된 보정 급수 반환, 최대 S)
 */
export function getAdjustedGradeLabel(player: SessionPlayer): string {
  if (player.gender !== "MALE") {
    return `${player.grade}조`;
  }
  const idx = GRADE_ORDER_LIST.indexOf(player.grade);
  if (idx === -1) return `${player.grade}조`;
  const boostedIdx = Math.max(0, idx - 2);
  const boostedGrade = GRADE_ORDER_LIST[boostedIdx];
  return `${player.grade}조→보정${boostedGrade}조`;
}

/**
 * 매칭 밸런스 계산용 ELO 점수
 * - 기본 ELO(급수 기준 + 당일 승패 변동) + 남성 동급수 대비 2급수 가점(+200점)
 * - 부상 정도(MILD -50, SEVERE -120) 반영
 */
export function getEffectiveMatchingElo(player: SessionPlayer): number {
  const maleBonus = player.gender === "MALE" ? MALE_GRADE_BONUS_ELO : 0;
  const injuryPenalty =
    player.injuryLevel === "SEVERE"
      ? -120
      : player.injuryLevel === "MILD"
        ? -50
        : 0;

  return Math.round(player.eloScore + maleBonus + injuryPenalty);
}

/**
 * 4명의 성별 구성으로 매칭 종목(남복/여복/혼복) 판별
 */
export function detectMatchType(players: SessionPlayer[]): MatchType {
  const femaleCount = players.filter((p) => p.gender === "FEMALE").length;
  if (femaleCount === 0) return "MEN_DOUBLE";
  if (femaleCount === 4) return "WOMEN_DOUBLE";
  return "MIXED_DOUBLE";
}

/**
 * 4명의 성별 조합이 정식 복식(남4 / 여4 / 남2+여2)으로 유효한지 판별 (3:1 성별 불균형 조합 배제)
 */
export function isBalancedGenderQuartet(players: SessionPlayer[]): boolean {
  const femaleCount = players.filter((p) => p.gender === "FEMALE").length;
  return femaleCount === 0 || femaleCount === 2 || femaleCount === 4;
}

/**
 * ELO 승패 변동폭 계산 (K-factor = 32 기본)
 */
export function calculateEloDelta(
  teamAElo: number,
  teamBElo: number,
  winningTeam: "A" | "B",
  kFactor = 32
): { deltaA: number; deltaB: number } {
  const expectedA = 1 / (1 + Math.pow(10, (teamBElo - teamAElo) / 400));
  const actualA = winningTeam === "A" ? 1 : 0;
  const deltaA = Math.round(kFactor * (actualA - expectedA));
  return {
    deltaA,
    deltaB: -deltaA,
  };
}

/**
 * 두 선수가 서로(또는 일방이) 희망 파트너로 지정했는지 판별
 * - 두 선수 사이에 기피 설정이 있으면 무조건 false 반환
 * - matchType이 주어졌을 때:
 *   - 남복/여복(MEN_DOUBLE / WOMEN_DOUBLE)에서는 동성 희망 파트너(sameGenderPartnerId)만 유효
 *   - 혼복(MIXED_DOUBLE)에서는 이성 희망 파트너(mixedPartnerId)만 유효
 */
export function isPreferredPartnerPair(
  a: SessionPlayer,
  b: SessionPlayer,
  preferencesMap?: Record<number, MemberPreferenceDto>,
  matchType?: MatchType
): boolean {
  if (!preferencesMap) return false;
  if (hasAvoidConflict(a, b, preferencesMap)) return false;

  const aMemberId = a.memberId ?? a.id;
  const bMemberId = b.memberId ?? b.id;
  const prefA = preferencesMap[aMemberId];
  const prefB = preferencesMap[bMemberId];

  const isSameGender = a.gender === b.gender;

  if (matchType === "MIXED_DOUBLE" && isSameGender) {
    return false;
  }
  if (
    (matchType === "MEN_DOUBLE" || matchType === "WOMEN_DOUBLE") &&
    !isSameGender
  ) {
    return false;
  }

  if (isSameGender) {
    return (
      prefA?.sameGenderPartnerId === bMemberId ||
      prefB?.sameGenderPartnerId === aMemberId
    );
  }
  return (
    prefA?.mixedPartnerId === bMemberId ||
    prefB?.mixedPartnerId === aMemberId
  );
}

/**
 * 4인 그룹 내에 기피 관계가 1건이라도 존재하는지 판별하는 헬퍼
 * - 기피 인원 회피는 어떤 완화 단계에서도 절대 깨지지 않는 최후의 안전선으로 유지
 */
export function hasAnyAvoidInGroup(
  players: SessionPlayer[],
  preferencesMap?: Record<number, MemberPreferenceDto>
): boolean {
  if (!preferencesMap) return false;
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      if (hasAvoidConflict(players[i], players[j], preferencesMap)) {
        return true;
      }
    }
  }
  return false;
}

export function hasAvoidConflict(
  a: SessionPlayer,
  b: SessionPlayer,
  preferencesMap?: Record<number, MemberPreferenceDto>
): boolean {
  if (!preferencesMap) return false;
  const aMemberId = a.memberId ?? a.id;
  const bMemberId = b.memberId ?? b.id;
  const prefA = preferencesMap[aMemberId];
  const prefB = preferencesMap[bMemberId];

  return (
    Boolean(prefA?.avoidMemberIds?.includes(bMemberId)) ||
    Boolean(prefB?.avoidMemberIds?.includes(aMemberId))
  );
}

/**
 * [명세 3번 & 6번] 최근 동반자 추적 매트릭스 평가 (확정 기준값 반영)
 * - 남복·여복·혼복 종목 구분 없이 세션 전체에서 하나의 매트릭스를 공유
 * - gap(두 사람이 마지막으로 함께 뛴 경기와 현재 매칭 시점 사이의 경기 수 차이) 기준:
 *   - 동일한 두 사람이 세션 중 여러 번 만났더라도 **가장 최근 만남만**을 기준으로 계산 (과거 만남 누적 가중 없음)
 *   - 직전 hardBlockMaxGap 경기 이내(기본 gap <= 2, 12명 미만 시 gap <= 1, 8명 미만 시 0): 하드 블록 대상
 *   - 직전 3~5경기 이내(3 <= gap <= 5): gap=3일 때 400점, gap=4일 때 300점, gap=5일 때 200점의 소프트 페널티 부과
 *   - (하드 블록이 완화되거나 2단계/예약매칭 완화에서 하드 블록이 소프트 페널티로 격하될 때도 gap 기준 소프트 페널티 반영)
 */
export interface CoPlayerEvaluationResult {
  hardBlockCount: number; // 현재 동적 하드 블록 기준(personalGap <= hardBlockMaxGap)에 걸린 쌍 건수
  softPenaltyScore: number; // 최근 동반 소프트 페널티 + 세션 누적 동반 누진 페널티
  downgradedSoftPenaltyScore: number; // 2단계 폴백 및 예약매칭 완화 단계용 소프트 페널티
  recentFiveOverlapCount: number; // 선수별 개인 최근 5경기 기준 겹친 동반 쌍/회수 합계
  playerRecentOverlapMap: Record<number, number>; // 각 선수가 본인의 최근 5경기 내 현재 4인 중 누군가와 함께 뛴 횟수
  cumulativeMeetingsCount: number; // 오늘 세션 전체에서 이 4인 내 쌍들이 누적해서 만난 총 횟수 합계
  mostRecentPairGapSum: number; // 생소함 가중치 산출용
}

function getPairKey(idA: number, idB: number): string {
  return idA < idB ? `${idA}-${idB}` : `${idB}-${idA}`;
}

export function evaluateCoPlayerHistory(
  fourPlayers: SessionPlayer[],
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  hardBlockMaxGap = 2
): CoPlayerEvaluationResult {
  const playerRecentOverlapMap: Record<number, number> = {};
  fourPlayers.forEach((p) => {
    playerRecentOverlapMap[p.id] = 0;
  });

  if (!matchHistory || matchHistory.length === 0) {
    return {
      hardBlockCount: 0,
      softPenaltyScore: 0,
      downgradedSoftPenaltyScore: 0,
      recentFiveOverlapCount: 0,
      playerRecentOverlapMap,
      cumulativeMeetingsCount: 0,
      mostRecentPairGapSum: 0,
    };
  }

  // 1) 선수 개인별 실제 참여 경기 인덱스 목록 추출 (코트 수와 무관하게 본인 직전 경기 기준으로 정확히 추적)
  const playerGameIndices = new Map<number, number[]>();
  matchHistory.forEach((entry, hIdx) => {
    entry.playerIds.forEach((pid) => {
      const list = playerGameIndices.get(pid);
      if (list) {
        list.push(hIdx);
      } else {
        playerGameIndices.set(pid, [hIdx]);
      }
    });
  });

  // 2) [신선도 핵심] 각 선수 본인의 최근 5경기 기준으로 현재 4인 내 다른 선수들과 몇 번 함께 뛰었는지 정확히 집계
  const fourIdSet = new Set(fourPlayers.map((p) => p.id));
  const overlappedHistoryIndices = new Set<number>();

  for (const p of fourPlayers) {
    const ownRecentFiveIndices = (playerGameIndices.get(p.id) || []).slice(-5);
    let ownOverlapCount = 0;
    for (const hIdx of ownRecentFiveIndices) {
      const entry = matchHistory[hIdx];
      const hasOtherFromFour = entry.playerIds.some(
        (pid) => pid !== p.id && fourIdSet.has(pid)
      );
      if (hasOtherFromFour) {
        ownOverlapCount++;
        overlappedHistoryIndices.add(hIdx);
      }
    }
    playerRecentOverlapMap[p.id] = ownOverlapCount;
  }

  const recentFiveOverlapCount = overlappedHistoryIndices.size;

  let hardBlockCount = 0;
  let softPenaltyScore = 0;
  let downgradedSoftPenaltyScore = 0;
  let cumulativeMeetingsCount = 0;
  let mostRecentPairGapSum = 0;

  // 3) 4인 내 모든 2인 쌍(6쌍)에 대해 "개인 기준 최근 경과 경기(personalGap)" + "세션 누적 동반 횟수" 계산
  for (let a = 0; a < fourPlayers.length; a++) {
    for (let b = a + 1; b < fourPlayers.length; b++) {
      const idA = fourPlayers[a].id;
      const idB = fourPlayers[b].id;
      const gamesA = playerGameIndices.get(idA) || [];
      const gamesB = playerGameIndices.get(idB) || [];

      let totalMeetings = 0;
      let lastMeetIdx = -1;

      for (let hIdx = 0; hIdx < matchHistory.length; hIdx++) {
        const entry = matchHistory[hIdx];
        if (
          entry.playerIds.includes(idA) &&
          entry.playerIds.includes(idB)
        ) {
          totalMeetings++;
          lastMeetIdx = hIdx;
        }
      }

      if (lastMeetIdx === -1) continue;

      cumulativeMeetingsCount += totalMeetings;

      // 본인들 기준 직전 경기 = 1, 2경기 전 = 2 ... (다른 코트 경기에 의해 희석되지 않음)
      const posA = gamesA.lastIndexOf(lastMeetIdx);
      const posB = gamesB.lastIndexOf(lastMeetIdx);
      const gapA = posA !== -1 ? gamesA.length - posA : matchHistory.length - lastMeetIdx;
      const gapB = posB !== -1 ? gamesB.length - posB : matchHistory.length - lastMeetIdx;
      const personalGap = Math.min(gapA, gapB);

      mostRecentPairGapSum += Math.max(0, 6 - Math.min(6, personalGap));

      // (A) 동적 하드 블록 판별 (personalGap <= hardBlockMaxGap)
      if (hardBlockMaxGap > 0 && personalGap <= hardBlockMaxGap) {
        hardBlockCount++;
      }

      // (B) 개인 기준 최근 만남 페널티: gap=3 -> 400점, gap=4 -> 300점, gap=5 -> 200점
      let recentPairPenalty = 0;
      if (personalGap === 3) {
        recentPairPenalty = 400;
      } else if (personalGap === 4) {
        recentPairPenalty = 300;
      } else if (personalGap === 5) {
        recentPairPenalty = 200;
      } else if (personalGap <= 2 && personalGap > hardBlockMaxGap) {
        recentPairPenalty = personalGap === 1 ? 500 : 450;
      }

      // (C) 세션 내 누적 동반 누진 벌점: 오늘 이미 여러 번 만난 쌍일수록 강하게 회피해 새 조합 유도
      const cumulativePairPenalty =
        totalMeetings === 1
          ? 150
          : totalMeetings === 2
            ? 350
            : 350 + (totalMeetings - 2) * 250;

      softPenaltyScore += recentPairPenalty + cumulativePairPenalty;

      // (D) 2단계 폴백 및 예약매칭 조건 완화용 소프트 페널티
      let downgradedRecentPenalty = 0;
      if (personalGap === 3) {
        downgradedRecentPenalty = 400;
      } else if (personalGap === 4) {
        downgradedRecentPenalty = 300;
      } else if (personalGap === 5) {
        downgradedRecentPenalty = 200;
      } else if (personalGap === 2) {
        downgradedRecentPenalty = 450;
      } else if (personalGap === 1) {
        downgradedRecentPenalty = 500;
      }

      downgradedSoftPenaltyScore +=
        downgradedRecentPenalty + cumulativePairPenalty;
    }
  }

  return {
    hardBlockCount,
    softPenaltyScore,
    downgradedSoftPenaltyScore,
    recentFiveOverlapCount,
    playerRecentOverlapMap,
    cumulativeMeetingsCount,
    mostRecentPairGapSum,
  };
}

/**
 * 4명의 선수를 받아 희망 파트너를 우선 묶되,
 * 직전/누적 같은 팀(파트너) 중복을 피하면서 A팀 vs B팀 평균 ELO 편차가 최소가 되도록 분할합니다.
 */
export function splitFourIntoHighLowBalancedTeams(
  fourPlayers: SessionPlayer[],
  preferencesMap?: Record<number, MemberPreferenceDto>,
  matchHistory: ConfirmedMatchHistoryEntry[] = []
): {
  teamA: [SessionPlayer, SessionPlayer];
  teamB: [SessionPlayer, SessionPlayer];
  teamDiff: number;
} {
  const matchType = detectMatchType(fourPlayers);
  const scoreFn = (p: SessionPlayer) =>
    matchType === "MIXED_DOUBLE"
      ? getEffectiveMatchingElo(p)
      : Math.round(p.eloScore);

  const allPairs: Array<
    [[SessionPlayer, SessionPlayer], [SessionPlayer, SessionPlayer]]
  > = [
    [
      [fourPlayers[0], fourPlayers[1]],
      [fourPlayers[2], fourPlayers[3]],
    ],
    [
      [fourPlayers[0], fourPlayers[2]],
      [fourPlayers[1], fourPlayers[3]],
    ],
    [
      [fourPlayers[0], fourPlayers[3]],
      [fourPlayers[1], fourPlayers[2]],
    ],
  ];

  // 혼복(남2+여2)인 경우 각 팀이 (남1+여1) 구성을 이루는 유효 분할만 필터링
  const isMixedFour =
    matchType === "MIXED_DOUBLE" && isBalancedGenderQuartet(fourPlayers);
  const validSplits = isMixedFour
    ? allPairs.filter(
        ([tA, tB]) =>
          tA[0].gender !== tA[1].gender && tB[0].gender !== tB[1].gender
      )
    : allPairs;
  const candidateSplits = validSplits.length > 0 ? validSplits : allPairs;

  // 1) 희망 파트너가 4인 안에 존재하면 해당 파트너 쌍을 같은 팀으로 우선 묶음
  if (preferencesMap) {
    for (const [tA, tB] of candidateSplits) {
      if (
        isPreferredPartnerPair(tA[0], tA[1], preferencesMap, matchType) ||
        isPreferredPartnerPair(tB[0], tB[1], preferencesMap, matchType)
      ) {
        const avgA = Math.round((scoreFn(tA[0]) + scoreFn(tA[1])) / 2);
        const avgB = Math.round((scoreFn(tB[0]) + scoreFn(tB[1])) / 2);
        return { teamA: tA, teamB: tB, teamDiff: Math.abs(avgA - avgB) };
      }
    }
  }

  // 2) 과거 파트너(같은 팀) 이력 카운트 맵 생성
  const partnerCountMap = new Map<string, number>();
  const lastPartnerRecencyMap = new Map<string, number>();
  matchHistory.forEach((entry, hIdx) => {
    const teamPairs: Array<[number, number]> = [];
    if (entry.teamA && entry.teamB) {
      teamPairs.push(entry.teamA, entry.teamB);
    } else if (entry.playerIds.length === 4) {
      teamPairs.push(
        [entry.playerIds[0], entry.playerIds[1]],
        [entry.playerIds[2], entry.playerIds[3]]
      );
    }
    for (const [p1, p2] of teamPairs) {
      const k = getPairKey(p1, p2);
      partnerCountMap.set(k, (partnerCountMap.get(k) ?? 0) + 1);
      lastPartnerRecencyMap.set(k, matchHistory.length - hIdx);
    }
  });

  // 3) [팀 평균 ELO 편차(teamDiff) + 동일 파트너 연속/누적 벌점]이 최소인 분할 선택
  let bestSplit = candidateSplits[0];
  let bestTeamDiff = 0;
  let bestSplitCost = Number.POSITIVE_INFINITY;

  for (const [tA, tB] of candidateSplits) {
    const avgA = Math.round((scoreFn(tA[0]) + scoreFn(tA[1])) / 2);
    const avgB = Math.round((scoreFn(tB[0]) + scoreFn(tB[1])) / 2);
    const diff = Math.abs(avgA - avgB);

    const kA = getPairKey(tA[0].id, tA[1].id);
    const kB = getPairKey(tB[0].id, tB[1].id);
    const repeatA = partnerCountMap.get(kA) ?? 0;
    const repeatB = partnerCountMap.get(kB) ?? 0;
    const recentA = lastPartnerRecencyMap.get(kA);
    const recentB = lastPartnerRecencyMap.get(kB);

    const partnerRepeatPenalty =
      (repeatA + repeatB) * 60 +
      (recentA && recentA <= 3 ? 80 : 0) +
      (recentB && recentB <= 3 ? 80 : 0);

    const totalSplitCost = diff + partnerRepeatPenalty;
    if (totalSplitCost < bestSplitCost) {
      bestSplitCost = totalSplitCost;
      bestSplit = [tA, tB];
      bestTeamDiff = diff;
    }
  }

  return {
    teamA: bestSplit[0],
    teamB: bestSplit[1],
    teamDiff: bestTeamDiff,
  };
}

/**
 * [명세 7번] 운영진 공백 시 자동 승인(Auto-Confirm) 신뢰도 기준 검증
 * - groupSpread <= 100 && avoidConflicts === 0인 제안만 해당
 * - 애매한 조합(실력 편차가 크거나 희망 파트너 조건이 애매하게 걸치는 경우)은 자동 승인 대상에서 제외
 */
function evaluateAutoConfirmReliability(
  teamA: [SessionPlayer, SessionPlayer],
  teamB: [SessionPlayer, SessionPlayer],
  groupSpread: number,
  avoidConflicts: number,
  hardBlockCoPlayerCount: number,
  preferencesMap?: Record<number, MemberPreferenceDto>,
  waitingPool: SessionPlayer[] = []
): { eligible: boolean; excludeReason?: string } {
  if (avoidConflicts > 0) {
    return {
      eligible: false,
      excludeReason: "매칭 조건 추가 확인 필요 (운영진 검토 대기)",
    };
  }
  if (hardBlockCoPlayerCount > 0) {
    return {
      eligible: false,
      excludeReason: "직전 동반 출전 하드 블록 조건 검토 필요 (운영진 확인 대기)",
    };
  }
  if (groupSpread > 100) {
    return {
      eligible: false,
      excludeReason: `4인 실력 편차(${groupSpread}점)가 자동 승인 신뢰 기준(100점 이내) 초과`,
    };
  }

  if (preferencesMap && waitingPool.length > 0) {
    const allFour = [...teamA, ...teamB];
    const fourMemberIds = new Set(allFour.map((p) => p.memberId ?? p.id));
    const waitingMemberIds = new Set(
      waitingPool.map((p) => p.memberId ?? p.id)
    );

    for (const p of allFour) {
      const mId = p.memberId ?? p.id;
      const pref = preferencesMap[mId];
      if (!pref) continue;

      const candidatePartners = [
        pref.sameGenderPartnerId,
        pref.mixedPartnerId,
      ].filter((id): id is number => typeof id === "number");

      for (const partnerId of candidatePartners) {
        if (waitingMemberIds.has(partnerId) && !fourMemberIds.has(partnerId)) {
          return {
            eligible: false,
            excludeReason:
              "희망 파트너 조건 검토 필요 (대기 중 파트너 분리 · 운영진 확인 대기)",
          };
        }
      }
    }
  }

  return { eligible: true };
}

/**
 * 4인 팀 분할 결과로 MatchGame 객체 생성
 */
function buildMatchGameFromTeams(
  teamAPlayers: [SessionPlayer, SessionPlayer],
  teamBPlayers: [SessionPlayer, SessionPlayer],
  summaryPrefix: string,
  preferencesMap?: Record<number, MemberPreferenceDto>,
  existingId?: string,
  isReservedMatch = false,
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  allowedSpreadStep?: number,
  waitingPool: SessionPlayer[] = [],
  hardBlockMaxGap = 2,
  isRelaxedReservation = false,
  decisionLog?: MatchDecisionLogEntry,
  extraMeta?: Pick<
    MatchGame,
    | "sourceCourtNumber"
    | "sourceCourtRank"
    | "mixBreakdownLabel"
    | "isCoPlayerHardBlockRelaxed"
    | "replacementReason"
  >
): MatchGame {
  const allFour = [...teamAPlayers, ...teamBPlayers];
  const matchType = detectMatchType(allFour);
  const isMixed = matchType === "MIXED_DOUBLE";

  const getScoreForType = (p: SessionPlayer) =>
    isMixed ? getEffectiveMatchingElo(p) : Math.round(p.eloScore);

  const elos = allFour.map(getScoreForType);
  const groupSpread = Math.max(...elos) - Math.min(...elos);

  let avoidConflictsCount = 0;
  for (let a = 0; a < 4; a++) {
    for (let b = a + 1; b < 4; b++) {
      if (hasAvoidConflict(allFour[a], allFour[b], preferencesMap)) {
        avoidConflictsCount++;
      }
    }
  }

  const coPlayerEval = evaluateCoPlayerHistory(
    allFour,
    matchHistory,
    hardBlockMaxGap
  );
  const autoConfirmCheck = evaluateAutoConfirmReliability(
    teamAPlayers,
    teamBPlayers,
    groupSpread,
    avoidConflictsCount,
    coPlayerEval.hardBlockCount,
    preferencesMap,
    waitingPool
  );

  const teamAAvgElo = Math.round(
    (getScoreForType(teamAPlayers[0]) + getScoreForType(teamAPlayers[1])) / 2
  );
  const teamBAvgElo = Math.round(
    (getScoreForType(teamBPlayers[0]) + getScoreForType(teamBPlayers[1])) / 2
  );

  const hasPartnerMatched =
    isPreferredPartnerPair(
      teamAPlayers[0],
      teamAPlayers[1],
      preferencesMap,
      matchType
    ) ||
    isPreferredPartnerPair(
      teamBPlayers[0],
      teamBPlayers[1],
      preferencesMap,
      matchType
    );

  // 누가 누구를 희망했는지 이름은 노출하지 않고 '희망파트너 반영'만 표시
  const partnerSummary = hasPartnerMatched ? "🤝 희망파트너 반영 · " : "";

  const diff = Math.abs(teamAAvgElo - teamBAvgElo);
  const balanceSummary = isMixed
    ? `${summaryPrefix} | 팀 보정 ELO 편차 ${diff}점`
    : `${summaryPrefix} | 팀 ELO 편차 ${diff}점`;

  const matchId = existingId || `match-${Date.now()}`;

  return {
    id: matchId,
    matchType,
    status: "DRAFT",
    origin: "AUTO",
    isReservedMatch,
    isRelaxedReservation,
    teamA: [teamAPlayers[0].id, teamAPlayers[1].id],
    teamB: [teamBPlayers[0].id, teamBPlayers[1].id],
    createdAt: new Date().toLocaleTimeString("ko-KR", {
      hour: "2-digit",
      minute: "2-digit",
    }),
    reasonSummary: `${partnerSummary}${balanceSummary}`,
    teamAAvgElo,
    teamBAvgElo,
    groupSpread,
    avoidConflictsCount,
    recentFiveOverlapCount: coPlayerEval.recentFiveOverlapCount,
    playerRecentOverlapMap: coPlayerEval.playerRecentOverlapMap,
    allowedSpreadStep,
    isAutoConfirmEligible: autoConfirmCheck.eligible,
    autoConfirmExcludeReason: autoConfirmCheck.excludeReason,
    decisionLog: decisionLog ? { ...decisionLog, matchId } : undefined,
    ...extraMeta,
  };
}

interface CandidateMatchItem {
  teamA: [SessionPlayer, SessionPlayer];
  teamB: [SessionPlayer, SessionPlayer];
  groupSig: string;
  isStrictPriority: boolean;
  allowedSpreadStep?: number;
  cost: number;
  teamDiff: number;
  groupSpread: number;
  softCoPlayerPenalty: number;
  waitPriorityCost: number;
  partnerBonus: number;
  recentFiveOverlapCount: number;
  cumulativeMeetingsCount: number;
  mostRecentPairGapSum: number;
}

/**
 * 최저 비용 대비 근접 상위 후보군(max(60점, |minCost|*25%), 최대 12개) 중에서
 * 오늘 세션에서 아직 덜 만나본(더 생소한) 조합일수록 압도적으로 선택 확률이 높아지는 가중 무작위 샘플링 수행
 */
function sampleTopTenPercentWithDecisionLog(
  sortedCandidates: CandidateMatchItem[],
  stageLabel: string,
  activeEligiblePoolSize: number,
  appliedHardBlockGap: number,
  appliedSpreadLimit?: number
): {
  chosen: CandidateMatchItem;
  decisionLog: MatchDecisionLogEntry;
} {
  const minCost = sortedCandidates[0].cost;
  const toleranceBand = Math.max(60, Math.abs(minCost) * 0.25);
  const nearOptimalPool = sortedCandidates
    .filter((c) => c.cost <= minCost + toleranceBand)
    .slice(0, 12);

  // 오늘 세션 누적 동반 횟수 및 개인 최근 5경기 동반 횟수가 적을수록 압도적 가중치 부여
  const rawWeights = nearOptimalPool.map((c) => {
    const noveltyWeight =
      1 /
      Math.pow(
        1 +
          c.recentFiveOverlapCount * 3 +
          c.cumulativeMeetingsCount * 2.5 +
          c.mostRecentPairGapSum * 0.8 +
          c.softCoPlayerPenalty / 150,
        1.6
      );
    return Math.max(0.02, noveltyWeight);
  });

  const totalWeight = rawWeights.reduce((acc, w) => acc + w, 0);

  // 기록 가능한 정수 랜덤 시드 생성
  const randomSeed = Math.floor(100000 + Math.random() * 900000);
  const pseudoRand = ((randomSeed * 9301 + 49297) % 233280) / 233280;
  let target = pseudoRand * totalWeight;
  let chosenIdx = 0;

  for (let i = 0; i < nearOptimalPool.length; i++) {
    target -= rawWeights[i];
    if (target <= 0) {
      chosenIdx = i;
      break;
    }
  }

  const chosen = nearOptimalPool[chosenIdx] ?? sortedCandidates[0];
  const nowTs = Date.now();
  const nowStr = new Date(nowTs).toLocaleString("ko-KR");

  const logCandidates: MatchDecisionLogCandidate[] = nearOptimalPool.map(
    (c, idx) => ({
      rank: idx + 1,
      teamANames: [c.teamA[0].name, c.teamA[1].name],
      teamBNames: [c.teamB[0].name, c.teamB[1].name],
      totalCost: Math.round(c.cost),
      teamDiff: c.teamDiff,
      groupSpread: c.groupSpread,
      softCoPlayerPenalty: c.softCoPlayerPenalty,
      waitPriorityCost: c.waitPriorityCost,
      partnerBonus: c.partnerBonus,
      recentFiveOverlapCount: c.recentFiveOverlapCount,
      selectionProbabilityPct:
        totalWeight > 0
          ? Math.round((rawWeights[idx] / totalWeight) * 1000) / 10
          : 100,
    })
  );

  const decisionLog: MatchDecisionLogEntry = {
    id: `dlog-${nowTs}-${randomSeed}`,
    matchId: "",
    createdAt: nowStr,
    createdTimestamp: nowTs,
    expiresAtTimestamp: nowTs + DECISION_LOG_RETENTION_MS,
    stageLabel,
    randomSeed,
    activeEligiblePoolSize,
    appliedHardBlockGap,
    appliedSpreadLimit,
    nearOptimalCandidates: logCandidates,
    selectedSummary: `A팀(${chosen.teamA[0].name}·${chosen.teamA[1].name}) vs B팀(${chosen.teamB[0].name}·${chosen.teamB[1].name}) [총 비용 ${Math.round(
      chosen.cost
    )}점]`,
  };

  return { chosen, decisionLog };
}

function sortPlayersByWaitPriority(players: SessionPlayer[]): SessionPlayer[] {
  // 1순위: 연속 2게임 이상 후순위 -> 2순위: 누적 경기 수 오름차순 -> 3순위: 대기 시작 시각 오름차순
  return [...players].sort((a, b) => {
    const aConsecutivePenalty = a.consecutiveGameCount >= 2 ? 1 : 0;
    const bConsecutivePenalty = b.consecutiveGameCount >= 2 ? 1 : 0;
    if (aConsecutivePenalty !== bConsecutivePenalty) {
      return aConsecutivePenalty - bConsecutivePenalty;
    }
    if (a.totalGameCount !== b.totalGameCount) {
      return a.totalGameCount - b.totalGameCount;
    }
    return a.lastWaitStartedAt - b.lastWaitStartedAt;
  });
}

function selectGenderAwarePool(
  sortedByWait: SessionPlayer[],
  preferredType: MatchType | "ALL",
  maxPoolSize: number
): SessionPlayer[] {
  if (preferredType === "MEN_DOUBLE") {
    const males = sortedByWait.filter((p) => p.gender === "MALE");
    return males.length >= 4
      ? males.slice(0, maxPoolSize)
      : sortedByWait.slice(0, maxPoolSize);
  }
  if (preferredType === "WOMEN_DOUBLE") {
    const females = sortedByWait.filter((p) => p.gender === "FEMALE");
    return females.length >= 4
      ? females.slice(0, maxPoolSize)
      : sortedByWait.slice(0, maxPoolSize);
  }
  if (preferredType === "MIXED_DOUBLE") {
    const males = sortedByWait.filter((p) => p.gender === "MALE");
    const females = sortedByWait.filter((p) => p.gender === "FEMALE");
    const half = Math.max(2, Math.floor(maxPoolSize / 2));
    if (males.length >= 2 && females.length >= 2) {
      return [...males.slice(0, half), ...females.slice(0, half)];
    }
    return sortedByWait.slice(0, maxPoolSize);
  }
  return sortedByWait.slice(0, maxPoolSize);
}

function countGroupPairs(
  group: SessionPlayer[],
  detectedType: MatchType,
  preferencesMap?: Record<number, MemberPreferenceDto>
): { avoidConflicts: number; partnerMatches: number } {
  let avoidConflicts = 0;
  let partnerMatches = 0;
  for (let a = 0; a < group.length; a++) {
    for (let b = a + 1; b < group.length; b++) {
      if (hasAvoidConflict(group[a], group[b], preferencesMap)) {
        avoidConflicts++;
      }
      if (
        isPreferredPartnerPair(
          group[a],
          group[b],
          preferencesMap,
          detectedType
        )
      ) {
        partnerMatches++;
      }
    }
  }
  return { avoidConflicts, partnerMatches };
}

/**
 * 공통 2단계 매칭 후보 생성기 ('⚡ 자동매칭'과 '🔄 멤버 바꾸기' 두 버튼 모두 동일하게 사용)
 * - [1단계] 우선 매칭 알고리즘 (단계적 확장 구조: 200점 -> 250점 -> 300점 -> 350점):
 *   1) 기피 인원 충돌 0건 (avoidConflicts === 0, 고정 조건)
 *   2) 선택한 종목 필터 일치 (고정 조건)
 *   3) 3번 항목 기준의 최근 동반자 하드 블록 (대기+휴식 인원수 동적 완화 적용, 고정 조건)
 *   4) 4인 개인 간 실력 편차(groupSpread)가 허용 범위(200 -> 250 -> 300 -> 350점) 이내
 * - 1단계 비용 함수 확정값:
 *   - 희망 파트너 매칭: -1,500점
 *   - 최근 동반자 소프트 페널티: gap=3/4/5일 때 각각 +400점/+300점/+200점
 *   - A팀 vs B팀 평균 ELO 편차(teamDiff): 1점당 1점
 *   - 4인 개인 간 ELO 편차(groupSpread): 1점당 1점
 *   - 대기순·적은 경기 수 우선순위(waitPriorityCost): 대기 순번 1칸당 25점
 * - [2단계] 팀 밸런스 강제 매칭 폴백 (A팀[최강+최약] vs B팀[중간+중간]):
 *   1단계가 모든 확장 단계(200~350점)에서도 후보를 찾지 못했을 때 작동
 */
function collectRankedMatchCandidates(
  availablePlayers: SessionPlayer[],
  preferredType: MatchType | "ALL" = "ALL",
  preferencesMap?: Record<number, MemberPreferenceDto>,
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  activeEligiblePoolSize?: number,
  thresholds: HardBlockPoolThresholds = DEFAULT_HARD_BLOCK_THRESHOLDS
): {
  strictCandidates: CandidateMatchItem[];
  fallbackBalancedCandidates: CandidateMatchItem[];
  appliedSpreadThreshold?: number;
  appliedHardBlockGap: number;
  effectivePoolSize: number;
} {
  const effectivePoolSize = activeEligiblePoolSize ?? availablePlayers.length;
  const appliedHardBlockGap = resolveDynamicHardBlockGap(
    effectivePoolSize,
    thresholds
  );

  const sortedByWait = sortPlayersByWaitPriority(availablePlayers);
  const pool = selectGenderAwarePool(sortedByWait, preferredType, 16);

  interface RawEvaluatedQuartet {
    teamA: [SessionPlayer, SessionPlayer];
    teamB: [SessionPlayer, SessionPlayer];
    groupSig: string;
    matchesTypeFilter: boolean;
    isBalancedGender: boolean;
    avoidConflicts: number;
    partnerMatches: number;
    teamDiff: number;
    groupSpread: number;
    waitPriorityCost: number;
    coPlayerEval: CoPlayerEvaluationResult;
  }

  const allQuartets: RawEvaluatedQuartet[] = [];

  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      for (let k = j + 1; k < pool.length; k++) {
        for (let l = k + 1; l < pool.length; l++) {
          const group = [pool[i], pool[j], pool[k], pool[l]];
          const detectedType = detectMatchType(group);
          const isBalancedGender = isBalancedGenderQuartet(group);
          const matchesTypeFilter =
            (preferredType === "ALL" || detectedType === preferredType) &&
            isBalancedGender;

          const { avoidConflicts, partnerMatches } = countGroupPairs(
            group,
            detectedType,
            preferencesMap
          );

          // 기피 인원이 포함된 조합은 1단계와 2단계 모두 대기현황에 절대 잡히지 않도록 하드 제외
          if (avoidConflicts > 0) {
            continue;
          }

          const { teamA, teamB, teamDiff } = splitFourIntoHighLowBalancedTeams(
            group,
            preferencesMap,
            matchHistory
          );

          const scoreFn = (p: SessionPlayer) =>
            detectedType === "MIXED_DOUBLE"
              ? getEffectiveMatchingElo(p)
              : Math.round(p.eloScore);
          const elos = group.map(scoreFn);
          const groupSpread = Math.max(...elos) - Math.min(...elos);

          const groupSig = group
            .map((p) => p.id)
            .sort((a, b) => a - b)
            .join(",");

          // 대기 순번 1칸당 25점 환산 (대기 오래 한 인원이 급수 편차에 밀려 소외되지 않도록 강화)
          const waitPriorityCost = (i + j + k + l) * 25;
          const coPlayerEval = evaluateCoPlayerHistory(
            group,
            matchHistory,
            appliedHardBlockGap
          );

          allQuartets.push({
            teamA,
            teamB,
            groupSig,
            matchesTypeFilter,
            isBalancedGender,
            avoidConflicts,
            partnerMatches,
            teamDiff,
            groupSpread,
            waitPriorityCost,
            coPlayerEval,
          });
        }
      }
    }
  }

  // [1단계] 고정 3조건(기피 0, 종목 일치, 동적 최근 동반자 하드블록 0)을 유지한 채
  // 실력 편차(groupSpread) 허용폭만 200 -> 250 -> 300 -> 350점 순으로 단계적 확장
  const strictCandidates: CandidateMatchItem[] = [];
  let appliedSpreadThreshold: number | undefined;

  for (const spreadLimit of STEPWISE_SPREAD_THRESHOLDS) {
    const matchingAtLimit = allQuartets.filter(
      (q) =>
        q.matchesTypeFilter &&
        q.avoidConflicts === 0 &&
        q.coPlayerEval.hardBlockCount === 0 &&
        q.groupSpread <= spreadLimit
    );

    if (matchingAtLimit.length > 0) {
      appliedSpreadThreshold = spreadLimit;
      for (const q of matchingAtLimit) {
        const partnerBonus = -q.partnerMatches * 1500;
        // 1단계 확정 비용 함수:
        // 희망 파트너(-1,500점) + 최근 동반자 소프트 페널티(400/300/200점) + teamDiff(1:1) + groupSpread(1:1) + waitPriorityCost(1칸당 10점)
        const cost =
          partnerBonus +
          q.coPlayerEval.softPenaltyScore +
          q.teamDiff +
          q.groupSpread +
          q.waitPriorityCost;

        strictCandidates.push({
          teamA: q.teamA,
          teamB: q.teamB,
          groupSig: q.groupSig,
          isStrictPriority: true,
          allowedSpreadStep: spreadLimit,
          teamDiff: q.teamDiff,
          groupSpread: q.groupSpread,
          softCoPlayerPenalty: q.coPlayerEval.softPenaltyScore,
          waitPriorityCost: q.waitPriorityCost,
          partnerBonus,
          cost,
          recentFiveOverlapCount: q.coPlayerEval.recentFiveOverlapCount,
          cumulativeMeetingsCount: q.coPlayerEval.cumulativeMeetingsCount,
          mostRecentPairGapSum: q.coPlayerEval.mostRecentPairGapSum,
        });
      }
      break;
    }
  }

  // [2단계] 팀 밸런스 강제 매칭 폴백 (A팀[최강+최약] vs B팀[중간+중간]):
  // 하드 블록은 해제하고 소프트 페널티만 반영, teamDiff가 0점에 가까운 순 + 대기순(1칸당 10점)
  const strictSigSet = new Set(strictCandidates.map((c) => c.groupSig));
  const fallbackBalancedCandidates: CandidateMatchItem[] = [];

  for (const q of allQuartets) {
    if (strictSigSet.has(q.groupSig)) continue;

    const typePenalty = q.matchesTypeFilter
      ? 0
      : q.isBalancedGender
        ? 3000
        : 6000;
    const partnerBonus = -q.partnerMatches * 1500;

    // 2단계 비용 함수:
    // 기피 인원 회피(avoidConflicts * 50,000) + 최근 동반자 소프트 페널티(gap=3/4/5 -> 400/300/200점 등) + 희망 파트너(-1,500점) + teamDiff 최소화 + 대기순(1칸당 10점)
    const cost =
      q.avoidConflicts * 50000 +
      q.coPlayerEval.downgradedSoftPenaltyScore +
      typePenalty +
      partnerBonus +
      q.teamDiff * 10 +
      q.waitPriorityCost;

    fallbackBalancedCandidates.push({
      teamA: q.teamA,
      teamB: q.teamB,
      groupSig: q.groupSig,
      isStrictPriority: false,
      teamDiff: q.teamDiff,
      groupSpread: q.groupSpread,
      softCoPlayerPenalty: q.coPlayerEval.downgradedSoftPenaltyScore,
      waitPriorityCost: q.waitPriorityCost,
      partnerBonus,
      cost,
      recentFiveOverlapCount: q.coPlayerEval.recentFiveOverlapCount,
      cumulativeMeetingsCount: q.coPlayerEval.cumulativeMeetingsCount,
      mostRecentPairGapSum: q.coPlayerEval.mostRecentPairGapSum,
    });
  }

  strictCandidates.sort((a, b) => a.cost - b.cost);
  fallbackBalancedCandidates.sort((a, b) => a.cost - b.cost);

  return {
    strictCandidates,
    fallbackBalancedCandidates,
    appliedSpreadThreshold,
    appliedHardBlockGap,
    effectivePoolSize,
  };
}

/**
 * '⚡ 자동매칭' 버튼 실행 함수
 */
export function generateAutoMatchDraft(
  waitingPlayers: SessionPlayer[],
  preferredType: MatchType | "ALL" = "ALL",
  preferencesMap?: Record<number, MemberPreferenceDto>,
  stepIndex = 0,
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  activeEligiblePoolSize?: number,
  thresholds: HardBlockPoolThresholds = DEFAULT_HARD_BLOCK_THRESHOLDS
): MatchGame | null {
  if (waitingPlayers.length < 4) {
    return null;
  }

  const {
    strictCandidates,
    fallbackBalancedCandidates,
    appliedSpreadThreshold,
    appliedHardBlockGap,
    effectivePoolSize,
  } = collectRankedMatchCandidates(
    waitingPlayers,
    preferredType,
    preferencesMap,
    matchHistory,
    activeEligiblePoolSize,
    thresholds
  );

  // stepIndex === 0 (최초 자동매칭 클릭 시): 1단계 통과 후보가 있으면 최저 비용 대비 상위 10% 이내 근접 후보군 가중 무작위 샘플링 + 결정 로그 생성
  if (stepIndex === 0 && strictCandidates.length > 0) {
    const stepText =
      appliedSpreadThreshold && appliedSpreadThreshold > 200
        ? ` (허용폭 ${appliedSpreadThreshold}점 확장)`
        : " (허용폭 200점 이내)";
    const stageLabel = `대기순·동급 밸런스 1단계 우선 매칭${stepText}`;

    const { chosen, decisionLog } = sampleTopTenPercentWithDecisionLog(
      strictCandidates,
      stageLabel,
      effectivePoolSize,
      appliedHardBlockGap,
      appliedSpreadThreshold
    );

    return buildMatchGameFromTeams(
      chosen.teamA,
      chosen.teamB,
      stageLabel,
      preferencesMap,
      undefined,
      false,
      matchHistory,
      chosen.allowedSpreadStep,
      waitingPlayers,
      appliedHardBlockGap,
      false,
      decisionLog
    );
  }

  const combinedQueue = [...strictCandidates, ...fallbackBalancedCandidates];

  if (combinedQueue.length === 0) {
    return null;
  }

  const chosen = combinedQueue[stepIndex % combinedQueue.length];
  const label = chosen.isStrictPriority
    ? `대기순·동급 밸런스 1단계 우선 매칭 (허용폭 ${chosen.allowedSpreadStep ?? 200}점)`
    : "⚖️ 2단계 A팀(최강+최약) vs B팀(중간+중간) 팀 밸런스 폴백 매칭";

  const { decisionLog } = sampleTopTenPercentWithDecisionLog(
    [chosen],
    label,
    effectivePoolSize,
    appliedHardBlockGap,
    chosen.allowedSpreadStep
  );

  return buildMatchGameFromTeams(
    chosen.teamA,
    chosen.teamB,
    label,
    preferencesMap,
    undefined,
    false,
    matchHistory,
    chosen.allowedSpreadStep,
    waitingPlayers,
    appliedHardBlockGap,
    false,
    decisionLog
  );
}

/**
 * '🔄 멤버 바꾸기' 버튼 실행 함수
 */
export function rematchByEloRanking(
  availablePool: SessionPlayer[],
  currentMatch: MatchGame,
  preferredType: MatchType | "ALL",
  variationStep: number,
  preferencesMap?: Record<number, MemberPreferenceDto>,
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  activeEligiblePoolSize?: number,
  thresholds: HardBlockPoolThresholds = DEFAULT_HARD_BLOCK_THRESHOLDS
): MatchGame | null {
  if (availablePool.length < 4) {
    return null;
  }

  const currentGroupSignature = [...currentMatch.teamA, ...currentMatch.teamB]
    .sort((a, b) => a - b)
    .join(",");

  const {
    strictCandidates,
    fallbackBalancedCandidates,
    appliedHardBlockGap,
    effectivePoolSize,
  } = collectRankedMatchCandidates(
    availablePool,
    preferredType,
    preferencesMap,
    matchHistory,
    activeEligiblePoolSize,
    thresholds
  );

  const strictDifferent = strictCandidates.filter(
    (c) => c.groupSig !== currentGroupSignature
  );
  const fallbackDifferent = fallbackBalancedCandidates.filter(
    (c) => c.groupSig !== currentGroupSignature
  );

  const orderedPool =
    strictDifferent.length > 0 || fallbackDifferent.length > 0
      ? [...strictDifferent, ...fallbackDifferent]
      : [...strictCandidates, ...fallbackBalancedCandidates];

  if (orderedPool.length === 0) {
    return null;
  }

  const chosen = orderedPool[(variationStep - 1) % orderedPool.length];
  const label = chosen.isStrictPriority
    ? `ELO 동급 1단계 우선 재매칭 (허용폭 ${chosen.allowedSpreadStep ?? 200}점)`
    : "⚖️ 2단계 A팀(최강+최약) vs B팀(중간+중간) 팀 밸런스 재매칭";

  const { decisionLog } = sampleTopTenPercentWithDecisionLog(
    orderedPool.slice(0, 10),
    label,
    effectivePoolSize,
    appliedHardBlockGap,
    chosen.allowedSpreadStep
  );

  return buildMatchGameFromTeams(
    chosen.teamA,
    chosen.teamB,
    label,
    preferencesMap,
    currentMatch.id,
    Boolean(currentMatch.isReservedMatch),
    matchHistory,
    chosen.allowedSpreadStep,
    availablePool,
    appliedHardBlockGap,
    Boolean(currentMatch.isRelaxedReservation),
    decisionLog
  );
}

export interface ConditionalMixPlanOptions {
  courtNumber?: number;
  courtRank?: number;
  preferredType?: MatchType | "ALL";
  preferencesMap?: Record<number, MemberPreferenceDto>;
  stepIndex?: number;
  existingId?: string;
  matchHistory?: ConfirmedMatchHistoryEntry[];
  activeEligiblePoolSize?: number;
  thresholds?: HardBlockPoolThresholds;
  preferMix?: boolean;
  lockedKeepPlayers?: SessionPlayer[];
  replacementReason?: string;
  endedCourtSourceIds?: Set<number>;
}

export interface EndedCourtReplanResult {
  match: MatchGame | null;
  status: "KEPT" | "PARTIAL_REPLACED" | "REPLANNED" | "INSUFFICIENT_PLAYERS";
  reason?: string;
}

function enumerateCombinations(
  items: SessionPlayer[],
  pickCount: number
): SessionPlayer[][] {
  const result: SessionPlayer[][] = [];
  if (pickCount === 0) return [[]];
  if (items.length < pickCount) return result;

  const backtrack = (start: number, current: SessionPlayer[]) => {
    if (current.length === pickCount) {
      result.push([...current]);
      return;
    }
    const needed = pickCount - current.length;
    for (let i = start; i <= items.length - needed; i++) {
      current.push(items[i]);
      backtrack(i + 1, current);
      current.pop();
    }
  };

  backtrack(0, []);
  return result;
}

/**
 * 코트 투입 순서 기반 조건부 혼합 예약매칭 생성기 (안 1 권장 우선순위 적용)
 * - fixedWaiting 전원 고정을 해제하여 대기자 0명·1~3명·4명+ 모든 상황을 통합 지원
 * - 우선순위:
 *   1) 절대 조건: 기피 인원 0건 (어떤 완화에서도 유지), 유효 참여 가능 인원만 허용
 *   2) 정상 혼합 후보: 대기 선수 + 대상 코트 선수 혼합 ∧ 종목/성별 정상 ∧ 동적 최근 동반자 하드블록 0건
 *   3) 안 1 완화 혼합 후보: 정상 혼합이 없으면 최근 동반자 하드블록만 소프트 페널티로 격하한 혼합 후보 채택
 *   4) 비혼합 후보: 혼합이 불가한 경우에만 대기자 4인 또는 동일 코트 4인 조합 평가
 *   5) 최후 완화 폴백: 위 단계 모두 0건일 때만 완화 경고 배지(isRelaxedReservation)와 함께 생성
 */
export function generateConditionalCourtMixPlan(
  waitingPlayers: SessionPlayer[],
  courtPlayers: SessionPlayer[],
  options: ConditionalMixPlanOptions = {}
): MatchGame | null {
  const {
    courtNumber,
    courtRank,
    preferredType = "ALL",
    preferencesMap,
    stepIndex = 0,
    existingId,
    matchHistory = [],
    activeEligiblePoolSize,
    thresholds = DEFAULT_HARD_BLOCK_THRESHOLDS,
    preferMix = true,
    lockedKeepPlayers = [],
    replacementReason,
    endedCourtSourceIds,
  } = options;

  if (lockedKeepPlayers.length > 0 && hasAnyAvoidInGroup(lockedKeepPlayers, preferencesMap)) {
    return null;
  }

  const lockedIds = new Set(lockedKeepPlayers.map((p) => p.id));
  const sortedWaiting = sortPlayersByWaitPriority(waitingPlayers);
  const waitRankMap = new Map<number, number>();
  sortedWaiting.forEach((p, idx) => waitRankMap.set(p.id, idx));

  const courtIds =
    endedCourtSourceIds && endedCourtSourceIds.size > 0
      ? endedCourtSourceIds
      : new Set(courtPlayers.map((p) => p.id));
  const waitingOnlyIds = new Set(
    sortedWaiting.filter((p) => !courtIds.has(p.id)).map((p) => p.id)
  );

  // 후보 풀 구성: 대상 코트 선수(최대 4명)를 누락 없이 포함 + 정렬된 대기 선수(최대 14명)
  const remainingSpots = 4 - lockedKeepPlayers.length;
  if (remainingSpots < 0) return null;

  const dedupPool: SessionPlayer[] = [];
  const seenPoolIds = new Set<number>(lockedIds);
  const pushPool = (p: SessionPlayer) => {
    if (seenPoolIds.has(p.id)) return;
    seenPoolIds.add(p.id);
    dedupPool.push(p);
  };

  courtPlayers.forEach(pushPool);
  const cappedWaiting = selectGenderAwarePool(sortedWaiting, preferredType, 14);
  cappedWaiting.forEach(pushPool);

  if (dedupPool.length < remainingSpots) {
    sortedWaiting.forEach(pushPool);
  }

  if (dedupPool.length < remainingSpots) {
    return null;
  }

  const effectivePoolSize =
    activeEligiblePoolSize ?? waitingPlayers.length + courtPlayers.length;
  const appliedHardBlockGap = resolveDynamicHardBlockGap(
    effectivePoolSize,
    thresholds
  );

  const rawQuartets =
    remainingSpots === 0
      ? [lockedKeepPlayers]
      : enumerateCombinations(dedupPool, remainingSpots).map((rest) => [
          ...lockedKeepPlayers,
          ...rest,
        ]);

  interface RawPlanCandidate {
    teamA: [SessionPlayer, SessionPlayer];
    teamB: [SessionPlayer, SessionPlayer];
    groupSig: string;
    detectedType: MatchType;
    isBalancedGender: boolean;
    matchesTypeFilter: boolean;
    isMixedFromBothGroups: boolean;
    waitingCount: number;
    courtCount: number;
    coPlayerEval: CoPlayerEvaluationResult;
    groupSpread: number;
    partnerMatches: number;
    waitPriorityCost: number;
    gameCountCost: number;
    courtRankCost: number;
    teamDiff: number;
  }

  const evaluatedRaw: RawPlanCandidate[] = [];

  for (const group of rawQuartets) {
    if (group.length !== 4) continue;
    if (new Set(group.map((p) => p.id)).size !== 4) continue;
    if (hasAnyAvoidInGroup(group, preferencesMap)) continue;

    const detectedType = detectMatchType(group);
    const isBalancedGender = isBalancedGenderQuartet(group);
    const matchesTypeFilter =
      (preferredType === "ALL" || detectedType === preferredType) &&
      isBalancedGender;

    const { partnerMatches } = countGroupPairs(
      group,
      detectedType,
      preferencesMap
    );

    const { teamA, teamB, teamDiff } = splitFourIntoHighLowBalancedTeams(
      group,
      preferencesMap,
      matchHistory
    );

    const scoreFn = (p: SessionPlayer) =>
      detectedType === "MIXED_DOUBLE"
        ? getEffectiveMatchingElo(p)
        : Math.round(p.eloScore);
    const elos = group.map(scoreFn);
    const groupSpread = Math.max(...elos) - Math.min(...elos);

    const coPlayerEval = evaluateCoPlayerHistory(
      group,
      matchHistory,
      appliedHardBlockGap
    );

    const courtCount = group.filter((p) => courtIds.has(p.id)).length;
    const waitingCount = group.length - courtCount;
    const isMixedFromBothGroups =
      waitingOnlyIds.size > 0 &&
      courtIds.size > 0 &&
      waitingCount >= 1 &&
      courtCount >= 1;

    // 장기 대기자 보호 및 경기 수·대기순 공정성 반영
    const waitingBias =
      waitingOnlyIds.size > 0 && courtIds.size > 0 ? courtCount * 40 : 0;
    const waitPriorityCost =
      group.reduce((acc, p) => {
        const wRank = waitRankMap.get(p.id);
        return acc + (wRank !== undefined ? wRank * 25 : 0);
      }, 0) + waitingBias;

    const gameCountCost = group.reduce(
      (acc, cur) =>
        acc +
        cur.totalGameCount * 20 +
        (cur.consecutiveGameCount >= 2 ? 100 : 0),
      0
    );

    const courtRankCost = courtRank
      ? Math.min(50, Math.max(0, courtRank - 1) * 10)
      : 0;

    const groupSig = group
      .map((p) => p.id)
      .sort((a, b) => a - b)
      .join(",");

    evaluatedRaw.push({
      teamA,
      teamB,
      groupSig,
      detectedType,
      isBalancedGender,
      matchesTypeFilter,
      isMixedFromBothGroups,
      waitingCount,
      courtCount,
      coPlayerEval,
      groupSpread,
      partnerMatches,
      waitPriorityCost,
      gameCountCost,
      courtRankCost,
      teamDiff,
    });
  }

  if (evaluatedRaw.length === 0) {
    return null;
  }

  interface RankedPlanItem {
    raw: RawPlanCandidate;
    allowedSpreadStep?: number;
    isCoPlayerHardBlockRelaxed: boolean;
    isRelaxedReservation: boolean;
    cost: number;
  }

  const buildCost = (
    r: RawPlanCandidate,
    useDowngradedCoPenalty: boolean,
    extraPenalty = 0
  ) => {
    const coPenalty = useDowngradedCoPenalty
      ? r.coPlayerEval.downgradedSoftPenaltyScore
      : r.coPlayerEval.softPenaltyScore;
    // 신선도 타이브레이커(최근 5경기 겹침 적은 조합 우선) 포함
    const freshnessTieBreak =
      r.coPlayerEval.recentFiveOverlapCount * 15 +
      r.coPlayerEval.cumulativeMeetingsCount * 10;

    return (
      -r.partnerMatches * 1500 +
      coPenalty +
      freshnessTieBreak +
      r.groupSpread +
      r.teamDiff +
      r.waitPriorityCost +
      r.gameCountCost +
      r.courtRankCost +
      extraPenalty
    );
  };

  const pickBySpreadSteps = (
    predicate: (r: RawPlanCandidate) => boolean,
    useDowngradedCoPenalty: boolean,
    markHardBlockRelaxed: boolean
  ): RankedPlanItem[] => {
    for (const spreadStep of STEPWISE_SPREAD_THRESHOLDS) {
      const matched = evaluatedRaw.filter(
        (r) => predicate(r) && r.groupSpread <= spreadStep
      );
      if (matched.length > 0) {
        return matched
          .map((r) => ({
            raw: r,
            allowedSpreadStep: spreadStep,
            isCoPlayerHardBlockRelaxed:
              markHardBlockRelaxed && r.coPlayerEval.hardBlockCount > 0,
            isRelaxedReservation: false,
            cost: buildCost(r, useDowngradedCoPenalty),
          }))
          .sort((a, b) => a.cost - b.cost);
      }
    }
    return [];
  };

  const canMix = preferMix && waitingOnlyIds.size > 0 && courtIds.size > 0;

  // Tier 1: 정상 혼합 (종목 일치 + 성별 정상 + 동적 하드블록 0 + spread 200~350)
  const tier1Mix = canMix
    ? pickBySpreadSteps(
        (r) =>
          r.isMixedFromBothGroups &&
          r.matchesTypeFilter &&
          r.coPlayerEval.hardBlockCount === 0,
        false,
        false
      )
    : [];

  // Tier 2 (안 1 권장): 최근 동반자 하드블록만 소프트 페널티로 완화한 혼합
  const tier2RelaxedMix = canMix
    ? pickBySpreadSteps(
        (r) => r.isMixedFromBothGroups && r.matchesTypeFilter,
        true,
        true
      )
    : [];

  // Tier 3: 비혼합 (대기자 4명 또는 동일 코트 4명 — 정상 먼저, 없으면 하드블록 완화)
  const tier3StrictNonMix = pickBySpreadSteps(
    (r) => r.matchesTypeFilter && r.coPlayerEval.hardBlockCount === 0,
    false,
    false
  );
  const tier3RelaxedNonMix = pickBySpreadSteps(
    (r) => r.matchesTypeFilter,
    true,
    true
  );

  // Tier 4: 최후 조건 완화 폴백 (성별 조합 유효성 우선 유지, 편차/타종목 허용)
  const balancedOnly = evaluatedRaw.filter((r) => r.isBalancedGender);
  const stage4Source = balancedOnly.length > 0 ? balancedOnly : evaluatedRaw;
  const tier4Forced: RankedPlanItem[] = stage4Source
    .map((r) => ({
      raw: r,
      isCoPlayerHardBlockRelaxed: r.coPlayerEval.hardBlockCount > 0,
      isRelaxedReservation: true,
      cost: buildCost(r, true, r.matchesTypeFilter ? 0 : 1000),
    }))
    .sort((a, b) => a.cost - b.cost);

  const tierOrder = [
    ...tier1Mix,
    ...tier2RelaxedMix,
    ...tier3StrictNonMix,
    ...tier3RelaxedNonMix,
    ...tier4Forced,
  ];

  const seenSigs = new Set<string>();
  const combinedQueue: RankedPlanItem[] = [];
  for (const item of tierOrder) {
    if (!seenSigs.has(item.raw.groupSig)) {
      seenSigs.add(item.raw.groupSig);
      combinedQueue.push(item);
    }
  }

  if (combinedQueue.length === 0) {
    return null;
  }

  const chosen = combinedQueue[stepIndex % combinedQueue.length];
  const { waitingCount, courtCount } = chosen.raw;
  const mixBreakdownLabel =
    waitingCount >= 1 && courtCount >= 1
      ? endedCourtSourceIds
        ? courtNumber
          ? `혼합 (대기 ${waitingCount} · 종료 ${courtNumber}번코트 ${courtCount})`
          : `혼합 (대기 ${waitingCount} · 종료코트 ${courtCount})`
        : courtNumber
          ? `혼합 (대기 ${waitingCount} · ${courtNumber}번코트 ${courtCount})`
          : `혼합 (대기 ${waitingCount} · 코트 ${courtCount})`
      : courtCount === 4
        ? "동일 코트 4인"
        : "대기 4인";

  const summaryPrefix = replacementReason
    ? `📌 예약매칭 (${mixBreakdownLabel} · ${replacementReason})`
    : `📌 예약매칭 (${mixBreakdownLabel})`;

  return buildMatchGameFromTeams(
    chosen.raw.teamA,
    chosen.raw.teamB,
    summaryPrefix,
    preferencesMap,
    existingId,
    true,
    matchHistory,
    chosen.allowedSpreadStep,
    waitingPlayers,
    appliedHardBlockGap,
    chosen.isRelaxedReservation,
    undefined,
    {
      sourceCourtNumber: courtNumber,
      sourceCourtRank: courtRank,
      mixBreakdownLabel,
      isCoPlayerHardBlockRelaxed: chosen.isCoPlayerHardBlockRelaxed,
      replacementReason,
    }
  );
}

/**
 * 실제 코트 종료 또는 선수현황 휴식/퇴장 반영 시 종료 코트의 잠정안을 재검증하고,
 * 결원이 발생하면 [기존 유지 -> 부분 교체 -> 전체 재탐색] 순으로 즉시 대안을 산출합니다.
 */
export function revalidateOrReplanEndedCourtMatch(
  previousPlan: MatchGame | null,
  endedCourtPlayerIds: number[],
  availableWaitingPlayers: SessionPlayer[],
  options: {
    courtNumber?: number;
    courtRank?: number;
    preferredType?: MatchType | "ALL";
    preferencesMap?: Record<number, MemberPreferenceDto>;
    matchHistory?: ConfirmedMatchHistoryEntry[];
    activeEligiblePoolSize?: number;
    thresholds?: HardBlockPoolThresholds;
    playerNameMap?: Map<number, string>;
  } = {}
): EndedCourtReplanResult {
  const {
    courtNumber = previousPlan?.sourceCourtNumber,
    courtRank = previousPlan?.sourceCourtRank,
    preferredType = "ALL",
    preferencesMap,
    matchHistory = [],
    activeEligiblePoolSize,
    thresholds = DEFAULT_HARD_BLOCK_THRESHOLDS,
    playerNameMap,
  } = options;

  if (availableWaitingPlayers.length < 4) {
    return {
      match: null,
      status: "INSUFFICIENT_PLAYERS",
      reason: `참여 가능 선수 ${availableWaitingPlayers.length}명: 4인 경기 불가`,
    };
  }

  const endedCourtIdSet = new Set(endedCourtPlayerIds);
  const availableById = new Map<number, SessionPlayer>();
  availableWaitingPlayers.forEach((p) => availableById.set(p.id, p));

  const waitingWithoutEnded = availableWaitingPlayers.filter(
    (p) => !endedCourtIdSet.has(p.id)
  );
  const stillAvailableEndedPlayers = availableWaitingPlayers.filter((p) =>
    endedCourtIdSet.has(p.id)
  );

  if (!previousPlan) {
    const freshPlan = generateConditionalCourtMixPlan(
      waitingWithoutEnded,
      stillAvailableEndedPlayers,
      {
        courtNumber,
        courtRank,
        preferredType,
        preferencesMap,
        matchHistory,
        activeEligiblePoolSize,
        thresholds,
        preferMix: true,
        endedCourtSourceIds: endedCourtIdSet,
      }
    );
    return {
      match: freshPlan,
      status: "REPLANNED",
    };
  }

  const prevIds = [...previousPlan.teamA, ...previousPlan.teamB];
  const keptPlayers = prevIds
    .map((id) => availableById.get(id))
    .filter((p): p is SessionPlayer => p !== undefined);
  const droppedIds = prevIds.filter((id) => !availableById.has(id));

  // 1) 기존 잠정안 선수 4명 모두 유효하고 기피/성별 조건을 유지하는 경우: 최신 팀 분할/이력으로 그대로 유지
  if (droppedIds.length === 0 && keptPlayers.length === 4) {
    const detected = detectMatchType(keptPlayers);
    const typeOk =
      isBalancedGenderQuartet(keptPlayers) &&
      (preferredType === "ALL" || detected === preferredType);
    if (!hasAnyAvoidInGroup(keptPlayers, preferencesMap) && typeOk) {
      const keptResult = generateConditionalCourtMixPlan(
        waitingWithoutEnded,
        stillAvailableEndedPlayers,
        {
          courtNumber,
          courtRank,
          preferredType,
          preferencesMap,
          existingId: previousPlan.id,
          matchHistory,
          activeEligiblePoolSize,
          thresholds,
          preferMix: true,
          lockedKeepPlayers: keptPlayers,
          replacementReason: previousPlan.replacementReason,
          endedCourtSourceIds: endedCourtIdSet,
        }
      );
      if (keptResult) {
        return { match: keptResult, status: "KEPT" };
      }
    }
  }

  const droppedNames = droppedIds
    .map((id) => playerNameMap?.get(id) ?? `#${id}`)
    .join("·");

  // 2) 부분 교체: 휴식·제외된 자리만 대체 선수로 채움 (정책상 부적절하면 전체 재탐색 비교)
  let partialCandidate: MatchGame | null = null;
  if (keptPlayers.length >= 1 && keptPlayers.length <= 3) {
    partialCandidate = generateConditionalCourtMixPlan(
      waitingWithoutEnded,
      stillAvailableEndedPlayers,
      {
        courtNumber,
        courtRank,
        preferredType,
        preferencesMap,
        existingId: previousPlan.id,
        matchHistory,
        activeEligiblePoolSize,
        thresholds,
        preferMix: true,
        lockedKeepPlayers: keptPlayers,
        endedCourtSourceIds: endedCourtIdSet,
      }
    );

    if (partialCandidate && !partialCandidate.isRelaxedReservation) {
      const keptIdSet = new Set(keptPlayers.map((p) => p.id));
      const addedIds = [
        ...partialCandidate.teamA,
        ...partialCandidate.teamB,
      ].filter((id) => !keptIdSet.has(id));
      const addedNames = addedIds
        .map((id) => availableById.get(id)?.name ?? `#${id}`)
        .join("·");
      const reason =
        droppedNames && addedNames
          ? `${droppedNames} 제외 → ${addedNames} 대체`
          : droppedNames
            ? `${droppedNames} 제외 반영`
            : undefined;
      return {
        match: {
          ...partialCandidate,
          replacementReason: reason,
          mixBreakdownLabel: partialCandidate.mixBreakdownLabel,
        },
        status: "PARTIAL_REPLACED",
        reason,
      };
    }
  }

  // 3) 전체 재탐색: 남은 가용 선수 전체에서 안 1 기준 재조합
  const fullReplanned = generateConditionalCourtMixPlan(
    waitingWithoutEnded,
    stillAvailableEndedPlayers,
    {
      courtNumber,
      courtRank,
      preferredType,
      preferencesMap,
      existingId: previousPlan.id,
      matchHistory,
      activeEligiblePoolSize,
      thresholds,
      preferMix: true,
      endedCourtSourceIds: endedCourtIdSet,
    }
  );

  if (fullReplanned && (!fullReplanned.isRelaxedReservation || !partialCandidate)) {
    const reason = droppedNames
      ? `${droppedNames} 제외 → 전체 재탐색`
      : "최신 상태 반영 재탐색";
    return {
      match: {
        ...fullReplanned,
        replacementReason: reason,
      },
      status: "REPLANNED",
      reason,
    };
  }

  if (partialCandidate) {
    const reason = droppedNames
      ? `${droppedNames} 제외 → 부분 대체(조건 완화)`
      : "부분 대체(조건 완화)";
    return {
      match: {
        ...partialCandidate,
        replacementReason: reason,
      },
      status: "PARTIAL_REPLACED",
      reason,
    };
  }

  return {
    match: null,
    status: "INSUFFICIENT_PLAYERS",
    reason: "기피·성별 조건을 만족하는 매칭 조합을 만들 수 없습니다.",
  };
}

/**
 * 하위 호환용 래퍼: 신규 조건부 혼합 예약매칭 엔진을 호출합니다.
 */
export function generateReservationMatchDraft(
  waitingPlayers: SessionPlayer[],
  courtOrderedPlayers: SessionPlayer[],
  preferredType: MatchType | "ALL" = "ALL",
  preferencesMap?: Record<number, MemberPreferenceDto>,
  stepIndex = 0,
  existingId?: string,
  matchHistory: ConfirmedMatchHistoryEntry[] = [],
  activeEligiblePoolSize?: number,
  thresholds: HardBlockPoolThresholds = DEFAULT_HARD_BLOCK_THRESHOLDS
): MatchGame | null {
  return generateConditionalCourtMixPlan(waitingPlayers, courtOrderedPlayers, {
    preferredType,
    preferencesMap,
    stepIndex,
    existingId,
    matchHistory,
    activeEligiblePoolSize,
    thresholds,
    preferMix: true,
  });
}
