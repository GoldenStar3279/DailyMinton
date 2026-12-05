"use client";

import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { GenderBadge } from "@/components/common/GenderBadge";
import { Modal } from "@/components/common/Modal";
import { PlayerBlock } from "@/components/common/PlayerBlock";
import { ProfileSection } from "@/components/features/home/ProfileSection";
import {
  clearPendingMemberEloIds,
  getAvatarGradientByGender,
  GRADE_BASE_ELO,
  GRADE_SORT_ORDER,
  mergeMembersWithDbElos,
  MIN_ELO_SCORE,
  readLocalMemberElos,
  resolveEloAfterGradeChange,
  saveLocalMemberElos,
} from "@/data/membersData";
import {
  DEFAULT_DESIGNATED_SHUTTLECOCKS,
  DESIGNATED_SHUTTLECOCKS_STORAGE_KEY,
  normalizeDesignatedShuttlecockList,
  readLocalDesignatedShuttlecocks,
  saveLocalDesignatedShuttlecocks,
  type DesignatedShuttlecockItem,
  type DesignatedShuttlecockTag,
} from "@/data/shuttlecocksData";
import type {
  AgeGroup,
  Gender,
  Grade,
  MeetupGuestDto,
  MeetupScheduleDto,
  MemberDto,
  MemberPreferenceDto,
} from "@/types/home";
import type {
  ConfirmedMatchHistoryEntry,
  CourtInfo,
  EndedCourtContextSnapshot,
  HardBlockPoolThresholds,
  MatchDecisionLogEntry,
  MatchGame,
  MatchQueueFilter,
  ParticipantStatus,
  PersistedSessionState,
  PlayerSortOption,
  SessionPlayer,
} from "@/types/session";
import {
  calculateEloDelta,
  DEFAULT_HARD_BLOCK_THRESHOLDS,
  detectMatchType,
  evaluateCoPlayerHistory,
  extractGuestOnlyPreferences,
  extractMemberOnlyPreferences,
  generateAutoMatchDraft,
  generateConditionalCourtMixPlan,
  getAdjustedGradeLabel,
  getEffectiveMatchingElo,
  hasAnyAvoidInGroup,
  hasAvoidConflict,
  isBalancedGenderQuartet,
  isPreferredPartnerPair,
  mergeMemberAndGuestPreferences,
  rematchByEloRanking,
  resolveDynamicHardBlockGap,
  revalidateOrReplanEndedCourtMatch,
} from "@/utils/matchingEngine";

const MATCH_TYPE_LABEL: Record<MatchGame["matchType"], string> = {
  MEN_DOUBLE: "남복",
  WOMEN_DOUBLE: "여복",
  MIXED_DOUBLE: "혼복",
};

function buildCourtsFromMeetup(meetup: MeetupScheduleDto): CourtInfo[] {
  const totalCount = Math.max(1, meetup.availableCourtCount || 6);
  const plannedSet = new Set(
    meetup.plannedCourts && meetup.plannedCourts.length > 0
      ? meetup.plannedCourts
      : [1, 2, 3, 4]
  );

  return Array.from({ length: totalCount }, (_, idx) => {
    const courtNumber = idx + 1;
    return {
      courtNumber,
      isActive: plannedSet.has(courtNumber),
    };
  });
}

function resolveInitialMeetup(meetupId: number): MeetupScheduleDto {
  if (typeof window !== "undefined") {
    try {
      const listSaved = sessionStorage.getItem("dailyminton_meetups");
      if (listSaved) {
        const list = JSON.parse(listSaved) as MeetupScheduleDto[];
        const found = list.find((m) => m.id === meetupId);
        if (found) return found;
      }

      const directSaved = sessionStorage.getItem(
        `dailyminton_meetup_${meetupId}`
      );
      if (directSaved) {
        return JSON.parse(directSaved) as MeetupScheduleDto;
      }
    } catch {
      // ignore
    }
  }
  return {
    id: meetupId,
    title: "정모 경기 진행",
    badgeDay: "",
    badgeTime: "",
    dateTimeText: "",
    location: "체육관",
    feeText: "입장료 무료",
    currentParticipants: 0,
    maxParticipants: 16,
    participantIds: [],
    guests: [],
    availableCourtCount: 6,
    plannedCourts: [1, 2, 3, 4],
    participantAvatars: [],
    thumbnailTheme: "gymWindow",
  };
}

function getSessionStateStorageKey(meetupId: number): string {
  return `dailyminton_session_state_${meetupId}`;
}

function normalizeNumberBooleanRecord(raw: unknown): Record<number, boolean> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<number, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const numKey = Number(k);
    if (Number.isInteger(numKey) && typeof v === "boolean") {
      result[numKey] = v;
    }
  }
  return result;
}

function normalizeNumberAssignmentRecord(
  raw: unknown
): Record<number, { currentMatchId: string; assignedOrder: number }> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<
    number,
    { currentMatchId: string; assignedOrder: number }
  > = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const numKey = Number(k);
    if (
      Number.isInteger(numKey) &&
      v &&
      typeof v === "object" &&
      typeof (v as { currentMatchId?: unknown }).currentMatchId === "string"
    ) {
      const typed = v as { currentMatchId: string; assignedOrder?: unknown };
      result[numKey] = {
        currentMatchId: typed.currentMatchId,
        assignedOrder: Number(typed.assignedOrder) || 1,
      };
    }
  }
  return result;
}

type ManualMatchSlots = [
  number | null,
  number | null,
  number | null,
  number | null,
];

const EMPTY_MANUAL_SLOTS: ManualMatchSlots = [null, null, null, null];

function normalizeManualSlots(raw?: number[] | null): ManualMatchSlots {
  if (!Array.isArray(raw)) return [null, null, null, null];
  const seen = new Set<number>();
  const slots: ManualMatchSlots = [null, null, null, null];
  raw.slice(0, 4).forEach((val, idx) => {
    const num = Number(val);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      slots[idx] = num;
      seen.add(num);
    }
  });
  return slots;
}

function serializeManualSlots(slots: ManualMatchSlots): number[] {
  if (slots.every((id) => id === null)) return [];
  return slots.map((id) => (id && id > 0 ? id : 0));
}

function normalizeSessionPlayers(players: SessionPlayer[]): SessionPlayer[] {
  return players.map((p, idx) => {
    const normalizedStatus: ParticipantStatus =
      p.status === "ARRIVED" ||
      p.status === "WAITING" ||
      p.status === "IN_GAME" ||
      p.status === "RESTING" ||
      p.status === "LEFT"
        ? p.status
        : p.cockSubmitted
          ? "WAITING"
          : "ARRIVED";

    return {
      ...p,
      ...(p.isGuest
        ? {
            guestRegisteredInMatchBoard: Boolean(
              p.guestRegisteredInMatchBoard
            ),
          }
        : { guestRegisteredInMatchBoard: undefined }),
      status: normalizedStatus,
      eloScore: Math.max(
        MIN_ELO_SCORE,
        Number.isFinite(Number(p.eloScore))
          ? Number(p.eloScore)
          : GRADE_BASE_ELO[p.grade]
      ),
      arrivalOrder: Number(p.arrivalOrder) || idx + 1,
      lastWaitStartedAt: Number(p.lastWaitStartedAt) || Date.now(),
      totalGameCount: Math.max(0, Number(p.totalGameCount) || 0),
      consecutiveGameCount: Math.max(0, Number(p.consecutiveGameCount) || 0),
      wins: Math.max(0, Number(p.wins) || 0),
      losses: Math.max(0, Number(p.losses) || 0),
      cockQuantity: Math.max(0, Number(p.cockQuantity) || 0),
    };
  });
}

function repairSessionConsistency(params: {
  players: SessionPlayer[];
  waitingMatches: MatchGame[];
  activeCourtMatches: MatchGame[];
  courtAssignmentMap: Record<
    number,
    { currentMatchId: string; assignedOrder: number }
  >;
  draftMatch: MatchGame | null;
  endedCourtContext?: EndedCourtContextSnapshot | null;
}): {
  players: SessionPlayer[];
  waitingMatches: MatchGame[];
  activeCourtMatches: MatchGame[];
  courtAssignmentMap: Record<
    number,
    { currentMatchId: string; assignedOrder: number }
  >;
  draftMatch: MatchGame | null;
  endedCourtContext: EndedCourtContextSnapshot | null;
} {
  const normalizedPlayers = normalizeSessionPlayers(params.players);
  const playerById = new Map<number, SessionPlayer>();
  normalizedPlayers.forEach((p) => playerById.set(p.id, p));

  const hasValidFourPlayers = (m: MatchGame): boolean => {
    const ids = [...m.teamA, ...m.teamB];
    return (
      ids.length === 4 &&
      new Set(ids).size === 4 &&
      ids.every((id) => playerById.has(id))
    );
  };

  const cleanedActiveCourtMatches =
    params.activeCourtMatches.filter(hasValidFourPlayers);
  const activeMatchMap = new Map<string, MatchGame>();
  cleanedActiveCourtMatches.forEach((m) => activeMatchMap.set(m.id, m));

  const cleanedAssignments: Record<
    number,
    { currentMatchId: string; assignedOrder: number }
  > = {};
  const assignedMatchIds = new Set<string>();
  let maxOrder = 0;

  Object.entries(params.courtAssignmentMap).forEach(([courtKey, entry]) => {
    const courtNum = Number(courtKey);
    if (
      Number.isInteger(courtNum) &&
      courtNum > 0 &&
      entry &&
      activeMatchMap.has(entry.currentMatchId) &&
      !assignedMatchIds.has(entry.currentMatchId)
    ) {
      cleanedAssignments[courtNum] = entry;
      assignedMatchIds.add(entry.currentMatchId);
      maxOrder = Math.max(maxOrder, entry.assignedOrder || 0);
    }
  });

  cleanedActiveCourtMatches.forEach((m) => {
    if (assignedMatchIds.has(m.id)) return;
    const cNum = m.courtNumber;
    if (
      typeof cNum === "number" &&
      Number.isInteger(cNum) &&
      cNum > 0 &&
      !cleanedAssignments[cNum]
    ) {
      maxOrder += 1;
      cleanedAssignments[cNum] = {
        currentMatchId: m.id,
        assignedOrder: maxOrder,
      };
      assignedMatchIds.add(m.id);
    }
  });

  const inGamePlayerIds = new Set<number>();
  cleanedActiveCourtMatches.forEach((m) => {
    m.teamA.forEach((id) => inGamePlayerIds.add(id));
    m.teamB.forEach((id) => inGamePlayerIds.add(id));
  });

  const cleanedWaitingMatches = params.waitingMatches.filter((m) => {
    if (!hasValidFourPlayers(m)) return false;
    const ids = [...m.teamA, ...m.teamB];
    // 퇴장(LEFT)되었거나 콕 미제출 상태에서 확정 대기열에 남은 불일치 매치는 제거
    return ids.every((id) => {
      const p = playerById.get(id);
      if (!p) return false;
      if (p.status === "LEFT") return false;
      if (p.status === "ARRIVED" && !p.cockSubmitted) return false;
      return true;
    });
  });

  const waitingPlayerIds = new Set<number>();
  cleanedWaitingMatches.forEach((m) => {
    m.teamA.forEach((id) => waitingPlayerIds.add(id));
    m.teamB.forEach((id) => waitingPlayerIds.add(id));
  });

  const repairedPlayers = normalizedPlayers.map((p): SessionPlayer => {
    if (inGamePlayerIds.has(p.id)) {
      return p.status === "IN_GAME" ? p : { ...p, status: "IN_GAME" };
    }

    // 코트 매치에는 없는데 IN_GAME 상태가 남아있거나 레거시 RESERVED 상태인 경우 자동 복구
    if (p.status === "IN_GAME" || p.status === "RESERVED") {
      return {
        ...p,
        status: p.cockSubmitted ? "WAITING" : "ARRIVED",
      };
    }

    // 확정 대기열(waitingMatches)에 남아 있는데 휴식/참석예정 상태로 어긋난 경우 대기 상태로 복원
    if (
      waitingPlayerIds.has(p.id) &&
      (p.status === "RESTING" || p.status === "ARRIVED")
    ) {
      return {
        ...p,
        status: p.cockSubmitted ? "WAITING" : "ARRIVED",
      };
    }

    return p;
  });

  const repairedPlayerMap = new Map<number, SessionPlayer>();
  repairedPlayers.forEach((p) => repairedPlayerMap.set(p.id, p));

  const hasUnreservedWaiting = repairedPlayers.some(
    (p) => p.status === "WAITING" && !waitingPlayerIds.has(p.id)
  );

  let repairedDraft: MatchGame | null = params.draftMatch;
  if (repairedDraft) {
    const ids = [...repairedDraft.teamA, ...repairedDraft.teamB];
    const validDraft =
      ids.length === 4 &&
      new Set(ids).size === 4 &&
      !ids.some((id) => waitingPlayerIds.has(id)) &&
      (!repairedDraft.isReservedMatch ||
        Boolean(params.endedCourtContext) ||
        hasUnreservedWaiting) &&
      ids.every((id) => {
        const p = repairedPlayerMap.get(id);
        if (!p) return false;
        if (repairedDraft?.isReservedMatch) {
          return p.status === "WAITING" || p.status === "IN_GAME";
        }
        return p.status === "WAITING";
      });
    if (!validDraft) {
      repairedDraft = null;
    }
  }

  let repairedEndedCourtContext: EndedCourtContextSnapshot | null = null;
  if (params.endedCourtContext) {
    const rawCtx = params.endedCourtContext;
    const validEndedIds = Array.isArray(rawCtx.endedPlayerIds)
      ? rawCtx.endedPlayerIds.filter((id) => repairedPlayerMap.has(id))
      : [];
    let validPlan: MatchGame | null = rawCtx.plan ?? null;
    if (validPlan) {
      const pIds = [...validPlan.teamA, ...validPlan.teamB];
      const isOk =
        pIds.length === 4 &&
        new Set(pIds).size === 4 &&
        !pIds.some((id) => waitingPlayerIds.has(id)) &&
        pIds.every((id) => repairedPlayerMap.get(id)?.status === "WAITING");
      if (!isOk) {
        validPlan = null;
      }
    }
    if (validEndedIds.length > 0 || validPlan !== null || rawCtx.notice) {
      repairedEndedCourtContext = {
        courtNumber: Number(rawCtx.courtNumber) || 0,
        endedPlayerIds: validEndedIds,
        plan: validPlan,
        notice: rawCtx.notice,
      };
    }
  }

  return {
    players: repairedPlayers,
    waitingMatches: cleanedWaitingMatches,
    activeCourtMatches: cleanedActiveCourtMatches,
    courtAssignmentMap: cleanedAssignments,
    draftMatch: repairedDraft,
    endedCourtContext: repairedEndedCourtContext,
  };
}

function isValidPersistedSessionState(
  raw: unknown,
  meetupId: number
): raw is PersistedSessionState {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<PersistedSessionState>;
  return (
    Number(candidate.meetupId) === meetupId &&
    Number.isFinite(Number(candidate.updatedAt)) &&
    Array.isArray(candidate.players)
  );
}

function readLocalSessionState(
  meetupId: number
): PersistedSessionState | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(getSessionStateStorageKey(meetupId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidPersistedSessionState(parsed, meetupId)) return null;
    return {
      ...parsed,
      players: normalizeSessionPlayers(parsed.players),
      courtAssignmentMap: normalizeNumberAssignmentRecord(
        parsed.courtAssignmentMap
      ),
      courtActiveOverrides: normalizeNumberBooleanRecord(
        parsed.courtActiveOverrides
      ),
    };
  } catch {
    return null;
  }
}

function writeLocalSessionState(snapshot: PersistedSessionState): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(
      getSessionStateStorageKey(snapshot.meetupId),
      JSON.stringify(snapshot)
    );
  } catch {
    // ignore storage quota errors
  }
}

function serializeCoreSessionState(
  state: Omit<
    PersistedSessionState,
    "version" | "updatedAt" | "meetupSnapshot"
  >
): string {
  return JSON.stringify({
    meetupId: state.meetupId,
    players: state.players,
    waitingMatches: state.waitingMatches,
    activeCourtMatches: state.activeCourtMatches,
    courtAssignmentMap: state.courtAssignmentMap,
    courtActiveOverrides: state.courtActiveOverrides,
    draftMatch: state.draftMatch,
    endedCourtContext: state.endedCourtContext ?? null,
    selectedPlanCourtNumber: state.selectedPlanCourtNumber ?? null,
    guestPreferences: state.guestPreferences ?? {},
    dismissedAutoReservationSig: state.dismissedAutoReservationSig,
    rematchStep: state.rematchStep,
    confirmedMatchHistory: state.confirmedMatchHistory,
    hardBlockThresholds: state.hardBlockThresholds,
    queueFilter: state.queueFilter,
    playerSort: state.playerSort,
    manualSelectedIds: state.manualSelectedIds,
    decisionLogs: state.decisionLogs ?? [],
  });
}

function reconcileSessionPlayersWithDb(
  basePlayers: SessionPlayer[],
  dbMemberMap: Map<number, MemberDto>,
  effectiveParticipantIds: number[],
  effectiveGuests: MeetupGuestDto[],
  cachedEloMap: Record<string, number>,
  preserveSnapshotPlayers: boolean,
  pruneMissingArrived = false
): SessionPlayer[] {
  if (!preserveSnapshotPlayers && basePlayers.length === 0) {
    const baseTime = Date.now() - 3600 * 1000;
    const syncedMembers: SessionPlayer[] = effectiveParticipantIds
      .map((pid) => dbMemberMap.get(pid))
      .filter((m): m is MemberDto => m !== undefined)
      .map((m, idx) => ({
        id: m.id,
        memberId: m.id,
        name: m.name,
        nickname: m.nickname,
        isGuest: false,
        role: m.role,
        gender: m.gender,
        grade: m.grade,
        ageGroup: m.ageGroup,
        injuryLevel: m.injuryLevel ?? "NONE",
        eloScore: Math.max(
          MIN_ELO_SCORE,
          m.eloScore ?? cachedEloMap[String(m.id)] ?? GRADE_BASE_ELO[m.grade]
        ),
        cockSubmitted: false,
        cockQuantity: 0,
        status: "ARRIVED",
        arrivalOrder: idx + 1,
        lastWaitStartedAt: baseTime + idx * 60000,
        totalGameCount: 0,
        consecutiveGameCount: 0,
        wins: 0,
        losses: 0,
      }));

    const syncedGuests: SessionPlayer[] = effectiveGuests.map((g, gIdx) => ({
      id: g.id < 1_000_000_000 ? 1_000_000_000 + g.id : g.id,
      name: g.name,
      nickname: g.name,
      isGuest: true,
      role: "MEMBER",
      gender: g.gender,
      grade: g.grade,
      ageGroup: g.ageGroup,
      injuryLevel: "NONE",
      eloScore: GRADE_BASE_ELO[g.grade],
      cockSubmitted: false,
      cockQuantity: 0,
      status: "ARRIVED",
      arrivalOrder: syncedMembers.length + gIdx + 1,
      lastWaitStartedAt: baseTime + (syncedMembers.length + gIdx) * 60000,
      totalGameCount: 0,
      consecutiveGameCount: 0,
      wins: 0,
      losses: 0,
    }));

    return [...syncedMembers, ...syncedGuests];
  }

  // 기존 선수(복원된 스냅샷 또는 진행 중 선수)의 실시간 경기 상태·ELO는 보존하면서 DB 기본 정보만 최신화
  const updated = basePlayers.map((p) => {
    if (!p.memberId) return p;
    const synced = dbMemberMap.get(p.memberId);
    if (!synced) return p;
    const isPreGame =
      p.totalGameCount === 0 && p.wins === 0 && p.losses === 0;
    return {
      ...p,
      name: synced.name,
      nickname: synced.nickname,
      role: synced.role,
      gender: synced.gender,
      grade: synced.grade,
      ageGroup: synced.ageGroup,
      injuryLevel: synced.injuryLevel ?? p.injuryLevel,
      eloScore: Math.max(
        MIN_ELO_SCORE,
        isPreGame
          ? (synced.eloScore ?? cachedEloMap[String(p.memberId)] ?? p.eloScore)
          : p.eloScore
      ),
    };
  });

  const allowedMemberIds = new Set(effectiveParticipantIds);
  const allowedGuestNames = new Set(effectiveGuests.map((g) => g.name));
  const syncedPlayers = pruneMissingArrived
    ? updated.filter((p) => {
        // 정모 참가자 현황에서 참가 취소된 미출석(ARRIVED) 회원·게스트는 세션 현황판에서도 제거
        if (p.status !== "ARRIVED" || p.cockSubmitted) return true;
        if (p.isGuest) {
          return (
            Boolean(p.guestRegisteredInMatchBoard) ||
            allowedGuestNames.has(p.name)
          );
        }
        return p.memberId ? allowedMemberIds.has(p.memberId) : true;
      })
    : updated;

  const existingIds = new Set(
    syncedPlayers
      .filter((p) => !p.isGuest && p.memberId)
      .map((p) => p.memberId!)
  );
  const existingGuestNames = new Set(
    syncedPlayers.filter((p) => p.isGuest).map((p) => p.name)
  );
  const additions: SessionPlayer[] = [];

  effectiveParticipantIds.forEach((pid) => {
    if (existingIds.has(pid)) return;
    const m = dbMemberMap.get(pid);
    if (!m) return;
    additions.push({
      id: m.id,
      memberId: m.id,
      name: m.name,
      nickname: m.nickname,
      isGuest: false,
      role: m.role,
      gender: m.gender,
      grade: m.grade,
      ageGroup: m.ageGroup,
      injuryLevel: m.injuryLevel ?? "NONE",
      eloScore: Math.max(
        MIN_ELO_SCORE,
        m.eloScore ?? cachedEloMap[String(m.id)] ?? GRADE_BASE_ELO[m.grade]
      ),
      cockSubmitted: false,
      cockQuantity: 0,
      status: "ARRIVED",
      arrivalOrder: updated.length + additions.length + 1,
      lastWaitStartedAt: Date.now(),
      totalGameCount: 0,
      consecutiveGameCount: 0,
      wins: 0,
      losses: 0,
    });
  });

  effectiveGuests.forEach((g) => {
    if (existingGuestNames.has(g.name)) return;
    additions.push({
      id: g.id < 1_000_000_000 ? 1_000_000_000 + g.id : g.id,
      name: g.name,
      nickname: g.name,
      isGuest: true,
      role: "MEMBER",
      gender: g.gender,
      grade: g.grade,
      ageGroup: g.ageGroup,
      injuryLevel: "NONE",
      eloScore: GRADE_BASE_ELO[g.grade],
      cockSubmitted: false,
      cockQuantity: 0,
      status: "ARRIVED",
      arrivalOrder: updated.length + additions.length + 1,
      lastWaitStartedAt: Date.now(),
      totalGameCount: 0,
      consecutiveGameCount: 0,
      wins: 0,
      losses: 0,
    });
  });

  return additions.length > 0
    ? [...syncedPlayers, ...additions]
    : syncedPlayers;
}

function SessionMatchContent() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const meetupId = Number(params?.id || 1);

  const [dbMeetup, setDbMeetup] = useState<MeetupScheduleDto | null>(null);
  const [restoredMeetupSnapshot, setRestoredMeetupSnapshot] =
    useState<MeetupScheduleDto | null>(null);
  const [hydratedMeetupId, setHydratedMeetupId] = useState<number | null>(null);
  const isSessionHydrated = hydratedMeetupId === meetupId;

  const lastPersistedCoreRef = useRef<string>("");
  const lastLocalUpdatedAtRef = useRef<number>(0);
  const latestPersistSnapshotRef = useRef<PersistedSessionState | null>(null);
  const isDirtyPendingDbRef = useRef<boolean>(false);
  const dbSaveTimerRef = useRef<number | null>(null);

  // DB 정모 정보 -> 복원 스냅샷 -> URL 쿼리 파라미터 -> sessionStorage -> 기본 시드 순으로 정모 및 코트 설정 해석
  const meetup = useMemo<MeetupScheduleDto>(() => {
    const base =
      dbMeetup ?? restoredMeetupSnapshot ?? resolveInitialMeetup(meetupId);
    const qTitle = searchParams.get("title");
    const qDate = searchParams.get("date");
    const qLocation = searchParams.get("location");
    const qFee = searchParams.get("fee");
    const qAvailable = searchParams.get("available");
    const qPlanned = searchParams.get("planned");
    const qParticipants = searchParams.get("participants");

    const availableCourtCount = dbMeetup
      ? dbMeetup.availableCourtCount || 6
      : qAvailable
        ? Math.max(1, Number(qAvailable))
        : base.availableCourtCount || 6;

    const plannedCourts = dbMeetup
      ? dbMeetup.plannedCourts || [1, 2, 3, 4]
      : qPlanned !== null
        ? qPlanned
          .split(",")
          .map((s) => Number(s.trim()))
          .filter(
            (n) => Number.isInteger(n) && n >= 1 && n <= availableCourtCount
          )
        : base.plannedCourts || [1, 2, 3, 4];

    const participantIds = dbMeetup
      ? dbMeetup.participantIds
      : qParticipants !== null && qParticipants.trim().length > 0
        ? qParticipants
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0)
        : base.participantIds;

    return {
      ...base,
      title: dbMeetup?.title || qTitle || base.title,
      dateTimeText: dbMeetup?.dateTimeText || qDate || base.dateTimeText,
      location: dbMeetup?.location || qLocation || base.location,
      feeText: dbMeetup?.feeText || qFee || base.feeText,
      availableCourtCount,
      plannedCourts,
      participantIds,
    };
  }, [dbMeetup, restoredMeetupSnapshot, meetupId, searchParams]);

  const [players, setPlayers] = useState<SessionPlayer[]>([]);
  const [clubMembers, setClubMembers] = useState<MemberDto[]>([]);
  const [isAdmin, setIsAdmin] = useState<boolean>(
    () => searchParams.get("role") !== "member"
  );

  // 경기 진행 화면 안에서 운영진이 수동으로 개별 코트 활성/비활성을 토글한 내역
  const [courtActiveOverrides, setCourtActiveOverrides] = useState<
    Record<number, boolean>
  >({});
  // 코트 번호 -> 현재 배정된 경기 정보
  const [courtAssignmentMap, setCourtAssignmentMap] = useState<
    Record<number, { currentMatchId: string; assignedOrder: number }>
  >({});

  // 정모의 사용가능코트 / 사용예정코트 설정과 실시간 오버라이드를 결합해 코트 목록 산출
  const courts = useMemo<CourtInfo[]>(() => {
    const baseCourts = buildCourtsFromMeetup(meetup);
    return baseCourts.map((c) => {
      const isOverridden = Object.prototype.hasOwnProperty.call(
        courtActiveOverrides,
        c.courtNumber
      );
      const assignment = courtAssignmentMap[c.courtNumber];
      return {
        courtNumber: c.courtNumber,
        isActive: isOverridden ? courtActiveOverrides[c.courtNumber] : c.isActive,
        currentMatchId: assignment?.currentMatchId,
        assignedOrder: assignment?.assignedOrder,
      };
    });
  }, [meetup, courtActiveOverrides, courtAssignmentMap]);

  const [draftMatch, setDraftMatch] = useState<MatchGame | null>(null);
  const [dismissedAutoReservationSig, setDismissedAutoReservationSig] =
    useState<string | null>(null);
  const [rematchStep, setRematchStep] = useState<number>(0);
  const [waitingMatches, setWaitingMatches] = useState<MatchGame[]>([]);
  const [activeCourtMatches, setActiveCourtMatches] = useState<MatchGame[]>([]);

  // [명세 3번] 최근 동반자 추적 매트릭스: 세션 전체 확정(CONFIRMED) 경기 이력
  const [confirmedMatchHistory, setConfirmedMatchHistory] = useState<
    ConfirmedMatchHistoryEntry[]
  >([]);

  // 코트 종료 후 선수현황 복귀·휴식 반영 동안 유지되는 직전 종료 코트 조건부 잠정안 컨텍스트
  const [endedCourtContext, setEndedCourtContext] =
    useState<EndedCourtContextSnapshot | null>(null);
  const [selectedPlanCourtNumber, setSelectedPlanCourtNumber] = useState<
    number | null
  >(null);

  // [명세 3번] 대기 풀(대기+휴식) 인원수에 따른 최근 동반자 하드 블록 동적 완화 임계값 (기본 12명, 8명)
  const [hardBlockThresholds, setHardBlockThresholds] =
    useState<HardBlockPoolThresholds>(DEFAULT_HARD_BLOCK_THRESHOLDS);

  // [명세 4번] 90일 보존용 매칭 결정 로그(랜덤 시드, 상위 후보군 및 비용값, 최종 선택 조합)
  const [decisionLogs, setDecisionLogs] = useState<MatchDecisionLogEntry[]>([]);
  const [isDecisionLogModalOpen, setIsDecisionLogModalOpen] = useState(false);

  // 선수현황 검색 및 정렬 상태
  const [playerSearch, setPlayerSearch] = useState("");
  const [playerSort, setPlayerSort] = useState<PlayerSortOption>("WAIT_ORDER");
  const [queueFilter, setQueueFilter] = useState<MatchQueueFilter>("ALL");

  // 수동 매칭용 고정 슬롯 [A1, A2, B1, B2] 및 지정 타겟 빈 슬롯
  const [manualSelectedSlots, setManualSelectedSlots] =
    useState<ManualMatchSlots>(EMPTY_MANUAL_SLOTS);
  const [targetManualSlot, setTargetManualSlot] = useState<number | null>(null);
  const manualSelectedIds = useMemo(
    () => serializeManualSlots(manualSelectedSlots),
    [manualSelectedSlots]
  );

  // 멤버 바꾸기 모달 상태
  const [swapTarget, setSwapTarget] = useState<{
    matchId: string;
    isDraft: boolean;
    oldPlayerId: number;
  } | null>(null);

  // 지정콕 확인 팝업(전 정모 공통 목록 관리) & 게스트 추가 모달 & 미참석 회원 추가 모달 상태
  const [isDesignatedCockModalOpen, setIsDesignatedCockModalOpen] =
    useState(false);
  const [designatedShuttlecocks, setDesignatedShuttlecocks] = useState<
    DesignatedShuttlecockItem[]
  >(() => DEFAULT_DESIGNATED_SHUTTLECOCKS.map((item) => ({ ...item })));
  const designatedShuttlecocksUpdatedAtRef = useRef<number>(0);
  const [newCockName, setNewCockName] = useState("");
  const [newCockTag, setNewCockTag] =
    useState<DesignatedShuttlecockTag>("지정콕");
  const [cockFormError, setCockFormError] = useState<string | null>(null);
  const [editingCockName, setEditingCockName] = useState<string | null>(null);
  const [editCockNameInput, setEditCockNameInput] = useState("");
  const [editCockTagInput, setEditCockTagInput] =
    useState<DesignatedShuttlecockTag>("지정콕");
  const [arrivedTab, setArrivedTab] = useState<"UNSUBMITTED" | "SUBMITTED">(
    "UNSUBMITTED"
  );
  const [cockToastMessage, setCockToastMessage] = useState<string | null>(null);
  const [isGuestModalOpen, setIsGuestModalOpen] = useState(false);
  const [isAddMemberModalOpen, setIsAddMemberModalOpen] = useState(false);
  const [addMemberSearch, setAddMemberSearch] = useState("");
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);
  const [isEndSessionModalOpen, setIsEndSessionModalOpen] = useState(false);

  // 정식 회원 DB/로컬 선호·기피 설정과 현재 정모 게스트 선호·기피 설정을 분리 관리 후 안전 병합
  const [dbPreferencesMap, setDbPreferencesMap] = useState<
    Record<number, MemberPreferenceDto>
  >({});
  const [guestPreferences, setGuestPreferences] = useState<
    Record<number, MemberPreferenceDto>
  >({});

  const guestIdSet = useMemo(() => {
    const set = new Set<number>();
    players.forEach((p) => {
      if (p.isGuest) set.add(p.id);
    });
    return set;
  }, [players]);

  const preferencesMap = useMemo(
    () => mergeMemberAndGuestPreferences(dbPreferencesMap, guestPreferences),
    [dbPreferencesMap, guestPreferences]
  );

  // 로컬 캐시 및 DB에서 정식 회원의 최신 파트너/기피 설정 로드 (세션 게스트 설정과는 독립 병합)
  useEffect(() => {
    let isMounted = true;
    queueMicrotask(() => {
      if (!isMounted) return;
      try {
        const cached = localStorage.getItem("dailyminton_preferences");
        if (cached) {
          const parsed = JSON.parse(cached) as Record<
            number,
            MemberPreferenceDto
          >;
          if (parsed && typeof parsed === "object") {
            setDbPreferencesMap((prev) => ({ ...parsed, ...prev }));
          }
        }
      } catch {
        // ignore
      }
    });

    fetch("/api/preferences", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: Record<number, MemberPreferenceDto> | null) => {
        if (!isMounted || !data || typeof data !== "object") return;
        setDbPreferencesMap((prev) => ({ ...prev, ...data }));
      })
      .catch(() => {
        // ignore
      });
    return () => {
      isMounted = false;
    };
  }, []);

  // 모든 정모 일정에서 공통으로 쓰는 공식 지정콕 목록 로드·동기화 (localStorage + PostgreSQL + 탭 간 실시간 동기화)
  const syncDesignatedShuttlecocksFromServer = useCallback(async () => {
    try {
      const res = await fetch("/api/designated-shuttlecocks", {
        cache: "no-store",
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        source?: string;
        shuttlecocks?: DesignatedShuttlecockItem[];
        updatedAt?: number;
      } | null;
      if (!data || !Array.isArray(data.shuttlecocks)) return;

      const serverUpdatedAt = Number(data.updatedAt) || 0;
      const localUpdatedAt = designatedShuttlecocksUpdatedAtRef.current;

      if (data.source === "db" && serverUpdatedAt >= localUpdatedAt) {
        const normalized = normalizeDesignatedShuttlecockList(data.shuttlecocks);
        designatedShuttlecocksUpdatedAtRef.current = serverUpdatedAt;
        setDesignatedShuttlecocks(normalized);
        saveLocalDesignatedShuttlecocks({
          shuttlecocks: normalized,
          updatedAt: serverUpdatedAt,
        });
      } else if (localUpdatedAt > serverUpdatedAt) {
        const localSnap = readLocalDesignatedShuttlecocks();
        if (localSnap) {
          void fetch("/api/designated-shuttlecocks", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            keepalive: true,
            body: JSON.stringify(localSnap),
          }).catch(() => {
            // ignore
          });
        }
      }
    } catch {
      // ignore offline DB errors; localStorage cache remains active
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    queueMicrotask(() => {
      if (!isMounted) return;
      const localSnap = readLocalDesignatedShuttlecocks();
      if (
        localSnap &&
        localSnap.updatedAt >= designatedShuttlecocksUpdatedAtRef.current
      ) {
        designatedShuttlecocksUpdatedAtRef.current = localSnap.updatedAt;
        setDesignatedShuttlecocks(localSnap.shuttlecocks);
      }
      void syncDesignatedShuttlecocksFromServer();
    });

    const handleStorageSync = (event: StorageEvent) => {
      if (event.key !== DESIGNATED_SHUTTLECOCKS_STORAGE_KEY) return;
      const localSnap = readLocalDesignatedShuttlecocks();
      if (
        localSnap &&
        localSnap.updatedAt >= designatedShuttlecocksUpdatedAtRef.current
      ) {
        designatedShuttlecocksUpdatedAtRef.current = localSnap.updatedAt;
        setDesignatedShuttlecocks(localSnap.shuttlecocks);
      }
    };

    const handleFocusSync = () => {
      const localSnap = readLocalDesignatedShuttlecocks();
      if (
        localSnap &&
        localSnap.updatedAt > designatedShuttlecocksUpdatedAtRef.current
      ) {
        designatedShuttlecocksUpdatedAtRef.current = localSnap.updatedAt;
        setDesignatedShuttlecocks(localSnap.shuttlecocks);
      }
      void syncDesignatedShuttlecocksFromServer();
    };

    window.addEventListener("storage", handleStorageSync);
    window.addEventListener("focus", handleFocusSync);
    return () => {
      isMounted = false;
      window.removeEventListener("storage", handleStorageSync);
      window.removeEventListener("focus", handleFocusSync);
    };
  }, [syncDesignatedShuttlecocksFromServer]);

  const commitDesignatedShuttlecocks = useCallback(
    (nextRawList: DesignatedShuttlecockItem[]) => {
      const normalized = normalizeDesignatedShuttlecockList(nextRawList);
      const nextUpdatedAt = Date.now();
      designatedShuttlecocksUpdatedAtRef.current = nextUpdatedAt;
      setDesignatedShuttlecocks(normalized);
      saveLocalDesignatedShuttlecocks({
        shuttlecocks: normalized,
        updatedAt: nextUpdatedAt,
      });

      fetch("/api/designated-shuttlecocks", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          shuttlecocks: normalized,
          updatedAt: nextUpdatedAt,
        }),
      }).catch(() => {
        // DB 연결 실패 시에도 localStorage 통해 모든 정모 화면에서 즉시 공유 유지
      });
    },
    []
  );

  const handleAddDesignatedShuttlecock = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmedName = newCockName.trim();
      if (!trimmedName) {
        setCockFormError("추가할 지정콕 이름을 입력해주세요.");
        return;
      }
      const duplicate = designatedShuttlecocks.some(
        (c) => c.name.trim().toLowerCase() === trimmedName.toLowerCase()
      );
      if (duplicate) {
        setCockFormError(`'${trimmedName}'은(는) 이미 등록된 지정콕입니다.`);
        return;
      }

      const nextList: DesignatedShuttlecockItem[] = [
        ...designatedShuttlecocks,
        {
          name: trimmedName,
          tag: newCockTag,
          desc:
            newCockTag === "기본 지정콕"
              ? "내구성과 비행 안정성이 우수한 메인 지정구"
              : "정모 호환 제출 가능 지정구",
        },
      ];
      commitDesignatedShuttlecocks(nextList);
      setNewCockName("");
      setCockFormError(null);
    },
    [
      newCockName,
      newCockTag,
      designatedShuttlecocks,
      commitDesignatedShuttlecocks,
    ]
  );

  const handleDeleteDesignatedShuttlecock = useCallback(
    (targetName: string) => {
      const nextList = designatedShuttlecocks.filter(
        (c) => c.name !== targetName
      );
      if (editingCockName === targetName) {
        setEditingCockName(null);
        setEditCockNameInput("");
      }
      setCockFormError(null);
      commitDesignatedShuttlecocks(nextList);
    },
    [designatedShuttlecocks, editingCockName, commitDesignatedShuttlecocks]
  );

  const handleToggleDesignatedCockTag = useCallback(
    (targetName: string) => {
      const nextList = designatedShuttlecocks.map((c) => {
        if (c.name !== targetName) return c;
        const nextTag: DesignatedShuttlecockTag =
          c.tag === "기본 지정콕" ? "지정콕" : "기본 지정콕";
        return {
          ...c,
          tag: nextTag,
          desc:
            nextTag === "기본 지정콕"
              ? "내구성과 비행 안정성이 우수한 메인 지정구"
              : "정모 호환 제출 가능 지정구",
        };
      });
      commitDesignatedShuttlecocks(nextList);
    },
    [designatedShuttlecocks, commitDesignatedShuttlecocks]
  );

  const handleStartEditDesignatedShuttlecock = useCallback(
    (item: DesignatedShuttlecockItem) => {
      setEditingCockName(item.name);
      setEditCockNameInput(item.name);
      setEditCockTagInput(item.tag);
      setCockFormError(null);
    },
    []
  );

  const handleSaveEditDesignatedShuttlecock = useCallback(() => {
    if (!editingCockName) return;
    const trimmed = editCockNameInput.trim();
    if (!trimmed) {
      setCockFormError("수정할 지정콕 이름을 입력해주세요.");
      return;
    }
    const duplicate = designatedShuttlecocks.some(
      (c) =>
        c.name !== editingCockName &&
        c.name.trim().toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) {
      setCockFormError(`'${trimmed}'은(는) 이미 등록된 지정콕입니다.`);
      return;
    }

    const nextList = designatedShuttlecocks.map((c) =>
      c.name === editingCockName
        ? {
            ...c,
            name: trimmed,
            tag: editCockTagInput,
            desc:
              editCockTagInput === "기본 지정콕"
                ? "내구성과 비행 안정성이 우수한 메인 지정구"
                : "정모 호환 제출 가능 지정구",
          }
        : c
    );
    commitDesignatedShuttlecocks(nextList);
    setEditingCockName(null);
    setEditCockNameInput("");
    setCockFormError(null);
  }, [
    editingCockName,
    editCockNameInput,
    editCockTagInput,
    designatedShuttlecocks,
    commitDesignatedShuttlecocks,
  ]);

  const handleResetDefaultShuttlecocks = useCallback(() => {
    setEditingCockName(null);
    setEditCockNameInput("");
    setCockFormError(null);
    commitDesignatedShuttlecocks(
      DEFAULT_DESIGNATED_SHUTTLECOCKS.map((item) => ({ ...item }))
    );
  }, [commitDesignatedShuttlecocks]);

  const flushSessionStateToDb = useCallback(
    async (snapshot: PersistedSessionState | null) => {
      if (!snapshot) return;
      isDirtyPendingDbRef.current = false;
      try {
        await fetch("/api/session-state", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            meetupId: snapshot.meetupId,
            state: snapshot,
          }),
        });
      } catch {
        // DB 연결 실패 시 로컬 저장소 상태 유지
      }
    },
    []
  );

  // 새로고침·재방문 시에도 경기 진행 상태(참가자 상태·코트·대기열·매칭기록·ELO 등)를 localStorage 및 PostgreSQL DB에서 복원
  useEffect(() => {
    let isMounted = true;
    let adoptedSnapshotAt = 0;

    const readCachedDecisionLogs = (): MatchDecisionLogEntry[] => {
      try {
        const saved = localStorage.getItem("dailyminton_match_decision_logs");
        if (!saved) return [];
        const parsed = JSON.parse(saved) as MatchDecisionLogEntry[];
        const nowTs = Date.now();
        return Array.isArray(parsed)
          ? parsed.filter((entry) => entry.expiresAtTimestamp > nowTs)
          : [];
      } catch {
        return [];
      }
    };

    const mergeLogs = (
      baseLogs: MatchDecisionLogEntry[],
      extraLogs: MatchDecisionLogEntry[]
    ): MatchDecisionLogEntry[] => {
      const nowTs = Date.now();
      const map = new Map<string, MatchDecisionLogEntry>();
      [...baseLogs, ...extraLogs].forEach((entry) => {
        if (entry && entry.expiresAtTimestamp > nowTs && !map.has(entry.id)) {
          map.set(entry.id, entry);
        }
      });
      return Array.from(map.values())
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp)
        .slice(0, 100);
    };

    const applySnapshot = (
      snap: PersistedSessionState,
      resolvedPlayers: SessionPlayer[],
      cachedLogs: MatchDecisionLogEntry[],
      syncPersistedFingerprint: boolean
    ) => {
      const repaired = repairSessionConsistency({
        players: resolvedPlayers,
        waitingMatches: Array.isArray(snap.waitingMatches)
          ? snap.waitingMatches
          : [],
        activeCourtMatches: Array.isArray(snap.activeCourtMatches)
          ? snap.activeCourtMatches
          : [],
        courtAssignmentMap: normalizeNumberAssignmentRecord(
          snap.courtAssignmentMap
        ),
        draftMatch: snap.draftMatch ?? null,
        endedCourtContext: snap.endedCourtContext ?? null,
      });
      const nextWaiting = repaired.waitingMatches;
      const nextActive = repaired.activeCourtMatches;
      const nextAssignments = repaired.courtAssignmentMap;
      const nextOverrides = normalizeNumberBooleanRecord(
        snap.courtActiveOverrides
      );
      const nextDraft = repaired.draftMatch;
      const nextEndedCourtContext = repaired.endedCourtContext;
      const nextSelectedPlanCourt =
        typeof snap.selectedPlanCourtNumber === "number"
          ? snap.selectedPlanCourtNumber
          : null;
      const snapshotGuestIds = new Set(
        repaired.players.filter((p) => p.isGuest).map((p) => p.id)
      );
      const nextGuestPreferences =
        snap.guestPreferences && typeof snap.guestPreferences === "object"
          ? extractGuestOnlyPreferences(snap.guestPreferences, snapshotGuestIds)
          : {};
      const nextDismissed = snap.dismissedAutoReservationSig ?? null;
      const nextRematchStep =
        typeof snap.rematchStep === "number" &&
        Number.isFinite(snap.rematchStep)
          ? snap.rematchStep
          : 0;
      const nextHistory = Array.isArray(snap.confirmedMatchHistory)
        ? snap.confirmedMatchHistory
        : [];
      const nextThresholds =
        snap.hardBlockThresholds ?? DEFAULT_HARD_BLOCK_THRESHOLDS;
      const nextQueueFilter = snap.queueFilter ?? "ALL";
      const nextPlayerSort = snap.playerSort ?? "WAIT_ORDER";
      const nextManualSlots = normalizeManualSlots(snap.manualSelectedIds);
      const nextManualIds = serializeManualSlots(nextManualSlots);
      const nextLogs = mergeLogs(snap.decisionLogs ?? [], cachedLogs);

      setPlayers(repaired.players);
      setWaitingMatches(nextWaiting);
      setActiveCourtMatches(nextActive);
      setCourtAssignmentMap(nextAssignments);
      setCourtActiveOverrides(nextOverrides);
      setDraftMatch(nextDraft);
      setEndedCourtContext(nextEndedCourtContext);
      setSelectedPlanCourtNumber(nextSelectedPlanCourt);
      setGuestPreferences(nextGuestPreferences);
      setDismissedAutoReservationSig(nextDismissed);
      setRematchStep(nextRematchStep);
      setConfirmedMatchHistory(nextHistory);
      setHardBlockThresholds(nextThresholds);
      setQueueFilter(nextQueueFilter);
      setPlayerSort(nextPlayerSort);
      setManualSelectedSlots(nextManualSlots);
      setTargetManualSlot(null);
      setDecisionLogs(nextLogs);
      if (snap.meetupSnapshot) {
        setRestoredMeetupSnapshot(snap.meetupSnapshot);
      }

      if (syncPersistedFingerprint) {
        lastPersistedCoreRef.current = serializeCoreSessionState({
          meetupId,
          players: repaired.players,
          waitingMatches: nextWaiting,
          activeCourtMatches: nextActive,
          courtAssignmentMap: nextAssignments,
          courtActiveOverrides: nextOverrides,
          draftMatch: nextDraft,
          endedCourtContext: nextEndedCourtContext,
          selectedPlanCourtNumber: nextSelectedPlanCourt,
          guestPreferences: nextGuestPreferences,
          dismissedAutoReservationSig: nextDismissed,
          rematchStep: nextRematchStep,
          confirmedMatchHistory: nextHistory,
          hardBlockThresholds: nextThresholds,
          queueFilter: nextQueueFilter,
          playerSort: nextPlayerSort,
          manualSelectedIds: nextManualIds,
          decisionLogs: nextLogs,
        });
      } else {
        lastPersistedCoreRef.current = "";
      }

      lastLocalUpdatedAtRef.current = snap.updatedAt;
      adoptedSnapshotAt = snap.updatedAt;

      const normalizedSnapshot: PersistedSessionState = {
        version: 1,
        meetupId,
        updatedAt: snap.updatedAt,
        players: repaired.players,
        waitingMatches: nextWaiting,
        activeCourtMatches: nextActive,
        courtAssignmentMap: nextAssignments,
        courtActiveOverrides: nextOverrides,
        draftMatch: nextDraft,
        endedCourtContext: nextEndedCourtContext,
        selectedPlanCourtNumber: nextSelectedPlanCourt,
        guestPreferences: nextGuestPreferences,
        dismissedAutoReservationSig: nextDismissed,
        rematchStep: nextRematchStep,
        confirmedMatchHistory: nextHistory,
        hardBlockThresholds: nextThresholds,
        queueFilter: nextQueueFilter,
        playerSort: nextPlayerSort,
        manualSelectedIds: nextManualIds,
        decisionLogs: nextLogs,
        meetupSnapshot: snap.meetupSnapshot,
      };
      latestPersistSnapshotRef.current = normalizedSnapshot;
      writeLocalSessionState(normalizedSnapshot);
    };

    // 1) localStorage에 저장된 최신 세션 상태가 있으면 페인트 직전에 즉시 복원
    queueMicrotask(() => {
      if (!isMounted) return;
      const cachedLogs = readCachedDecisionLogs();
      const localSnapshot = readLocalSessionState(meetupId);
      if (localSnapshot) {
        applySnapshot(localSnapshot, localSnapshot.players, cachedLogs, true);
        setHydratedMeetupId(meetupId);
      } else if (cachedLogs.length > 0) {
        setDecisionLogs(cachedLogs);
      }
    });

    // 2) PostgreSQL(dailyminton/Supabase DB)에서 회원 · 정모 · 세션 실시간 상태를 병렬 로드 후 병합
    Promise.all([
      fetch("/api/members", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
      fetch(`/api/meetups?id=${meetupId}`, { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
      fetch(`/api/session-state?meetupId=${meetupId}`, { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
    ]).then(
      ([membersData, meetupRes, sessionStateRes]: [
        MemberDto[] | null,
        { source?: string; meetups?: MeetupScheduleDto[] } | null,
        { source?: string; state?: PersistedSessionState | null } | null,
      ]) => {
        if (!isMounted) return;

        const rawDbMembers = Array.isArray(membersData) ? membersData : [];
        const dbMembers =
          rawDbMembers.length > 0 ? mergeMembersWithDbElos(rawDbMembers) : [];
        if (dbMembers.length > 0) {
          setClubMembers(dbMembers);
        }
        const dbMemberMap = new Map<number, MemberDto>();
        dbMembers.forEach((m) => dbMemberMap.set(m.id, m));

        const loadedMeetup =
          meetupRes?.source === "db" &&
          Array.isArray(meetupRes.meetups) &&
          meetupRes.meetups.length > 0
            ? meetupRes.meetups[0]
            : null;

        const fallbackMeetup = resolveInitialMeetup(meetupId);
        const urlSearch =
          typeof window !== "undefined"
            ? new URLSearchParams(window.location.search)
            : null;
        const qParticipants = urlSearch?.get("participants");
        const fallbackParticipantIds =
          qParticipants && qParticipants.trim().length > 0
            ? qParticipants
                .split(",")
                .map((s) => Number(s.trim()))
                .filter((n) => Number.isInteger(n) && n > 0)
            : fallbackMeetup.participantIds || [];

        let localMeetupTs = 0;
        try {
          if (typeof window !== "undefined") {
            localMeetupTs = Number(
              sessionStorage.getItem(
                `dailyminton_meetup_local_ts_${meetupId}`
              ) || 0
            );
          }
        } catch {
          localMeetupTs = 0;
        }
        const preferLocalFallbackRoster =
          localMeetupTs > 0 && Date.now() - localMeetupTs < 5000;

        const effectiveParticipantIds = preferLocalFallbackRoster
          ? fallbackMeetup.participantIds || []
          : loadedMeetup
            ? loadedMeetup.participantIds || []
            : fallbackParticipantIds;
        const effectiveGuests = preferLocalFallbackRoster
          ? fallbackMeetup.guests || []
          : loadedMeetup
            ? loadedMeetup.guests || []
            : fallbackMeetup.guests || [];
        const authoritativeMeetup = loadedMeetup
          ? preferLocalFallbackRoster
            ? {
                ...loadedMeetup,
                participantIds: effectiveParticipantIds,
                guests: effectiveGuests,
                currentParticipants:
                  effectiveParticipantIds.length + effectiveGuests.length,
              }
            : loadedMeetup
          : null;
        if (authoritativeMeetup) {
          setDbMeetup(authoritativeMeetup);
        }
        const canPruneArrived =
          Boolean(loadedMeetup) || preferLocalFallbackRoster;

        const cachedEloMap = readLocalMemberElos();
        const cachedLogs = readCachedDecisionLogs();

        const rawDbState = sessionStateRes?.state ?? null;
        const dbSnapshot: PersistedSessionState | null =
          isValidPersistedSessionState(rawDbState, meetupId)
            ? {
                ...rawDbState,
                players: normalizeSessionPlayers(rawDbState.players),
                courtAssignmentMap: normalizeNumberAssignmentRecord(
                  rawDbState.courtAssignmentMap
                ),
                courtActiveOverrides: normalizeNumberBooleanRecord(
                  rawDbState.courtActiveOverrides
                ),
              }
            : null;

        const latestLocalTimestamp = Math.max(
          adoptedSnapshotAt,
          lastLocalUpdatedAtRef.current
        );
        const shouldAdoptDbSnapshot =
          dbSnapshot !== null && dbSnapshot.updatedAt > latestLocalTimestamp;

        if (shouldAdoptDbSnapshot && dbSnapshot) {
          const reconciledPlayers = reconcileSessionPlayersWithDb(
            dbSnapshot.players,
            dbMemberMap,
            effectiveParticipantIds,
            effectiveGuests,
            cachedEloMap,
            true,
            canPruneArrived
          );
          const hasReconciledDiff =
            JSON.stringify(reconciledPlayers) !==
            JSON.stringify(dbSnapshot.players);
          applySnapshot(
            {
              ...dbSnapshot,
              meetupSnapshot:
                authoritativeMeetup ??
                dbSnapshot.meetupSnapshot ??
                fallbackMeetup,
            },
            reconciledPlayers,
            cachedLogs,
            !hasReconciledDiff
          );
          setHydratedMeetupId(meetupId);
          return;
        }

        if (latestLocalTimestamp > 0) {
          // 로컬 스냅샷(또는 이미 발생한 사용자 조작)이 DB보다 최신이면 현재 진행 상태를 유지하며 회원 메타정보/신규 참가자/미출석 취소자를 병합
          setPlayers((prev) =>
            reconcileSessionPlayersWithDb(
              prev,
              dbMemberMap,
              effectiveParticipantIds,
              effectiveGuests,
              cachedEloMap,
              true,
              canPruneArrived
            )
          );
          if (
            (dbSnapshot === null ||
              dbSnapshot.updatedAt < latestLocalTimestamp) &&
            latestPersistSnapshotRef.current &&
            !isDirtyPendingDbRef.current
          ) {
            void flushSessionStateToDb(latestPersistSnapshotRef.current);
          }
          setHydratedMeetupId(meetupId);
          return;
        }

        // 로컬·DB 모두 저장된 운영 스냅샷이 없는 최초 입장 시 정모 참가자 명단으로 초기화
        const initialPlayers = reconcileSessionPlayersWithDb(
          [],
          dbMemberMap,
          effectiveParticipantIds,
          effectiveGuests,
          cachedEloMap,
          false
        );
        lastPersistedCoreRef.current = serializeCoreSessionState({
          meetupId,
          players: initialPlayers,
          waitingMatches: [],
          activeCourtMatches: [],
          courtAssignmentMap: {},
          courtActiveOverrides: {},
          draftMatch: null,
          endedCourtContext: null,
          selectedPlanCourtNumber: null,
          guestPreferences: {},
          dismissedAutoReservationSig: null,
          rematchStep: 0,
          confirmedMatchHistory: [],
          hardBlockThresholds: DEFAULT_HARD_BLOCK_THRESHOLDS,
          queueFilter: "ALL",
          playerSort: "WAIT_ORDER",
          manualSelectedIds: [],
          decisionLogs: cachedLogs,
        });
        setPlayers(initialPlayers);
        setHydratedMeetupId(meetupId);
      }
    );

    return () => {
      isMounted = false;
    };
  }, [meetupId, flushSessionStateToDb]);

  // 세션 상태 변경 시 즉시 localStorage에 저장하고 PostgreSQL DB에도 비동기 동기화
  useEffect(() => {
    if (!isSessionHydrated) return;

    const coreInput = {
      meetupId,
      players,
      waitingMatches,
      activeCourtMatches,
      courtAssignmentMap,
      courtActiveOverrides,
      draftMatch,
      endedCourtContext,
      selectedPlanCourtNumber,
      guestPreferences,
      dismissedAutoReservationSig,
      rematchStep,
      confirmedMatchHistory,
      hardBlockThresholds,
      queueFilter,
      playerSort,
      manualSelectedIds,
      decisionLogs,
    };

    const nextCore = serializeCoreSessionState(coreInput);
    if (nextCore === lastPersistedCoreRef.current) {
      return;
    }

    const nowTs = Date.now();
    const snapshot: PersistedSessionState = {
      version: 1,
      updatedAt: nowTs,
      ...coreInput,
      meetupSnapshot: meetup,
    };

    lastPersistedCoreRef.current = nextCore;
    lastLocalUpdatedAtRef.current = nowTs;
    latestPersistSnapshotRef.current = snapshot;
    isDirtyPendingDbRef.current = true;

    writeLocalSessionState(snapshot);

    if (dbSaveTimerRef.current !== null) {
      window.clearTimeout(dbSaveTimerRef.current);
    }
    dbSaveTimerRef.current = window.setTimeout(() => {
      dbSaveTimerRef.current = null;
      void flushSessionStateToDb(latestPersistSnapshotRef.current);
    }, 350);
  }, [
    isSessionHydrated,
    meetupId,
    meetup,
    players,
    waitingMatches,
    activeCourtMatches,
    courtAssignmentMap,
    courtActiveOverrides,
    draftMatch,
    endedCourtContext,
    selectedPlanCourtNumber,
    guestPreferences,
    dismissedAutoReservationSig,
    rematchStep,
    confirmedMatchHistory,
    hardBlockThresholds,
    queueFilter,
    playerSort,
    manualSelectedIds,
    decisionLogs,
    flushSessionStateToDb,
  ]);

  // 새로고침·탭 닫기·홈 이동 직전 아직 DB로 전송되지 않은 최신 상태를 keepalive로 즉시 플러시
  useEffect(() => {
    const flushIfPending = () => {
      if (dbSaveTimerRef.current !== null) {
        window.clearTimeout(dbSaveTimerRef.current);
        dbSaveTimerRef.current = null;
      }
      if (isDirtyPendingDbRef.current && latestPersistSnapshotRef.current) {
        void flushSessionStateToDb(latestPersistSnapshotRef.current);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushIfPending();
      }
    };

    window.addEventListener("pagehide", flushIfPending);
    window.addEventListener("beforeunload", flushIfPending);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("pagehide", flushIfPending);
      window.removeEventListener("beforeunload", flushIfPending);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      flushIfPending();
    };
  }, [flushSessionStateToDb]);

  const [guestForm, setGuestForm] = useState({
    name: "",
    gender: "MALE" as Gender,
    grade: "D" as Grade,
    ageGroup: "30S" as AgeGroup,
    injuryLevel: "NONE" as "NONE" | "MILD" | "SEVERE",
  });

  const playerMap = useMemo(() => {
    const map = new Map<number, SessionPlayer>();
    players.forEach((p) => map.set(p.id, p));
    return map;
  }, [players]);

  // 코트에 먼저 투입된 순서(assignedOrder 오름차순, 동률 시 투입 큐 순)로 정렬된 진행 중 매치 목록
  const orderedActiveCourtMatches = useMemo(() => {
    return [...activeCourtMatches]
      .map((m, idx) => ({
        match: m,
        order:
          typeof m.courtNumber === "number" &&
          courtAssignmentMap[m.courtNumber]?.assignedOrder
            ? courtAssignmentMap[m.courtNumber].assignedOrder
            : idx + 1,
        idx,
      }))
      .sort((a, b) =>
        a.order !== b.order ? a.order - b.order : a.idx - b.idx
      )
      .map((entry) => entry.match);
  }, [activeCourtMatches, courtAssignmentMap]);

  // 코트에 먼저 투입된 순서(1순번, 2순번, 3순번...) 매핑 및 코트 투입 선수 매핑
  const courtEntryRankMap = useMemo(() => {
    const map = new Map<string, number>();
    orderedActiveCourtMatches.forEach((m, idx) => {
      map.set(m.id, idx + 1);
    });
    return map;
  }, [orderedActiveCourtMatches]);

  const playerInGameCourtMap = useMemo(() => {
    const map = new Map<
      number,
      { courtNumber: number; entryRank: number }
    >();
    orderedActiveCourtMatches.forEach((m, idx) => {
      const rank = idx + 1;
      const cNum = m.courtNumber ?? 0;
      [...m.teamA, ...m.teamB].forEach((pid) => {
        map.set(pid, { courtNumber: cNum, entryRank: rank });
      });
    });
    return map;
  }, [orderedActiveCourtMatches]);

  // 확정된 대기현황(waitingMatches)에 이미 편성된 선수 ID 집합
  const confirmedReservedIds = useMemo(() => {
    const set = new Set<number>();
    waitingMatches.forEach((m) => {
      m.teamA.forEach((id) => set.add(id));
      m.teamB.forEach((id) => set.add(id));
    });
    return set;
  }, [waitingMatches]);

  // 선수현황 가용 대기 인원 (확정 대기열에 묶이지 않은 WAITING 인원)
  const unassignedWaitingPool = useMemo(
    () =>
      players
        .filter(
          (p) => p.status === "WAITING" && !confirmedReservedIds.has(p.id)
        )
        .sort((a, b) => a.lastWaitStartedAt - b.lastWaitStartedAt),
    [players, confirmedReservedIds]
  );

  // 코트현황에서 먼저 투입된 코트 순(투입 1순번 -> 2순번 -> ...)으로 정렬된 진행중 선수 목록
  const courtOrderedPlayers = useMemo(() => {
    const list: SessionPlayer[] = [];
    orderedActiveCourtMatches.forEach((m) => {
      [...m.teamA, ...m.teamB].forEach((pid) => {
        if (confirmedReservedIds.has(pid)) return;
        const p = playerMap.get(pid);
        if (p) list.push(p);
      });
    });
    return list;
  }, [orderedActiveCourtMatches, confirmedReservedIds, playerMap]);

  const emptyActiveCourts = useMemo(
    () => courts.filter((c) => c.isActive && !c.currentMatchId),
    [courts]
  );
  const hasEmptyActiveCourt = emptyActiveCourts.length > 0;

  // 조건부 혼합 잠정안(예약매칭) 활성화 조건:
  // 선수현황(대기 인원)에 최소 1명 이상 남아 있고, 진행 중인 코트가 있으며,
  // (현재 비어 있는 활성 코트가 없거나 OR 대기 풀 인원이 4명 미만일 때)
  const isConditionalMixMode = useMemo(
    () =>
      unassignedWaitingPool.length > 0 &&
      orderedActiveCourtMatches.length > 0 &&
      (!hasEmptyActiveCourt || unassignedWaitingPool.length < 4),
    [
      unassignedWaitingPool.length,
      orderedActiveCourtMatches.length,
      hasEmptyActiveCourt,
    ]
  );

  const currentConditionalStateSig = useMemo(() => {
    if (!isConditionalMixMode) return "";
    const wIds = unassignedWaitingPool.map((p) => p.id).join(",");
    const cIds = courtOrderedPlayers.map((p) => p.id).join(",");
    return `${wIds}|${cIds}|${queueFilter}`;
  }, [
    isConditionalMixMode,
    unassignedWaitingPool,
    courtOrderedPlayers,
    queueFilter,
  ]);

  // 코트 밖 가용 운영진 0명 감지 (안내 배너용)
  const availableAdminsOutsideCourt = useMemo(
    () =>
      players.filter(
        (p) =>
          (p.role === "LEADER" || p.role === "ADMIN") &&
          p.status !== "IN_GAME" &&
          p.status !== "LEFT"
      ),
    [players]
  );

  const isAdminVacuumDetected =
    isSessionHydrated && availableAdminsOutsideCourt.length === 0;

  // [명세 3번] 대기 풀(대기+휴식 포함 매칭 가능 인원) 전체 인원수 계산 (12명 미만 1경기 축소, 8명 미만 하드블록 해제용)
  const activeEligiblePoolSize = useMemo(
    () =>
      players.filter(
        (p) => p.status === "WAITING" || p.status === "RESTING"
      ).length,
    [players]
  );

  const currentDynamicHardBlockGap = useMemo(
    () =>
      resolveDynamicHardBlockGap(activeEligiblePoolSize, hardBlockThresholds),
    [activeEligiblePoolSize, hardBlockThresholds]
  );

  // 모든 코트 투입 순번별 조건부 혼합 잠정안 계산 (코트 1순번 -> 2순번 -> ...)
  const conditionalCourtPlans = useMemo<MatchGame[]>(() => {
    if (!isSessionHydrated) return [];
    if (!isConditionalMixMode) return [];

    const plans: MatchGame[] = [];
    orderedActiveCourtMatches.forEach((courtMatch, idx) => {
      const courtPlayers = [...courtMatch.teamA, ...courtMatch.teamB]
        .filter((pid) => !confirmedReservedIds.has(pid))
        .map((pid) => playerMap.get(pid))
        .filter((p): p is SessionPlayer => p !== undefined);

      const plan = generateConditionalCourtMixPlan(
        unassignedWaitingPool,
        courtPlayers,
        {
          courtNumber: courtMatch.courtNumber,
          courtRank: idx + 1,
          preferredType: queueFilter,
          preferencesMap,
          stepIndex: rematchStep,
          existingId: `cond-plan-c${courtMatch.courtNumber ?? idx}-${courtMatch.id}`,
          matchHistory: confirmedMatchHistory,
          activeEligiblePoolSize,
          thresholds: hardBlockThresholds,
          preferMix: true,
        }
      );
      if (plan) {
        plans.push(plan);
      }
    });
    return plans;
  }, [
    isSessionHydrated,
    isConditionalMixMode,
    orderedActiveCourtMatches,
    confirmedReservedIds,
    playerMap,
    unassignedWaitingPool,
    queueFilter,
    preferencesMap,
    rematchStep,
    confirmedMatchHistory,
    activeEligiblePoolSize,
    hardBlockThresholds,
  ]);

  // 대기현황이 비어 있을 때 자동 노출되는 조건부 혼합 잠정안 (선택된 코트 또는 투입 1순번 코트)
  const selectedConditionalPlan = useMemo<MatchGame | null>(() => {
    if (!isConditionalMixMode) return null;
    if (waitingMatches.length > 0) return null;
    if (
      dismissedAutoReservationSig &&
      dismissedAutoReservationSig === currentConditionalStateSig
    ) {
      return null;
    }
    if (conditionalCourtPlans.length === 0) return null;
    if (selectedPlanCourtNumber !== null) {
      const matched = conditionalCourtPlans.find(
        (p) => p.sourceCourtNumber === selectedPlanCourtNumber
      );
      if (matched) return matched;
    }
    return conditionalCourtPlans[0] ?? null;
  }, [
    isConditionalMixMode,
    waitingMatches.length,
    dismissedAutoReservationSig,
    currentConditionalStateSig,
    conditionalCourtPlans,
    selectedPlanCourtNumber,
  ]);

  // 화면에 실제로 표시할 제안 카드 (종료된 코트 잠정안 / 수동·클릭 생성 draftMatch 우선, 단 기피 인원이 포함되어 있으면 즉시 재계산하여 절대 노출되지 않도록 보장)
  const activeDraftMatch = useMemo<MatchGame | null>(() => {
    if (draftMatch) {
      const draftPlayers = [...draftMatch.teamA, ...draftMatch.teamB]
        .map((id) => playerMap.get(id))
        .filter((p): p is SessionPlayer => p !== undefined);

      const isDraftValid =
        draftPlayers.length === 4 &&
        new Set(draftPlayers.map((p) => p.id)).size === 4 &&
        (!draftMatch.isReservedMatch ||
          endedCourtContext !== null ||
          unassignedWaitingPool.length > 0) &&
        draftPlayers.every(
          (p) =>
            !confirmedReservedIds.has(p.id) &&
            (draftMatch.isReservedMatch
              ? p.status === "WAITING" || p.status === "IN_GAME"
              : p.status === "WAITING")
        );

      if (!isDraftValid) {
        return endedCourtContext ? endedCourtContext.plan : selectedConditionalPlan;
      }

      if (
        draftPlayers.length === 4 &&
        hasAnyAvoidInGroup(draftPlayers, preferencesMap)
      ) {
        if (endedCourtContext) {
          const endedSet = new Set(endedCourtContext.endedPlayerIds);
          const wOnly = unassignedWaitingPool.filter((p) => !endedSet.has(p.id));
          const cOnly = unassignedWaitingPool.filter((p) => endedSet.has(p.id));
          return generateConditionalCourtMixPlan(wOnly, cOnly, {
            courtNumber: endedCourtContext.courtNumber,
            preferredType: queueFilter,
            preferencesMap,
            stepIndex: rematchStep,
            existingId: draftMatch.id,
            matchHistory: confirmedMatchHistory,
            activeEligiblePoolSize,
            thresholds: hardBlockThresholds,
            preferMix: true,
            endedCourtSourceIds: endedSet,
          });
        }
        if (draftMatch.isReservedMatch || isConditionalMixMode) {
          const targetCourt =
            orderedActiveCourtMatches.find(
              (m) => m.courtNumber === draftMatch.sourceCourtNumber
            ) ?? orderedActiveCourtMatches[0];
          const courtPool = targetCourt
            ? [...targetCourt.teamA, ...targetCourt.teamB]
                .filter((pid) => !confirmedReservedIds.has(pid))
                .map((pid) => playerMap.get(pid))
                .filter((p): p is SessionPlayer => p !== undefined)
            : courtOrderedPlayers;
          return generateConditionalCourtMixPlan(
            unassignedWaitingPool,
            courtPool,
            {
              courtNumber: targetCourt?.courtNumber ?? draftMatch.sourceCourtNumber,
              courtRank: draftMatch.sourceCourtRank ?? 1,
              preferredType: queueFilter,
              preferencesMap,
              stepIndex: rematchStep,
              existingId: draftMatch.id,
              matchHistory: confirmedMatchHistory,
              activeEligiblePoolSize,
              thresholds: hardBlockThresholds,
              preferMix: true,
            }
          );
        }
        return generateAutoMatchDraft(
          unassignedWaitingPool,
          queueFilter,
          preferencesMap,
          rematchStep,
          confirmedMatchHistory,
          activeEligiblePoolSize,
          hardBlockThresholds
        );
      }
      return draftMatch;
    }
    if (endedCourtContext) {
      return endedCourtContext.plan;
    }
    return selectedConditionalPlan;
  }, [
    draftMatch,
    playerMap,
    confirmedReservedIds,
    preferencesMap,
    endedCourtContext,
    selectedConditionalPlan,
    unassignedWaitingPool,
    isConditionalMixMode,
    orderedActiveCourtMatches,
    courtOrderedPlayers,
    queueFilter,
    rematchStep,
    confirmedMatchHistory,
    activeEligiblePoolSize,
    hardBlockThresholds,
  ]);

  // 실제로 화면(3. 대기현황)에 Draft 카드가 렌더링되는지 여부
  const isDraftVisible = isAdmin && Boolean(activeDraftMatch);

  // 확정된 대기현황(waitingMatches)에 편성된 인원만 선수현황에서 제외
  // (조건부 예약매칭·자동매칭 잠정 Draft 인원은 실제 코트 종료 + 휴식 반영 완료 후 확정 전까지 선수현황에 계속 표시)
  const reservedPlayerIds = useMemo(() => {
    return new Set(confirmedReservedIds);
  }, [confirmedReservedIds]);

  const provisionalDraftPlayerIds = useMemo(() => {
    const set = new Set<number>();
    if (isDraftVisible && activeDraftMatch) {
      activeDraftMatch.teamA.forEach((id) => set.add(id));
      activeDraftMatch.teamB.forEach((id) => set.add(id));
    }
    return set;
  }, [isDraftVisible, activeDraftMatch]);

  const displayedCourtMatchIds = useMemo(
    () =>
      new Set(
        courts
          .map((c) => c.currentMatchId)
          .filter((id): id is string => Boolean(id))
      ),
    [courts]
  );

  // 코트 매핑/코트 수 불일치로 기본 코트 그리드에 표시되지 않은 진행 중 매치 복구용
  const orphanedActiveCourtMatches = useMemo(
    () => activeCourtMatches.filter((m) => !displayedCourtMatchIds.has(m.id)),
    [activeCourtMatches, displayedCourtMatchIds]
  );

  const activeCourtPlayerIds = useMemo(() => {
    const set = new Set<number>();
    activeCourtMatches.forEach((m) => {
      m.teamA.forEach((id) => set.add(id));
      m.teamB.forEach((id) => set.add(id));
    });
    return set;
  }, [activeCourtMatches]);

  const unreservedWaitingPlayersCount = useMemo(
    () =>
      players.filter(
        (p) => p.status === "WAITING" && !reservedPlayerIds.has(p.id)
      ).length,
    [players, reservedPlayerIds]
  );

  // 수동매칭 슬롯 유효성 검증 및 A팀/B팀 실시간 프리뷰 계산
  const availableWaitingIdSet = useMemo(() => {
    const set = new Set<number>();
    players.forEach((p) => {
      if (p.status === "WAITING" && !reservedPlayerIds.has(p.id)) {
        set.add(p.id);
      }
    });
    return set;
  }, [players, reservedPlayerIds]);

  const resolvedManualSlots = useMemo<ManualMatchSlots>(() => {
    const next: ManualMatchSlots = [null, null, null, null];
    const seen = new Set<number>();
    manualSelectedSlots.forEach((id, idx) => {
      if (
        typeof id === "number" &&
        id > 0 &&
        availableWaitingIdSet.has(id) &&
        !seen.has(id)
      ) {
        next[idx] = id;
        seen.add(id);
      }
    });
    return next;
  }, [manualSelectedSlots, availableWaitingIdSet]);

  const manualSelectedCount = useMemo(
    () => resolvedManualSlots.filter((id) => id !== null).length,
    [resolvedManualSlots]
  );

  const nextAutoSlotIndex = useMemo(() => {
    if (
      targetManualSlot !== null &&
      targetManualSlot >= 0 &&
      targetManualSlot < 4 &&
      resolvedManualSlots[targetManualSlot] === null
    ) {
      return targetManualSlot;
    }
    return resolvedManualSlots.findIndex((id) => id === null);
  }, [targetManualSlot, resolvedManualSlots]);

  const manualSlotPreview = useMemo(() => {
    const slotPlayers = resolvedManualSlots.map((id) =>
      id !== null ? (playerMap.get(id) ?? null) : null
    ) as [
      SessionPlayer | null,
      SessionPlayer | null,
      SessionPlayer | null,
      SessionPlayer | null,
    ];
    const teamAPlayers = [slotPlayers[0], slotPlayers[1]].filter(
      (p): p is SessionPlayer => p !== null
    );
    const teamBPlayers = [slotPlayers[2], slotPlayers[3]].filter(
      (p): p is SessionPlayer => p !== null
    );
    const allSelected = [...teamAPlayers, ...teamBPlayers];
    const matchType =
      allSelected.length === 4 ? detectMatchType(allSelected) : null;
    const isMixed = matchType === "MIXED_DOUBLE";
    const scoreFn = (p: SessionPlayer) =>
      isMixed ? getEffectiveMatchingElo(p) : Math.round(p.eloScore);
    const teamAAvg =
      teamAPlayers.length > 0
        ? Math.round(
            teamAPlayers.reduce((sum, p) => sum + scoreFn(p), 0) /
              teamAPlayers.length
          )
        : null;
    const teamBAvg =
      teamBPlayers.length > 0
        ? Math.round(
            teamBPlayers.reduce((sum, p) => sum + scoreFn(p), 0) /
              teamBPlayers.length
          )
        : null;
    const eloDiff =
      teamAAvg !== null && teamBAvg !== null
        ? Math.abs(teamAAvg - teamBAvg)
        : null;
    const hasAvoidConflict =
      allSelected.length >= 2 &&
      hasAnyAvoidInGroup(allSelected, preferencesMap);

    return {
      slotPlayers,
      teamAPlayers,
      teamBPlayers,
      matchType,
      isMixed,
      teamAAvg,
      teamBAvg,
      eloDiff,
      hasAvoidConflict,
    };
  }, [resolvedManualSlots, playerMap, preferencesMap]);

  // 어느 패널에도 속하지 못한 고아 상태(IN_GAME인데 코트 없음 / 레거시 RESERVED) 감지
  const orphanedStatusPlayers = useMemo(
    () =>
      players.filter((p) => {
        if (p.status === "IN_GAME") {
          return (
            !activeCourtPlayerIds.has(p.id) && !reservedPlayerIds.has(p.id)
          );
        }
        if (p.status === "RESERVED") {
          return !reservedPlayerIds.has(p.id);
        }
        return false;
      }),
    [players, activeCourtPlayerIds, reservedPlayerIds]
  );

  const handleRepairOrphanedStates = useCallback(() => {
    const repaired = repairSessionConsistency({
      players,
      waitingMatches,
      activeCourtMatches,
      courtAssignmentMap,
      draftMatch,
      endedCourtContext,
    });
    setPlayers(repaired.players);
    setWaitingMatches(repaired.waitingMatches);
    setActiveCourtMatches(repaired.activeCourtMatches);
    setCourtAssignmentMap(repaired.courtAssignmentMap);
    setDraftMatch(repaired.draftMatch);
    setEndedCourtContext(repaired.endedCourtContext);
  }, [
    players,
    waitingMatches,
    activeCourtMatches,
    courtAssignmentMap,
    draftMatch,
    endedCourtContext,
  ]);

  // 1) 정모 참석예정자 리스트 (status === "ARRIVED")
  const arrivedPlayers = useMemo(
    () =>
      players
        .filter((p) => p.status === "ARRIVED")
        .sort((a, b) => a.arrivalOrder - b.arrivalOrder),
    [players]
  );

  // 4) 선수현황 리스트 (status === "WAITING")
  const waitingPlayers = useMemo(() => {
    const keyword = playerSearch.trim().toLowerCase();
    const filtered = players.filter((p) => {
      if (p.status !== "WAITING") return false;
      if (reservedPlayerIds.has(p.id)) return false;
      if (!keyword) return true;
      return (
        p.name.toLowerCase().includes(keyword) ||
        p.nickname.toLowerCase().includes(keyword)
      );
    });

    return [...filtered].sort((a, b) => {
      if (playerSort === "WAIT_ORDER") {
        const aPenalty = a.consecutiveGameCount >= 2 ? 1 : 0;
        const bPenalty = b.consecutiveGameCount >= 2 ? 1 : 0;
        if (aPenalty !== bPenalty) return aPenalty - bPenalty;
        return a.lastWaitStartedAt - b.lastWaitStartedAt;
      }
      if (playerSort === "GAME_COUNT") {
        if (a.totalGameCount !== b.totalGameCount) {
          return a.totalGameCount - b.totalGameCount;
        }
        return a.lastWaitStartedAt - b.lastWaitStartedAt;
      }
      if (GRADE_SORT_ORDER[a.grade] !== GRADE_SORT_ORDER[b.grade]) {
        return GRADE_SORT_ORDER[a.grade] - GRADE_SORT_ORDER[b.grade];
      }
      return b.eloScore - a.eloScore;
    });
  }, [players, reservedPlayerIds, playerSearch, playerSort]);

  // 5) 휴식현황 리스트 (status === "RESTING")
  const restingPlayers = useMemo(
    () => players.filter((p) => p.status === "RESTING"),
    [players]
  );

  // 6) 퇴장현황 리스트 (status === "LEFT")
  const leftPlayers = useMemo(
    () => players.filter((p) => p.status === "LEFT"),
    [players]
  );

  const filteredWaitingMatches = useMemo(() => {
    if (queueFilter === "ALL") return waitingMatches;
    return waitingMatches.filter((m) => m.matchType === queueFilter);
  }, [waitingMatches, queueFilter]);

  const swapModalEvaluation = useMemo(() => {
    if (!swapTarget) return null;

    const targetMatch = swapTarget.isDraft
      ? activeDraftMatch
      : waitingMatches.find((m) => m.id === swapTarget.matchId);
    if (!targetMatch) return null;

    const oldPlayer = playerMap.get(swapTarget.oldPlayerId);
    const isInTeamA = targetMatch.teamA.includes(swapTarget.oldPlayerId);
    const myTeamIds = isInTeamA ? targetMatch.teamA : targetMatch.teamB;
    const oppTeamIds = isInTeamA ? targetMatch.teamB : targetMatch.teamA;

    const partnerId = myTeamIds.find((id) => id !== swapTarget.oldPlayerId);
    const partnerPlayer =
      partnerId !== undefined ? playerMap.get(partnerId) : undefined;
    const oppPlayers = oppTeamIds
      .map((id) => playerMap.get(id))
      .filter((p): p is SessionPlayer => p !== undefined);

    const remainingThreePlayers = [partnerPlayer, ...oppPlayers].filter(
      (p): p is SessionPlayer => p !== undefined
    );

    const rawSwapCandidates = players.filter(
      (p) =>
        p.status === "WAITING" &&
        !reservedPlayerIds.has(p.id) &&
        !targetMatch.teamA.includes(p.id) &&
        !targetMatch.teamB.includes(p.id)
    );

    const avoidFreeCandidates = rawSwapCandidates.filter(
      (candidate) =>
        !remainingThreePlayers.some((rem) =>
          hasAvoidConflict(candidate, rem, preferencesMap)
        )
    );

    const evaluated = avoidFreeCandidates.map((candidate) => {
      const nextFour =
        partnerPlayer && oppPlayers.length === 2
          ? isInTeamA
            ? [partnerPlayer, candidate, oppPlayers[0], oppPlayers[1]]
            : [oppPlayers[0], oppPlayers[1], partnerPlayer, candidate]
          : [...remainingThreePlayers, candidate];

      const nextType = detectMatchType(nextFour);
      const isMixed = nextType === "MIXED_DOUBLE";
      const isBalancedGender = isBalancedGenderQuartet(nextFour);
      const scoreFn = (p: SessionPlayer) =>
        isMixed ? getEffectiveMatchingElo(p) : Math.round(p.eloScore);

      const myTeamAvg = partnerPlayer
        ? Math.round((scoreFn(partnerPlayer) + scoreFn(candidate)) / 2)
        : scoreFn(candidate);
      const oppTeamAvg =
        oppPlayers.length === 2
          ? Math.round((scoreFn(oppPlayers[0]) + scoreFn(oppPlayers[1])) / 2)
          : oppPlayers.length === 1
            ? scoreFn(oppPlayers[0])
            : scoreFn(candidate);
      const projectedTeamDiff = Math.abs(myTeamAvg - oppTeamAvg);

      const fourScores = nextFour.map(scoreFn);
      const projectedGroupSpread =
        Math.max(...fourScores) - Math.min(...fourScores);

      const idealSeatScore =
        partnerPlayer && oppPlayers.length === 2
          ? oppTeamAvg * 2 - scoreFn(partnerPlayer)
          : oppTeamAvg;
      const seatScoreGap = Math.abs(scoreFn(candidate) - idealSeatScore);

      const isPreferredPartner = partnerPlayer
        ? isPreferredPartnerPair(partnerPlayer, candidate, preferencesMap, nextType)
        : false;

      return {
        candidate,
        nextType,
        isMixed,
        isBalancedGender,
        projectedTeamDiff,
        projectedGroupSpread,
        seatScoreGap,
        isPreferredPartner,
      };
    });

    evaluated.sort((a, b) => {
      if (a.isBalancedGender !== b.isBalancedGender) {
        return a.isBalancedGender ? -1 : 1;
      }
      if (a.projectedTeamDiff !== b.projectedTeamDiff) {
        return a.projectedTeamDiff - b.projectedTeamDiff;
      }
      if (a.projectedGroupSpread !== b.projectedGroupSpread) {
        return a.projectedGroupSpread - b.projectedGroupSpread;
      }
      if (a.seatScoreGap !== b.seatScoreGap) {
        return a.seatScoreGap - b.seatScoreGap;
      }
      if (a.isPreferredPartner !== b.isPreferredPartner) {
        return a.isPreferredPartner ? -1 : 1;
      }
      return a.candidate.lastWaitStartedAt - b.candidate.lastWaitStartedAt;
    });

    return {
      targetMatch,
      oldPlayer,
      candidates: evaluated,
    };
  }, [
    swapTarget,
    activeDraftMatch,
    waitingMatches,
    playerMap,
    reservedPlayerIds,
    players,
    preferencesMap,
  ]);

  const cockSummary = useMemo(() => {
    const submittedList = players.filter((p) => p.cockSubmitted);
    const totalCocks = submittedList.reduce(
      (acc, cur) => acc + cur.cockQuantity,
      0
    );
    return {
      submittedCount: submittedList.length,
      totalParticipants: players.length,
      totalCocks,
      submittedList,
    };
  }, [players]);

  // 경기 운영 종료 모달용: 참가자 전원 승률 순위(Win Rate Ranking) 및 전적(몇승 몇패) 집계
  const sessionWinRateRankings = useMemo(() => {
    const enriched = players.map((p) => {
      const decidedGames = p.wins + p.losses;
      const winRate =
        decidedGames > 0
          ? Math.round((p.wins / decidedGames) * 1000) / 10
          : 0;
      const baseElo = GRADE_BASE_ELO[p.grade];
      const eloDiff = Math.round(p.eloScore - baseElo);
      return {
        player: p,
        decidedGames,
        winRate,
        eloDiff,
      };
    });

    enriched.sort((a, b) => {
      // 1순위: 승패 기록( 또는 경기 진행)이 있는 참가자를 미진행(0게임) 참가자보다 상위에 배치
      const aPlayed = a.decidedGames > 0 || a.player.totalGameCount > 0 ? 1 : 0;
      const bPlayed = b.decidedGames > 0 || b.player.totalGameCount > 0 ? 1 : 0;
      if (aPlayed !== bPlayed) return bPlayed - aPlayed;

      // 2순위: 승률(%) 높은 순
      if (b.winRate !== a.winRate) return b.winRate - a.winRate;

      // 3순위: 승률 동률 시 다승(승수 많은 순)
      if (b.player.wins !== a.player.wins) return b.player.wins - a.player.wins;

      // 4순위: 패수 적은 순
      if (a.player.losses !== b.player.losses)
        return a.player.losses - b.player.losses;

      // 5순위: 총 진행 게임 수 많은 순
      if (b.player.totalGameCount !== a.player.totalGameCount) {
        return b.player.totalGameCount - a.player.totalGameCount;
      }

      // 6순위: 실시간 ELO 점수 높은 순
      if (b.player.eloScore !== a.player.eloScore) {
        return b.player.eloScore - a.player.eloScore;
      }

      return a.player.name.localeCompare(b.player.name, "ko");
    });

    // 공동 순위(동일 승률·동일 승패) 계산 포함
    const rankedList: Array<
      (typeof enriched)[number] & {
        rank: number;
      }
    > = [];
    for (let idx = 0; idx < enriched.length; idx++) {
      const item = enriched[idx];
      let rank = idx + 1;
      if (idx > 0) {
        const prev = rankedList[idx - 1];
        const isSameRecord =
          prev.winRate === item.winRate &&
          prev.player.wins === item.player.wins &&
          prev.player.losses === item.player.losses &&
          prev.player.totalGameCount === item.player.totalGameCount;
        if (isSameRecord) {
          rank = prev.rank;
        }
      }
      rankedList.push({
        ...item,
        rank,
      });
    }
    return rankedList;
  }, [players]);

  const sessionSummaryStats = useMemo(() => {
    const totalPlayerGames = players.reduce(
      (acc, p) => acc + p.totalGameCount,
      0
    );
    const completedCourtGames = Math.floor(totalPlayerGames / 4);
    const playedMemberCount = players.filter(
      (p) => p.totalGameCount > 0 || p.wins + p.losses > 0
    ).length;
    const topPlayer =
      sessionWinRateRankings.length > 0 &&
        (sessionWinRateRankings[0].decidedGames > 0 ||
          sessionWinRateRankings[0].player.totalGameCount > 0)
        ? sessionWinRateRankings[0]
        : null;

    return {
      totalParticipants: players.length,
      completedCourtGames,
      playedMemberCount,
      topPlayer,
    };
  }, [players, sessionWinRateRankings]);

  // 정모 참석예정자 -> 콕 제출 클릭 시 선수현황(WAITING)으로 이동
  const handleSubmitCockAndMoveToActive = useCallback(
    (playerId: number, quantity = 2) => {
      const nowTime = new Date().toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
      });

      const targetPlayer = playerMap.get(playerId);
      setPlayers((prev) =>
        prev.map((p) =>
          p.id === playerId
            ? {
              ...p,
              cockSubmitted: true,
              cockQuantity: quantity,
              cockSubmittedAt: nowTime,
              status: "WAITING",
              lastWaitStartedAt: Date.now(),
            }
            : p
        )
      );

      if (targetPlayer) {
        setCockToastMessage(
          `${targetPlayer.name}님 지정콕 ${quantity}개 제출 완료 → 선수현황으로 이동되었습니다.`
        );
      }
    },
    [playerMap]
  );

  // 콕 제출 취소 (제출 상태를 원복하고 선수현황 -> 정모 참석예정자 리스트로 되돌림)
  const handleCancelCockSubmission = useCallback(
    (playerId: number) => {
      const targetPlayer = playerMap.get(playerId);
      if (!targetPlayer) return;

      if (targetPlayer.status === "IN_GAME") {
        alert("현재 코트에서 게임 진행 중인 선수는 콕 제출을 취소할 수 없습니다.");
        return;
      }
      if (reservedPlayerIds.has(playerId)) {
        alert(
          "확정된 대기현황에 편성된 선수입니다. 먼저 매칭에서 제외한 뒤 취소해주세요."
        );
        return;
      }

      setManualSelectedSlots((prev) =>
        prev.map((id) => (id === playerId ? null : id)) as ManualMatchSlots
      );

      const nextPlayers = players.map((p) =>
        p.id === playerId
          ? {
            ...p,
            cockSubmitted: false,
            cockQuantity: 0,
            cockSubmittedAt: undefined,
            status: "ARRIVED" as const,
          }
          : p
      );
      setPlayers(nextPlayers);

      if (endedCourtContext) {
        const availableWaiting = nextPlayers.filter(
          (p) => p.status === "WAITING" && !confirmedReservedIds.has(p.id)
        );
        const affectsPlan =
          endedCourtContext.endedPlayerIds.includes(playerId) ||
          (endedCourtContext.plan !== null &&
            [
              ...endedCourtContext.plan.teamA,
              ...endedCourtContext.plan.teamB,
            ].includes(playerId));

        if (affectsPlan) {
          const nextNameMap = new Map<number, string>();
          nextPlayers.forEach((p) => nextNameMap.set(p.id, p.name));
          const replan = revalidateOrReplanEndedCourtMatch(
            endedCourtContext.plan,
            endedCourtContext.endedPlayerIds,
            availableWaiting,
            {
              courtNumber: endedCourtContext.courtNumber,
              preferredType: queueFilter,
              preferencesMap,
              matchHistory: confirmedMatchHistory,
              activeEligiblePoolSize: nextPlayers.filter(
                (p) => p.status === "WAITING" || p.status === "RESTING"
              ).length,
              thresholds: hardBlockThresholds,
              playerNameMap: nextNameMap,
            }
          );
          const nextNotice = replan.reason
            ? `${targetPlayer.name} 콕 취소 반영 · ${replan.reason}`
            : undefined;
          setEndedCourtContext({
            ...endedCourtContext,
            plan: replan.match,
            notice: nextNotice,
          });
          setDraftMatch(replan.match);
        }
      } else if (
        draftMatch &&
        [...draftMatch.teamA, ...draftMatch.teamB].includes(playerId)
      ) {
        setDraftMatch(null);
      }

      setCockToastMessage(
        `${targetPlayer.name}님의 콕 제출이 취소되어 정모 참석예정자 리스트로 원복되었습니다.`
      );
    },
    [
      players,
      playerMap,
      reservedPlayerIds,
      endedCourtContext,
      confirmedReservedIds,
      queueFilter,
      preferencesMap,
      confirmedMatchHistory,
      hardBlockThresholds,
      draftMatch,
    ]
  );

  const handleSubmitAllArrivedCock = useCallback(() => {
    if (arrivedPlayers.length === 0) return;
    const nowTime = new Date().toLocaleTimeString("ko-KR", {
      hour: "2-digit",
      minute: "2-digit",
    });
    const baseNow = Date.now();

    setPlayers((prev) =>
      prev.map((p, idx) =>
        p.status === "ARRIVED"
          ? {
            ...p,
            cockSubmitted: true,
            cockQuantity: 2,
            cockSubmittedAt: nowTime,
            status: "WAITING",
            lastWaitStartedAt: baseNow + idx * 10,
          }
          : p
      )
    );
    setCockToastMessage(
      `참석예정자 ${arrivedPlayers.length}명 전원 콕 제출 완료 → 선수현황으로 이동되었습니다.`
    );
  }, [arrivedPlayers.length]);

  const handleMovePlayerStatus = useCallback(
    (playerId: number, nextStatus: "WAITING" | "RESTING" | "LEFT") => {
      const nowTime = new Date().toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
      });

      setManualSelectedSlots((prev) =>
        prev.map((id) => (id === playerId ? null : id)) as ManualMatchSlots
      );

      const nextPlayers = players.map((p) => {
        if (p.id !== playerId) return p;
        return {
          ...p,
          status: nextStatus,
          lastWaitStartedAt:
            nextStatus === "WAITING" ? Date.now() : p.lastWaitStartedAt,
          consecutiveGameCount:
            nextStatus === "RESTING" ? 0 : p.consecutiveGameCount,
          leftAt: nextStatus === "LEFT" ? nowTime : p.leftAt,
        };
      });
      setPlayers(nextPlayers);

      if (endedCourtContext) {
        const availableWaiting = nextPlayers.filter(
          (p) => p.status === "WAITING" && !confirmedReservedIds.has(p.id)
        );
        const targetPlayer = playerMap.get(playerId);
        const affectsPlan =
          nextStatus === "RESTING" || nextStatus === "LEFT"
            ? endedCourtContext.plan !== null &&
              [
                ...endedCourtContext.plan.teamA,
                ...endedCourtContext.plan.teamB,
              ].includes(playerId)
            : nextStatus === "WAITING" && endedCourtContext.plan === null;

        if (affectsPlan) {
          const nextNameMap = new Map<number, string>();
          nextPlayers.forEach((p) => nextNameMap.set(p.id, p.name));
          const replan = revalidateOrReplanEndedCourtMatch(
            endedCourtContext.plan,
            endedCourtContext.endedPlayerIds,
            availableWaiting,
            {
              courtNumber: endedCourtContext.courtNumber,
              preferredType: queueFilter,
              preferencesMap,
              matchHistory: confirmedMatchHistory,
              activeEligiblePoolSize: nextPlayers.filter(
                (p) => p.status === "WAITING" || p.status === "RESTING"
              ).length,
              thresholds: hardBlockThresholds,
              playerNameMap: nextNameMap,
            }
          );
          const statusVerb = nextStatus === "LEFT" ? "퇴장" : "휴식";
          const nextNotice =
            nextStatus === "WAITING"
              ? `${targetPlayer?.name ?? "선수"} 복귀 반영 · 잠정안이 재구성되었습니다.`
              : replan.reason
                ? `${targetPlayer?.name ?? "선수"} ${statusVerb} 반영 · ${replan.reason}`
                : undefined;

          setEndedCourtContext({
            ...endedCourtContext,
            plan: replan.match,
            notice: nextNotice,
          });
          setDraftMatch(replan.match);
        } else if (
          (nextStatus === "RESTING" || nextStatus === "LEFT") &&
          endedCourtContext.endedPlayerIds.includes(playerId) &&
          targetPlayer
        ) {
          const statusVerb = nextStatus === "LEFT" ? "퇴장" : "휴식";
          setEndedCourtContext({
            ...endedCourtContext,
            notice: `${targetPlayer.name} ${statusVerb} 반영 완료 (현재 잠정안 구성 인원 유지)`,
          });
        }
      } else if (
        draftMatch &&
        (nextStatus === "RESTING" || nextStatus === "LEFT") &&
        [...draftMatch.teamA, ...draftMatch.teamB].includes(playerId)
      ) {
        setDraftMatch(null);
      }
    },
    [
      players,
      endedCourtContext,
      confirmedReservedIds,
      playerMap,
      queueFilter,
      preferencesMap,
      confirmedMatchHistory,
      hardBlockThresholds,
      draftMatch,
    ]
  );

  // [명세 3번] 최근 동반자 추적 매트릭스 갱신 헬퍼: 경기가 CONFIRMED될 때마다 추가 또는 갱신
  const upsertConfirmedHistory = useCallback(
    (match: MatchGame, autoConfirmed = false) => {
      const nowStr = new Date().toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const playerIds: [number, number, number, number] = [
        match.teamA[0],
        match.teamA[1],
        match.teamB[0],
        match.teamB[1],
      ];

      setConfirmedMatchHistory((prev) => {
        const existingIdx = prev.findIndex((h) => h.matchId === match.id);
        if (existingIdx !== -1) {
          return prev.map((h, i) =>
            i === existingIdx
              ? {
                ...h,
                playerIds,
                teamA: match.teamA,
                teamB: match.teamB,
                confirmedAt: nowStr,
                autoConfirmed: autoConfirmed || h.autoConfirmed,
              }
              : h
          );
        }
        return [
          ...prev,
          {
            matchId: match.id,
            matchSequence: prev.length + 1,
            playerIds,
            teamA: match.teamA,
            teamB: match.teamB,
            confirmedAt: nowStr,
            autoConfirmed,
          },
        ];
      });
    },
    []
  );

  const removeConfirmedHistory = useCallback((matchId: string) => {
    setConfirmedMatchHistory((prev) =>
      prev
        .filter((h) => h.matchId !== matchId)
        .map((h, idx) => ({ ...h, matchSequence: idx + 1 }))
    );
  }, []);

  // [명세 4번] 90일 보존용 매칭 결정 로그 저장 헬퍼
  const appendDecisionLog = useCallback((log?: MatchDecisionLogEntry) => {
    if (!log) return;
    setDecisionLogs((prev) => {
      const nowTs = Date.now();
      const validPrev = prev.filter((item) => item.expiresAtTimestamp > nowTs);
      const next = [log, ...validPrev].slice(0, 100);
      try {
        localStorage.setItem(
          "dailyminton_match_decision_logs",
          JSON.stringify(next)
        );
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const handleAutoMatch = useCallback(() => {
    const nextStep = activeDraftMatch ? rematchStep + 1 : 0;

    // 1) 직전 종료 코트의 휴식 반영 잠정안 상태라면 해당 코트 인원과 대기 인원 혼합으로 다음 조합 생성
    if (endedCourtContext) {
      const endedSet = new Set(endedCourtContext.endedPlayerIds);
      const waitingOnly = unassignedWaitingPool.filter(
        (p) => !endedSet.has(p.id)
      );
      const endedCourtPool = unassignedWaitingPool.filter((p) =>
        endedSet.has(p.id)
      );
      const mixedNext = generateConditionalCourtMixPlan(
        waitingOnly,
        endedCourtPool,
        {
          courtNumber: endedCourtContext.courtNumber,
          preferredType: queueFilter,
          preferencesMap,
          stepIndex: nextStep,
          matchHistory: confirmedMatchHistory,
          activeEligiblePoolSize,
          thresholds: hardBlockThresholds,
          preferMix: true,
          endedCourtSourceIds: endedSet,
        }
      );
      if (mixedNext) {
        appendDecisionLog(mixedNext.decisionLog);
        setRematchStep(nextStep);
        setDismissedAutoReservationSig(null);
        setEndedCourtContext({
          ...endedCourtContext,
          plan: mixedNext,
        });
        setDraftMatch(mixedNext);
        return;
      }
    }

    // 2) 빈 코트가 있고 대기 인원이 4명 이상이면 코트 종료를 기다리지 않고 일반 자동매칭 수행
    if (hasEmptyActiveCourt && unassignedWaitingPool.length >= 4) {
      const generated = generateAutoMatchDraft(
        unassignedWaitingPool,
        queueFilter,
        preferencesMap,
        nextStep,
        confirmedMatchHistory,
        activeEligiblePoolSize,
        hardBlockThresholds
      );
      if (!generated) {
        alert("매칭 가능한 4인 조합을 구성할 수 없습니다.");
        return;
      }
      appendDecisionLog(generated.decisionLog);
      setRematchStep(nextStep);
      setDismissedAutoReservationSig(null);
      setDraftMatch(generated);
      return;
    }

    // 3) 선수현황에 최소 1명 이상 남아 있고 모든 코트가 진행 중이거나 대기 인원이 4명 미만이면 코트 투입 순번 기반 조건부 혼합 잠정안 생성
    if (
      unassignedWaitingPool.length > 0 &&
      orderedActiveCourtMatches.length > 0 &&
      unassignedWaitingPool.length + courtOrderedPlayers.length >= 4
    ) {
      const targetCourtIndex =
        selectedPlanCourtNumber !== null
          ? orderedActiveCourtMatches.findIndex(
              (m) => m.courtNumber === selectedPlanCourtNumber
            )
          : 0;
      const resolvedIndex = targetCourtIndex >= 0 ? targetCourtIndex : 0;
      const targetCourt = orderedActiveCourtMatches[resolvedIndex];
      const courtPool = targetCourt
        ? [...targetCourt.teamA, ...targetCourt.teamB]
            .filter((pid) => !confirmedReservedIds.has(pid))
            .map((pid) => playerMap.get(pid))
            .filter((p): p is SessionPlayer => p !== undefined)
        : courtOrderedPlayers;

      const conditionalPlan = generateConditionalCourtMixPlan(
        unassignedWaitingPool,
        courtPool,
        {
          courtNumber: targetCourt?.courtNumber,
          courtRank: resolvedIndex + 1,
          preferredType: queueFilter,
          preferencesMap,
          stepIndex: nextStep,
          matchHistory: confirmedMatchHistory,
          activeEligiblePoolSize,
          thresholds: hardBlockThresholds,
          preferMix: true,
        }
      );
      if (!conditionalPlan) {
        alert("예약매칭 가능한 4인 조합을 구성할 수 없습니다.");
        return;
      }
      appendDecisionLog(conditionalPlan.decisionLog);
      setRematchStep(nextStep);
      setDismissedAutoReservationSig(null);
      setDraftMatch(conditionalPlan);
      return;
    }

    // 4) 코트에 진행 중인 경기가 없고 대기자만 4명 이상인 경우 일반 자동매칭
    if (unassignedWaitingPool.length >= 4) {
      const generated = generateAutoMatchDraft(
        unassignedWaitingPool,
        queueFilter,
        preferencesMap,
        nextStep,
        confirmedMatchHistory,
        activeEligiblePoolSize,
        hardBlockThresholds
      );
      if (generated) {
        appendDecisionLog(generated.decisionLog);
        setRematchStep(nextStep);
        setDismissedAutoReservationSig(null);
        setDraftMatch(generated);
        return;
      }
    }

    if (unassignedWaitingPool.length === 0) {
      alert("현재 선수현황에 대기 중인 인원이 없습니다.");
      return;
    }

    alert(
      "자동매칭을 위해서는 최소 4명의 선수(대기 인원 + 코트 진행 인원)가 필요합니다."
    );
  }, [
    activeDraftMatch,
    rematchStep,
    endedCourtContext,
    hasEmptyActiveCourt,
    unassignedWaitingPool,
    orderedActiveCourtMatches,
    courtOrderedPlayers,
    selectedPlanCourtNumber,
    confirmedReservedIds,
    playerMap,
    queueFilter,
    preferencesMap,
    confirmedMatchHistory,
    activeEligiblePoolSize,
    hardBlockThresholds,
    appendDecisionLog,
  ]);

  // '멤버 바꾸기' 버튼 클릭 시: 종료 코트 잠정안 / 조건부 혼합 잠정안 / 일반 대기 풀에 맞춰 다음 ELO 조합 생성
  const handleRematchDraftByElo = useCallback(() => {
    if (!activeDraftMatch) return;

    const nextStep = rematchStep + 1;

    if (endedCourtContext) {
      const endedSet = new Set(endedCourtContext.endedPlayerIds);
      const waitingOnly = unassignedWaitingPool.filter(
        (p) => !endedSet.has(p.id)
      );
      const endedCourtPool = unassignedWaitingPool.filter((p) =>
        endedSet.has(p.id)
      );
      const rematchedEnded = generateConditionalCourtMixPlan(
        waitingOnly,
        endedCourtPool,
        {
          courtNumber: endedCourtContext.courtNumber,
          preferredType: queueFilter,
          preferencesMap,
          stepIndex: nextStep,
          existingId: activeDraftMatch.id,
          matchHistory: confirmedMatchHistory,
          activeEligiblePoolSize,
          thresholds: hardBlockThresholds,
          preferMix: true,
          endedCourtSourceIds: endedSet,
        }
      );
      if (!rematchedEnded) return;
      appendDecisionLog(rematchedEnded.decisionLog);
      setRematchStep(nextStep);
      setEndedCourtContext({
        ...endedCourtContext,
        plan: rematchedEnded,
        notice: undefined,
      });
      setDraftMatch(rematchedEnded);
      return;
    }

    if (activeDraftMatch.isReservedMatch || isConditionalMixMode) {
      const targetCourtNum =
        activeDraftMatch.sourceCourtNumber ?? selectedPlanCourtNumber;
      const targetIndex =
        targetCourtNum !== null && targetCourtNum !== undefined
          ? orderedActiveCourtMatches.findIndex(
              (m) => m.courtNumber === targetCourtNum
            )
          : 0;
      const resolvedIndex = targetIndex >= 0 ? targetIndex : 0;
      const targetCourt = orderedActiveCourtMatches[resolvedIndex];
      const courtPool = targetCourt
        ? [...targetCourt.teamA, ...targetCourt.teamB]
            .filter((pid) => !confirmedReservedIds.has(pid))
            .map((pid) => playerMap.get(pid))
            .filter((p): p is SessionPlayer => p !== undefined)
        : courtOrderedPlayers;

      const rematchedConditional = generateConditionalCourtMixPlan(
        unassignedWaitingPool,
        courtPool,
        {
          courtNumber: targetCourt?.courtNumber ?? activeDraftMatch.sourceCourtNumber,
          courtRank: resolvedIndex + 1,
          preferredType: queueFilter,
          preferencesMap,
          stepIndex: nextStep,
          existingId: activeDraftMatch.id,
          matchHistory: confirmedMatchHistory,
          activeEligiblePoolSize,
          thresholds: hardBlockThresholds,
          preferMix: true,
        }
      );
      if (!rematchedConditional) return;
      appendDecisionLog(rematchedConditional.decisionLog);
      setRematchStep(nextStep);
      setDismissedAutoReservationSig(null);
      setDraftMatch(rematchedConditional);
      return;
    }

    const rematched = rematchByEloRanking(
      unassignedWaitingPool,
      activeDraftMatch,
      queueFilter,
      nextStep,
      preferencesMap,
      confirmedMatchHistory,
      activeEligiblePoolSize,
      hardBlockThresholds
    );

    if (!rematched) {
      alert("ELO 랭킹 기반으로 재매칭할 수 있는 후보 인원이 부족합니다.");
      return;
    }

    appendDecisionLog(rematched.decisionLog);
    setRematchStep(nextStep);
    setDraftMatch(rematched);
  }, [
    activeDraftMatch,
    rematchStep,
    endedCourtContext,
    isConditionalMixMode,
    selectedPlanCourtNumber,
    orderedActiveCourtMatches,
    confirmedReservedIds,
    playerMap,
    unassignedWaitingPool,
    courtOrderedPlayers,
    queueFilter,
    preferencesMap,
    confirmedMatchHistory,
    activeEligiblePoolSize,
    hardBlockThresholds,
    appendDecisionLog,
  ]);

  // 확정된 대기현황 카드에서 '멤버 바꾸기' 클릭 시 ELO 랭킹 기반으로 해당 카드 재매칭 (예약매칭 포함)
  const handleRematchWaitingMatchByElo = useCallback(
    (targetMatchId: string) => {
      const targetMatch = waitingMatches.find((m) => m.id === targetMatchId);
      if (!targetMatch) return;

      const otherReservedIds = new Set<number>();
      waitingMatches.forEach((m) => {
        if (m.id === targetMatchId) return;
        m.teamA.forEach((id) => otherReservedIds.add(id));
        m.teamB.forEach((id) => otherReservedIds.add(id));
      });

      const waitingPoolForTarget = players.filter(
        (p) => p.status === "WAITING" && !otherReservedIds.has(p.id)
      );

      // 현재 재매칭 대상 경기를 제외한 이전 확정 이력 기준으로 동반자 매트릭스 계산
      const historyExcludingTarget = confirmedMatchHistory.filter(
        (h) => h.matchId !== targetMatchId
      );

      const nextStep = rematchStep + 1;

      if (targetMatch.isReservedMatch || waitingPoolForTarget.length < 4) {
        const courtPoolForTarget: SessionPlayer[] = [];
        orderedActiveCourtMatches.forEach((m) => {
          [...m.teamA, ...m.teamB].forEach((pid) => {
            if (otherReservedIds.has(pid)) return;
            const p = playerMap.get(pid);
            if (p) courtPoolForTarget.push(p);
          });
        });

        const rematchedReserved = generateConditionalCourtMixPlan(
          waitingPoolForTarget,
          courtPoolForTarget,
          {
            courtNumber: targetMatch.sourceCourtNumber,
            courtRank: targetMatch.sourceCourtRank,
            preferredType: queueFilter,
            preferencesMap,
            stepIndex: nextStep,
            existingId: targetMatch.id,
            matchHistory: historyExcludingTarget,
            activeEligiblePoolSize,
            thresholds: hardBlockThresholds,
            preferMix: true,
          }
        );
        if (!rematchedReserved) return;

        const updatedMatch: MatchGame = {
          ...rematchedReserved,
          status: "CONFIRMED",
          isReservedMatch: true,
        };
        setRematchStep(nextStep);
        setWaitingMatches((prev) =>
          prev.map((m) => (m.id === targetMatchId ? updatedMatch : m))
        );
        upsertConfirmedHistory(updatedMatch, Boolean(targetMatch.autoConfirmed));
        return;
      }

      const rematched = rematchByEloRanking(
        waitingPoolForTarget,
        targetMatch,
        queueFilter,
        nextStep,
        preferencesMap,
        historyExcludingTarget,
        activeEligiblePoolSize,
        hardBlockThresholds
      );

      if (!rematched) return;

      const updatedMatch: MatchGame = {
        ...rematched,
        status: "CONFIRMED",
      };
      appendDecisionLog(rematched.decisionLog);
      setRematchStep(nextStep);
      setWaitingMatches((prev) =>
        prev.map((m) => (m.id === targetMatchId ? updatedMatch : m))
      );
      upsertConfirmedHistory(updatedMatch, Boolean(targetMatch.autoConfirmed));
    },
    [
      waitingMatches,
      players,
      confirmedMatchHistory,
      rematchStep,
      orderedActiveCourtMatches,
      playerMap,
      queueFilter,
      preferencesMap,
      activeEligiblePoolSize,
      hardBlockThresholds,
      appendDecisionLog,
      upsertConfirmedHistory,
    ]
  );

  const handleToggleManualSelect = useCallback(
    (playerId: number) => {
      const existingIdx = resolvedManualSlots.indexOf(playerId);
      if (existingIdx !== -1) {
        const nextSlots = [...resolvedManualSlots] as ManualMatchSlots;
        nextSlots[existingIdx] = null;
        setManualSelectedSlots(nextSlots);
        setTargetManualSlot(existingIdx);
        return;
      }

      if (nextAutoSlotIndex === -1) return;
      const nextSlots = [...resolvedManualSlots] as ManualMatchSlots;
      nextSlots[nextAutoSlotIndex] = playerId;
      setManualSelectedSlots(nextSlots);
      setTargetManualSlot(null);
    },
    [resolvedManualSlots, nextAutoSlotIndex]
  );

  const handleRemoveManualSlot = useCallback(
    (slotIdx: number) => {
      if (slotIdx < 0 || slotIdx > 3) return;
      const nextSlots = [...resolvedManualSlots] as ManualMatchSlots;
      nextSlots[slotIdx] = null;
      setManualSelectedSlots(nextSlots);
      setTargetManualSlot(slotIdx);
    },
    [resolvedManualSlots]
  );

  const handleSwapManualTeams = useCallback(() => {
    setManualSelectedSlots([
      resolvedManualSlots[2],
      resolvedManualSlots[3],
      resolvedManualSlots[0],
      resolvedManualSlots[1],
    ]);
    setTargetManualSlot((prev) => {
      if (prev === null) return null;
      return prev < 2 ? prev + 2 : prev - 2;
    });
  }, [resolvedManualSlots]);

  const handleClearManualSlots = useCallback(() => {
    setManualSelectedSlots(EMPTY_MANUAL_SLOTS);
    setTargetManualSlot(null);
  }, []);

  const handleCreateManualMatch = useCallback(() => {
    if (resolvedManualSlots.some((id) => id === null)) return;
    const selectedPlayers = resolvedManualSlots
      .map((id) => (id !== null ? playerMap.get(id) : undefined))
      .filter((p): p is SessionPlayer => p !== undefined);
    if (selectedPlayers.length !== 4) return;

    const matchType = detectMatchType(selectedPlayers);
    const isMixed = matchType === "MIXED_DOUBLE";
    const scoreFn = (p: SessionPlayer) =>
      isMixed ? getEffectiveMatchingElo(p) : Math.round(p.eloScore);

    const teamAAvgElo = Math.round(
      (scoreFn(selectedPlayers[0]) + scoreFn(selectedPlayers[1])) / 2
    );
    const teamBAvgElo = Math.round(
      (scoreFn(selectedPlayers[2]) + scoreFn(selectedPlayers[3])) / 2
    );
    const coPlayerEval = evaluateCoPlayerHistory(
      selectedPlayers,
      confirmedMatchHistory
    );

    const newMatch: MatchGame = {
      id: `manual-${Date.now()}`,
      matchType,
      status: "CONFIRMED",
      origin: "MANUAL",
      teamA: [selectedPlayers[0].id, selectedPlayers[1].id],
      teamB: [selectedPlayers[2].id, selectedPlayers[3].id],
      createdAt: new Date().toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
      }),
      reasonSummary: `수동 배정 완료 | 팀 ${isMixed ? "보정 " : ""}ELO 편차 ${Math.abs(
        teamAAvgElo - teamBAvgElo
      )}점`,
      teamAAvgElo,
      teamBAvgElo,
      recentFiveOverlapCount: coPlayerEval.recentFiveOverlapCount,
      playerRecentOverlapMap: coPlayerEval.playerRecentOverlapMap,
    };

    setWaitingMatches((prev) => [...prev, newMatch]);
    upsertConfirmedHistory(newMatch, false);
    setManualSelectedSlots(EMPTY_MANUAL_SLOTS);
    setTargetManualSlot(null);
    if (queueFilter !== "ALL" && queueFilter !== newMatch.matchType) {
      setQueueFilter("ALL");
    }
    const manualSet = new Set([...newMatch.teamA, ...newMatch.teamB]);
    if (
      endedCourtContext?.plan &&
      [...endedCourtContext.plan.teamA, ...endedCourtContext.plan.teamB].some(
        (id) => manualSet.has(id)
      )
    ) {
      setEndedCourtContext(null);
      setDraftMatch(null);
    }
  }, [
    resolvedManualSlots,
    playerMap,
    confirmedMatchHistory,
    upsertConfirmedHistory,
    queueFilter,
    endedCourtContext,
  ]);

  const handleConfirmDraftToQueue = useCallback(() => {
    if (!activeDraftMatch) return;

    // 실제 코트 종료 + 휴식/퇴장 반영 전(IN_GAME 선수 포함 상태)에는 대기현황 확정 차단
    const draftIds = [...activeDraftMatch.teamA, ...activeDraftMatch.teamB];
    const inGameNames = draftIds
      .map((id) => playerMap.get(id))
      .filter(
        (p): p is SessionPlayer => p !== undefined && p.status === "IN_GAME"
      )
      .map((p) => p.name);

    if (inGameNames.length > 0) {
      alert(
        `코트에서 경기 중인 선수(${inGameNames.join(
          ", "
        )})가 포함되어 있습니다.\n해당 코트 경기를 먼저 종료하고 선수현황에서 휴식·퇴장을 반영한 뒤 확정해주세요.`
      );
      return;
    }

    const unavailableNames = draftIds
      .map((id) => playerMap.get(id))
      .filter((p) => !p || p.status !== "WAITING")
      .map((p) => p?.name ?? "알 수 없음");

    if (unavailableNames.length > 0) {
      alert(
        `대기 상태가 아닌 인원(${unavailableNames.join(
          ", "
        )})이 포함되어 있어 확정할 수 없습니다.`
      );
      return;
    }

    const confirmedMatch: MatchGame = {
      ...activeDraftMatch,
      status: "CONFIRMED",
      autoConfirmed: false,
      autoConfirmedAt: undefined,
    };
    appendDecisionLog(confirmedMatch.decisionLog);
    setWaitingMatches((prev) => [...prev, confirmedMatch]);
    if (queueFilter !== "ALL" && queueFilter !== confirmedMatch.matchType) {
      setQueueFilter("ALL");
    }
    upsertConfirmedHistory(confirmedMatch, false);

    const confirmedSet = new Set(draftIds);
    setManualSelectedSlots((prev) =>
      prev.map((id) => (id !== null && confirmedSet.has(id) ? null : id)) as ManualMatchSlots
    );
    setDraftMatch(null);
    setEndedCourtContext(null);
    setSelectedPlanCourtNumber(null);
    setDismissedAutoReservationSig(null);
  }, [
    activeDraftMatch,
    playerMap,
    appendDecisionLog,
    queueFilter,
    upsertConfirmedHistory,
  ]);

  const handleReplaceMember = useCallback(
    (newPlayerId: number) => {
      if (!swapTarget) return;
      const newPlayer = playerMap.get(newPlayerId);
      if (!newPlayer) return;

      const updateMatchPlayers = (match: MatchGame): MatchGame => {
        const nextTeamA: [number, number] = [
          match.teamA[0] === swapTarget.oldPlayerId
            ? newPlayerId
            : match.teamA[0],
          match.teamA[1] === swapTarget.oldPlayerId
            ? newPlayerId
            : match.teamA[1],
        ];
        const nextTeamB: [number, number] = [
          match.teamB[0] === swapTarget.oldPlayerId
            ? newPlayerId
            : match.teamB[0],
          match.teamB[1] === swapTarget.oldPlayerId
            ? newPlayerId
            : match.teamB[1],
        ];

        const allFour = [...nextTeamA, ...nextTeamB]
          .map((id) => playerMap.get(id))
          .filter((p): p is SessionPlayer => p !== undefined);

        const nextType =
          allFour.length === 4 ? detectMatchType(allFour) : match.matchType;
        const isMixed = nextType === "MIXED_DOUBLE";
        const scoreFn = (p: SessionPlayer) =>
          isMixed ? getEffectiveMatchingElo(p) : Math.round(p.eloScore);

        const teamAAvgElo =
          allFour.length === 4
            ? Math.round((scoreFn(allFour[0]) + scoreFn(allFour[1])) / 2)
            : match.teamAAvgElo;
        const teamBAvgElo =
          allFour.length === 4
            ? Math.round((scoreFn(allFour[2]) + scoreFn(allFour[3])) / 2)
            : match.teamBAvgElo;

        const coPlayerEval =
          allFour.length === 4
            ? evaluateCoPlayerHistory(
              allFour,
              confirmedMatchHistory.filter((h) => h.matchId !== match.id)
            )
            : undefined;

        return {
          ...match,
          matchType: nextType,
          teamA: nextTeamA,
          teamB: nextTeamB,
          teamAAvgElo,
          teamBAvgElo,
          recentFiveOverlapCount:
            coPlayerEval?.recentFiveOverlapCount ?? match.recentFiveOverlapCount,
          playerRecentOverlapMap:
            coPlayerEval?.playerRecentOverlapMap ?? match.playerRecentOverlapMap,
          reasonSummary: `멤버 교체 반영 | 팀 ${isMixed ? "보정 " : ""}ELO 편차 ${Math.abs(
            teamAAvgElo - teamBAvgElo
          )}점`,
        };
      };

      if (swapTarget.isDraft && activeDraftMatch) {
        const updatedDraft = updateMatchPlayers(activeDraftMatch);
        setDraftMatch(updatedDraft);
        if (endedCourtContext) {
          setEndedCourtContext({
            ...endedCourtContext,
            plan: updatedDraft,
            notice: undefined,
          });
        }
      } else {
        setWaitingMatches((prev) =>
          prev.map((m) => {
            if (m.id !== swapTarget.matchId) return m;
            const updated = updateMatchPlayers(m);
            upsertConfirmedHistory(updated, Boolean(m.autoConfirmed));
            return updated;
          })
        );
      }

      setSwapTarget(null);
    },
    [
      swapTarget,
      playerMap,
      activeDraftMatch,
      endedCourtContext,
      confirmedMatchHistory,
      upsertConfirmedHistory,
    ]
  );

  const handleCancelWaitingMatch = useCallback(
    (matchId: string) => {
      setWaitingMatches((prev) => prev.filter((m) => m.id !== matchId));
      removeConfirmedHistory(matchId);
    },
    [removeConfirmedHistory]
  );

  const handleAssignMatchToCourt = useCallback(
    (matchId: string, preferredCourtNumber?: number) => {
      const targetMatch = waitingMatches.find((m) => m.id === matchId);
      if (!targetMatch) return;

      // 예약매칭 인원 중 아직 다른 코트에서 게임이 끝나지 않은 선수가 있는지 확인
      const allTargetIds = [...targetMatch.teamA, ...targetMatch.teamB];
      const stillPlayingNames = allTargetIds
        .map((id) => playerMap.get(id))
        .filter((p): p is SessionPlayer => p !== undefined && p.status === "IN_GAME")
        .map((p) => p.name);

      if (stillPlayingNames.length > 0) {
        alert(
          `예약매칭 인원 중 [${stillPlayingNames.join(
            ", "
          )}] 선수가 아직 코트에서 게임 진행 중입니다.\n해당 코트 경기가 종료되면 즉시 코트에 투입할 수 있습니다.`
        );
        return;
      }

      const availableCourt = preferredCourtNumber
        ? courts.find(
          (c) =>
            c.courtNumber === preferredCourtNumber &&
            c.isActive &&
            !c.currentMatchId
        )
        : courts.find((c) => c.isActive && !c.currentMatchId);

      if (!availableCourt) {
        alert("현재 비어 있는 활성 코트가 없습니다.");
        return;
      }

      const nowStr = new Date().toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
      });

      const inProgressMatch: MatchGame = {
        ...targetMatch,
        status: "IN_PROGRESS",
        courtNumber: availableCourt.courtNumber,
        startedAt: nowStr,
      };

      const assignedIds = new Set([
        ...targetMatch.teamA,
        ...targetMatch.teamB,
      ]);

      setWaitingMatches((prev) => prev.filter((m) => m.id !== matchId));
      setActiveCourtMatches((prev) => [...prev, inProgressMatch]);
      setCourtAssignmentMap((prev) => {
        const maxOrder = Object.values(prev).reduce(
          (max, entry) => (entry.assignedOrder > max ? entry.assignedOrder : max),
          0
        );
        return {
          ...prev,
          [availableCourt.courtNumber]: {
            currentMatchId: inProgressMatch.id,
            assignedOrder: maxOrder + 1,
          },
        };
      });
      setPlayers((prev) =>
        prev.map((p) =>
          assignedIds.has(p.id) ? { ...p, status: "IN_GAME" } : p
        )
      );
    },
    [waitingMatches, courts, playerMap]
  );

  const handleUnassignCourtMatch = useCallback(
    (matchId: string) => {
      const match = activeCourtMatches.find((m) => m.id === matchId);
      if (!match) return;

      const participantIds = new Set([...match.teamA, ...match.teamB]);

      setActiveCourtMatches((prev) => prev.filter((m) => m.id !== matchId));
      setCourtAssignmentMap((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          const numKey = Number(key);
          if (next[numKey]?.currentMatchId === matchId) {
            delete next[numKey];
          }
        }
        return next;
      });
      setPlayers((prev) =>
        prev.map((p) =>
          participantIds.has(p.id) ? { ...p, status: "WAITING" } : p
        )
      );
      setWaitingMatches((prev) => [
        { ...match, status: "CONFIRMED", courtNumber: undefined },
        ...prev,
      ]);
      if (
        match.courtNumber !== undefined &&
        draftMatch?.sourceCourtNumber === match.courtNumber
      ) {
        setDraftMatch(null);
      }
      if (
        match.courtNumber !== undefined &&
        selectedPlanCourtNumber === match.courtNumber
      ) {
        setSelectedPlanCourtNumber(null);
      }
      if (
        match.courtNumber !== undefined &&
        endedCourtContext?.courtNumber === match.courtNumber
      ) {
        setEndedCourtContext(null);
      }
      if (queueFilter !== "ALL" && queueFilter !== match.matchType) {
        setQueueFilter("ALL");
      }
    },
    [
      activeCourtMatches,
      queueFilter,
      draftMatch,
      selectedPlanCourtNumber,
      endedCourtContext,
    ]
  );

  const syncMemberElosToStorageAndDb = useCallback(
    async (eloUpdates: Array<{ memberId: number; eloScore: number }>) => {
      if (eloUpdates.length === 0) return;

      saveLocalMemberElos(eloUpdates, true);

      setClubMembers((prev) => {
        const updateMap = new Map(
          eloUpdates.map((u) => [u.memberId, u.eloScore])
        );
        return prev.map((m) =>
          updateMap.has(m.id) ? { ...m, eloScore: updateMap.get(m.id) } : m
        );
      });

      try {
        const res = await fetch("/api/members", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({ eloUpdates }),
        });
        if (res.ok) {
          const result = (await res.json()) as { success?: boolean };
          if (result?.success) {
            clearPendingMemberEloIds(eloUpdates.map((u) => u.memberId));
          }
        }
      } catch {
        // ignore
      }
    },
    []
  );

  const handleFinishCourtMatch = useCallback(
    (matchId: string, winningTeam: "A" | "B" | null) => {
      const match = activeCourtMatches.find((m) => m.id === matchId);
      if (!match) return;

      const teamAIds = new Set(match.teamA);
      const participantIds = new Set([...match.teamA, ...match.teamB]);

      const { deltaA, deltaB } = winningTeam
        ? calculateEloDelta(match.teamAAvgElo, match.teamBAvgElo, winningTeam)
        : { deltaA: 0, deltaB: 0 };

      const nowTs = Date.now();

      if (winningTeam !== null) {
        const participantEloUpdates: Array<{
          memberId: number;
          eloScore: number;
        }> = [];
        match.teamA.forEach((pid) => {
          const p = playerMap.get(pid);
          if (p && !p.isGuest && typeof p.memberId === "number") {
            participantEloUpdates.push({
              memberId: p.memberId,
              eloScore: Math.max(
                MIN_ELO_SCORE,
                Math.round(p.eloScore + deltaA)
              ),
            });
          }
        });
        match.teamB.forEach((pid) => {
          const p = playerMap.get(pid);
          if (p && !p.isGuest && typeof p.memberId === "number") {
            participantEloUpdates.push({
              memberId: p.memberId,
              eloScore: Math.max(
                MIN_ELO_SCORE,
                Math.round(p.eloScore + deltaB)
              ),
            });
          }
        });
        if (participantEloUpdates.length > 0) {
          void syncMemberElosToStorageAndDb(participantEloUpdates);
        }
      }

      const nextPlayers: SessionPlayer[] = players.map((p) => {
        if (participantIds.has(p.id)) {
          const isTeamA = teamAIds.has(p.id);
          const eloDelta = isTeamA ? deltaA : deltaB;
          const won =
            winningTeam !== null &&
            ((isTeamA && winningTeam === "A") ||
              (!isTeamA && winningTeam === "B"));
          const lost =
            winningTeam !== null &&
            ((isTeamA && winningTeam === "B") ||
              (!isTeamA && winningTeam === "A"));

          return {
            ...p,
            status: "WAITING",
            eloScore: Math.max(MIN_ELO_SCORE, p.eloScore + eloDelta),
            totalGameCount: p.totalGameCount + 1,
            consecutiveGameCount: p.consecutiveGameCount + 1,
            wins: won ? p.wins + 1 : p.wins,
            losses: lost ? p.losses + 1 : p.losses,
            lastWaitStartedAt: nowTs,
          };
        }
        return p;
      });
      setPlayers(nextPlayers);

      setActiveCourtMatches((prev) => prev.filter((m) => m.id !== matchId));
      setCourtAssignmentMap((prev) => {
        const next = { ...prev };
        for (const key of Object.keys(next)) {
          const numKey = Number(key);
          if (next[numKey]?.currentMatchId === matchId) {
            delete next[numKey];
          }
        }
        return next;
      });

      const endedPlayerIds = [...match.teamA, ...match.teamB];
      const nextPlayerById = new Map(nextPlayers.map((p) => [p.id, p]));
      const hasValidUnconfirmedEndedPlan = Boolean(
        endedCourtContext?.plan &&
          [
            ...endedCourtContext.plan.teamA,
            ...endedCourtContext.plan.teamB,
          ].every((pid) => {
            if (confirmedReservedIds.has(pid)) return false;
            return nextPlayerById.get(pid)?.status === "WAITING";
          })
      );

      if (hasValidUnconfirmedEndedPlan && endedCourtContext) {
        setEndedCourtContext({
          ...endedCourtContext,
          endedPlayerIds: Array.from(
            new Set([...endedCourtContext.endedPlayerIds, ...endedPlayerIds])
          ),
        });
      } else if (waitingMatches.length === 0) {
        const preparedPlan =
          (draftMatch &&
          match.courtNumber !== undefined &&
          draftMatch.sourceCourtNumber === match.courtNumber
            ? draftMatch
            : null) ??
          conditionalCourtPlans.find(
            (p) => p.sourceCourtNumber === match.courtNumber
          ) ??
          null;

        if (preparedPlan) {
          const availableWaiting = nextPlayers.filter(
            (p) => p.status === "WAITING" && !confirmedReservedIds.has(p.id)
          );
          const nextNameMap = new Map<number, string>();
          nextPlayers.forEach((p) => nextNameMap.set(p.id, p.name));
          const nextEligibleSize = nextPlayers.filter(
            (p) => p.status === "WAITING" || p.status === "RESTING"
          ).length;

          const replan = revalidateOrReplanEndedCourtMatch(
            preparedPlan,
            endedPlayerIds,
            availableWaiting,
            {
              courtNumber: match.courtNumber,
              courtRank: courtEntryRankMap.get(match.id),
              preferredType: queueFilter,
              preferencesMap,
              matchHistory: confirmedMatchHistory,
              activeEligiblePoolSize: nextEligibleSize,
              thresholds: hardBlockThresholds,
              playerNameMap: nextNameMap,
            }
          );

          const courtLabel = match.courtNumber
            ? `${match.courtNumber}번 코트`
            : "코트";
          setEndedCourtContext({
            courtNumber: match.courtNumber ?? 0,
            endedPlayerIds,
            plan: replan.match,
            notice:
              replan.reason ??
              `${courtLabel} 종료 완료 · 선수현황에서 휴식·퇴장을 먼저 반영한 뒤 확정하세요`,
          });
          setDraftMatch(replan.match);
          setSelectedPlanCourtNumber(null);
          setDismissedAutoReservationSig(null);
        }
      }
    },
    [
      activeCourtMatches,
      playerMap,
      players,
      syncMemberElosToStorageAndDb,
      endedCourtContext,
      confirmedReservedIds,
      waitingMatches.length,
      draftMatch,
      conditionalCourtPlans,
      courtEntryRankMap,
      queueFilter,
      preferencesMap,
      confirmedMatchHistory,
      hardBlockThresholds,
    ]
  );

  const handleToggleCourtActive = useCallback(
    (courtNumber: number) => {
      const targetCourt = courts.find((c) => c.courtNumber === courtNumber);
      if (!targetCourt) return;
      if (targetCourt.currentMatchId) {
        alert("현재 게임이 진행 중인 코트는 비활성화할 수 없습니다.");
        return;
      }
      setCourtActiveOverrides((prev) => ({
        ...prev,
        [courtNumber]: !targetCourt.isActive,
      }));
    },
    [courts]
  );

  // 경기 진행 현황판에서 회원 추가 / 게스트 등록 시 홈 화면 정모 일정(참가자 현황)에도 실시간 반영
  const syncSessionPlayersToHomeMeetup = useCallback(
    (nextPlayers: SessionPlayer[]) => {
      if (typeof window === "undefined") return;
      const memberIds = nextPlayers
        .filter((p) => !p.isGuest && typeof p.memberId === "number")
        .map((p) => p.memberId as number);
      const guests = nextPlayers
        .filter((p) => p.isGuest)
        .map((p) => ({
          id: p.id,
          name: p.name,
          gender: p.gender,
          grade: p.grade,
          ageGroup: p.ageGroup,
        }));

      const updatedMeetup: MeetupScheduleDto = {
        ...meetup,
        participantIds: memberIds,
        guests,
        currentParticipants: memberIds.length + guests.length,
      };

      try {
        sessionStorage.setItem(
          `dailyminton_meetup_${meetupId}`,
          JSON.stringify(updatedMeetup)
        );
        sessionStorage.setItem(
          `dailyminton_meetup_local_ts_${meetupId}`,
          String(Date.now())
        );
        const listSaved = sessionStorage.getItem("dailyminton_meetups");
        const baseList = listSaved
          ? (JSON.parse(listSaved) as MeetupScheduleDto[])
          : [];
        if (Array.isArray(baseList)) {
          const nextList = baseList.map((m) =>
            m.id === meetupId
              ? {
                ...m,
                participantIds: memberIds,
                guests,
                currentParticipants: memberIds.length + guests.length,
              }
              : m
          );
          sessionStorage.setItem(
            "dailyminton_meetups",
            JSON.stringify(nextList)
          );
        }
      } catch {
        // ignore
      }

      fetch("/api/meetups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          action: "sync_session_players",
          meetupId,
          participantIds: memberIds,
          guests,
        }),
      }).catch(() => {
        // ignore
      });
    },
    [meetup, meetupId]
  );

  const handleRegisterGuest = (e: React.FormEvent) => {
    e.preventDefault();
    if (!guestForm.name.trim()) return;

    const newGuest: SessionPlayer = {
      id: Date.now(),
      name: guestForm.name.trim(),
      nickname: guestForm.name.trim(),
      isGuest: true,
      guestRegisteredInMatchBoard: true,
      role: "MEMBER",
      gender: guestForm.gender,
      grade: guestForm.grade,
      ageGroup: guestForm.ageGroup,
      injuryLevel: guestForm.injuryLevel,
      eloScore: GRADE_BASE_ELO[guestForm.grade],
      cockSubmitted: false,
      cockQuantity: 0,
      status: "ARRIVED",
      arrivalOrder: players.length + 1,
      lastWaitStartedAt: Date.now(),
      totalGameCount: 0,
      consecutiveGameCount: 0,
      wins: 0,
      losses: 0,
    };

    const nextPlayers = [...players, newGuest];
    setPlayers(nextPlayers);
    syncSessionPlayersToHomeMeetup(nextPlayers);
    setGuestForm({
      name: "",
      gender: "MALE",
      grade: "D",
      ageGroup: "30S",
      injuryLevel: "NONE",
    });
    setCockToastMessage(
      `${newGuest.name} 게스트가 등록되었습니다. 상단 [프로필 · 파트너/기피 설정]에서도 희망 파트너·기피 인원으로 지정할 수 있습니다.`
    );
    setIsGuestModalOpen(false);
  };

  const unaddedClubMembers = useMemo(() => {
    const existingMemberIds = new Set(
      players.map((p) => p.memberId).filter(Boolean)
    );
    return clubMembers.filter((m) => !existingMemberIds.has(m.id));
  }, [players, clubMembers]);

  const handleAddClubMemberToSession = useCallback(
    (memberId: number) => {
      const member = clubMembers.find((m) => m.id === memberId);
      if (!member) return;

      const added: SessionPlayer = {
        id: member.id,
        memberId: member.id,
        name: member.name,
        nickname: member.nickname,
        isGuest: false,
        role: member.role,
        gender: member.gender,
        grade: member.grade,
        ageGroup: member.ageGroup,
        injuryLevel: member.injuryLevel ?? "NONE",
        eloScore: member.eloScore ?? GRADE_BASE_ELO[member.grade],
        cockSubmitted: false,
        cockQuantity: 0,
        status: "ARRIVED",
        arrivalOrder: players.length + 1,
        lastWaitStartedAt: Date.now(),
        totalGameCount: 0,
        consecutiveGameCount: 0,
        wins: 0,
        losses: 0,
      };
      const nextPlayers = [...players, added];
      setPlayers(nextPlayers);
      syncSessionPlayersToHomeMeetup(nextPlayers);
    },
    [players, clubMembers, syncSessionPlayersToHomeMeetup]
  );

  // 경기 운영 종료 시 회원들의 최종 ELO 레이팅 점수를 localStorage + PostgreSQL DB에 영구 반영 (홈 랭킹 탭 연동)
  const persistFinalEloRatings = useCallback(async () => {
    const eloUpdates = players
      .filter((p) => !p.isGuest && typeof p.memberId === "number")
      .map((p) => ({
        memberId: p.memberId as number,
        eloScore: Math.max(MIN_ELO_SCORE, Math.round(p.eloScore)),
      }));

    await syncMemberElosToStorageAndDb(eloUpdates);
  }, [players, syncMemberElosToStorageAndDb]);

  const handleOpenEndSessionModal = useCallback(() => {
    setIsEndSessionModalOpen(true);
  }, []);

  const handleFinalizeAndGoHome = useCallback(async () => {
    if (dbSaveTimerRef.current !== null) {
      window.clearTimeout(dbSaveTimerRef.current);
      dbSaveTimerRef.current = null;
    }
    await Promise.all([
      persistFinalEloRatings(),
      isDirtyPendingDbRef.current && latestPersistSnapshotRef.current
        ? flushSessionStateToDb(latestPersistSnapshotRef.current)
        : Promise.resolve(),
    ]);
    setIsEndSessionModalOpen(false);
    router.push("/");
  }, [persistFinalEloRatings, flushSessionStateToDb, router]);

  // 혼복(MIXED_DOUBLE)일 때만 남성 +200 보정 평균을 계산하고, 남복/여복일 때는 원래 ELO 평균을 계산하는 헬퍼
  const computeLiveTeamAvg = useCallback(
    (teamIds: [number, number], matchType: MatchGame["matchType"]): number => {
      const p1 = playerMap.get(teamIds[0]);
      const p2 = playerMap.get(teamIds[1]);
      if (!p1 || !p2) return 0;
      if (matchType === "MIXED_DOUBLE") {
        return Math.round(
          (getEffectiveMatchingElo(p1) + getEffectiveMatchingElo(p2)) / 2
        );
      }
      return Math.round((p1.eloScore + p2.eloScore) / 2);
    },
    [playerMap]
  );

  const renderMatchTeamPlayers = (
    playerIds: [number, number],
    matchId: string,
    matchType: MatchGame["matchType"],
    isDraft: boolean,
    allowSwap: boolean,
    isReservedMatch = false,
    playerRecentOverlapMap?: Record<number, number>
  ) => {
    const isMixed = matchType === "MIXED_DOUBLE";

    return playerIds.map((pid) => {
      const p = playerMap.get(pid);
      if (!p) return null;
      const isFemale = p.gender === "FEMALE";
      const displayElo = isMixed
        ? getEffectiveMatchingElo(p)
        : Math.round(p.eloScore);
      const gradeLabel = isMixed ? getAdjustedGradeLabel(p) : `${p.grade}조`;
      const inGameCourtInfo = playerInGameCourtMap.get(pid);
      const recentOverlapCount = playerRecentOverlapMap?.[pid];

      return (
        <div
          key={pid}
          className={`flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs ${isFemale
              ? "border-pink-400/35 bg-pink-500/15 text-pink-100"
              : "border-sky-400/35 bg-sky-500/15 text-sky-100"
            }`}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span className="max-w-full truncate font-bold">{p.name}</span>
            <span className="shrink-0 whitespace-nowrap rounded bg-black/35 px-1.5 py-0.5 text-xs font-semibold">
              {gradeLabel}
            </span>
            <span
              className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-bold ${isFemale
                  ? "bg-pink-400/20 text-pink-200"
                  : "bg-sky-400/25 text-sky-200"
                }`}
            >
              {displayElo}점{isMixed && !isFemale ? " (남+200)" : ""}
            </span>
            {/* [명세 6번] 운영진용 매칭 다양성 보조 지표: 선수 카드에 최근 5경기 내 현재 조합과의 동반 횟수 표시 */}
            {typeof recentOverlapCount === "number" && (
              <span
                className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-bold ${recentOverlapCount > 0
                    ? "bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/40"
                    : "bg-emerald-500/20 text-emerald-200"
                  }`}
                title="최근 5경기 내 현재 매칭 인원과 함께 뛴 횟수"
              >
                5G동반 {recentOverlapCount}회
              </span>
            )}
            {isReservedMatch &&
              (inGameCourtInfo ? (
                <span className="shrink-0 whitespace-nowrap rounded bg-amber-500/25 px-1.5 py-0.5 text-xs font-bold text-amber-200 ring-1 ring-amber-400/40">
                  {inGameCourtInfo.courtNumber}번코트·투입
                  {inGameCourtInfo.entryRank}순번
                </span>
              ) : (
                <span className="shrink-0 whitespace-nowrap rounded bg-emerald-500/25 px-1.5 py-0.5 text-xs font-bold text-emerald-200">
                  대기인원
                </span>
              ))}
            {p.isGuest && (
              <span className="shrink-0 whitespace-nowrap rounded bg-amber-400/25 px-1 text-xs text-amber-300">
                G
              </span>
            )}
          </div>
          {allowSwap && (
            <button
              type="button"
              onClick={() => {
                setSwapTarget({ matchId, isDraft, oldPlayerId: pid });
              }}
              className="shrink-0 whitespace-nowrap rounded bg-zinc-900/70 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-white"
            >
              교체
            </button>
          )}
        </div>
      );
    });
  };

  const profileModalMembers = useMemo(() => {
    const liveEloByMemberId = new Map<number, number>();
    players.forEach((p) => {
      if (
        !p.isGuest &&
        typeof p.memberId === "number" &&
        (p.totalGameCount > 0 || p.wins > 0 || p.losses > 0)
      ) {
        liveEloByMemberId.set(
          p.memberId,
          Math.max(MIN_ELO_SCORE, Math.round(p.eloScore))
        );
      }
    });

    const regularMembers =
      liveEloByMemberId.size === 0
        ? clubMembers
        : clubMembers.map((m) => {
            const liveElo = liveEloByMemberId.get(m.id);
            return typeof liveElo === "number" ? { ...m, eloScore: liveElo } : m;
          });

    const guestMembers: MemberDto[] = players
      .filter(
        (p) =>
          p.isGuest && p.guestRegisteredInMatchBoard === true && p.status !== "LEFT"
      )
      .map((p) => ({
        id: p.id,
        name: p.name,
        nickname: p.nickname || p.name,
        role: "MEMBER",
        gender: p.gender,
        grade: p.grade,
        ageGroup: p.ageGroup,
        bio: "이번 정모에 등록된 게스트 참가자입니다.",
        joinedAt: "게스트",
        injuryLevel: p.injuryLevel ?? "NONE",
        eloScore: Math.max(MIN_ELO_SCORE, Math.round(p.eloScore)),
        avatarGradient: getAvatarGradientByGender(p.gender, "MEMBER"),
        avatarEmoji: "🏸",
        isGuest: true,
      }));

    return [...guestMembers, ...regularMembers];
  }, [clubMembers, players]);

  return (
    <div className="min-h-screen overflow-x-hidden bg-[#0d0f14] text-zinc-100">
      {/* 상단 운영 헤더 (모바일 375px에서는 자연 스크롤로 화면 공간 확보, 태블릿 768px+ / 데스크톱에서는 sticky 고정) */}
      <header className="border-b border-zinc-800/80 bg-[#0d0f14]/95 backdrop-blur-sm md:sticky md:top-0 md:z-20">
        <div className="mx-auto flex max-w-[1600px] flex-col gap-2.5 px-3 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 sm:px-5 sm:py-3.5 lg:px-6 2xl:max-w-[1800px]">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
            <div className="flex items-center justify-between gap-2">
              <Link
                href="/"
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-300 transition hover:border-zinc-700 hover:text-white"
              >
                ← 홈으로
              </Link>
              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-xs font-bold text-emerald-300 ring-1 ring-emerald-500/40 sm:hidden">
                LIVE 운영중
              </span>
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="min-w-0 break-words text-base font-bold text-white sm:text-xl">
                  {meetup.title} 경기 진행 현황판
                </h1>
                <span className="hidden shrink-0 items-center whitespace-nowrap rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-xs font-bold text-emerald-300 ring-1 ring-emerald-500/40 sm:inline-flex">
                  LIVE 운영중
                </span>
              </div>
              <p className="mt-0.5 break-words text-xs text-zinc-400">
                {meetup.location} · {meetup.dateTimeText} · {meetup.feeText}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {/* 모임장·운영진 전용: 프로필(파트너/기피 설정) & 매칭 결정 로그(90일 보존) & 회원 참석 추가 & 게스트 등록 버튼 */}
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => setIsProfileModalOpen(true)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-sky-400/40 bg-sky-500/15 px-2.5 py-1.5 text-xs font-bold text-sky-200 transition hover:bg-sky-500/25 sm:px-3"
                >
                  👤 프로필 · 파트너/기피 설정
                </button>

                <button
                  type="button"
                  onClick={() => setIsDecisionLogModalOpen(true)}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-indigo-400/40 bg-indigo-500/15 px-2.5 py-1.5 text-xs font-bold text-indigo-200 transition hover:bg-indigo-500/25 sm:px-3"
                >
                  📋 매칭 결정 로그 ({decisionLogs.length})
                </button>

                <button
                  type="button"
                  onClick={() => setIsAddMemberModalOpen(true)}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800/90 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-700 sm:px-3"
                >
                  + 회원 참석 추가
                </button>

                <button
                  type="button"
                  onClick={() => setIsGuestModalOpen(true)}
                  className="shrink-0 whitespace-nowrap rounded-lg bg-[#5a9cf8] px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#488be8] sm:px-3"
                >
                  + 게스트 등록
                </button>
              </>
            )}

            {/* 경기 운영 종료 및 참가자 승률 순위 결산 모달 버튼 */}
            <button
              type="button"
              onClick={handleOpenEndSessionModal}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-rose-500/45 bg-rose-500/20 px-2.5 py-1.5 text-xs font-bold text-rose-200 transition hover:bg-rose-500/30 sm:px-3"
            >
              🏁 경기 운영 종료
            </button>

            {/* 권한 전환 토글 (모임장·운영진 권한 vs 일반회원 권한) */}
            <button
              type="button"
              onClick={() => {
                const next = !isAdmin;
                setIsAdmin(next);
                if (!next) {
                  handleClearManualSlots();
                  setDraftMatch(null);
                }
              }}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1.5 text-xs font-semibold transition sm:px-3 ${isAdmin
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                  : "border-zinc-700 bg-zinc-800 text-zinc-400"
                }`}
            >
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${isAdmin ? "bg-amber-400" : "bg-zinc-500"
                  }`}
              />
              {isAdmin ? "운영진 권한" : "일반회원 권한"}
            </button>
          </div>
        </div>
      </header>

      {/* 콕 제출 즉시 알림 배너 */}
      {cockToastMessage && (
        <div className="mx-auto max-w-[1600px] px-3 pt-3 sm:px-5 lg:px-6 2xl:max-w-[1800px]">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2.5 text-xs font-medium text-emerald-200 sm:px-4 sm:text-sm">
            <span className="min-w-0 break-words">✅ {cockToastMessage}</span>
            <button
              type="button"
              onClick={() => setCockToastMessage(null)}
              className="shrink-0 whitespace-nowrap text-xs font-semibold text-emerald-300 hover:underline"
            >
              닫기
            </button>
          </div>
        </div>
      )}

      {/* 코트 밖 가용 운영진 0명 시 안내 배너 */}
      {isAdminVacuumDetected && (
        <div className="mx-auto max-w-[1600px] px-3 pt-3 sm:px-5 lg:px-6 2xl:max-w-[1800px]">
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3.5 py-3 text-xs text-amber-100 sm:px-4 sm:text-sm"
          >
            <div className="space-y-0.5">
              <p className="font-extrabold text-amber-300">
                ⚠️ 현재 코트 밖에 매칭을 확인할 수 있는 운영진이 없습니다 (가용 운영진 0명)
              </p>
              <p className="text-xs text-amber-200/90 sm:text-sm">
                코트 경기 종료 후 선수현황에서 휴식·퇴장을 먼저 반영한 뒤 운영진이 직접 대기현황으로 확정해주세요.
              </p>
            </div>
          </div>
        </div>
      )}

      {orphanedStatusPlayers.length > 0 && (
        <div className="mx-auto max-w-[1600px] px-3 pt-3 sm:px-5 lg:px-6 2xl:max-w-[1800px]">
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/50 bg-rose-500/15 px-3.5 py-3 text-xs text-rose-100 sm:px-4 sm:text-sm"
          >
            <div className="space-y-0.5">
              <p className="font-extrabold text-rose-300">
                ⚠️ 상태 불일치로 목록에서 누락된 인원 {orphanedStatusPlayers.length}명 감지됨
              </p>
              <p className="text-xs text-rose-200/90">
                대상:{" "}
                {orphanedStatusPlayers
                  .map(
                    (p) =>
                      `${p.name}(${p.cockSubmitted ? "콕제출 완료" : "콕 미제출"})`
                  )
                  .join(", ")}
              </p>
            </div>
            <button
              type="button"
              onClick={handleRepairOrphanedStates}
              className="shrink-0 rounded-lg bg-rose-500 px-3 py-1.5 text-xs font-extrabold text-white transition hover:bg-rose-400"
            >
              상태 즉시 복구
            </button>
          </div>
        </div>
      )}

      {/*
        모바일 및 DOM 기본 순서 (1 -> 2 -> 3 -> 4 -> 5 -> 6):
        1. 정모 참석예정자
        2. 코트현황
        3. 대기현황
        4. 선수현황
        5. 휴식현황
        6. 퇴장현황
      */}
      <main className="mx-auto max-w-[1600px] px-3 py-4 sm:px-5 sm:py-5 lg:px-6 lg:py-6 2xl:max-w-[1800px]">
        <div className="grid grid-cols-1 gap-4 sm:gap-5 lg:grid-cols-12 lg:items-start">
          {/* =====================================================
              1. 정모 참석예정자 리스트 (+ 지정콕 확인 버튼 & 콕 제출 취소 원복 탭)
          ===================================================== */}
          <section
            aria-labelledby="arrived-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-5 xl:col-span-4"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h2
                  id="arrived-heading"
                  className="text-lg font-bold text-white"
                >
                  1. 정모 참석예정자 ({arrivedPlayers.length})
                </h2>
                <p className="text-sm text-zinc-400">
                  콕 제출 시 선수현황 이동 · 취소 시 참석예정자로 원복
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {/* 지정콕 확인 버튼 */}
                <button
                  type="button"
                  onClick={() => {
                    setCockFormError(null);
                    setEditingCockName(null);
                    setIsDesignatedCockModalOpen(true);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-400/45 bg-amber-400/15 px-2.5 py-1.5 text-xs font-bold text-amber-300 transition hover:bg-amber-400/25"
                >
                  🏸 지정콕 확인
                </button>

                {isAdmin &&
                  arrivedPlayers.length > 0 &&
                  arrivedTab === "UNSUBMITTED" && (
                    <button
                      type="button"
                      onClick={handleSubmitAllArrivedCock}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-emerald-600/80 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-600"
                    >
                      전체 콕 제출
                    </button>
                  )}
              </div>
            </div>

            {/* 미제출(참석예정) / 제출완료(제출취소 가능) 전환 탭 */}
            <div className="mb-3 flex items-center gap-1 rounded-lg bg-zinc-900 p-1">
              <button
                type="button"
                onClick={() => setArrivedTab("UNSUBMITTED")}
                className={`flex-1 rounded-md py-1 text-xs font-semibold transition ${arrivedTab === "UNSUBMITTED"
                    ? "bg-zinc-700 text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                  }`}
              >
                콕 미제출 ({arrivedPlayers.length}명)
              </button>
              <button
                type="button"
                onClick={() => setArrivedTab("SUBMITTED")}
                className={`flex-1 rounded-md py-1 text-xs font-semibold transition ${arrivedTab === "SUBMITTED"
                    ? "bg-emerald-600/80 text-white"
                    : "text-zinc-400 hover:text-zinc-200"
                  }`}
              >
                제출 완료 · 취소 ({cockSummary.submittedCount}명)
              </button>
            </div>

            {arrivedTab === "UNSUBMITTED" ? (
              arrivedPlayers.length === 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-800 py-8 text-center text-xs text-zinc-500">
                  모든 참석예정자가 콕 제출을 완료하여
                  <br />
                  선수현황으로 이동했습니다.
                </div>
              ) : (
                <div className="max-h-[360px] space-y-2 overflow-y-auto pr-1">
                  {arrivedPlayers.map((player) => (
                    <PlayerBlock
                      key={player.id}
                      player={player}
                      compact
                      actions={
                        <button
                          type="button"
                          onClick={() =>
                            handleSubmitCockAndMoveToActive(player.id, 2)
                          }
                          className="shrink-0 whitespace-nowrap rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-bold text-zinc-950 transition hover:bg-emerald-400"
                        >
                          콕 제출 →
                        </button>
                      }
                    />
                  ))}
                </div>
              )
            ) : cockSummary.submittedList.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 py-8 text-center text-xs text-zinc-500">
                아직 콕을 제출한 인원이 없습니다.
              </div>
            ) : (
              <div className="max-h-[360px] space-y-2 overflow-y-auto pr-1">
                {cockSummary.submittedList.map((player) => (
                  <PlayerBlock
                    key={player.id}
                    player={player}
                    compact
                    actions={
                      <button
                        type="button"
                        onClick={() => handleCancelCockSubmission(player.id)}
                        className="shrink-0 whitespace-nowrap rounded-md border border-rose-400/40 bg-rose-500/20 px-2.5 py-1 text-xs font-bold text-rose-200 transition hover:bg-rose-500/35"
                      >
                        제출 취소 ↩
                      </button>
                    }
                  />
                ))}
              </div>
            )}
          </section>

          {/* =====================================================
              2. 코트현황 (게임 진행 인원)
          ===================================================== */}
          <section
            aria-labelledby="court-status-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-7 xl:col-span-8"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2
                  id="court-status-heading"
                  className="text-lg font-bold text-white"
                >
                  2. 코트현황 · 게임 진행 인원 ({activeCourtMatches.length}/
                  {courts.filter((c) => c.isActive).length}코트 사용중)
                </h2>
                <p className="text-sm text-zinc-400">
                  승패 선택 시 실시간 ELO가 반영되고 선수현황으로 복귀합니다
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {courts.map((court) => {
                const currentMatch = activeCourtMatches.find(
                  (m) => m.id === court.currentMatchId
                );
                const courtEntryRank = currentMatch
                  ? courtEntryRankMap.get(currentMatch.id)
                  : undefined;

                return (
                  <div
                    key={court.courtNumber}
                    className={`rounded-xl border p-3 transition ${!court.isActive
                        ? "border-zinc-800/50 bg-zinc-900/30 opacity-60"
                        : currentMatch
                          ? "border-emerald-500/45 bg-emerald-950/15"
                          : "border-zinc-800 bg-zinc-900/50"
                      }`}
                  >
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-bold text-white">
                          {court.courtNumber}번 코트
                        </span>
                        {currentMatch ? (
                          <>
                            {courtEntryRank !== undefined && (
                              <span className="rounded bg-amber-400/25 px-1.5 py-0.5 text-xs font-bold text-amber-300 ring-1 ring-amber-400/45">
                                투입 {courtEntryRank}순번
                              </span>
                            )}
                            <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-xs font-bold text-emerald-300">
                              {MATCH_TYPE_LABEL[currentMatch.matchType]} 진행중
                            </span>
                          </>
                        ) : (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-xs text-zinc-400">
                            {court.isActive ? "빈 코트" : "비활성"}
                          </span>
                        )}
                      </div>

                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() =>
                            handleToggleCourtActive(court.courtNumber)
                          }
                          className="text-xs text-zinc-400 hover:text-zinc-200"
                        >
                          {court.isActive ? "비활성화" : "활성화"}
                        </button>
                      )}
                    </div>

                    {currentMatch ? (
                      <div className="space-y-2">
                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-sky-300">
                            A팀 ({currentMatch.matchType === "MIXED_DOUBLE" ? "보정평균" : "평균"}{" "}
                            {computeLiveTeamAvg(
                              currentMatch.teamA,
                              currentMatch.matchType
                            )}
                            )
                          </div>
                          {renderMatchTeamPlayers(
                            currentMatch.teamA,
                            currentMatch.id,
                            currentMatch.matchType,
                            false,
                            false
                          )}
                        </div>

                        <div className="text-center text-xs font-bold text-zinc-500">
                          VS
                        </div>

                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-pink-300">
                            B팀 ({currentMatch.matchType === "MIXED_DOUBLE" ? "보정평균" : "평균"}{" "}
                            {computeLiveTeamAvg(
                              currentMatch.teamB,
                              currentMatch.matchType
                            )}
                            )
                          </div>
                          {renderMatchTeamPlayers(
                            currentMatch.teamB,
                            currentMatch.id,
                            currentMatch.matchType,
                            false,
                            false
                          )}
                        </div>

                        {isAdmin && (
                          <div className="mt-2.5 grid grid-cols-2 gap-1.5 pt-1">
                            <button
                              type="button"
                              onClick={() =>
                                handleFinishCourtMatch(currentMatch.id, "A")
                              }
                              className="whitespace-nowrap rounded-lg bg-sky-500/80 py-1.5 text-xs font-bold text-white transition hover:bg-sky-500"
                            >
                              A팀 승
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleFinishCourtMatch(currentMatch.id, "B")
                              }
                              className="whitespace-nowrap rounded-lg bg-pink-500/80 py-1.5 text-xs font-bold text-white transition hover:bg-pink-500"
                            >
                              B팀 승
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleFinishCourtMatch(currentMatch.id, null)
                              }
                              className="whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700"
                            >
                              승패미입력
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleUnassignCourtMatch(currentMatch.id)
                              }
                              className="whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 py-1.5 text-xs font-medium text-amber-300 transition hover:bg-zinc-700"
                            >
                              전원미배정
                            </button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex h-28 flex-col items-center justify-center rounded-lg border border-dashed border-zinc-800/80 text-xs text-zinc-500">
                        {court.isActive ? (
                          isAdmin && waitingMatches.length > 0 ? (
                            <button
                              type="button"
                              onClick={() =>
                                handleAssignMatchToCourt(
                                  waitingMatches[0].id,
                                  court.courtNumber
                                )
                              }
                              className="rounded-lg bg-emerald-500/20 px-3 py-1.5 text-xs font-semibold text-emerald-300 ring-1 ring-emerald-500/40 transition hover:bg-emerald-500/30"
                            >
                              + 대기 1순위 팀 투입
                            </button>
                          ) : (
                            <span>
                              {isAdmin
                                ? "대기현황에서 게임을 투입하세요"
                                : "대기 중인 빈 코트"}
                            </span>
                          )
                        ) : (
                          <span>미사용 코트</span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {orphanedActiveCourtMatches.length > 0 && (
              <div className="mt-4 space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
                <p className="text-xs font-extrabold text-amber-300">
                  ⚠️ 코트 배치 목록 외 진행 중인 경기 ({orphanedActiveCourtMatches.length}팀)
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {orphanedActiveCourtMatches.map((m) => {
                    const renderTeamNames = (ids: [number, number]) =>
                      ids
                        .map((id) => playerMap.get(id)?.name ?? `#${id}`)
                        .join(" · ");
                    return (
                      <div
                        key={m.id}
                        className="rounded-lg border border-amber-400/30 bg-zinc-900/90 p-2.5 text-xs"
                      >
                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                          <span className="font-bold text-amber-300">
                            {m.courtNumber ? `${m.courtNumber}번 코트` : "코트 미지정"} ·{" "}
                            {MATCH_TYPE_LABEL[m.matchType]}
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleFinishCourtMatch(m.id, null)}
                              className="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-semibold text-zinc-200 hover:bg-zinc-700"
                            >
                              무승부 종료
                            </button>
                            <button
                              type="button"
                              onClick={() => handleUnassignCourtMatch(m.id)}
                              className="rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/25"
                            >
                              전원 미배정
                            </button>
                          </div>
                        </div>
                        <p className="text-zinc-200">
                          A팀: {renderTeamNames(m.teamA)} vs B팀:{" "}
                          {renderTeamNames(m.teamB)}
                        </p>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* =====================================================
              3. 대기현황 (게임에 투입 예정 인원)
          ===================================================== */}
          <section
            aria-labelledby="waiting-queue-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-6"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <h2
                    id="waiting-queue-heading"
                    className="text-lg font-bold text-white"
                  >
                    3. 대기현황 · 게임 투입 예정 ({waitingMatches.length}팀)
                  </h2>
                  {(endedCourtContext?.plan || isConditionalMixMode) && (
                    <span className="max-w-full break-keep rounded-full bg-amber-500/20 px-2.5 py-0.5 text-xs font-bold leading-snug text-amber-300 ring-1 ring-amber-400/40 sm:whitespace-nowrap">
                      {endedCourtContext?.plan
                        ? `📌 ${endedCourtContext.courtNumber ? `${endedCourtContext.courtNumber}번 코트 ` : ""}종료 후 잠정안 (휴식 반영 후 확정)`
                        : hasEmptyActiveCourt
                          ? "📌 예약매칭 자동 활성화됨 (대기 3인 이하)"
                          : "📌 예약매칭 자동 활성화됨 (코트 전원 진행중·혼합 잠정)"}
                    </span>
                  )}
                  <span className="rounded-full bg-zinc-800 px-2.5 py-0.5 text-xs font-semibold text-zinc-300">
                    동반자 하드블록(대기+휴식 {activeEligiblePoolSize}명):{" "}
                    {currentDynamicHardBlockGap === 2
                      ? "직전 2경기 제외"
                      : currentDynamicHardBlockGap === 1
                        ? `직전 1경기 축소(${hardBlockThresholds.reduceToOneGameBelow}명 미만)`
                        : `완전 해제·소프트페널티(${hardBlockThresholds.disableBelow}명 미만)`}
                  </span>
                </div>
                <p className="text-sm text-zinc-400">
                  {endedCourtContext?.plan
                    ? "방금 종료된 코트 인원을 포함한 잠정안입니다. 선수현황에서 휴식·퇴장을 먼저 반영한 뒤 [예약매칭 대기현황 확정]을 눌러주세요."
                    : isConditionalMixMode
                      ? "빈 코트가 없거나 대기 3인 이하인 상태로, 코트 투입 순번별 혼합 잠정안을 미리 계산합니다."
                      : "코트 투입 전까지 멤버 교체가 가능합니다"}
                </p>
              </div>

              <div className="flex max-w-full flex-wrap items-center gap-1 rounded-lg bg-zinc-900 p-1">
                {(
                  [
                    ["ALL", "전체"],
                    ["MEN_DOUBLE", "남복"],
                    ["WOMEN_DOUBLE", "여복"],
                    ["MIXED_DOUBLE", "혼복"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setQueueFilter(key)}
                    className={`shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition ${queueFilter === key
                        ? "bg-[#5a9cf8] text-white"
                        : "text-zinc-400 hover:text-zinc-200"
                      }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* [명세 7번] 운영진 복귀 시 확인 및 사후 취소·재조정이 가능한 자동 승인(Auto-Confirmed) 매칭 전용 안내 패널 */}
            {waitingMatches.some((m) => m.autoConfirmed) && (
              <div className="mb-3 rounded-xl border border-amber-400/45 bg-amber-500/10 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-extrabold text-amber-200">
                      🤖 이전 자동 승인 기록 매칭{" "}
                      {waitingMatches.filter((m) => m.autoConfirmed).length}건
                    </p>
                    <p className="mt-0.5 text-xs text-amber-200/80">
                      필요 시 사후 재조정(멤버 바꾸기)하거나 승인 취소할 수 있습니다.
                    </p>
                  </div>
                </div>
              </div>
            )}

            {/* 종료 코트 잠정안 변경·보류 안내 배너 (부분 교체 / 재탐색 / 인원 부족 시 표시) */}
            {isAdmin && endedCourtContext?.notice && (
              <div
                className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${endedCourtContext.plan
                    ? "border-emerald-400/40 bg-emerald-500/10 text-emerald-200"
                    : "border-rose-400/45 bg-rose-500/15 text-rose-200"
                  }`}
              >
                <span className="font-semibold">
                  {endedCourtContext.plan ? "📌" : "⚠️"}{" "}
                  {endedCourtContext.notice}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setEndedCourtContext((prev) =>
                      prev ? { ...prev, notice: undefined } : null
                    )
                  }
                  className="shrink-0 rounded bg-zinc-900/70 px-2 py-0.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white"
                >
                  닫기
                </button>
              </div>
            )}

            {/* 자동매칭 / 조건부 예약매칭 제안 카드(Draft) */}
            {isAdmin &&
              activeDraftMatch &&
              (() => {
                const isMixed = activeDraftMatch.matchType === "MIXED_DOUBLE";
                const isReserved = Boolean(activeDraftMatch.isReservedMatch);
                const liveAvgA = computeLiveTeamAvg(
                  activeDraftMatch.teamA,
                  activeDraftMatch.matchType
                );
                const liveAvgB = computeLiveTeamAvg(
                  activeDraftMatch.teamB,
                  activeDraftMatch.matchType
                );
                const liveDiff = Math.abs(liveAvgA - liveAvgB);
                const recentOverlap =
                  activeDraftMatch.recentFiveOverlapCount ?? 0;
                const inGameNamesInDraft = [
                  ...activeDraftMatch.teamA,
                  ...activeDraftMatch.teamB,
                ]
                  .map((id) => playerMap.get(id))
                  .filter(
                    (p): p is SessionPlayer =>
                      p !== undefined && p.status === "IN_GAME"
                  )
                  .map((p) => p.name);
                const hasInGameMemberInDraft = inGameNamesInDraft.length > 0;

                return (
                  <div
                    className={`mb-4 @container rounded-xl border-2 p-3 sm:p-3.5 ${isReserved
                        ? "border-amber-400 bg-amber-500/10"
                        : "border-[#5a9cf8] bg-[#5a9cf8]/10"
                      }`}
                  >
                    {/* 여러 코트가 진행 중일 때 코트 투입 순번별 잠정안 선택 탭 */}
                    {!endedCourtContext &&
                      isReserved &&
                      conditionalCourtPlans.length > 1 && (
                        <div className="mb-2.5 flex flex-wrap items-center gap-1.5 border-b border-amber-400/20 pb-2">
                          <span className="text-[11px] font-bold text-amber-200/80">
                            코트별 잠정안:
                          </span>
                          {conditionalCourtPlans.map((plan, idx) => {
                            const isSelected =
                              activeDraftMatch.sourceCourtNumber ===
                              plan.sourceCourtNumber;
                            return (
                              <button
                                key={`cond-tab-${plan.sourceCourtNumber ?? idx}`}
                                type="button"
                                onClick={() => {
                                  setSelectedPlanCourtNumber(
                                    plan.sourceCourtNumber ?? null
                                  );
                                  setDraftMatch(null);
                                }}
                                className={`shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-xs font-bold transition ${isSelected
                                    ? "bg-amber-400 text-zinc-950"
                                    : "border border-zinc-700 bg-zinc-900/80 text-zinc-300 hover:border-amber-400/50 hover:text-amber-200"
                                  }`}
                              >
                                {plan.sourceCourtNumber}번 코트 (
                                {plan.sourceCourtRank ?? 1}순번) 종료 시
                              </button>
                            );
                          })}
                        </div>
                      )}

                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {isReserved ? (
                          <span className="max-w-full break-keep rounded bg-amber-400 px-2 py-0.5 text-xs font-extrabold leading-snug text-zinc-950">
                            📌 예약매칭{" "}
                            {endedCourtContext
                              ? "(코트 종료 · 휴식 반영 후 확정)"
                              : activeDraftMatch.sourceCourtNumber
                                ? `(${activeDraftMatch.sourceCourtNumber}번 코트 · ${activeDraftMatch.sourceCourtRank ?? 1}순번 잠정)`
                                : "(잠정안)"}
                          </span>
                        ) : (
                          <span className="rounded bg-[#5a9cf8] px-2 py-0.5 text-xs font-bold text-white">
                            자동매칭 제안 (Draft)
                          </span>
                        )}
                        <span className="text-xs font-bold text-zinc-200">
                          {MATCH_TYPE_LABEL[activeDraftMatch.matchType]}
                        </span>
                        {activeDraftMatch.mixBreakdownLabel && (
                          <span className="rounded-md bg-sky-500/20 px-2 py-0.5 text-xs font-bold text-sky-200 ring-1 ring-sky-400/35">
                            {activeDraftMatch.mixBreakdownLabel}
                          </span>
                        )}
                        {/* [명세 6번] 운영진용 매칭 다양성 보조 지표: 최근 5경기 내 이 조합과 몇 번 함께 뛰었는지 배지 표시 */}
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-bold ${recentOverlap === 0
                              ? "bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-400/40"
                              : "bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/50"
                            }`}
                        >
                          {recentOverlap === 0
                            ? "✨ 최근 5경기 동반 0회 (새 조합)"
                            : `🔄 최근 5경기 내 동반 ${recentOverlap}회`}
                        </span>
                        {typeof activeDraftMatch.groupSpread === "number" && (
                          <span className="rounded bg-zinc-900/80 px-2 py-0.5 text-xs font-semibold text-zinc-300">
                            4인 개인편차 {activeDraftMatch.groupSpread}점
                          </span>
                        )}
                        {activeDraftMatch.isCoPlayerHardBlockRelaxed && (
                          <span className="rounded-md bg-amber-500/25 px-2 py-0.5 text-xs font-bold text-amber-200 ring-1 ring-amber-400/45">
                            동반자 제한 완화 · 혼합 우선
                          </span>
                        )}
                        {activeDraftMatch.replacementReason && (
                          <span className="rounded-md bg-indigo-500/25 px-2 py-0.5 text-xs font-bold text-indigo-200 ring-1 ring-indigo-400/45">
                            🔄 {activeDraftMatch.replacementReason}
                          </span>
                        )}
                        {/* [명세 5번] 예약매칭 조건 완화 시 필수 경고 배지 */}
                        {activeDraftMatch.isRelaxedReservation && (
                          <span className="rounded-md bg-rose-500/25 px-2.5 py-0.5 text-xs font-extrabold text-rose-200 ring-1 ring-rose-400/50">
                            ⚠️ 조건을 완화하여 생성된 예약매칭입니다
                          </span>
                        )}
                      </div>
                      <span
                        className={`text-xs ${isReserved ? "text-amber-200" : "text-blue-200"
                          }`}
                      >
                        {activeDraftMatch.reasonSummary.split("|")[0]?.trim()} |{" "}
                        {isMixed
                          ? `팀 보정 ELO 편차 ${liveDiff}점`
                          : `팀 ELO 편차 ${liveDiff}점`}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-2 @[540px]:grid-cols-2">
                      <div className="space-y-1">
                        <div className="text-xs font-semibold text-sky-300">
                          A팀 ({isMixed ? "보정평균" : "평균"} {liveAvgA})
                        </div>
                        {renderMatchTeamPlayers(
                          activeDraftMatch.teamA,
                          activeDraftMatch.id,
                          activeDraftMatch.matchType,
                          true,
                          isAdmin,
                          isReserved,
                          activeDraftMatch.playerRecentOverlapMap
                        )}
                      </div>
                      <div className="space-y-1">
                        <div className="text-xs font-semibold text-pink-300">
                          B팀 ({isMixed ? "보정평균" : "평균"} {liveAvgB})
                        </div>
                        {renderMatchTeamPlayers(
                          activeDraftMatch.teamB,
                          activeDraftMatch.id,
                          activeDraftMatch.matchType,
                          true,
                          isAdmin,
                          isReserved,
                          activeDraftMatch.playerRecentOverlapMap
                        )}
                      </div>
                    </div>

                    {isAdmin && (
                      <div className="mt-3 flex flex-wrap justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setDraftMatch(null);
                            setEndedCourtContext(null);
                            setSelectedPlanCourtNumber(null);
                            if (isReserved && !endedCourtContext) {
                              setDismissedAutoReservationSig(
                                currentConditionalStateSig
                              );
                            }
                          }}
                          className="flex-1 shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 sm:flex-initial"
                        >
                          제안 취소
                        </button>
                        <button
                          type="button"
                          onClick={handleRematchDraftByElo}
                          className="inline-flex flex-1 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-amber-400/50 bg-amber-500/20 px-3.5 py-1.5 text-xs font-bold text-amber-200 transition hover:bg-amber-500/35 sm:flex-initial"
                        >
                          🔄 멤버 바꾸기
                        </button>
                        <button
                          type="button"
                          onClick={handleConfirmDraftToQueue}
                          className={`w-full shrink-0 break-keep rounded-lg px-3.5 py-1.5 text-center text-xs font-bold leading-snug transition sm:w-auto sm:whitespace-nowrap ${isReserved
                              ? hasInGameMemberInDraft
                                ? "border border-amber-400/50 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                                : "bg-amber-400 text-zinc-950 hover:bg-amber-300"
                              : "bg-[#5a9cf8] text-white hover:bg-[#488be8]"
                            }`}
                          title={
                            hasInGameMemberInDraft
                              ? `경기 중인 선수(${inGameNamesInDraft.join(", ")}) 코트 종료 후 확정할 수 있습니다`
                              : undefined
                          }
                        >
                          {isReserved
                            ? hasInGameMemberInDraft
                              ? "⏳ 코트 종료·휴식 반영 후 확정 가능"
                              : "📌 예약매칭 대기현황 확정"
                            : "대기현황에 확정 등록"}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}

            {waitingMatches.length > filteredWaitingMatches.length && (
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                <span>
                  현재 필터(
                  <strong>
                    {queueFilter === "ALL"
                      ? "전체"
                      : MATCH_TYPE_LABEL[queueFilter]}
                  </strong>
                  ) 외 대기 게임{" "}
                  <strong>
                    {waitingMatches.length - filteredWaitingMatches.length}팀
                  </strong>
                  이 숨겨져 있습니다.
                </span>
                <button
                  type="button"
                  onClick={() => setQueueFilter("ALL")}
                  className="rounded-lg bg-amber-400 px-2.5 py-1 text-[11px] font-extrabold text-zinc-950 transition hover:bg-amber-300"
                >
                  전체 보기 ({waitingMatches.length}팀)
                </button>
              </div>
            )}

            {filteredWaitingMatches.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 py-8 text-center text-xs text-zinc-500">
                {waitingMatches.length > 0
                  ? `선택한 종목(${queueFilter === "ALL" ? "전체" : MATCH_TYPE_LABEL[queueFilter]})에 해당하는 대기 게임이 없습니다.`
                  : "현재 대기현황에 등록된 게임이 없습니다."}
                {isAdmin && (
                  <>
                    <br />
                    선수현황에서 <strong>⚡ 자동매칭</strong> 버튼을 누르거나
                    4명을 선택해 추가하세요.
                  </>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                {filteredWaitingMatches.map((match, idx) => {
                  const isMixed = match.matchType === "MIXED_DOUBLE";
                  const isReserved = Boolean(match.isReservedMatch);
                  const liveAvgA = computeLiveTeamAvg(
                    match.teamA,
                    match.matchType
                  );
                  const liveAvgB = computeLiveTeamAvg(
                    match.teamB,
                    match.matchType
                  );
                  const liveDiff = Math.abs(liveAvgA - liveAvgB);
                  const recentOverlap = match.recentFiveOverlapCount ?? 0;

                  return (
                    <div
                      key={match.id}
                      className={`@container rounded-xl border p-3 sm:p-3.5 ${match.autoConfirmed
                          ? "border-emerald-400/60 bg-emerald-950/15"
                          : isReserved
                            ? "border-amber-500/50 bg-amber-950/15"
                            : "border-zinc-800 bg-zinc-900/70"
                        }`}
                    >
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs font-bold text-white">
                            대기 {idx + 1}순위
                          </span>
                          {match.autoConfirmed && (
                            <span className="rounded bg-emerald-400 px-2 py-0.5 text-xs font-extrabold text-zinc-950">
                              🤖 운영진부재 자동승인{" "}
                              {match.autoConfirmedAt
                                ? `(${match.autoConfirmedAt})`
                                : ""}
                            </span>
                          )}
                          {isReserved && (
                            <span className="rounded bg-amber-400 px-2 py-0.5 text-xs font-extrabold text-zinc-950">
                              📌 예약매칭
                            </span>
                          )}
                          {match.mixBreakdownLabel && (
                            <span className="rounded-md bg-sky-500/20 px-2 py-0.5 text-xs font-bold text-sky-200 ring-1 ring-sky-400/35">
                              {match.mixBreakdownLabel}
                            </span>
                          )}
                          {match.isCoPlayerHardBlockRelaxed && (
                            <span className="rounded-md bg-amber-500/25 px-2 py-0.5 text-xs font-bold text-amber-200 ring-1 ring-amber-400/45">
                              동반자 제한 완화 · 혼합 우선
                            </span>
                          )}
                          {match.isRelaxedReservation && (
                            <span className="rounded-md bg-rose-500/25 px-2.5 py-0.5 text-xs font-extrabold text-rose-200 ring-1 ring-rose-400/50">
                              ⚠️ 조건을 완화하여 생성된 예약매칭입니다
                            </span>
                          )}
                          <span className="rounded bg-blue-500/20 px-2 py-0.5 text-xs font-semibold text-blue-300">
                            {MATCH_TYPE_LABEL[match.matchType]}
                          </span>
                          {/* [명세 6번] 운영진용 매칭 다양성 보조 지표 */}
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs font-bold ${recentOverlap === 0
                                ? "bg-emerald-500/20 text-emerald-200"
                                : "bg-amber-500/25 text-amber-200"
                              }`}
                          >
                            {recentOverlap === 0
                              ? "✨ 최근 5경기 동반 0회"
                              : `🔄 최근 5경기 내 동반 ${recentOverlap}회`}
                          </span>
                          <span className="text-xs text-zinc-400">
                            {match.reasonSummary.split("|")[0]?.trim()} |{" "}
                            {isMixed
                              ? `팀 보정 ELO 편차 ${liveDiff}점`
                              : `팀 ELO 편차 ${liveDiff}점`}
                          </span>
                        </div>

                        {isAdmin && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                handleRematchWaitingMatchByElo(match.id)
                              }
                              className="shrink-0 whitespace-nowrap rounded-lg border border-amber-400/50 bg-amber-500/20 px-2.5 py-1 text-xs font-bold text-amber-200 transition hover:bg-amber-500/35"
                            >
                              {match.autoConfirmed
                                ? "🔄 사후 재조정 (멤버 바꾸기)"
                                : "🔄 멤버 바꾸기"}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleAssignMatchToCourt(match.id)}
                              className="shrink-0 whitespace-nowrap rounded-lg bg-emerald-500 px-2.5 py-1 text-xs font-bold text-zinc-950 transition hover:bg-emerald-400"
                            >
                              코트 투입
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCancelWaitingMatch(match.id)}
                              className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700"
                            >
                              {match.autoConfirmed
                                ? "승인 취소·미배정"
                                : "전원미배정"}
                            </button>
                          </div>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-2 @[540px]:grid-cols-2">
                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-sky-300">
                            A팀 ({isMixed ? "보정평균" : "평균"} {liveAvgA})
                          </div>
                          {renderMatchTeamPlayers(
                            match.teamA,
                            match.id,
                            match.matchType,
                            false,
                            isAdmin,
                            isReserved,
                            match.playerRecentOverlapMap
                          )}
                        </div>
                        <div className="space-y-1">
                          <div className="text-xs font-semibold text-pink-300">
                            B팀 ({isMixed ? "보정평균" : "평균"} {liveAvgB})
                          </div>
                          {renderMatchTeamPlayers(
                            match.teamB,
                            match.id,
                            match.matchType,
                            false,
                            isAdmin,
                            isReserved,
                            match.playerRecentOverlapMap
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* =====================================================
              4. 선수현황 (이름 검색, 대기순/경기순/급수순, 휴식/퇴장 이동, 자동매칭)
          ===================================================== */}
          <section
            aria-labelledby="active-players-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-6"
          >
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h2
                  id="active-players-heading"
                  className="text-lg font-bold text-white"
                >
                  4. 선수현황 ({waitingPlayers.length}명 대기중)
                </h2>
                <p className="text-sm text-zinc-400">
                  {isAdmin
                    ? `클릭 시 A팀(1·2) → B팀(3·4) 배정 (${manualSelectedCount}/4명)`
                    : "휴식 및 퇴장 상태 전환이 가능합니다"}
                </p>
              </div>

              {isAdmin && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {manualSelectedCount === 4 && (
                    <button
                      type="button"
                      onClick={handleCreateManualMatch}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-amber-500 px-3 py-2 text-xs font-bold text-zinc-950 transition hover:bg-amber-400"
                    >
                      선택 4인 매칭 등록
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleAutoMatch}
                    className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-2 text-xs font-bold shadow-sm transition ${isConditionalMixMode && !endedCourtContext
                        ? "bg-amber-400 text-zinc-950 hover:bg-amber-300"
                        : "bg-[#5a9cf8] text-white hover:bg-[#488be8]"
                      }`}
                  >
                    {isConditionalMixMode && !endedCourtContext
                      ? "📌 예약매칭"
                      : "⚡ 자동매칭"}
                  </button>
                </div>
              )}
            </div>

            {/* 이름 검색 & 대기순 / 경기순 / 급수순 정렬 바 */}
            <div className="mb-3 space-y-2">
              <search>
                <div className="relative">
                  <label htmlFor="player-search-input" className="sr-only">
                    선수 이름 검색
                  </label>
                  <input
                    id="player-search-input"
                    type="search"
                    value={playerSearch}
                    onChange={(e) => setPlayerSearch(e.target.value)}
                    placeholder="선수 이름 또는 닉네임 검색..."
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900/90 py-2 pr-8 pl-3 text-xs text-zinc-100 outline-none transition focus:border-[#5a9cf8]"
                  />
                  {playerSearch && (
                    <button
                      type="button"
                      onClick={() => setPlayerSearch("")}
                      aria-label="검색어 지우기"
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 text-xs text-zinc-400 hover:text-zinc-200"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </search>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1 rounded-lg bg-zinc-900 p-1">
                  {(
                    [
                      ["WAIT_ORDER", "대기순"],
                      ["GAME_COUNT", "경기순"],
                      ["GRADE_ORDER", "급수순"],
                    ] as const
                  ).map(([opt, label]) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => setPlayerSort(opt)}
                      className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${playerSort === opt
                          ? "bg-zinc-700 text-white"
                          : "text-zinc-400 hover:text-zinc-200"
                        }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {manualSelectedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleClearManualSlots}
                    className="text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    선택 해제 ({manualSelectedCount})
                  </button>
                )}
              </div>
            </div>

            {/* 수동매칭 A팀 vs B팀 실시간 팀 구성 미니 프리뷰 */}
            {isAdmin && (manualSelectedCount > 0 || targetManualSlot !== null) && (
              <div className="mb-3 @container rounded-xl border border-zinc-700/80 bg-zinc-900/95 p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="font-bold text-zinc-100">
                      수동매칭 팀 편성 ({manualSelectedCount}/4)
                    </span>
                    {manualSlotPreview.matchType && (
                      <span className="shrink-0 whitespace-nowrap rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] font-bold text-sky-300">
                        {MATCH_TYPE_LABEL[manualSlotPreview.matchType]}
                      </span>
                    )}
                    {manualSlotPreview.eloDiff !== null && (
                      <span className="whitespace-nowrap text-[11px] font-semibold text-zinc-300">
                        {manualSlotPreview.isMixed ? "보정 " : ""}팀 편차{" "}
                        {manualSlotPreview.eloDiff}점
                      </span>
                    )}
                    {manualSlotPreview.hasAvoidConflict && (
                      <span className="shrink-0 whitespace-nowrap rounded bg-rose-500/25 px-1.5 py-0.5 text-[11px] font-bold text-rose-300">
                        ⚠️ 기피 충돌
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {manualSelectedCount > 0 && (
                      <button
                        type="button"
                        onClick={handleSwapManualTeams}
                        className="shrink-0 whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-semibold text-zinc-200 transition hover:bg-zinc-700"
                        title="A팀과 B팀의 멤버를 맞바꿉니다"
                      >
                        A↔B 교대
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleClearManualSlots}
                      className="shrink-0 whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-semibold text-zinc-300 transition hover:bg-zinc-700"
                    >
                      초기화
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 @[540px]:grid-cols-2">
                  {(
                    [
                      {
                        teamKey: "A" as const,
                        teamLabel: "A팀",
                        avgElo: manualSlotPreview.teamAAvg,
                        slotIndices: [0, 1] as const,
                        boxClass:
                          "border-emerald-500/35 bg-emerald-500/10",
                        titleClass: "text-emerald-300",
                        avgClass: "text-emerald-200/80",
                        filledClass:
                          "border-emerald-400/50 bg-emerald-500/20 text-emerald-50",
                        badgeClass: "bg-emerald-400 text-zinc-950",
                        activeEmptyClass:
                          "border-emerald-400 bg-emerald-400/15 text-emerald-200",
                        idleEmptyClass:
                          "border-zinc-700 bg-zinc-800/60 text-zinc-400 hover:border-emerald-400/50 hover:text-emerald-200",
                      },
                      {
                        teamKey: "B" as const,
                        teamLabel: "B팀",
                        avgElo: manualSlotPreview.teamBAvg,
                        slotIndices: [2, 3] as const,
                        boxClass:
                          "border-violet-500/35 bg-violet-500/10",
                        titleClass: "text-violet-300",
                        avgClass: "text-violet-200/80",
                        filledClass:
                          "border-violet-400/50 bg-violet-500/20 text-violet-50",
                        badgeClass: "bg-violet-400 text-zinc-950",
                        activeEmptyClass:
                          "border-violet-400 bg-violet-400/15 text-violet-200",
                        idleEmptyClass:
                          "border-zinc-700 bg-zinc-800/60 text-zinc-400 hover:border-violet-400/50 hover:text-violet-200",
                      },
                    ] as const
                  ).map((teamCfg) => (
                    <div
                      key={teamCfg.teamKey}
                      className={`space-y-1.5 rounded-lg border p-2 ${teamCfg.boxClass}`}
                    >
                      <div className="flex items-center justify-between text-[11px]">
                        <span className={`font-extrabold ${teamCfg.titleClass}`}>
                          {teamCfg.teamLabel}
                        </span>
                        {teamCfg.avgElo !== null && (
                          <span className={teamCfg.avgClass}>
                            {manualSlotPreview.isMixed ? "보정평균" : "평균"}{" "}
                            {teamCfg.avgElo}
                          </span>
                        )}
                      </div>

                      <div className="grid grid-cols-2 gap-1.5">
                        {teamCfg.slotIndices.map((slotIdx, subIdx) => {
                          const slotLabel = `${teamCfg.teamKey}${subIdx + 1}`;
                          const slotPlayer =
                            manualSlotPreview.slotPlayers[slotIdx];

                          if (slotPlayer) {
                            return (
                              <div
                                key={slotIdx}
                                className={`flex min-w-0 items-center justify-between gap-1 rounded-md border px-2 py-1 text-xs ${teamCfg.filledClass}`}
                              >
                                <div className="flex min-w-0 items-center gap-1">
                                  <span
                                    className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-extrabold ${teamCfg.badgeClass}`}
                                  >
                                    {slotLabel}
                                  </span>
                                  <span className="truncate font-bold">
                                    {slotPlayer.name}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleRemoveManualSlot(slotIdx)
                                  }
                                  aria-label={`${slotPlayer.name} ${slotLabel} 선택 해제`}
                                  className="shrink-0 rounded px-1 text-[11px] font-bold text-zinc-300 transition hover:bg-black/30 hover:text-white"
                                >
                                  ✕
                                </button>
                              </div>
                            );
                          }

                          const isNextTarget = nextAutoSlotIndex === slotIdx;
                          return (
                            <button
                              key={slotIdx}
                              type="button"
                              onClick={() => setTargetManualSlot(slotIdx)}
                              className={`flex items-center justify-center gap-1 rounded-md border border-dashed px-2 py-1 text-[11px] font-semibold transition ${
                                isNextTarget
                                  ? teamCfg.activeEmptyClass
                                  : teamCfg.idleEmptyClass
                              }`}
                            >
                              <span>{slotLabel}</span>
                              <span>·</span>
                              <span>
                                {isNextTarget ? "다음 선택" : "빈 자리"}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>

                {manualSelectedCount === 4 && (
                  <div className="mt-2.5 flex justify-end">
                    <button
                      type="button"
                      onClick={handleCreateManualMatch}
                      className="w-full rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-extrabold text-zinc-950 transition hover:bg-amber-400 sm:w-auto"
                    >
                      선택 4인 매칭 등록
                    </button>
                  </div>
                )}
              </div>
            )}

            {waitingPlayers.length === 0 ? (
              playerSearch.trim().length > 0 ? (
                <div className="rounded-xl border border-dashed border-zinc-800 py-10 text-center text-xs text-zinc-400">
                  <p>
                    &ldquo;{playerSearch.trim()}&rdquo; 검색 결과와 일치하는
                    대기 선수가 없습니다.
                  </p>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    (현재 미배정 대기 인원 총 {unreservedWaitingPlayersCount}명)
                  </p>
                  <button
                    type="button"
                    onClick={() => setPlayerSearch("")}
                    className="mt-3 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-[11px] font-bold text-zinc-200 transition hover:bg-zinc-700"
                  >
                    검색어 초기화
                  </button>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-zinc-800 py-10 text-center text-xs text-zinc-500">
                  현재 대기 중인 선수가 없습니다.
                  <br />
                  <strong>1. 정모 참석예정자</strong>에서{" "}
                  <strong>콕 제출</strong>을 눌러주세요.
                </div>
              )
            ) : (
              <div className="max-h-[460px] space-y-2 overflow-y-auto pr-1">
                {waitingPlayers.map((player) => {
                  const slotIdx = isAdmin
                    ? resolvedManualSlots.indexOf(player.id)
                    : -1;
                  const selectionTeam: "A" | "B" | undefined =
                    slotIdx === 0 || slotIdx === 1
                      ? "A"
                      : slotIdx === 2 || slotIdx === 3
                        ? "B"
                        : undefined;
                  const selectionSlotLabel =
                    slotIdx === 0
                      ? "A1"
                      : slotIdx === 1
                        ? "A2"
                        : slotIdx === 2
                          ? "B1"
                          : slotIdx === 3
                            ? "B2"
                            : undefined;

                  return (
                    <PlayerBlock
                      key={player.id}
                      player={player}
                      selected={slotIdx !== -1}
                      selectionTeam={selectionTeam}
                      selectionSlotLabel={selectionSlotLabel}
                      provisionalTag={
                        provisionalDraftPlayerIds.has(player.id)
                          ? "📌 예약잠정"
                          : undefined
                      }
                      onClick={
                        isAdmin
                          ? () => handleToggleManualSelect(player.id)
                          : undefined
                      }
                    actions={
                      <>
                        {player.cockSubmitted && (
                          <button
                            type="button"
                            onClick={() =>
                              handleCancelCockSubmission(player.id)
                            }
                            className="shrink-0 whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-800/90 px-2 py-1 text-xs font-semibold text-zinc-300 transition hover:border-zinc-500 hover:bg-zinc-700 hover:text-white"
                            title="콕 제출을 취소하고 정모 참석예정자 리스트로 되돌립니다"
                          >
                            제출취소
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            handleMovePlayerStatus(player.id, "RESTING")
                          }
                          className="shrink-0 whitespace-nowrap rounded-md bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/35"
                        >
                          휴식
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleMovePlayerStatus(player.id, "LEFT")
                          }
                          className="shrink-0 whitespace-nowrap rounded-md bg-rose-500/20 px-2.5 py-1 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/35"
                        >
                          퇴장
                        </button>
                      </>
                    }
                    />
                  );
                })}
              </div>
            )}
          </section>

          {/* =====================================================
              5. 휴식현황 (휴식 인원)
          ===================================================== */}
          <section
            aria-labelledby="resting-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-6"
          >
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2
                  id="resting-heading"
                  className="text-lg font-bold text-amber-300"
                >
                  5. 휴식현황 ({restingPlayers.length})
                </h2>
                <p className="text-sm text-zinc-400">
                  자동매칭 대상에서 일시 제외된 휴식 인원
                </p>
              </div>
            </div>

            {restingPlayers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 py-6 text-center text-xs text-zinc-500">
                현재 휴식 중인 인원이 없습니다.
              </div>
            ) : (
              <div className="max-h-[260px] space-y-2 overflow-y-auto pr-1">
                {restingPlayers.map((player) => (
                  <PlayerBlock
                    key={player.id}
                    player={player}
                    compact
                    actions={
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            handleMovePlayerStatus(player.id, "WAITING")
                          }
                          className="shrink-0 whitespace-nowrap rounded-md bg-sky-500/25 px-2 py-1 text-xs font-semibold text-sky-200 transition hover:bg-sky-500/40"
                        >
                          선수복귀
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleMovePlayerStatus(player.id, "LEFT")
                          }
                          className="shrink-0 whitespace-nowrap rounded-md bg-rose-500/20 px-2 py-1 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/35"
                        >
                          퇴장
                        </button>
                      </>
                    }
                  />
                ))}
              </div>
            )}
          </section>

          {/* =====================================================
              6. 퇴장현황 (퇴장 인원)
          ===================================================== */}
          <section
            aria-labelledby="left-heading"
            className="rounded-2xl border border-zinc-800/90 bg-[#151821] p-3.5 sm:p-4 lg:col-span-6"
          >
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2
                  id="left-heading"
                  className="text-lg font-bold text-rose-300"
                >
                  6. 퇴장현황 ({leftPlayers.length})
                </h2>
                <p className="text-sm text-zinc-400">
                  체육관에서 퇴장 처리된 인원
                </p>
              </div>
            </div>

            {leftPlayers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 py-6 text-center text-xs text-zinc-500">
                퇴장 처리된 인원이 없습니다.
              </div>
            ) : (
              <div className="max-h-[260px] space-y-2 overflow-y-auto pr-1">
                {leftPlayers.map((player) => (
                  <PlayerBlock
                    key={player.id}
                    player={player}
                    compact
                    actions={
                      <button
                        type="button"
                        onClick={() =>
                          handleMovePlayerStatus(player.id, "WAITING")
                        }
                        className="shrink-0 whitespace-nowrap rounded-md bg-zinc-800 px-2 py-1 text-xs font-medium text-zinc-300 transition hover:bg-zinc-700"
                      >
                        복귀
                      </button>
                    }
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* 지정콕 확인 및 편집 팝업 (모든 정모 일정 공통 동기화) */}
      <Modal
        isOpen={isDesignatedCockModalOpen}
        onClose={() => {
          setCockFormError(null);
          setEditingCockName(null);
          setIsDesignatedCockModalOpen(false);
        }}
        size="2xl"
        title="🏸 데일리민턴 지정콕 안내 · 편집 및 제출 현황"
      >
        <div className="space-y-4 text-sm">
          <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-3 sm:p-4">
            <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-bold text-amber-300 sm:text-sm">
                    우리 모임 공식 지정콕 (총 {designatedShuttlecocks.length}종)
                  </span>
                  <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-300 ring-1 ring-emerald-400/30">
                    모든 정모 공통 적용
                  </span>
                </div>
                {isAdmin && (
                  <p className="mt-0.5 text-[11px] leading-snug text-amber-200/80">
                    여기서 지정콕을 추가·수정·삭제하면 다른 모든 정모 일정에도 동일하게 반영됩니다.
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                <span className="whitespace-nowrap rounded bg-amber-400/20 px-2 py-1 text-xs font-semibold text-amber-200">
                  1인당 지정콕 2개 제출
                </span>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={handleResetDefaultShuttlecocks}
                    className="whitespace-nowrap rounded border border-zinc-700 bg-zinc-900/90 px-2 py-1 text-[11px] font-semibold text-zinc-300 transition hover:border-amber-400/50 hover:text-amber-200"
                    title="초기 기본 5종 지정콕으로 되돌리기"
                  >
                    기본 5종 복원
                  </button>
                )}
              </div>
            </div>

            {isAdmin && (
              <form
                onSubmit={handleAddDesignatedShuttlecock}
                className="mb-3 space-y-1.5"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
                  <label htmlFor="new-designated-cock-input" className="sr-only">
                    새 지정콕 이름
                  </label>
                  <input
                    id="new-designated-cock-input"
                    type="text"
                    maxLength={40}
                    value={newCockName}
                    onChange={(e) => {
                      setNewCockName(e.target.value);
                      if (cockFormError) setCockFormError(null);
                    }}
                    placeholder="새 지정콕 이름 입력 (예: 요넥스 AS-50)"
                    className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-base text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-amber-400 sm:text-xs"
                  />
                  <div className="flex shrink-0 items-center gap-2">
                    <label
                      htmlFor="new-designated-cock-tag"
                      className="sr-only"
                    >
                      지정콕 구분
                    </label>
                    <select
                      id="new-designated-cock-tag"
                      value={newCockTag}
                      onChange={(e) =>
                        setNewCockTag(
                          e.target.value === "기본 지정콕"
                            ? "기본 지정콕"
                            : "지정콕"
                        )
                      }
                      className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-xs font-semibold text-zinc-200 outline-none focus:border-amber-400 sm:flex-initial"
                    >
                      <option value="지정콕">지정콕</option>
                      <option value="기본 지정콕">기본 지정콕</option>
                    </select>
                    <button
                      type="submit"
                      className="shrink-0 whitespace-nowrap rounded-lg bg-amber-400 px-3.5 py-2 text-xs font-extrabold text-zinc-950 shadow-sm transition hover:bg-amber-300"
                    >
                      + 지정콕 추가
                    </button>
                  </div>
                </div>
                {cockFormError && (
                  <p className="text-xs font-semibold text-rose-300">
                    {cockFormError}
                  </p>
                )}
              </form>
            )}

            {designatedShuttlecocks.length === 0 ? (
              <div className="rounded-lg border border-dashed border-zinc-700/80 bg-[#151821]/70 px-3 py-5 text-center text-xs text-zinc-400">
                등록된 공식 지정콕이 없습니다.
                {isAdmin && " 위 입력창에서 새 지정콕을 추가하거나 [기본 5종 복원]을 눌러주세요."}
              </div>
            ) : (
              <ul className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {designatedShuttlecocks.map((cock, idx) => {
                  const isEditingThis =
                    isAdmin && editingCockName === cock.name;
                  return (
                    <li
                      key={cock.name}
                      className={`rounded-lg border bg-[#151821] px-3 py-2.5 transition ${isEditingThis
                          ? "border-amber-400/70 md:col-span-2"
                          : "border-zinc-800"
                        }`}
                    >
                      {isEditingThis ? (
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-xs font-bold text-amber-300">
                              {idx + 1}
                            </span>
                            <input
                              type="text"
                              maxLength={40}
                              value={editCockNameInput}
                              onChange={(e) => {
                                setEditCockNameInput(e.target.value);
                                if (cockFormError) setCockFormError(null);
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleSaveEditDesignatedShuttlecock();
                                } else if (e.key === "Escape") {
                                  setEditingCockName(null);
                                  setCockFormError(null);
                                }
                              }}
                              aria-label="지정콕 이름 수정"
                              className="min-w-0 flex-1 rounded-md border border-amber-400/60 bg-zinc-900 px-2.5 py-1.5 text-base font-bold text-white outline-none sm:text-xs"
                            />
                          </div>
                          <div className="flex flex-wrap items-center justify-end gap-1.5">
                            <select
                              value={editCockTagInput}
                              onChange={(e) =>
                                setEditCockTagInput(
                                  e.target.value === "기본 지정콕"
                                    ? "기본 지정콕"
                                    : "지정콕"
                                )
                              }
                              aria-label="지정콕 구분 수정"
                              className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-xs font-semibold text-zinc-200 outline-none"
                            >
                              <option value="지정콕">지정콕</option>
                              <option value="기본 지정콕">기본 지정콕</option>
                            </select>
                            <button
                              type="button"
                              onClick={handleSaveEditDesignatedShuttlecock}
                              className="shrink-0 whitespace-nowrap rounded-md bg-emerald-500 px-2.5 py-1.5 text-xs font-bold text-zinc-950 transition hover:bg-emerald-400"
                            >
                              저장
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingCockName(null);
                                setCockFormError(null);
                              }}
                              className="shrink-0 whitespace-nowrap rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs font-semibold text-zinc-300 transition hover:bg-zinc-700"
                            >
                              취소
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-400/20 text-xs font-bold text-amber-300">
                              {idx + 1}
                            </span>
                            <span className="min-w-0 break-words font-bold text-white">
                              {cock.name}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {isAdmin ? (
                              <button
                                type="button"
                                onClick={() =>
                                  handleToggleDesignatedCockTag(cock.name)
                                }
                                title="클릭하여 기본 지정콕 / 지정콕 구분 전환"
                                className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-semibold transition ${cock.tag === "기본 지정콕"
                                    ? "bg-amber-400/20 text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-400/30"
                                    : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                                  }`}
                              >
                                {cock.tag}
                              </button>
                            ) : (
                              <span
                                className={`whitespace-nowrap rounded px-1.5 py-0.5 text-xs font-semibold ${cock.tag === "기본 지정콕"
                                    ? "bg-amber-400/20 text-amber-200 ring-1 ring-amber-400/40"
                                    : "bg-zinc-800 text-zinc-300"
                                  }`}
                              >
                                {cock.tag}
                              </span>
                            )}

                            {isAdmin && (
                              <>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleStartEditDesignatedShuttlecock(cock)
                                  }
                                  className="shrink-0 whitespace-nowrap rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-semibold text-zinc-300 transition hover:border-sky-400/50 hover:text-sky-200"
                                >
                                  수정
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleDeleteDesignatedShuttlecock(cock.name)
                                  }
                                  className="shrink-0 whitespace-nowrap rounded border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[11px] font-bold text-rose-200 transition hover:bg-rose-500/30"
                                >
                                  삭제
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 제출 현황 요약 */}
          <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 p-2.5 text-center sm:gap-2 sm:p-3">
            <div>
              <div className="text-[11px] text-zinc-400 sm:text-xs">
                총 참석 인원
              </div>
              <div className="mt-0.5 text-sm font-bold text-white sm:text-base">
                {cockSummary.totalParticipants}명
              </div>
            </div>
            <div>
              <div className="text-[11px] text-zinc-400 sm:text-xs">
                제출 완료
              </div>
              <div className="mt-0.5 text-sm font-bold text-emerald-400 sm:text-base">
                {cockSummary.submittedCount}명
              </div>
            </div>
            <div>
              <div className="text-[11px] text-zinc-400 sm:text-xs">
                누적 셔틀콕
              </div>
              <div className="mt-0.5 text-sm font-bold text-[#5a9cf8] sm:text-base">
                {cockSummary.totalCocks}개
              </div>
            </div>
          </div>

          <div className="max-h-52 space-y-1.5 overflow-y-auto pr-1 sm:max-h-64">
            {players.map((p) => (
              <div
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/60 px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-bold text-zinc-100">{p.name}</span>
                  <span className="shrink-0 text-zinc-400">({p.grade}조)</span>
                </div>
                {p.cockSubmitted ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-emerald-400">
                      제출 완료 ({p.cockQuantity}개 · {p.cockSubmittedAt})
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCancelCockSubmission(p.id)}
                      className="shrink-0 whitespace-nowrap rounded border border-rose-400/40 bg-rose-500/20 px-2 py-0.5 text-xs font-bold text-rose-200 transition hover:bg-rose-500/35"
                    >
                      제출 취소
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleSubmitCockAndMoveToActive(p.id, 2)}
                    className="shrink-0 whitespace-nowrap rounded bg-emerald-500 px-2 py-0.5 text-xs font-bold text-zinc-950 hover:bg-emerald-400"
                  >
                    콕 제출 처리
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </Modal>

      {/* 멤버 바꾸기(개별 슬롯 수동 교체) 모달 */}
      <Modal
        isOpen={swapTarget !== null}
        onClose={() => setSwapTarget(null)}
        title="선수현황 대기 인원으로 멤버 교체"
        size="2xl"
      >
        <div className="space-y-3 text-sm">
          {swapModalEvaluation?.oldPlayer ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 px-3 py-2 text-xs">
              <span className="text-zinc-300">
                교체 대상:{" "}
                <strong className="text-white">
                  {swapModalEvaluation.oldPlayer.name}
                </strong>{" "}
                ({swapModalEvaluation.oldPlayer.grade}조 · ELO{" "}
                {Math.round(swapModalEvaluation.oldPlayer.eloScore)})
              </span>
              <span className="font-semibold text-emerald-300">
                레이팅 부합순(팀 편차 최소순) 정렬
              </span>
            </div>
          ) : (
            <p className="text-xs text-zinc-400">
              선수현황에 남아 있는 대기 인원 중 교체할 선수를 선택하세요.
              (레이팅 부합순 정렬)
            </p>
          )}
          {!swapModalEvaluation ||
          swapModalEvaluation.candidates.length === 0 ? (
            <div className="py-6 text-center text-xs text-zinc-500">
              선수현황에 교체 가능한 대기 선수가 없습니다.
            </div>
          ) : (
            <div className="max-h-[52dvh] space-y-2 overflow-y-auto pr-1 sm:max-h-[58dvh]">
              {swapModalEvaluation.candidates.map((entry, idx) => {
                const {
                  candidate,
                  isMixed,
                  isBalancedGender,
                  projectedTeamDiff,
                  isPreferredPartner,
                } = entry;

                const diffBadgeClass =
                  projectedTeamDiff <= 30
                    ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/35"
                    : projectedTeamDiff <= 80
                      ? "bg-sky-500/20 text-sky-300"
                      : "bg-zinc-800 text-zinc-300";

                return (
                  <PlayerBlock
                    key={candidate.id}
                    player={candidate}
                    compact
                    stackActions
                    actions={
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        {idx === 0 && isBalancedGender && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-amber-400/25 px-1.5 py-0.5 text-[11px] font-extrabold text-amber-200">
                            최적
                          </span>
                        )}
                        <span
                          className={`shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-bold ${diffBadgeClass}`}
                        >
                          {isMixed ? "보정 " : ""}팀 편차 {projectedTeamDiff}점
                        </span>
                        {isPreferredPartner && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-indigo-500/25 px-1.5 py-0.5 text-[11px] font-bold text-indigo-200">
                            🤝 파트너
                          </span>
                        )}
                        {!isBalancedGender && (
                          <span className="shrink-0 whitespace-nowrap rounded bg-rose-500/20 px-1.5 py-0.5 text-[11px] font-bold text-rose-300">
                            성별 3:1
                          </span>
                        )}
                        <span className="shrink-0 whitespace-nowrap rounded bg-emerald-500/20 px-1.5 py-0.5 text-xs font-bold text-emerald-300">
                          선수현황 대기
                        </span>
                        <button
                          type="button"
                          onClick={() => handleReplaceMember(candidate.id)}
                          className="shrink-0 whitespace-nowrap rounded-md bg-[#5a9cf8] px-2.5 py-1 text-xs font-bold text-white hover:bg-[#488be8]"
                        >
                          이 선수로 교체
                        </button>
                      </div>
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      </Modal>

      {/* 게스트 즉석 등록 모달 */}
      <Modal
        isOpen={isGuestModalOpen}
        onClose={() => setIsGuestModalOpen(false)}
        title="게스트 즉석 등록"
      >
        <form onSubmit={handleRegisterGuest} className="space-y-4 text-sm">
          <div>
            <label
              htmlFor="guest-name-input"
              className="mb-1 block font-semibold text-zinc-300"
            >
              게스트 이름 (또는 별칭)
            </label>
            <input
              id="guest-name-input"
              type="text"
              required
              placeholder="예: 홍길동(게스트)"
              value={guestForm.name}
              onChange={(e) =>
                setGuestForm((prev) => ({ ...prev, name: e.target.value }))
              }
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-[#5a9cf8]"
            />
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div>
              <label
                htmlFor="guest-gender-select"
                className="mb-1 block font-semibold text-zinc-300"
              >
                성별
              </label>
              <select
                id="guest-gender-select"
                value={guestForm.gender}
                onChange={(e) =>
                  setGuestForm((prev) => ({
                    ...prev,
                    gender: e.target.value as Gender,
                  }))
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-zinc-100 outline-none"
              >
                <option value="MALE">남성</option>
                <option value="FEMALE">여성</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="guest-grade-select"
                className="mb-1 block font-semibold text-zinc-300"
              >
                급수 (S~G)
              </label>
              <select
                id="guest-grade-select"
                value={guestForm.grade}
                onChange={(e) =>
                  setGuestForm((prev) => ({
                    ...prev,
                    grade: e.target.value as Grade,
                  }))
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-zinc-100 outline-none"
              >
                {(["S", "A", "B", "C", "D", "E", "F", "G"] as const).map(
                  (g) => (
                    <option key={g} value={g}>
                      {g}조
                    </option>
                  )
                )}
              </select>
            </div>

            <div>
              <label
                htmlFor="guest-age-select"
                className="mb-1 block font-semibold text-zinc-300"
              >
                연령대
              </label>
              <select
                id="guest-age-select"
                value={guestForm.ageGroup}
                onChange={(e) =>
                  setGuestForm((prev) => ({
                    ...prev,
                    ageGroup: e.target.value as AgeGroup,
                  }))
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-2 text-zinc-100 outline-none"
              >
                <option value="UNDER_10">10대 미만</option>
                <option value="20S">20대</option>
                <option value="30S">30대</option>
                <option value="40S">40대</option>
                <option value="50S">50대</option>
                <option value="60S">60대</option>
                <option value="OVER_70">70대 이상</option>
              </select>
            </div>
          </div>

          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setIsGuestModalOpen(false)}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
            >
              취소
            </button>
            <button
              type="submit"
              className="rounded-lg bg-[#5a9cf8] px-4 py-2 text-xs font-bold text-white hover:bg-[#488be8]"
            >
              참석예정자에 게스트 추가
            </button>
          </div>
        </form>
      </Modal>

      {/* 회원 참석예정자 추가 모달 (검색 + 넓은 크기) */}
      <Modal
        isOpen={isAddMemberModalOpen}
        onClose={() => {
          setIsAddMemberModalOpen(false);
          setAddMemberSearch("");
        }}
        title={`모임 회원 참석예정자 추가 (미참석 ${unaddedClubMembers.length}명)`}
        size="4xl"
      >
        <div className="space-y-4">
          <search>
            <label htmlFor="add-member-search-input" className="sr-only">
              참석예정자로 추가할 회원 검색
            </label>
            <div className="relative">
              <input
                id="add-member-search-input"
                type="search"
                value={addMemberSearch}
                onChange={(e) => setAddMemberSearch(e.target.value)}
                placeholder="회원 이름, 닉네임 또는 급수(예: S조, A조) 검색..."
                className="w-full rounded-xl border border-zinc-700 bg-zinc-900 py-2.5 pr-9 pl-4 text-sm text-zinc-100 outline-none transition focus:border-[#5a9cf8]"
              />
              {addMemberSearch && (
                <button
                  type="button"
                  onClick={() => setAddMemberSearch("")}
                  aria-label="검색어 지우기"
                  className="absolute top-1/2 right-3 -translate-y-1/2 text-xs text-zinc-400 hover:text-zinc-200"
                >
                  ✕
                </button>
              )}
            </div>
          </search>

          {(() => {
            const kw = addMemberSearch.trim().toLowerCase();
            const filteredMembers = kw
              ? unaddedClubMembers.filter(
                (m) =>
                  m.name.toLowerCase().includes(kw) ||
                  m.nickname.toLowerCase().includes(kw) ||
                  `${m.grade}조`.toLowerCase().includes(kw)
              )
              : unaddedClubMembers;

            if (filteredMembers.length === 0) {
              return (
                <div className="rounded-xl border border-dashed border-zinc-800 py-12 text-center text-sm text-zinc-500">
                  {unaddedClubMembers.length === 0
                    ? "모든 모임 회원이 이미 참석예정자(또는 경기)에 추가되어 있습니다."
                    : "검색어와 일치하는 회원이 없습니다."}
                </div>
              );
            }

            return (
              <div className="grid max-h-[58vh] grid-cols-1 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-2">
                {filteredMembers.map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/75 px-3.5 py-2.5 text-sm"
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span className="max-w-full truncate font-bold text-white">{m.name}</span>
                      <GenderBadge
                        gender={m.gender}
                        grade={m.grade}
                        ageGroup={m.ageGroup}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddClubMemberToSession(m.id)}
                      className="shrink-0 whitespace-nowrap rounded-lg bg-[#5a9cf8] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#488be8]"
                    >
                      + 참석예정 추가
                    </button>
                  </div>
                ))}
              </div>
            );
          })()}
        </div>
      </Modal>

      {/* 경기 진행 중 프로필(희망 파트너 지정 · 기피 인원 설정) 모달 - PC/태블릿에서도 넓게 보이도록 size="4xl" 적용 */}
      <Modal
        isOpen={isProfileModalOpen}
        onClose={() => setIsProfileModalOpen(false)}
        title="👤 프로필 · 희망 파트너(2명) 및 기피 인원(3명) 설정"
        size="4xl"
      >
        <div className="max-h-[80vh] overflow-x-hidden overflow-y-auto pr-1">
          <ProfileSection
            members={profileModalMembers}
            externalPreferencesMap={preferencesMap}
            onUpdateMemberProfile={(memberId, updates) => {
              const targetGuest = players.find(
                (p) => p.isGuest && p.id === memberId
              );
              const nextGrade = updates.grade;

              if (targetGuest) {
                const nextPlayers = players.map((p) =>
                  p.id === memberId && p.isGuest
                    ? {
                        ...p,
                        name: updates.name ?? p.name,
                        nickname: updates.nickname ?? p.nickname,
                        gender: updates.gender ?? p.gender,
                        grade: updates.grade ?? p.grade,
                        ageGroup: updates.ageGroup ?? p.ageGroup,
                        injuryLevel: updates.injuryLevel ?? p.injuryLevel,
                        ...(nextGrade
                          ? {
                              eloScore: resolveEloAfterGradeChange(
                                p.eloScore,
                                nextGrade
                              ),
                            }
                          : {}),
                      }
                    : p
                );
                setPlayers(nextPlayers);
                syncSessionPlayersToHomeMeetup(nextPlayers);
                return;
              }

              if (nextGrade) {
                const targetMember = profileModalMembers.find(
                  (m) => m.id === memberId && !m.isGuest
                );
                const nextEloScore = resolveEloAfterGradeChange(
                  targetMember?.eloScore ??
                    readLocalMemberElos()[String(memberId)],
                  nextGrade
                );
                saveLocalMemberElos(
                  [{ memberId, eloScore: nextEloScore }],
                  true
                );
              }
              setClubMembers((prev) =>
                prev.map((m) =>
                  m.id === memberId
                    ? {
                      ...m,
                      ...updates,
                      ...(nextGrade
                        ? {
                          eloScore: resolveEloAfterGradeChange(
                            m.eloScore,
                            nextGrade
                          ),
                        }
                        : {}),
                      avatarGradient: getAvatarGradientByGender(
                        updates.gender ?? m.gender,
                        m.role
                      ),
                    }
                    : m
                )
              );
              setPlayers((prev) =>
                prev.map((p) =>
                  p.memberId === memberId
                    ? {
                      ...p,
                      name: updates.name ?? p.name,
                      nickname: updates.nickname ?? p.nickname,
                      gender: updates.gender ?? p.gender,
                      grade: updates.grade ?? p.grade,
                      ageGroup: updates.ageGroup ?? p.ageGroup,
                      injuryLevel: updates.injuryLevel ?? p.injuryLevel,
                      ...(nextGrade
                        ? {
                          eloScore: resolveEloAfterGradeChange(
                            p.eloScore,
                            nextGrade
                          ),
                        }
                        : {}),
                    }
                    : p
                )
              );
              fetch("/api/members", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ memberId, ...updates }),
              })
                .then((res) => (res.ok ? res.json() : null))
                .then(
                  (result: { success?: boolean; eloScore?: number } | null) => {
                    if (nextGrade && result?.success) {
                      if (typeof result.eloScore === "number") {
                        const serverElo = Math.max(
                          MIN_ELO_SCORE,
                          Math.round(result.eloScore)
                        );
                        saveLocalMemberElos(
                          [{ memberId, eloScore: serverElo }],
                          false
                        );
                        setClubMembers((prev) =>
                          prev.map((m) =>
                            m.id === memberId
                              ? { ...m, eloScore: serverElo }
                              : m
                          )
                        );
                      }
                      clearPendingMemberEloIds([memberId]);
                    }
                  }
                )
                .catch(() => {
                  // ignore
                });
            }}
            onPreferencesUpdated={(nextMap) => {
              setDbPreferencesMap(
                extractMemberOnlyPreferences(nextMap, guestIdSet)
              );
              setGuestPreferences(
                extractGuestOnlyPreferences(nextMap, guestIdSet)
              );
              if (draftMatch) {
                if (endedCourtContext) {
                  const endedSet = new Set(endedCourtContext.endedPlayerIds);
                  const wOnly = unassignedWaitingPool.filter(
                    (p) => !endedSet.has(p.id)
                  );
                  const cOnly = unassignedWaitingPool.filter((p) =>
                    endedSet.has(p.id)
                  );
                  const refreshedEnded = generateConditionalCourtMixPlan(
                    wOnly,
                    cOnly,
                    {
                      courtNumber: endedCourtContext.courtNumber,
                      preferredType: queueFilter,
                      preferencesMap: nextMap,
                      stepIndex: 0,
                      existingId: draftMatch.id,
                      matchHistory: confirmedMatchHistory,
                      activeEligiblePoolSize,
                      thresholds: hardBlockThresholds,
                      preferMix: true,
                      endedCourtSourceIds: endedSet,
                    }
                  );
                  setEndedCourtContext({
                    ...endedCourtContext,
                    plan: refreshedEnded,
                  });
                  setDraftMatch(refreshedEnded);
                } else if (draftMatch.isReservedMatch || isConditionalMixMode) {
                  const targetCourt =
                    orderedActiveCourtMatches.find(
                      (m) => m.courtNumber === draftMatch.sourceCourtNumber
                    ) ?? orderedActiveCourtMatches[0];
                  const courtPool = targetCourt
                    ? [...targetCourt.teamA, ...targetCourt.teamB]
                        .filter((pid) => !confirmedReservedIds.has(pid))
                        .map((pid) => playerMap.get(pid))
                        .filter((p): p is SessionPlayer => p !== undefined)
                    : courtOrderedPlayers;
                  const refreshedReserved = generateConditionalCourtMixPlan(
                    unassignedWaitingPool,
                    courtPool,
                    {
                      courtNumber:
                        targetCourt?.courtNumber ?? draftMatch.sourceCourtNumber,
                      courtRank: draftMatch.sourceCourtRank ?? 1,
                      preferredType: queueFilter,
                      preferencesMap: nextMap,
                      stepIndex: 0,
                      existingId: draftMatch.id,
                      matchHistory: confirmedMatchHistory,
                      activeEligiblePoolSize,
                      thresholds: hardBlockThresholds,
                      preferMix: true,
                    }
                  );
                  setDraftMatch(refreshedReserved);
                } else {
                  const refreshedAuto = generateAutoMatchDraft(
                    unassignedWaitingPool,
                    queueFilter,
                    nextMap,
                    0,
                    confirmedMatchHistory,
                    activeEligiblePoolSize,
                    hardBlockThresholds
                  );
                  setDraftMatch(refreshedAuto);
                }
              }
            }}
          />
        </div>
      </Modal>

      {/* [명세 3번 & 4번] 매칭 결정 로그(90일 보존) 조회 및 동적 하드블록 임계값(12명/8명) 설정 모달 */}
      <Modal
        isOpen={isDecisionLogModalOpen}
        onClose={() => setIsDecisionLogModalOpen(false)}
        title="📋 매칭 결정 로그 (90일 보존) · 동적 하드블록 임계값 설정"
        size="4xl"
      >
        <div className="space-y-4 text-xs">
          {/* 클럽 설정: 대기 풀 인원수에 따른 최근 동반자 하드블록 동적 완화 임계값 (기본 12명, 8명) */}
          <div className="rounded-xl border border-indigo-400/35 bg-indigo-500/10 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-extrabold text-indigo-200">
                  ⚙️ 소규모 정모 동반자 하드블록 동적 완화 임계값 설정
                </p>
                <p className="mt-0.5 text-xs text-indigo-200/80">
                  현재 대기+휴식 매칭 가능 인원:{" "}
                  <strong className="text-white">
                    {activeEligiblePoolSize}명
                  </strong>{" "}
                  → 현재 적용 기준:{" "}
                  <strong className="text-amber-300">
                    {currentDynamicHardBlockGap === 2
                      ? "직전 2경기 이내 하드블록 (gap ≤ 2)"
                      : currentDynamicHardBlockGap === 1
                        ? "직전 1경기 이내로 하드블록 자동 축소 (gap ≤ 1)"
                        : "하드블록 완전 해제 · 소프트 페널티만 적용"}
                  </strong>
                </p>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-lg border border-zinc-800 bg-zinc-900/80 p-2.5">
                <label
                  htmlFor="reduce-hardblock-input"
                  className="block text-xs font-bold text-zinc-300"
                >
                  1경기 하드블록 축소 기준 인원 (기본 12명 미만)
                </label>
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    id="reduce-hardblock-input"
                    type="number"
                    min={5}
                    max={30}
                    value={hardBlockThresholds.reduceToOneGameBelow}
                    onChange={(e) => {
                      const val = Math.max(5, Number(e.target.value) || 12);
                      setHardBlockThresholds((prev) => ({
                        ...prev,
                        reduceToOneGameBelow: val,
                      }));
                    }}
                    className="w-20 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs font-bold text-white"
                  />
                  <span className="text-xs text-zinc-400">
                    명 미만이면 직전 2경기 → 1경기로 축소
                  </span>
                </div>
              </div>

              <div className="rounded-lg border border-zinc-800 bg-zinc-900/80 p-2.5">
                <label
                  htmlFor="disable-hardblock-input"
                  className="block text-xs font-bold text-zinc-300"
                >
                  하드블록 완전 해제 기준 인원 (기본 8명 미만)
                </label>
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    id="disable-hardblock-input"
                    type="number"
                    min={4}
                    max={20}
                    value={hardBlockThresholds.disableBelow}
                    onChange={(e) => {
                      const val = Math.max(4, Number(e.target.value) || 8);
                      setHardBlockThresholds((prev) => ({
                        ...prev,
                        disableBelow: val,
                      }));
                    }}
                    className="w-20 rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-xs font-bold text-white"
                  />
                  <span className="text-xs text-zinc-400">
                    명 미만이면 하드블록 완전 해제 (소프트 페널티만 적용)
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* 90일 보존 매칭 결정 로그 목록 */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <h3 className="text-sm font-bold text-white">
                매칭 결정 감사 로그 ({decisionLogs.length}건 · 90일 보존)
              </h3>
              <span className="text-xs text-zinc-400">
                최저 비용 대비 상위 10% 근접 후보군 가중 무작위 샘플링 기록
              </span>
            </div>

            {decisionLogs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-800 py-8 text-center text-zinc-500">
                아직 기록된 매칭 결정 로그가 없습니다. ⚡ 자동매칭 또는 🔄 멤버
                바꾸기를 실행하면 랜덤 시드와 상위 후보군 비용 내역이 자동
                기록됩니다.
              </div>
            ) : (
              <div className="max-h-[52vh] space-y-3 overflow-y-auto pr-1">
                {decisionLogs.map((log) => (
                  <div
                    key={log.id}
                    className="rounded-xl border border-zinc-800 bg-zinc-900/75 p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-indigo-500/20 px-2 py-0.5 text-xs font-bold text-indigo-300">
                          {log.stageLabel}
                        </span>
                        <span className="rounded bg-zinc-800 px-2 py-0.5 text-xs font-mono text-amber-300">
                          Seed #{log.randomSeed}
                        </span>
                        <span className="text-xs text-zinc-400">
                          대기풀 {log.activeEligiblePoolSize}명 · 하드블록 gap ≤{" "}
                          {log.appliedHardBlockGap}
                          {log.appliedSpreadLimit
                            ? ` · 허용폭 ${log.appliedSpreadLimit}점`
                            : ""}
                        </span>
                      </div>
                      <span className="text-xs text-zinc-400">
                        {log.createdAt} (90일 보존)
                      </span>
                    </div>

                    <p className="mt-2 text-xs font-bold text-emerald-300">
                      ✅ 최종 선택: {log.selectedSummary}
                    </p>

                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full text-left text-xs text-zinc-300">
                        <thead className="border-b border-zinc-800 text-zinc-400">
                          <tr>
                            <th className="py-1 pr-2">순위</th>
                            <th className="py-1 pr-2">A팀 vs B팀 구성</th>
                            <th className="py-1 pr-2">총 비용</th>
                            <th className="py-1 pr-2">팀편차(1:1)</th>
                            <th className="py-1 pr-2">개인편차(1:1)</th>
                            <th className="py-1 pr-2">동반페널티</th>
                            <th className="py-1 pr-2">대기순(×10)</th>
                            <th className="py-1 pr-2">파트너가점</th>
                            <th className="py-1">샘플링 확률</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-800/60">
                          {log.nearOptimalCandidates.map((cand) => (
                            <tr key={cand.rank}>
                              <td className="py-1 pr-2 font-bold text-zinc-400">
                                #{cand.rank}
                              </td>
                              <td className="py-1 pr-2 font-semibold text-white">
                                [{cand.teamANames.join("·")}] vs [
                                {cand.teamBNames.join("·")}]
                              </td>
                              <td className="py-1 pr-2 font-bold text-sky-300">
                                {cand.totalCost}점
                              </td>
                              <td className="py-1 pr-2">{cand.teamDiff}점</td>
                              <td className="py-1 pr-2">
                                {cand.groupSpread}점
                              </td>
                              <td className="py-1 pr-2 text-amber-300">
                                +{cand.softCoPlayerPenalty}점
                              </td>
                              <td className="py-1 pr-2">
                                +{cand.waitPriorityCost}점
                              </td>
                              <td className="py-1 pr-2 text-emerald-300">
                                {cand.partnerBonus}점
                              </td>
                              <td className="py-1 font-bold text-indigo-300">
                                {cand.selectionProbabilityPct}%
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* 경기 운영 종료 · 참가자 승률 순위 및 전적(몇승 몇패) 결산 모달 */}
      <Modal
        isOpen={isEndSessionModalOpen}
        onClose={() => setIsEndSessionModalOpen(false)}
        title={`🏆 ${meetup.title} 경기 운영 종료 · 참가자 승률 순위 결산`}
        size="4xl"
      >
        <div className="space-y-4">
          {/* 상단 정모 운영 요약 카드 */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-3 text-center">
              <p className="text-xs font-medium text-zinc-400">
                총 참가 인원
              </p>
              <p className="mt-1 text-lg font-extrabold text-white">
                {sessionSummaryStats.totalParticipants}명
              </p>
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-3 text-center">
              <p className="text-xs font-medium text-zinc-400">
                완료된 총 코트 경기
              </p>
              <p className="mt-1 text-lg font-extrabold text-sky-300">
                {sessionSummaryStats.completedCourtGames}게임
              </p>
            </div>
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 p-3 text-center">
              <p className="text-xs font-medium text-zinc-400">
                게임 출전 인원
              </p>
              <p className="mt-1 text-lg font-extrabold text-emerald-300">
                {sessionSummaryStats.playedMemberCount}명
              </p>
            </div>
            <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-center">
              <p className="text-xs font-medium text-amber-300">
                오늘의 승률 1위 MVP
              </p>
              <p className="mt-1 truncate text-sm font-extrabold text-amber-200">
                {sessionSummaryStats.topPlayer
                  ? `🥇 ${sessionSummaryStats.topPlayer.player.name} (${sessionSummaryStats.topPlayer.winRate.toFixed(1)}%)`
                  : "진행 기록 없음"}
              </p>
            </div>
          </div>

          {/* 참가자 승률 순위 리스트 헤더 */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800/90 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-400">
            <span>
              정렬 기준:{" "}
              <strong className="text-zinc-200">
                승률(%) 높은 순 → 다승(승수 많은 순) → 패수 적은 순 → 총 경기 수
                → ELO 점수
              </strong>
            </span>
            <span>총 {sessionWinRateRankings.length}명</span>
          </div>

          {/* 참가자 승률 순위 명단 */}
          <div className="max-h-[55vh] space-y-2 overflow-y-auto pr-1">
            {sessionWinRateRankings.map(
              ({ player: p, rank, decidedGames, winRate, eloDiff }, idx) => {
                const isFemale = p.gender === "FEMALE";
                const hasPlayed = decidedGames > 0 || p.totalGameCount > 0;
                const drawOrNoResultGames = Math.max(
                  0,
                  p.totalGameCount - decidedGames
                );

                return (
                  <div
                    key={p.id}
                    className={`flex flex-col justify-between gap-3 rounded-xl border px-3.5 py-3 transition sm:flex-row sm:items-center ${idx === 0 && hasPlayed
                        ? "border-amber-400/50 bg-amber-500/10"
                        : isFemale
                          ? "border-pink-400/30 bg-pink-500/10"
                          : "border-sky-400/30 bg-sky-500/10"
                      }`}
                  >
                    {/* 좌측: 순위 + 이름/급수/성별 정보 */}
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className={`flex h-9 w-12 shrink-0 items-center justify-center rounded-lg text-xs font-extrabold ${rank === 1 && hasPlayed
                            ? "bg-amber-400 text-zinc-950 shadow-sm"
                            : rank === 2 && hasPlayed
                              ? "bg-zinc-300 text-zinc-950"
                              : rank === 3 && hasPlayed
                                ? "bg-amber-700/80 text-amber-100"
                                : "bg-zinc-800 text-zinc-300"
                          }`}
                      >
                        {rank === 1 && hasPlayed
                          ? "🥇 1위"
                          : rank === 2 && hasPlayed
                            ? "🥈 2위"
                            : rank === 3 && hasPlayed
                              ? "🥉 3위"
                              : `${rank}위`}
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-bold text-white">
                            {p.name}
                          </span>
                          {p.nickname && p.nickname !== p.name && (
                            <span className="text-xs text-zinc-400">
                              ({p.nickname})
                            </span>
                          )}
                          <span
                            className={`rounded px-1.5 py-0.5 text-xs font-bold ${isFemale
                                ? "bg-pink-400/25 text-pink-200"
                                : "bg-sky-400/25 text-sky-200"
                              }`}
                          >
                            {isFemale ? "여" : "남"} · {p.grade}조
                          </span>
                          {p.isGuest && (
                            <span className="rounded bg-amber-500/25 px-1.5 py-0.5 text-xs font-bold text-amber-300">
                              게스트
                            </span>
                          )}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-300">
                          <span>
                            최종 ELO{" "}
                            <strong className="text-white">
                              {Math.round(p.eloScore)}점
                            </strong>
                          </span>
                          <span
                            className={`font-bold ${eloDiff > 0
                                ? "text-emerald-300"
                                : eloDiff < 0
                                  ? "text-rose-300"
                                  : "text-zinc-400"
                              }`}
                          >
                            ({eloDiff > 0 ? `+${eloDiff}` : eloDiff}점)
                          </span>
                          <span className="text-zinc-500">·</span>
                          <span>총 {p.totalGameCount}게임 출전</span>
                        </div>
                      </div>
                    </div>

                    {/* 우측: 몇승 몇패 전적 배지 + 승률(%) 게이지 */}
                    <div className="flex flex-wrap items-center justify-between gap-3 sm:justify-end">
                      {/* 몇승 몇패 명확 표기 */}
                      <div className="flex items-center gap-1.5 rounded-lg border border-zinc-700/80 bg-zinc-950/75 px-3 py-1.5 text-xs">
                        <span className="font-extrabold text-emerald-300">
                          {p.wins}승
                        </span>
                        <span className="text-zinc-600">/</span>
                        <span className="font-extrabold text-rose-300">
                          {p.losses}패
                        </span>
                        {drawOrNoResultGames > 0 && (
                          <>
                            <span className="text-zinc-600">·</span>
                            <span className="text-xs font-semibold text-zinc-400">
                              미입력 {drawOrNoResultGames}G
                            </span>
                          </>
                        )}
                      </div>

                      {/* 승률 수치 및 미니 프로그레스 바 */}
                      <div className="w-28 text-right">
                        <div className="flex items-baseline justify-end gap-1">
                          <span className="text-xs text-zinc-400">승률</span>
                          <span
                            className={`text-sm font-extrabold ${!hasPlayed
                                ? "text-zinc-400"
                                : winRate >= 60
                                  ? "text-amber-300"
                                  : winRate >= 50
                                    ? "text-emerald-300"
                                    : "text-sky-200"
                              }`}
                          >
                            {winRate.toFixed(1)}%
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                          <div
                            className={`h-full rounded-full transition-all ${winRate >= 60
                                ? "bg-amber-400"
                                : winRate >= 50
                                  ? "bg-emerald-400"
                                  : "bg-[#5a9cf8]"
                              }`}
                            style={{
                              width: `${Math.min(100, Math.max(0, winRate))}%`,
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                );
              }
            )}
          </div>

          {/* 하단 액션 버튼 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 pt-3">
            <p className="text-xs text-zinc-400">
              경기 결과를 확인한 후 계속 운영하거나 정모 운영을 종료하고 홈으로
              이동할 수 있습니다.
            </p>
            <div className="flex w-full flex-wrap justify-end gap-2 sm:w-auto">
              <button
                type="button"
                onClick={() => setIsEndSessionModalOpen(false)}
                className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-800 px-4 py-2 text-xs font-semibold text-zinc-200 transition hover:bg-zinc-700"
              >
                계속 운영하기 (닫기)
              </button>
              <button
                type="button"
                onClick={() => void handleFinalizeAndGoHome()}
                className="shrink-0 whitespace-nowrap rounded-lg bg-rose-600 px-4 py-2 text-xs font-bold text-white transition hover:bg-rose-500"
              >
                🏠 경기 운영 최종 종료 (홈으로)
              </button>
            </div>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default function SessionMatchPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#0d0f14] text-sm text-zinc-400">
          경기 진행 현황판을 불러오는 중입니다...
        </div>
      }
    >
      <SessionMatchContent />
    </Suspense>
  );
}
