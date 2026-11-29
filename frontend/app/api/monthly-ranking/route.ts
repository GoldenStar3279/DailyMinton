import { connection, NextResponse } from "next/server";
import { getDbPool } from "@/lib/db";
import {
  ensureBaselineSnapshotForMonth,
  ensureMonthlySnapshotSchema,
} from "@/lib/monthlySnapshot";
import type {
  AgeGroup,
  Gender,
  Grade,
  MemberRole,
  MonthlyRankingResponseDto,
} from "@/types/home";
import {
  buildMonthlyRankingItemsAndSummary,
  getAdjacentMonthKey,
  getKstNowParts,
  isValidMonthKey,
  type MonthlyRankingSourceMember,
} from "@/utils/monthlyRanking";

interface DbMemberRow {
  id: number;
  name: string;
  login_id: string;
  role: "ADMIN" | "MEMBER";
  gender: Gender;
  grade: Grade;
  age_group: AgeGroup;
  elo_score: number;
  joined_at: string;
}

interface DbSnapshotRow {
  member_id: number;
  elo_score: number;
}

/**
 * 월초(또는 당월 가입 시점) 기준 순수 ELO 대비 월간 ELO 상승 랭킹 조회
 * GET /api/monthly-ranking?month=YYYY-MM
 */
export async function GET(request: Request) {
  await connection();
  const kstNow = getKstNowParts();
  const currentMonth = kstNow.monthKey;

  const { searchParams } = new URL(request.url);
  const rawMonth = searchParams.get("month");
  const targetMonth =
    isValidMonthKey(rawMonth) && rawMonth <= currentMonth
      ? rawMonth
      : currentMonth;

  const isCurrentMonth = targetMonth === currentMonth;
  const prevMonth = getAdjacentMonthKey(targetMonth, -1);
  const nextMonth = getAdjacentMonthKey(targetMonth, 1);

  try {
    const pool = getDbPool();
    await ensureMonthlySnapshotSchema(pool);

    // 당월 1일 기준 스냅샷이 아직 없다면 현재 시점 ELO 기준으로 안전하게 1회 생성
    const initClient = await pool.connect();
    try {
      await initClient.query("BEGIN");
      await ensureBaselineSnapshotForMonth(initClient, kstNow.snapshotDate);
      await initClient.query("COMMIT");
    } catch (err) {
      await initClient.query("ROLLBACK");
      throw err;
    } finally {
      initClient.release();
    }

    const [monthsRes, membersRes, startSnapRes, endSnapRes] = await Promise.all(
      [
        pool.query<{ month_key: string }>(
          `
          SELECT DISTINCT to_char(snapshot_date, 'YYYY-MM') AS month_key
          FROM monthly_ranking_snapshots
          ORDER BY month_key DESC;
          `
        ),
        pool.query<DbMemberRow>(
          `
          SELECT
            id,
            name,
            login_id,
            role,
            gender,
            grade,
            age_group,
            elo_score,
            to_char(joined_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD') AS joined_at
          FROM members
          WHERE is_active = TRUE
          ORDER BY id ASC;
          `
        ),
        pool.query<DbSnapshotRow>(
          `
          SELECT member_id, elo_score
          FROM monthly_ranking_snapshots
          WHERE snapshot_date = $1::date;
          `,
          [`${targetMonth}-01`]
        ),
        isCurrentMonth
          ? Promise.resolve({ rows: [] as DbSnapshotRow[] })
          : pool.query<DbSnapshotRow>(
              `
              SELECT member_id, elo_score
              FROM monthly_ranking_snapshots
              WHERE snapshot_date = $1::date;
              `,
              [`${nextMonth}-01`]
            ),
      ]
    );

    const availableMonthsSet = new Set<string>(
      monthsRes.rows
        .map((r) => r.month_key)
        .filter((k): k is string => isValidMonthKey(k) && k <= currentMonth)
    );
    availableMonthsSet.add(currentMonth);
    const availableMonths = Array.from(availableMonthsSet).sort((a, b) =>
      b.localeCompare(a)
    );

    const mappedMembers: MonthlyRankingSourceMember[] = membersRes.rows.map(
      (row) => {
        const uiRole: MemberRole =
          row.name === "한태호"
            ? "LEADER"
            : row.role === "ADMIN"
              ? "ADMIN"
              : "MEMBER";
        return {
          id: Number(row.id),
          name: row.name,
          nickname: row.login_id,
          role: uiRole,
          gender: row.gender,
          grade: row.grade,
          ageGroup: row.age_group,
          joinedAt: row.joined_at,
          eloScore: Number(row.elo_score),
        };
      }
    );

    const startSnapshotEloMap = new Map<number, number>();
    startSnapRes.rows.forEach((r) => {
      startSnapshotEloMap.set(Number(r.member_id), Number(r.elo_score));
    });

    const endSnapshotEloMap = new Map<number, number>();
    endSnapRes.rows.forEach((r) => {
      endSnapshotEloMap.set(Number(r.member_id), Number(r.elo_score));
    });

    const { items, summary } = buildMonthlyRankingItemsAndSummary({
      members: mappedMembers,
      targetMonth,
      isCurrentMonth,
      startSnapshotEloMap,
      endSnapshotEloMap,
    });

    const responseBody: MonthlyRankingResponseDto = {
      source: "db",
      month: targetMonth,
      currentMonth,
      isCurrentMonth,
      prevMonth,
      hasPrevMonthSnapshot: availableMonths.includes(prevMonth),
      availableMonths,
      summary,
      items,
    };

    return NextResponse.json(responseBody);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error("[GET /api/monthly-ranking] DB fallback:", errMsg);

    const fallbackBody: MonthlyRankingResponseDto = {
      source: "fallback",
      month: targetMonth,
      currentMonth,
      isCurrentMonth,
      prevMonth,
      hasPrevMonthSnapshot: false,
      availableMonths: [currentMonth],
      summary: {
        totalCount: 0,
        changedCount: 0,
        improvedCount: 0,
        declinedCount: 0,
        unchangedCount: 0,
        newMemberCount: 0,
        topDelta: 0,
        topMemberName: null,
      },
      items: [],
    };
    return NextResponse.json(fallbackBody);
  }
}
