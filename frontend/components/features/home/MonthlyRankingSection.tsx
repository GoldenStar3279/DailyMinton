"use client";

import React, { useEffect, useMemo, useState } from "react";
import { GenderBadge } from "@/components/common/GenderBadge";
import { GRADE_BASE_ELO } from "@/data/membersData";
import type {
  MemberDto,
  MonthlyRankingItemDto,
  MonthlyRankingResponseDto,
  MonthlyRankingSummaryDto,
} from "@/types/home";
import {
  buildMonthlyRankingItemsAndSummary,
  formatKoreanMonth,
  formatShortJoinedDate,
  getAdjacentMonthKey,
  getKstNowParts,
  matchesMemberSearchKeyword,
} from "@/utils/monthlyRanking";

interface MonthlyRankingSectionProps {
  members: MemberDto[];
  searchQuery?: string;
  onResetSearch?: () => void;
}

function formatSignedDelta(delta: number): string {
  if (delta > 0) return `+${delta.toLocaleString()}점`;
  if (delta < 0) return `${delta.toLocaleString()}점`;
  return "0점";
}

const MonthlyRankingSectionComponent: React.FC<MonthlyRankingSectionProps> = ({
  members,
  searchQuery = "",
  onResetSearch,
}) => {
  const [selectedMonth, setSelectedMonth] = useState<string>(
    () => getKstNowParts().monthKey
  );
  const [apiResponse, setApiResponse] =
    useState<MonthlyRankingResponseDto | null>(null);

  useEffect(() => {
    let isMounted = true;
    fetch(`/api/monthly-ranking?month=${encodeURIComponent(selectedMonth)}`, {
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: MonthlyRankingResponseDto | null) => {
        if (!isMounted || !data) return;
        setApiResponse(data);
      })
      .catch(() => {
        // DB 연결 실패 시 클라이언트 멤버 목록으로 폴백 렌더링
      });
    return () => {
      isMounted = false;
    };
  }, [selectedMonth]);

  const currentMonth = apiResponse?.currentMonth ?? getKstNowParts().monthKey;
  const isCurrentMonth = selectedMonth === currentMonth;
  const prevMonth =
    apiResponse?.month === selectedMonth
      ? apiResponse.prevMonth
      : getAdjacentMonthKey(selectedMonth, -1);
  const nextMonth = getAdjacentMonthKey(selectedMonth, 1);

  const availableMonths = useMemo(() => {
    const list = apiResponse?.availableMonths ?? [currentMonth];
    return list.includes(selectedMonth)
      ? list
      : [selectedMonth, ...list].sort((a, b) => b.localeCompare(a));
  }, [apiResponse, currentMonth, selectedMonth]);

  const hasPrevMonthSnapshot = availableMonths.includes(prevMonth);
  const canGoNextMonth = selectedMonth < currentMonth;
  const isSwitchingMonth =
    apiResponse !== null && apiResponse.month !== selectedMonth;

  const { items, summary } = useMemo<{
    items: MonthlyRankingItemDto[];
    summary: MonthlyRankingSummaryDto;
  }>(() => {
    if (apiResponse?.source === "db" && apiResponse.month === selectedMonth) {
      // 당월 조회 시에는 로컬 pending ELO/최근 반영 점수도 실시간 결합해 계산
      if (apiResponse.isCurrentMonth && members.length > 0) {
        const startMap = new Map<number, number>();
        apiResponse.items.forEach((item) => {
          startMap.set(item.memberId, item.startElo);
        });
        return buildMonthlyRankingItemsAndSummary({
          members,
          targetMonth: selectedMonth,
          isCurrentMonth: true,
          startSnapshotEloMap: startMap,
        });
      }
      return {
        items: apiResponse.items,
        summary: apiResponse.summary,
      };
    }

    // DB 폴백 또는 초기 로딩 중: 현재 회원 목록 기준 안전한 계산
    const fallbackStartMap = new Map<number, number>();
    members.forEach((m) => {
      fallbackStartMap.set(m.id, m.eloScore ?? GRADE_BASE_ELO[m.grade]);
    });
    return buildMonthlyRankingItemsAndSummary({
      members,
      targetMonth: selectedMonth,
      isCurrentMonth,
      startSnapshotEloMap: fallbackStartMap,
    });
  }, [apiResponse, selectedMonth, members, isCurrentMonth]);

  const trimmedSearch = searchQuery.trim();
  const filteredItems = useMemo(() => {
    if (!trimmedSearch) return items;
    return items.filter((item) =>
      matchesMemberSearchKeyword(item.name, item.nickname, trimmedSearch)
    );
  }, [items, trimmedSearch]);

  return (
    <section aria-labelledby="monthly-ranking-heading" className="space-y-4">
      {/* 상단 제목 + 월 선택 컨트롤 */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2
              id="monthly-ranking-heading"
              className="text-[17px] font-bold tracking-tight text-zinc-100 sm:text-[18px]"
            >
              월간 ELO 상승 랭킹 (
              {trimmedSearch
                ? `${filteredItems.length}/${items.length}명`
                : `${items.length}명`}
              )
            </h2>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                isCurrentMonth
                  ? "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/40"
                  : "bg-indigo-500/20 text-indigo-200 ring-1 ring-indigo-400/40"
              }`}
            >
              {isCurrentMonth ? "진행 중" : "확정 결산"}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-400">
            매월 1일(신입은 가입일) 순수 ELO 대비 월간 상승폭 순위 · 승급 상향분
            포함
          </p>
        </div>

        {/* 월 네비게이션 */}
        <div className="flex flex-wrap items-center gap-1.5 self-start sm:self-auto">
          <button
            type="button"
            disabled={!hasPrevMonthSnapshot}
            onClick={() => setSelectedMonth(prevMonth)}
            aria-label="이전 달 보기"
            className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-[#151821] px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            ◀ 이전 달
          </button>

          <label htmlFor="monthly-ranking-month-select" className="sr-only">
            조회 월 선택
          </label>
          <select
            id="monthly-ranking-month-select"
            value={selectedMonth}
            onChange={(e) => setSelectedMonth(e.target.value)}
            className="shrink-0 rounded-lg border border-zinc-700 bg-[#151821] px-3 py-1.5 text-xs font-bold text-zinc-100 outline-none focus:border-[#5a9cf8]"
          >
            {availableMonths.map((monthKey) => (
              <option key={monthKey} value={monthKey}>
                {formatKoreanMonth(monthKey)}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={!canGoNextMonth}
            onClick={() => setSelectedMonth(nextMonth)}
            aria-label="다음 달 보기"
            className="shrink-0 whitespace-nowrap rounded-lg border border-zinc-700 bg-[#151821] px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            다음 달 ▶
          </button>
        </div>
      </div>

      {/* 월간 요약 지표 */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-xl border border-zinc-800/80 bg-[#151821] px-3.5 py-3">
          <div className="text-[11px] text-zinc-400">조회 대상 회원</div>
          <div className="mt-1 text-base font-bold text-white">
            {summary.totalCount}명
            {summary.newMemberCount > 0 && (
              <span className="ml-1.5 text-xs font-medium text-sky-300">
                (신입 {summary.newMemberCount})
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-3">
          <div className="text-[11px] text-emerald-300">레이팅 상승</div>
          <div className="mt-1 text-base font-bold text-emerald-200">
            {summary.improvedCount}명
          </div>
        </div>

        <div className="rounded-xl border border-zinc-800/80 bg-[#151821] px-3.5 py-3">
          <div className="text-[11px] text-zinc-400">동결 · 하락</div>
          <div className="mt-1 text-base font-bold text-zinc-200">
            {summary.unchangedCount}명 ·{" "}
            <span className="text-rose-300">{summary.declinedCount}명</span>
          </div>
        </div>

        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-3">
          <div className="text-[11px] text-amber-300">이달의 최고 상승</div>
          <div className="mt-1 truncate text-sm font-bold text-amber-200">
            {summary.topDelta > 0 && summary.topMemberName
              ? `${summary.topMemberName} (+${summary.topDelta}점)`
              : "변동 대기중"}
          </div>
        </div>
      </div>

      {/* 월초 변동 0건 안내 + 지난달 결산 바로가기 배너 */}
      {!isSwitchingMonth && summary.changedCount === 0 && (
        <div className="flex flex-col justify-between gap-3 rounded-xl border border-sky-500/35 bg-sky-500/10 px-4 py-3.5 sm:flex-row sm:items-center">
          <div className="space-y-1">
            <p className="text-xs font-bold text-sky-200 sm:text-sm">
              {formatKoreanMonth(selectedMonth)} ELO 변동 기록이 아직 없습니다
              (0명 변동)
            </p>
            <p className="text-xs text-zinc-300">
              {hasPrevMonthSnapshot
                ? `새 달이 시작되어 아직 집계된 경기나 승급 변동이 없습니다. ${formatKoreanMonth(
                    prevMonth
                  )} 확정 기록을 바로 확인해 보세요.`
                : "월초 기준 스냅샷이 준비되었습니다. 정모 경기 결과 또는 승급이 반영되면 전체 회원의 월간 상승폭이 실시간으로 집계됩니다."}
            </p>
          </div>
          {hasPrevMonthSnapshot && (
            <button
              type="button"
              onClick={() => setSelectedMonth(prevMonth)}
              className="shrink-0 whitespace-nowrap rounded-lg bg-[#5a9cf8] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#488be8]"
            >
              📅 {formatKoreanMonth(prevMonth)} 결산 보기 →
            </button>
          )}
        </div>
      )}

      {/* 전체 회원 월간 상승 랭킹 리스트 */}
      {isSwitchingMonth ? (
        <div className="rounded-xl border border-zinc-800/70 bg-[#151821] py-10 text-center text-xs text-zinc-400">
          {formatKoreanMonth(selectedMonth)} 랭킹 데이터를 불러오는 중입니다...
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 px-4 py-10 text-center text-xs text-zinc-400">
          {trimmedSearch ? (
            <div className="space-y-2.5">
              <p>
                &ldquo;{trimmedSearch}&rdquo; 검색 결과와 일치하는 회원이
                없습니다.
              </p>
              {onResetSearch && (
                <button
                  type="button"
                  onClick={onResetSearch}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-zinc-500 hover:text-white"
                >
                  전체 월간 랭킹 보기
                </button>
              )}
            </div>
          ) : (
            "조회할 회원 데이터가 없습니다."
          )}
        </div>
      ) : (
        <ul className="space-y-2.5">
          {filteredItems.map((item) => {
            const isPositive = item.eloDelta > 0;
            const isNegative = item.eloDelta < 0;
            const highlightTop = item.rank <= 3 && isPositive;

            return (
              <li
                key={item.memberId}
                className="flex items-center justify-between gap-2.5 rounded-xl border border-zinc-800/70 bg-[#151821] px-3 py-2.5 sm:gap-3.5 sm:px-4 sm:py-3"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:gap-3.5">
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                      highlightTop
                        ? "bg-amber-400/20 text-amber-300 ring-1 ring-amber-400/40"
                        : "bg-zinc-800 text-zinc-400"
                    }`}
                  >
                    {item.rank}
                  </span>

                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
                    <span className="break-words text-sm font-bold text-zinc-100 sm:text-[14.5px]">
                      {item.name}
                    </span>
                    {item.nickname !== item.name && (
                      <span className="text-xs text-zinc-400">
                        ({item.nickname})
                      </span>
                    )}
                    <GenderBadge
                      gender={item.gender}
                      grade={item.grade}
                      ageGroup={item.ageGroup}
                    />
                    {item.isNewMemberThisMonth && (
                      <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-md bg-emerald-500/20 px-2 py-0.5 text-[11px] font-semibold text-emerald-200 ring-1 ring-emerald-400/35">
                        신입 · {formatShortJoinedDate(item.joinedAt)} 가입
                      </span>
                    )}
                  </div>
                </div>

                <div className="shrink-0 whitespace-nowrap text-right">
                  <div
                    className={`text-xs font-extrabold sm:text-sm ${
                      isPositive
                        ? "text-emerald-400"
                        : isNegative
                          ? "text-rose-400"
                          : "text-zinc-400"
                    }`}
                  >
                    {formatSignedDelta(item.eloDelta)}
                  </div>
                  <div className="text-[10.5px] text-zinc-500 sm:text-[11px]">
                    ELO {item.startElo.toLocaleString()} →{" "}
                    {item.endElo.toLocaleString()}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

export const MonthlyRankingSection = React.memo(MonthlyRankingSectionComponent);
