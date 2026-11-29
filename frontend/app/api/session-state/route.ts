import { connection, NextResponse } from "next/server";
import type { Pool } from "pg";
import { getDbPool } from "@/lib/db";
import type { PersistedSessionState } from "@/types/session";

let sessionLiveStateSchemaReady: Promise<void> | null = null;

async function ensureSessionLiveStateSchema(pool: Pool): Promise<void> {
  if (!sessionLiveStateSchemaReady) {
    sessionLiveStateSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS session_live_states (
          meetup_id   BIGINT PRIMARY KEY,
          state_json  JSONB NOT NULL,
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
    })().catch((err) => {
      sessionLiveStateSchemaReady = null;
      throw err;
    });
  }
  await sessionLiveStateSchemaReady;
}

/**
 * 특정 정모 세션의 실시간 경기 운영 상태(선수 현황, 코트, 대기 매칭, 확정 매칭 이력, ELO 등) 조회
 * GET /api/session-state?meetupId=1
 */
export async function GET(request: Request) {
  await connection();
  try {
    const { searchParams } = new URL(request.url);
    const meetupId = Number(searchParams.get("meetupId"));

    if (!Number.isInteger(meetupId) || meetupId <= 0) {
      return NextResponse.json(
        { error: "유효하지 않은 정모 ID입니다." },
        { status: 400 }
      );
    }

    const pool = getDbPool();
    await ensureSessionLiveStateSchema(pool);

    const { rows } = await pool.query<{ state_json: PersistedSessionState }>(
      `
      SELECT state_json
      FROM session_live_states
      WHERE meetup_id = $1;
      `,
      [meetupId]
    );

    return NextResponse.json({
      source: "db",
      state: rows[0]?.state_json ?? null,
    });
  } catch (err) {
    console.error("[GET /api/session-state] DB fallback:", err);
    return NextResponse.json({
      source: "fallback",
      state: null,
    });
  }
}

/**
 * 특정 정모 세션의 실시간 경기 운영 상태를 PostgreSQL JSONB로 저장 (단조 증가 updatedAt 기준)
 * PUT /api/session-state
 */
export async function PUT(request: Request) {
  await connection();
  try {
    const body = (await request.json()) as {
      meetupId?: number;
      state?: PersistedSessionState;
    };

    const meetupId = Number(body.meetupId);
    const state = body.state;

    if (
      !Number.isInteger(meetupId) ||
      meetupId <= 0 ||
      !state ||
      !Array.isArray(state.players) ||
      !Number.isFinite(Number(state.updatedAt))
    ) {
      return NextResponse.json(
        { error: "유효하지 않은 세션 상태 요청입니다." },
        { status: 400 }
      );
    }

    const normalizedState: PersistedSessionState = {
      ...state,
      version: 1,
      meetupId,
      updatedAt: Number(state.updatedAt),
    };

    const pool = getDbPool();
    await ensureSessionLiveStateSchema(pool);

    await pool.query(
      `
      INSERT INTO session_live_states (meetup_id, state_json, updated_at)
      VALUES ($1, $2::jsonb, now())
      ON CONFLICT (meetup_id) DO UPDATE SET
        state_json = CASE
          WHEN COALESCE((session_live_states.state_json->>'updatedAt')::bigint, 0)
               <= COALESCE((EXCLUDED.state_json->>'updatedAt')::bigint, 0)
          THEN EXCLUDED.state_json
          ELSE session_live_states.state_json
        END,
        updated_at = now();
      `,
      [meetupId, JSON.stringify(normalizedState)]
    );

    return NextResponse.json({
      success: true,
      meetupId,
    });
  } catch (err) {
    console.error("[PUT /api/session-state] error:", err);
    return NextResponse.json(
      { success: false, message: "로컬 상태만 반영되었습니다." },
      { status: 200 }
    );
  }
}

/**
 * 특정 정모 세션의 저장된 실시간 경기 운영 상태 삭제
 * DELETE /api/session-state?meetupId=1
 */
export async function DELETE(request: Request) {
  await connection();
  try {
    const { searchParams } = new URL(request.url);
    const meetupId = Number(searchParams.get("meetupId"));

    if (!Number.isInteger(meetupId) || meetupId <= 0) {
      return NextResponse.json(
        { error: "유효하지 않은 정모 ID입니다." },
        { status: 400 }
      );
    }

    const pool = getDbPool();
    await ensureSessionLiveStateSchema(pool);
    await pool.query(
      "DELETE FROM session_live_states WHERE meetup_id = $1;",
      [meetupId]
    );

    return NextResponse.json({ success: true, meetupId });
  } catch (err) {
    console.error("[DELETE /api/session-state] error:", err);
    return NextResponse.json(
      { success: false, message: "로컬 상태만 반영되었습니다." },
      { status: 200 }
    );
  }
}
