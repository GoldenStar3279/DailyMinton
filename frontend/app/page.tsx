"use client";

import { useRouter } from "next/navigation";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GenderBadge } from "@/components/common/GenderBadge";
import { Modal } from "@/components/common/Modal";
import { MeetupScheduleSection } from "@/components/features/home/MeetupScheduleSection";
import { MemberListSection } from "@/components/features/home/MemberListSection";
import { MemberManagementSection } from "@/components/features/home/MemberManagementSection";
import { MonthlyRankingSection } from "@/components/features/home/MonthlyRankingSection";
import { ProfileSection } from "@/components/features/home/ProfileSection";
import {
  clearPendingMemberEloIds,
  getAgeGroupBonus,
  getAvatarGradientByGender,
  GRADE_BASE_ELO,
  mergeMembersWithDbElos,
  MIN_ELO_SCORE,
  readLocalMemberElos,
  resolveEloAfterGradeChange,
  saveLocalMemberElos,
} from "@/data/membersData";
import type {
  AgeGroup,
  Gender,
  Grade,
  InjuryLevel,
  MeetupScheduleDto,
  MemberDto,
} from "@/types/home";
import {
  pruneCancelledParticipantsFromSnapshot,
  type PruneSessionParticipantsOptions,
} from "@/utils/matchingEngine";
import {
  getKstNowParts,
  matchesMemberSearchKeyword,
} from "@/utils/monthlyRanking";

function syncHomeRosterToLocalSessionStorage(
  meetupId: number,
  options: PruneSessionParticipantsOptions
) {
  if (typeof window === "undefined") return;
  try {
    const sessionKey = `dailyminton_session_state_${meetupId}`;
    const rawSession = localStorage.getItem(sessionKey);
    if (!rawSession) return;
    const parsed = JSON.parse(rawSession) as Record<string, unknown>;
    const { nextState, changed } = pruneCancelledParticipantsFromSnapshot(
      parsed as Parameters<typeof pruneCancelledParticipantsFromSnapshot>[0],
      options
    );
    if (changed) {
      localStorage.setItem(sessionKey, JSON.stringify(nextState));
    }
  } catch {
    // ignore
  }
}

type MainTabType = "홈" | "랭킹" | "회원관리" | "프로필";
type RankingSubTab = "OVERALL" | "MONTHLY";

export default function HomePage() {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<MainTabType>("홈");
  const [rankingSubTab, setRankingSubTab] = useState<RankingSubTab>("OVERALL");
  const [rankingSearchInput, setRankingSearchInput] = useState("");
  const [appliedRankingSearch, setAppliedRankingSearch] = useState("");
  const [isAdmin, setIsAdmin] = useState(true);
  const [meetups, setMeetups] = useState<MeetupScheduleDto[]>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = sessionStorage.getItem("dailyminton_meetups");
        if (saved) {
          const parsed = JSON.parse(saved) as MeetupScheduleDto[];
          if (Array.isArray(parsed)) {
            return parsed;
          }
        }
      } catch {
        // ignore
      }
    }
    return [];
  });
  const meetupsRef = useRef<MeetupScheduleDto[]>(meetups);
  const [members, setMembers] = useState<MemberDto[]>([]);

  // 신입 회원 추가 모달 상태
  const [isNewMemberModalOpen, setIsNewMemberModalOpen] = useState(false);
  const joinDateInputRef = useRef<HTMLInputElement | null>(null);
  const [newMemberForm, setNewMemberForm] = useState({
    name: "",
    nickname: "",
    gender: "MALE" as Gender,
    grade: "F" as Grade,
    ageGroup: "30S" as AgeGroup,
    joinedAt: "2026-11-18",
    bio: "안녕하세요! 데일리민턴 신입 회원입니다.",
  });

  useEffect(() => {
    meetupsRef.current = meetups;
  }, [meetups]);

  const updateMeetupsWithStorage = useCallback(
    (updater: (prev: MeetupScheduleDto[]) => MeetupScheduleDto[]) => {
      let base = meetupsRef.current;
      if (base.length === 0 && typeof window !== "undefined") {
        try {
          const saved = sessionStorage.getItem("dailyminton_meetups");
          if (saved) {
            const parsed = JSON.parse(saved) as MeetupScheduleDto[];
            if (Array.isArray(parsed)) base = parsed;
          }
        } catch {
          // ignore
        }
      }
      const next = updater(base);
      meetupsRef.current = next;
      setMeetups(next);
      try {
        sessionStorage.setItem("dailyminton_meetups", JSON.stringify(next));
      } catch {
        // ignore
      }
    },
    []
  );

  // 경기 진행 현황판 등에서 변경된 정모 참가자(회원 + 게스트) 및 최종 ELO 점수를 홈 화면 복귀 시 즉시 동기화
  useEffect(() => {
    const syncFromStorage = () => {
      try {
        const saved = sessionStorage.getItem("dailyminton_meetups");
        if (saved) {
          const parsed = JSON.parse(saved) as MeetupScheduleDto[];
          if (Array.isArray(parsed) && parsed.length > 0) {
            meetupsRef.current = parsed;
            setMeetups(parsed);
          }
        }
      } catch {
        // ignore
      }

      const eloMap = readLocalMemberElos();
      if (Object.keys(eloMap).length > 0) {
        setMembers((prev) =>
          prev.map((m) => {
            const savedElo = eloMap[String(m.id)];
            return typeof savedElo === "number"
              ? { ...m, eloScore: Math.max(MIN_ELO_SCORE, savedElo) }
              : m;
          })
        );
      }
    };
    syncFromStorage();
    window.addEventListener("focus", syncFromStorage);
    window.addEventListener("pageshow", syncFromStorage);
    return () => {
      window.removeEventListener("focus", syncFromStorage);
      window.removeEventListener("pageshow", syncFromStorage);
    };
  }, []);

  // PostgreSQL(dailyminton/Supabase DB) 실시간 회원 및 정모 일정 동기화
  const fetchMeetupsFromDb = useCallback(() => {
    fetch("/api/meetups", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: { source?: string; meetups?: MeetupScheduleDto[] } | null
        ) => {
          if (data?.source === "db" && Array.isArray(data.meetups)) {
            const now = Date.now();
            const mergedMeetups = data.meetups.map((dbMeetup) => {
              try {
                const localTs = Number(
                  sessionStorage.getItem(
                    `dailyminton_meetup_local_ts_${dbMeetup.id}`
                  ) || 0
                );
                if (now - localTs < 5000) {
                  const cachedRaw = sessionStorage.getItem(
                    `dailyminton_meetup_${dbMeetup.id}`
                  );
                  if (cachedRaw) {
                    const cached = JSON.parse(cachedRaw) as MeetupScheduleDto;
                    if (cached && cached.id === dbMeetup.id) {
                      return cached;
                    }
                  }
                }
              } catch {
                // ignore
              }
              return dbMeetup;
            });
            meetupsRef.current = mergedMeetups;
            setMeetups(mergedMeetups);
            try {
              sessionStorage.setItem(
                "dailyminton_meetups",
                JSON.stringify(mergedMeetups)
              );
              mergedMeetups.forEach((m) => {
                sessionStorage.setItem(
                  `dailyminton_meetup_${m.id}`,
                  JSON.stringify(m)
                );
              });
            } catch {
              // ignore
            }
          }
        }
      )
      .catch(() => {
        // DB 연결 실패 시 로컬 상태 유지
      });
  }, []);

  const fetchMembersFromDb = useCallback(() => {
    fetch("/api/members", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: MemberDto[] | null) => {
        if (Array.isArray(data) && data.length > 0) {
          setMembers(mergeMembersWithDbElos(data));
        }
      })
      .catch(() => {
        // DB 연결 실패 시 기본 시드 유지
      });
  }, []);

  useEffect(() => {
    fetchMembersFromDb();
    fetchMeetupsFromDb();

    const handleFocusRefresh = () => {
      fetchMembersFromDb();
      fetchMeetupsFromDb();
    };
    window.addEventListener("focus", handleFocusRefresh);

    return () => {
      window.removeEventListener("focus", handleFocusRefresh);
    };
  }, [fetchMembersFromDb, fetchMeetupsFromDb]);

  const handleAddMeetup = useCallback(
    (newMeetup: Omit<MeetupScheduleDto, "id">) => {
      const tempId = Date.now();
      updateMeetupsWithStorage((prev) => [
        ...prev,
        {
          ...newMeetup,
          id: tempId,
        },
      ]);

      fetch("/api/meetups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newMeetup),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then(
          (
            data: { success?: boolean; meetup?: MeetupScheduleDto } | null
          ) => {
            if (data?.success && data.meetup) {
              const savedMeetup = data.meetup;
              updateMeetupsWithStorage((prev) =>
                prev.map((m) => (m.id === tempId ? savedMeetup : m))
              );
            }
          }
        )
        .catch(() => {
          // ignore
        });
    },
    [updateMeetupsWithStorage]
  );

  const handleUpdateMeetup = useCallback(
    (
      meetupId: number,
      updated: {
        title: string;
        selectedDate: string;
        badgeDay: string;
        badgeTime: string;
        dateTimeText: string;
        location: string;
        feeText: string;
        maxParticipants: number;
        availableCourtCount: number;
        plannedCourts: number[];
        thumbnailTheme: "gymWindow" | "nightCourt";
      }
    ) => {
      updateMeetupsWithStorage((prev) =>
        prev.map((m) => {
          if (m.id !== meetupId) return m;
          const nextMeetup = { ...m, ...updated };
          try {
            sessionStorage.setItem(
              `dailyminton_meetup_${meetupId}`,
              JSON.stringify(nextMeetup)
            );
          } catch {
            // ignore
          }
          return nextMeetup;
        })
      );

      fetch("/api/meetups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_info",
          meetupId,
          ...updated,
        }),
      }).catch(() => {
        // ignore
      });
    },
    [updateMeetupsWithStorage]
  );

  const handleToggleJoin = useCallback(
    (meetupId: number) => {
      const myMemberId = 3; // 기본 로그인 사용자(한태호)
      let syncedNextIds: number[] | null = null;
      let cancelledSelf = false;

      updateMeetupsWithStorage((prev) =>
        prev.map((m) => {
          if (m.id !== meetupId) return m;
          const currentIds = m.participantIds || [];
          const guestCount = m.guests?.length || 0;
          const alreadyIn = currentIds.includes(myMemberId);

          let nextMeetup: MeetupScheduleDto;
          if (m.isJoined || alreadyIn) {
            const nextIds = currentIds.filter((id) => id !== myMemberId);
            syncedNextIds = nextIds;
            cancelledSelf = true;
            nextMeetup = {
              ...m,
              isJoined: false,
              participantIds: nextIds,
              currentParticipants: nextIds.length + guestCount,
              participantAvatars: m.participantAvatars.slice(0, -1),
            };
          } else {
            if (currentIds.length + guestCount >= m.maxParticipants) return m;
            const nextIds = [...currentIds, myMemberId];
            syncedNextIds = nextIds;
            cancelledSelf = false;
            nextMeetup = {
              ...m,
              isJoined: true,
              participantIds: nextIds,
              currentParticipants: nextIds.length + guestCount,
              participantAvatars: [
                ...m.participantAvatars,
                "linear-gradient(135deg, #3b82f6 0%, #1d4ed8 100%)",
              ],
            };
          }
          try {
            sessionStorage.setItem(
              `dailyminton_meetup_${meetupId}`,
              JSON.stringify(nextMeetup)
            );
            sessionStorage.setItem(
              `dailyminton_meetup_local_ts_${meetupId}`,
              String(Date.now())
            );
          } catch {
            // ignore
          }
          return nextMeetup;
        })
      );

      if (cancelledSelf) {
        syncHomeRosterToLocalSessionStorage(meetupId, {
          removeMemberId: myMemberId,
        });
      }

      if (syncedNextIds !== null) {
        fetch("/api/meetups", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            action: "sync_session_players",
            meetupId,
            participantIds: syncedNextIds,
          }),
        }).catch(() => {
          // ignore
        });
      }
    },
    [updateMeetupsWithStorage]
  );

  // 정모 참가자 현황 모달에서 특정 회원의 참가 신청/취소 토글
  const handleToggleMemberParticipation = useCallback(
    (meetupId: number, memberId: number) => {
      let syncedNextIds: number[] | null = null;
      let wasCancelled = false;

      updateMeetupsWithStorage((prev) =>
        prev.map((m) => {
          if (m.id !== meetupId) return m;
          const currentIds = m.participantIds || [];
          const guestCount = m.guests?.length || 0;
          const exists = currentIds.includes(memberId);
          if (!exists && currentIds.length + guestCount >= m.maxParticipants) {
            return m;
          }

          wasCancelled = exists;
          const nextIds = exists
            ? currentIds.filter((id) => id !== memberId)
            : [...currentIds, memberId];
          syncedNextIds = nextIds;

          const nextMeetup: MeetupScheduleDto = {
            ...m,
            participantIds: nextIds,
            currentParticipants: nextIds.length + guestCount,
          };
          try {
            sessionStorage.setItem(
              `dailyminton_meetup_${meetupId}`,
              JSON.stringify(nextMeetup)
            );
            sessionStorage.setItem(
              `dailyminton_meetup_local_ts_${meetupId}`,
              String(Date.now())
            );
          } catch {
            // ignore
          }
          return nextMeetup;
        })
      );

      if (wasCancelled) {
        syncHomeRosterToLocalSessionStorage(meetupId, {
          removeMemberId: memberId,
        });
      }

      if (syncedNextIds !== null) {
        fetch("/api/meetups", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          keepalive: true,
          body: JSON.stringify({
            action: "sync_session_players",
            meetupId,
            participantIds: syncedNextIds,
          }),
        }).catch(() => {
          // ignore
        });
      }
    },
    [updateMeetupsWithStorage]
  );

  // 정모 참가자 현황 모달에서 게스트 참가 취소
  const handleRemoveGuestParticipation = useCallback(
    (meetupId: number, guestId: number) => {
      let removedGuestName: string | undefined;
      updateMeetupsWithStorage((prev) =>
        prev.map((m) => {
          if (m.id !== meetupId) return m;
          const targetGuest = (m.guests || []).find((g) => g.id === guestId);
          if (targetGuest) removedGuestName = targetGuest.name;
          const nextGuests = (m.guests || []).filter((g) => g.id !== guestId);
          const nextMeetup: MeetupScheduleDto = {
            ...m,
            guests: nextGuests,
            currentParticipants:
              (m.participantIds?.length || 0) + nextGuests.length,
          };
          try {
            sessionStorage.setItem(
              `dailyminton_meetup_${meetupId}`,
              JSON.stringify(nextMeetup)
            );
            sessionStorage.setItem(
              `dailyminton_meetup_local_ts_${meetupId}`,
              String(Date.now())
            );
          } catch {
            // ignore
          }
          return nextMeetup;
        })
      );

      syncHomeRosterToLocalSessionStorage(meetupId, {
        removeGuestId: guestId,
        removeGuestName: removedGuestName,
      });

      fetch("/api/meetups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          action: "remove_guest",
          meetupId,
          guestId,
        }),
      }).catch(() => {
        // ignore
      });
    },
    [updateMeetupsWithStorage]
  );

  const handleStartMatchSession = useCallback(
    (meetup: MeetupScheduleDto) => {
      try {
        sessionStorage.setItem(
          `dailyminton_meetup_${meetup.id}`,
          JSON.stringify(meetup)
        );
      } catch {
        // ignore
      }

      // 경기 진행 화면 이동 직전 현재 참가자 명단을 DB에 한 번 더 확실히 동기화
      fetch("/api/meetups", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          action: "sync_session_players",
          meetupId: meetup.id,
          participantIds: meetup.participantIds || [],
        }),
      }).catch(() => {
        // ignore
      });

      const query = new URLSearchParams({
        title: meetup.title,
        date: meetup.dateTimeText,
        location: meetup.location,
        fee: meetup.feeText,
        available: String(meetup.availableCourtCount || 6),
        planned: (meetup.plannedCourts || [1, 2, 3, 4]).join(","),
        participants: (meetup.participantIds || []).join(","),
        role: isAdmin ? "admin" : "member",
      });
      router.push(`/session/${meetup.id}?${query.toString()}`);
    },
    [router, isAdmin]
  );

  const handleDeleteMeetup = useCallback(
    (meetupId: number) => {
      updateMeetupsWithStorage((prev) => prev.filter((m) => m.id !== meetupId));
      try {
        sessionStorage.removeItem(`dailyminton_meetup_${meetupId}`);
      } catch {
        // ignore
      }
      fetch(`/api/meetups?id=${meetupId}`, {
        method: "DELETE",
      }).catch(() => {
        // ignore
      });
    },
    [updateMeetupsWithStorage]
  );

  // 모임장이 특정 멤버의 운영진 권한을 부여(ADMIN)하거나 회수(MEMBER)
  const handleToggleStaffRole = useCallback(
    (memberId: number, nextRole: "ADMIN" | "MEMBER") => {
      setMembers((prev) =>
        prev.map((m) =>
          m.id === memberId
            ? {
              ...m,
              role: nextRole,
              avatarEmoji: nextRole === "ADMIN" ? "🔥" : "🏸",
            }
            : m
        )
      );

      fetch("/api/members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberId, role: nextRole }),
      }).catch(() => {
        // ignore
      });
    },
    []
  );

  // 회원관리 또는 프로필 탭에서 회원 성별·급수·연령대·닉네임·인사말 수정 시 UI 및 DB 반영
  const handleUpdateMemberInfo = useCallback(
    (
      memberId: number,
      updates: {
        name?: string;
        nickname?: string;
        gender?: Gender;
        grade?: Grade;
        ageGroup?: AgeGroup;
        injuryLevel?: InjuryLevel;
        bio?: string;
      }
    ) => {
      const targetMember = members.find((m) => m.id === memberId);
      const nextGrade = updates.grade;
      if (nextGrade) {
        const nextEloScore = resolveEloAfterGradeChange(
          targetMember?.eloScore ?? readLocalMemberElos()[String(memberId)],
          nextGrade
        );
        saveLocalMemberElos([{ memberId, eloScore: nextEloScore }], true);
      }

      setMembers((prev) =>
        prev.map((m) => {
          if (m.id !== memberId) return m;
          const nextGender = updates.gender ?? m.gender;
          const resolvedElo = nextGrade
            ? resolveEloAfterGradeChange(m.eloScore, nextGrade)
            : m.eloScore;
          return {
            ...m,
            ...updates,
            ...(nextGrade ? { eloScore: resolvedElo } : {}),
            avatarGradient: getAvatarGradientByGender(nextGender, m.role),
          };
        })
      );

      fetch("/api/members", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberId, ...updates }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((result: { success?: boolean; eloScore?: number } | null) => {
          if (nextGrade && result?.success) {
            if (typeof result.eloScore === "number") {
              const serverElo = Math.max(
                MIN_ELO_SCORE,
                Math.round(result.eloScore)
              );
              saveLocalMemberElos([{ memberId, eloScore: serverElo }], false);
              setMembers((prev) =>
                prev.map((m) =>
                  m.id === memberId ? { ...m, eloScore: serverElo } : m
                )
              );
            }
            clearPendingMemberEloIds([memberId]);
          }
        })
        .catch(() => {
          // ignore
        });
    },
    [members]
  );

  // 모임장이 특정 멤버를 강퇴 처리
  const handleKickMember = useCallback(
    (memberId: number, memberName: string) => {
      if (!window.confirm(`정말 '${memberName}' 회원을 모임에서 강퇴하시겠습니까?`)) {
        return;
      }

      setMembers((prev) => prev.filter((m) => m.id !== memberId));

      fetch(`/api/members?memberId=${memberId}`, {
        method: "DELETE",
      }).catch(() => {
        // ignore
      });
    },
    []
  );

  // 상단 "+ 신입 회원 추가" 모달 제출 처리
  const handleCreateNewMember = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newMemberForm.name.trim();
    if (!trimmedName) return;

    const trimmedNickname = newMemberForm.nickname.trim() || trimmedName;
    const tempId = Date.now();

    const todayDate = getKstNowParts().todayDate;
    const optimisticMember: MemberDto = {
      id: tempId,
      name: trimmedName,
      nickname: trimmedNickname,
      role: "MEMBER",
      gender: newMemberForm.gender,
      grade: newMemberForm.grade,
      ageGroup: newMemberForm.ageGroup,
      bio: newMemberForm.bio.trim() || ".",
      joinedAt: newMemberForm.joinedAt || todayDate,
      eloScore: GRADE_BASE_ELO[newMemberForm.grade],
      avatarGradient: getAvatarGradientByGender(newMemberForm.gender, "MEMBER"),
      avatarEmoji: "🏸",
    };

    setMembers((prev) => [optimisticMember, ...prev]);
    setIsNewMemberModalOpen(false);
    setNewMemberForm({
      name: "",
      nickname: "",
      gender: "MALE",
      grade: "F",
      ageGroup: "30S",
      joinedAt: todayDate,
      bio: "안녕하세요! 데일리민턴 신입 회원입니다.",
    });

    try {
      const res = await fetch("/api/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: optimisticMember.name,
          nickname: optimisticMember.nickname,
          gender: optimisticMember.gender,
          grade: optimisticMember.grade,
          ageGroup: optimisticMember.ageGroup,
          joinedAt: optimisticMember.joinedAt,
          bio: optimisticMember.bio,
        }),
      });
      if (res.ok) {
        const result = (await res.json()) as { id?: number };
        if (result.id) {
          setMembers((prev) =>
            prev.map((m) => (m.id === tempId ? { ...m, id: result.id! } : m))
          );
        }
      }
    } catch {
      // ignore
    }
  };

  const rankedMembers = useMemo(() => {
    const enriched = members.map((member) => {
      const eloScore = Math.max(
        MIN_ELO_SCORE,
        Math.round(member.eloScore ?? GRADE_BASE_ELO[member.grade])
      );
      const ageBonus = getAgeGroupBonus(member.ageGroup);
      return {
        member,
        eloScore,
        ageBonus,
        rankingScore: eloScore + ageBonus,
      };
    });

    enriched.sort((a, b) => {
      if (b.rankingScore !== a.rankingScore) {
        return b.rankingScore - a.rankingScore;
      }
      return a.member.name.localeCompare(b.member.name, "ko");
    });

    const withRank: Array<(typeof enriched)[number] & { rank: number }> = [];
    for (let idx = 0; idx < enriched.length; idx++) {
      const item = enriched[idx];
      const prev = idx > 0 ? withRank[idx - 1] : null;
      const rank =
        prev && prev.rankingScore === item.rankingScore ? prev.rank : idx + 1;
      withRank.push({ ...item, rank });
    }
    return withRank;
  }, [members]);

  const filteredRankedMembers = useMemo(() => {
    const trimmed = appliedRankingSearch.trim();
    if (!trimmed) return rankedMembers;
    return rankedMembers.filter(({ member }) =>
      matchesMemberSearchKeyword(member.name, member.nickname, trimmed)
    );
  }, [rankedMembers, appliedRankingSearch]);

  const handleRankingSearchSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      setAppliedRankingSearch(rankingSearchInput.trim());
    },
    [rankingSearchInput]
  );

  const handleRankingSearchInputChange = useCallback((value: string) => {
    setRankingSearchInput(value);
    if (!value.trim()) {
      setAppliedRankingSearch("");
    }
  }, []);

  const handleClearRankingSearch = useCallback(() => {
    setRankingSearchInput("");
    setAppliedRankingSearch("");
  }, []);

  const visibleTabs = useMemo<MainTabType[]>(
    () =>
      isAdmin
        ? ["홈", "랭킹", "회원관리", "프로필"]
        : ["홈", "랭킹", "프로필"],
    [isAdmin]
  );

  const openNewMemberModal = useCallback(() => {
    const todayDate = getKstNowParts().todayDate;
    setNewMemberForm((prev) => ({ ...prev, joinedAt: todayDate }));
    setIsNewMemberModalOpen(true);
  }, []);

  const handleToggleRoleMode = useCallback(() => {
    setIsAdmin((prev) => {
      const nextIsAdmin = !prev;
      if (!nextIsAdmin && activeTab === "회원관리") {
        setActiveTab("홈");
      }
      return nextIsAdmin;
    });
  }, [activeTab]);

  return (
    <div className="min-h-screen bg-[#0d0f14] text-zinc-100">
      {/* 상단 탭 바 (모바일 375px에서는 2줄로 깔끔하게 분리, PC에서는 1줄 정렬) */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-[#0d0f14]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-[960px] flex-col-reverse gap-1 px-3 pt-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:px-6 sm:pt-0 xl:max-w-[1120px] 2xl:max-w-[1280px]">
          <nav aria-label="모임 메뉴" className="w-full sm:w-auto">
            <ul className="flex items-center justify-between gap-2 sm:justify-start sm:gap-8">
              {visibleTabs.map((tab) => {
                const isActive = activeTab === tab;
                return (
                  <li key={tab} className="shrink-0">
                    <button
                      type="button"
                      onClick={() => setActiveTab(tab)}
                      className={`relative whitespace-nowrap px-1 py-2.5 text-sm transition-colors sm:px-0 sm:py-4 sm:text-[15px] ${isActive
                          ? "font-bold text-white"
                          : "font-medium text-zinc-400 hover:text-zinc-200"
                        }`}
                    >
                      {tab}
                      {isActive && (
                        <span className="absolute right-0 bottom-0 left-0 h-[2.5px] rounded-full bg-[#5a9cf8]" />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div className="flex w-full items-center justify-end gap-1.5 sm:w-auto sm:gap-2">
            {/* 모임장 및 운영진에게만 신입 회원 추가 버튼 노출 (일반회원에게는 숨김) */}
            {isAdmin && (
              <button
                type="button"
                onClick={openNewMemberModal}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-[#5a9cf8] px-2.5 py-1.5 text-xs font-bold text-white transition hover:bg-[#488be8] sm:px-3"
              >
                + 신입 회원 추가
              </button>
            )}

            <button
              type="button"
              onClick={handleToggleRoleMode}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1.5 text-xs font-semibold transition sm:px-3 ${isAdmin
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                  : "border-zinc-700 bg-zinc-800 text-zinc-400"
                }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${isAdmin ? "bg-amber-400" : "bg-zinc-500"
                  }`}
              />
              {isAdmin ? "운영진 권한" : "일반회원 권한"}
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[960px] px-4 pt-7 pb-20 sm:px-6 xl:max-w-[1120px] 2xl:max-w-[1280px]">
        <h1 className="sr-only">데일리민턴</h1>

        {activeTab === "홈" && (
          <>
            {/* 1. 정모 일정 섹션 */}
            <MeetupScheduleSection
              meetups={meetups}
              members={members}
              isAdmin={isAdmin}
              onAddMeetup={handleAddMeetup}
              onUpdateMeetup={handleUpdateMeetup}
              onToggleJoin={handleToggleJoin}
              onToggleMemberParticipation={handleToggleMemberParticipation}
              onRemoveGuestParticipation={handleRemoveGuestParticipation}
              onStartMatchSession={handleStartMatchSession}
              onDeleteMeetup={handleDeleteMeetup}
            />

            {/* 2. 모임 멤버 리스트 섹션 (회원 검색 + 운영진 부여/회수 + 강퇴 버튼) */}
            <MemberListSection
              members={members}
              totalCount={members.length}
              isLeaderView={isAdmin}
              onToggleStaffRole={handleToggleStaffRole}
              onKickMember={handleKickMember}
            />
          </>
        )}

        {activeTab === "랭킹" && (
          /* 랭킹 탭 화면 (전체 누적 랭킹 vs 월간 ELO 상승 랭킹 + 공용 회원 검색) */
          <div className="space-y-5">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div
                role="group"
                aria-label="랭킹 보기 방식"
                className="grid w-full grid-cols-2 rounded-xl border border-zinc-800 bg-[#151821] p-1 sm:inline-flex sm:w-auto"
              >
                <button
                  type="button"
                  aria-pressed={rankingSubTab === "OVERALL"}
                  onClick={() => setRankingSubTab("OVERALL")}
                  className={`whitespace-nowrap rounded-lg px-2.5 py-2 text-center text-xs font-bold transition sm:px-3.5 sm:py-1.5 sm:text-sm ${
                    rankingSubTab === "OVERALL"
                      ? "bg-[#5a9cf8] text-white shadow-sm"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  🏆 전체 랭킹 (누적)
                </button>
                <button
                  type="button"
                  aria-pressed={rankingSubTab === "MONTHLY"}
                  onClick={() => setRankingSubTab("MONTHLY")}
                  className={`whitespace-nowrap rounded-lg px-2.5 py-2 text-center text-xs font-bold transition sm:px-3.5 sm:py-1.5 sm:text-sm ${
                    rankingSubTab === "MONTHLY"
                      ? "bg-[#5a9cf8] text-white shadow-sm"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  📈 월간 상승 랭킹
                </button>
              </div>

              <search className="w-full lg:w-auto lg:min-w-[360px] xl:min-w-[400px]">
                <form
                  onSubmit={handleRankingSearchSubmit}
                  className="flex w-full items-stretch gap-2"
                >
                  <div className="relative min-w-0 flex-1">
                    <label
                      htmlFor="ranking-member-search-input"
                      className="sr-only"
                    >
                      랭킹 회원 검색
                    </label>
                    <input
                      id="ranking-member-search-input"
                      type="search"
                      value={rankingSearchInput}
                      onChange={(e) =>
                        handleRankingSearchInputChange(e.target.value)
                      }
                      placeholder="회원 이름 또는 닉네임 검색..."
                      className="w-full rounded-xl border border-zinc-800 bg-[#151821] py-2 pr-8 pl-3.5 text-base text-zinc-100 outline-none transition placeholder:text-zinc-500 focus:border-[#5a9cf8] sm:text-xs"
                    />
                    {rankingSearchInput && (
                      <button
                        type="button"
                        onClick={handleClearRankingSearch}
                        aria-label="검색어 지우기"
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 text-xs text-zinc-400 hover:text-zinc-200"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  <button
                    type="submit"
                    className="inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl bg-[#5a9cf8] px-3.5 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-[#488be8] sm:px-4 sm:text-sm"
                  >
                    🔍 회원 검색
                  </button>
                </form>
              </search>
            </div>

            {appliedRankingSearch.trim() && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#5a9cf8]/35 bg-[#5a9cf8]/10 px-3.5 py-2 text-xs">
                <span className="min-w-0 break-words text-zinc-200">
                  <strong className="text-[#7db4ff]">
                    &ldquo;{appliedRankingSearch.trim()}&rdquo;
                  </strong>{" "}
                  회원 검색 결과 조회 중 (
                  {rankingSubTab === "OVERALL"
                    ? `전체 누적 랭킹 ${filteredRankedMembers.length}명`
                    : "월간 상승 랭킹"}
                  )
                </span>
                <button
                  type="button"
                  onClick={handleClearRankingSearch}
                  className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-semibold text-zinc-200 transition hover:border-zinc-500 hover:text-white"
                >
                  전체 랭킹 보기
                </button>
              </div>
            )}

            {rankingSubTab === "OVERALL" ? (
              <section aria-labelledby="ranking-heading">
                <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <h2
                    id="ranking-heading"
                    className="text-[17px] font-bold tracking-tight text-zinc-100 sm:text-[18px]"
                  >
                    전체 회원 랭킹 (
                    {appliedRankingSearch.trim()
                      ? `${filteredRankedMembers.length}/${rankedMembers.length}명`
                      : `${rankedMembers.length}명`}
                    )
                  </h2>
                  <span className="text-xs text-zinc-400">
                    기준: 순수 ELO 경기력 점수 + 연령대 가점
                  </span>
                </div>

                {filteredRankedMembers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-zinc-800 px-4 py-10 text-center text-xs text-zinc-400">
                    {appliedRankingSearch.trim() ? (
                      <div className="space-y-2.5">
                        <p>
                          &ldquo;{appliedRankingSearch.trim()}&rdquo; 검색
                          결과와 일치하는 회원이 없습니다.
                        </p>
                        <button
                          type="button"
                          onClick={handleClearRankingSearch}
                          className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-500 hover:text-white"
                        >
                          전체 랭킹 보기
                        </button>
                      </div>
                    ) : (
                      "조회할 회원 데이터가 없습니다."
                    )}
                  </div>
                ) : (
                  <ul className="space-y-2.5">
                    {filteredRankedMembers.map(
                      ({ member, eloScore, ageBonus, rankingScore, rank }) => {
                        return (
                          <li
                            key={member.id}
                            className="flex items-center justify-between gap-2.5 rounded-xl border border-zinc-800/70 bg-[#151821] px-3 py-2.5 sm:gap-3.5 sm:px-4 sm:py-3"
                          >
                            <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3.5">
                              <span
                                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                                  rank <= 3
                                    ? "bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/40"
                                    : "bg-zinc-800 text-zinc-400"
                                }`}
                              >
                                {rank}
                              </span>
                              <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
                                <span className="break-words text-sm font-bold text-zinc-100 sm:text-[14.5px]">
                                  {member.name}
                                </span>
                                {member.nickname !== member.name && (
                                  <span className="text-xs text-zinc-400">
                                    ({member.nickname})
                                  </span>
                                )}
                                <GenderBadge
                                  gender={member.gender}
                                  grade={member.grade}
                                  ageGroup={member.ageGroup}
                                />
                              </div>
                            </div>

                            <div className="shrink-0 whitespace-nowrap text-right">
                              <div className="text-xs font-bold text-[#5a9cf8] sm:text-sm">
                                {rankingScore.toLocaleString()}점
                              </div>
                              <div className="text-[10.5px] text-zinc-500 sm:text-[11px]">
                                ELO {eloScore} + 가점 {ageBonus}
                              </div>
                            </div>
                          </li>
                        );
                      }
                    )}
                  </ul>
                )}
              </section>
            ) : (
              <MonthlyRankingSection
                members={members}
                searchQuery={appliedRankingSearch}
                onResetSearch={handleClearRankingSearch}
              />
            )}
          </div>
        )}

        {activeTab === "회원관리" && isAdmin && (
          <MemberManagementSection
            members={members}
            onOpenNewMemberModal={openNewMemberModal}
            onToggleStaffRole={handleToggleStaffRole}
            onUpdateMemberInfo={handleUpdateMemberInfo}
            onKickMember={handleKickMember}
          />
        )}

        {activeTab === "프로필" && (
          <ProfileSection
            members={members}
            onUpdateMemberProfile={handleUpdateMemberInfo}
          />
        )}
      </main>

      {/* 신입 회원 추가 모달 */}
      <Modal
        isOpen={isNewMemberModalOpen}
        onClose={() => setIsNewMemberModalOpen(false)}
        title="신입 회원 추가"
      >
        <form onSubmit={handleCreateNewMember} className="space-y-4 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="new-member-name"
                className="mb-1 block font-semibold text-zinc-300"
              >
                이름 (실명)
              </label>
              <input
                id="new-member-name"
                name="name"
                type="text"
                required
                placeholder="예: 김민턴"
                value={newMemberForm.name}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
                    ...prev,
                    name: e.target.value,
                  }))
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-[#5a9cf8]"
              />
            </div>

            <div>
              <label
                htmlFor="new-member-nickname"
                className="mb-1 block font-semibold text-zinc-300"
              >
                소모임 닉네임
              </label>
              <input
                id="new-member-nickname"
                name="nickname"
                type="text"
                placeholder="미입력 시 이름과 동일"
                value={newMemberForm.nickname}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
                    ...prev,
                    nickname: e.target.value,
                  }))
                }
                className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-[#5a9cf8]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div>
              <label
                htmlFor="new-member-gender"
                className="mb-1 block font-semibold text-zinc-300"
              >
                성별
              </label>
              <select
                id="new-member-gender"
                name="gender"
                value={newMemberForm.gender}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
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
                htmlFor="new-member-grade"
                className="mb-1 block font-semibold text-zinc-300"
              >
                급수 (S~G)
              </label>
              <select
                id="new-member-grade"
                name="grade"
                value={newMemberForm.grade}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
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
                htmlFor="new-member-age"
                className="mb-1 block font-semibold text-zinc-300"
              >
                연령대
              </label>
              <select
                id="new-member-age"
                name="ageGroup"
                value={newMemberForm.ageGroup}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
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

          <div>
            <label
              htmlFor="new-member-joined-date"
              className="mb-1 block font-semibold text-zinc-300"
            >
              가입일자
            </label>
            <div
              onClick={() => joinDateInputRef.current?.showPicker?.()}
              className="relative cursor-pointer"
            >
              <input
                ref={joinDateInputRef}
                id="new-member-joined-date"
                name="joinedAt"
                type="date"
                required
                value={newMemberForm.joinedAt}
                onClick={(e) => e.currentTarget.showPicker?.()}
                onChange={(e) =>
                  setNewMemberForm((prev) => ({
                    ...prev,
                    joinedAt: e.target.value,
                  }))
                }
                className="w-full cursor-pointer rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-[#5a9cf8]"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="new-member-bio"
              className="mb-1 block font-semibold text-zinc-300"
            >
              가입 인사말
            </label>
            <input
              id="new-member-bio"
              name="bio"
              type="text"
              value={newMemberForm.bio}
              onChange={(e) =>
                setNewMemberForm((prev) => ({
                  ...prev,
                  bio: e.target.value,
                }))
              }
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100 outline-none focus:border-[#5a9cf8]"
            />
          </div>

          <div className="mt-6 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setIsNewMemberModalOpen(false)}
              className="rounded-lg border border-zinc-700 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
            >
              취소
            </button>
            <button
              type="submit"
              className="rounded-lg bg-[#5a9cf8] px-4 py-2 text-xs font-bold text-white hover:bg-[#488be8]"
            >
              신입 회원 등록
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
