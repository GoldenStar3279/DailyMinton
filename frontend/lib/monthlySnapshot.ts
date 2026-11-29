import type { Pool, PoolClient } from "pg";
import { getAgeGroupBonus, MIN_ELO_SCORE } from "@/data/membersData";
import type { AgeGroup } from "@/types/home";

let snapshotSchemaReadyPromise: Promise<void> | null = null;

export async function ensureMonthlySnapshotSchema(pool: Pool): Promise<void> {
  if (!snapshotSchemaReadyPromise) {
    snapshotSchemaReadyPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS monthly_ranking_snapshots (
          id              BIGSERIAL PRIMARY KEY,
          snapshot_date   DATE NOT NULL,
          member_id       BIGINT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
          elo_score       NUMERIC(7,2) NOT NULL,
          ranking_score   NUMERIC(7,2) NOT NULL,
          rank            INT NOT NULL,
          UNIQUE (snapshot_date, member_id)
        );
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_monthly_snapshots_date_rank
          ON monthly_ranking_snapshots (snapshot_date, rank ASC);
      `);
    })().catch((err) => {
      snapshotSchemaReadyPromise = null;
      throw err;
    });
  }
  await snapshotSchemaReadyPromise;
}

/**
 * 해당 월 1일(YYYY-MM-01) 기준 스냅샷이 아직 없으면 현재 active members.elo_score를
 * 기준으로 안전하게 1회 생성합니다. (트랜잭션 내 ELO 변경 직전에 호출하면 월초 기준점 유실 방지)
 */
export async function ensureBaselineSnapshotForMonth(
  client: PoolClient,
  snapshotDate: string
): Promise<void> {
  const existing = await client.query<{ exists: number }>(
    `
    SELECT 1 AS exists
    FROM monthly_ranking_snapshots
    WHERE snapshot_date = $1::date
    LIMIT 1;
    `,
    [snapshotDate]
  );
  if ((existing.rowCount || 0) > 0) {
    return;
  }

  await client.query(
    "SELECT pg_advisory_xact_lock(hashtext('monthly_snapshot_' || $1));",
    [snapshotDate]
  );

  const recheck = await client.query<{ exists: number }>(
    `
    SELECT 1 AS exists
    FROM monthly_ranking_snapshots
    WHERE snapshot_date = $1::date
    LIMIT 1;
    `,
    [snapshotDate]
  );
  if ((recheck.rowCount || 0) > 0) {
    return;
  }

  await client.query(
    `
    INSERT INTO monthly_ranking_snapshots (
      snapshot_date,
      member_id,
      elo_score,
      ranking_score,
      rank
    )
    SELECT
      $1::date,
      ranked.id,
      ranked.clamped_elo,
      ranked.ranking_score,
      ranked.rank
    FROM (
      SELECT
        m.id,
        GREATEST($2::numeric, ROUND(m.elo_score)) AS clamped_elo,
        GREATEST($2::numeric, ROUND(m.elo_score)) + (
          CASE m.age_group
            WHEN 'UNDER_10' THEN 300
            WHEN '20S' THEN 250
            WHEN '30S' THEN 200
            WHEN '40S' THEN 150
            WHEN '50S' THEN 100
            WHEN '60S' THEN 50
            ELSE 0
          END
        ) AS ranking_score,
        RANK() OVER (
          ORDER BY
            GREATEST($2::numeric, ROUND(m.elo_score)) + (
              CASE m.age_group
                WHEN 'UNDER_10' THEN 300
                WHEN '20S' THEN 250
                WHEN '30S' THEN 200
                WHEN '40S' THEN 150
                WHEN '50S' THEN 100
                WHEN '60S' THEN 50
                ELSE 0
              END
            ) DESC
        ) AS rank
      FROM members m
      WHERE m.is_active = TRUE
        AND (m.joined_at AT TIME ZONE 'Asia/Seoul')::date < ($1::date + INTERVAL '1 month')
    ) ranked
    ON CONFLICT (snapshot_date, member_id) DO NOTHING;
    `,
    [snapshotDate, MIN_ELO_SCORE]
  );
}

/**
 * 당월 중간에 가입한 신입 회원의 가입 시점 기준 ELO를 해당 월 스냅샷에 기록합니다.
 */
export async function recordNewMemberMonthlySnapshot(
  client: PoolClient,
  snapshotDate: string,
  memberId: number,
  eloScore: number,
  ageGroup: AgeGroup
): Promise<void> {
  const safeElo = Math.max(MIN_ELO_SCORE, Math.round(eloScore));
  const rankingScore = safeElo + getAgeGroupBonus(ageGroup);

  await client.query(
    `
    INSERT INTO monthly_ranking_snapshots (
      snapshot_date,
      member_id,
      elo_score,
      ranking_score,
      rank
    )
    VALUES ($1::date, $2, $3, $4, 1)
    ON CONFLICT (snapshot_date, member_id) DO NOTHING;
    `,
    [snapshotDate, memberId, safeElo, rankingScore]
  );
}
