"use client";

import React from "react";
import type { SessionPlayer } from "@/types/session";

interface PlayerBlockProps {
  player: SessionPlayer;
  compact?: boolean;
  stackActions?: boolean;
  selected?: boolean;
  selectionTeam?: "A" | "B";
  selectionSlotLabel?: string;
  provisionalTag?: string;
  onClick?: () => void;
  actions?: React.ReactNode;
}

/**
 * 성별 구분 반투명 파스텔 형광펜 스타일 공통 선수 블록 컴포넌트
 * - 남성: 연한 스카이블루/민트 형광펜 톤
 * - 여성: 연한 핑크/로즈 형광펜 톤
 * - 수동매칭 선택 시 A팀(에메랄드) / B팀(바이올렛)으로 명확히 구분
 * - Container Query(@container)로 모달·태블릿·모바일 폭에 맞춰 버튼 영역을 자동 줄바꿈
 */
const PlayerBlockComponent: React.FC<PlayerBlockProps> = ({
  player,
  compact = false,
  stackActions = false,
  selected = false,
  selectionTeam,
  selectionSlotLabel,
  provisionalTag,
  onClick,
  actions,
}) => {
  const isFemale = player.gender === "FEMALE";
  const isConsecutiveWarning = player.consecutiveGameCount >= 2;

  const selectionStyle = selected
    ? selectionTeam === "A"
      ? "border-emerald-400 bg-emerald-500/20 ring-2 ring-emerald-400/55 hover:border-emerald-300"
      : selectionTeam === "B"
        ? "border-violet-400 bg-violet-500/20 ring-2 ring-violet-400/55 hover:border-violet-300"
        : "border-amber-400 bg-amber-400/20 ring-2 ring-amber-400/50"
    : isFemale
      ? "border-pink-400/35 bg-pink-500/15 hover:border-pink-400/60 hover:bg-pink-500/20"
      : "border-sky-400/35 bg-sky-500/15 hover:border-sky-400/60 hover:bg-sky-500/20";

  const rowBreakpointClass = stackActions
    ? ""
    : compact
      ? "@[440px]:flex-row @[440px]:items-center @[440px]:justify-between @[440px]:gap-2.5"
      : "@[540px]:flex-row @[540px]:items-center @[540px]:justify-between @[540px]:gap-2.5";

  const actionsBreakpointClass = stackActions
    ? ""
    : compact
      ? "@[440px]:w-auto @[440px]:shrink-0"
      : "@[540px]:w-auto @[540px]:shrink-0";

  return (
    <div
      onClick={onClick}
      className={`group relative @container rounded-xl border transition ${
        compact ? "px-3 py-2" : "px-3 py-2.5 sm:px-3.5 sm:py-3"
      } ${onClick ? "cursor-pointer" : ""} ${selectionStyle}`}
    >
      <div className={`flex flex-col gap-2 ${rowBreakpointClass}`}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {/* 성별 형광펜 인디케이터 바 */}
            <span
              className={`h-4 w-1.5 shrink-0 rounded-full ${
                isFemale ? "bg-pink-400" : "bg-sky-400"
              }`}
            />

            {selected && selectionTeam && (
              <span
                className={`shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-extrabold tracking-tight text-zinc-950 shadow-sm ${
                  selectionTeam === "A" ? "bg-emerald-400" : "bg-violet-400"
                }`}
              >
                {selectionSlotLabel || (selectionTeam === "A" ? "A팀" : "B팀")}
              </span>
            )}

            <span
              className={`min-w-0 max-w-full truncate font-bold text-white ${
                compact ? "text-sm sm:text-base" : "text-base sm:text-lg"
              }`}
            >
              {player.name}
            </span>

            {player.nickname !== player.name && !compact && (
              <span className="min-w-0 max-w-full truncate text-xs text-zinc-300 sm:text-sm">
                ({player.nickname})
              </span>
            )}

            {player.isGuest && (
              <span className="shrink-0 whitespace-nowrap rounded bg-amber-400/25 px-2 py-0.5 text-xs font-bold text-amber-300 ring-1 ring-amber-400/40">
                게스트
              </span>
            )}

            <span
              className={`shrink-0 whitespace-nowrap rounded px-2 py-0.5 text-xs font-bold sm:text-sm ${
                isFemale
                  ? "bg-pink-400/25 text-pink-200"
                  : "bg-sky-400/25 text-sky-200"
              }`}
            >
              {player.grade}조
            </span>

            {provisionalTag && (
              <span className="shrink-0 whitespace-nowrap rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] font-bold text-amber-200 ring-1 ring-amber-400/40">
                {provisionalTag}
              </span>
            )}

            {!compact && (
              <span className="shrink-0 whitespace-nowrap text-xs font-medium text-zinc-300 sm:text-sm">
                {player.totalGameCount}게임
              </span>
            )}

            {isConsecutiveWarning && !compact && (
              <span
                className="shrink-0 whitespace-nowrap rounded bg-orange-500/25 px-2 py-0.5 text-xs font-semibold text-orange-300"
                title="연속 2게임 이상 참여로 다음 자동매칭 시 후순위 배치"
              >
                연속 {player.consecutiveGameCount}G
              </span>
            )}
          </div>

          {!compact && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-3 text-xs text-zinc-300/90 sm:text-sm">
              <span className="whitespace-nowrap font-semibold">
                ELO {Math.round(player.eloScore)}
              </span>
              <span>·</span>
              <span className="whitespace-nowrap">
                {player.wins}승 {player.losses}패
              </span>
              {player.cockSubmitted && (
                <>
                  <span>·</span>
                  <span className="whitespace-nowrap font-semibold text-emerald-300">
                    콕 {player.cockQuantity}개 제출
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        {actions && (
          <div
            className={`flex w-full max-w-full flex-wrap items-center justify-end gap-1.5 ${actionsBreakpointClass}`}
            onClick={(e) => e.stopPropagation()}
          >
            {actions}
          </div>
        )}
      </div>
    </div>
  );
};

export const PlayerBlock = React.memo(PlayerBlockComponent);
