import { connection, NextResponse } from "next/server";
import type { Pool } from "pg";
import {
  DEFAULT_DESIGNATED_SHUTTLECOCKS,
  normalizeDesignatedShuttlecockList,
  type DesignatedShuttlecockItem,
} from "@/data/shuttlecocksData";
import { getDbPool } from "@/lib/db";

let designatedShuttlecocksSchemaReady: Promise<void> | null = null;

async function ensureDesignatedShuttlecocksSchema(pool: Pool): Promise<void> {
  if (!designatedShuttlecocksSchemaReady) {
    designatedShuttlecocksSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS club_designated_shuttlecocks (
          id                INTEGER PRIMARY KEY CHECK (id = 1),
          shuttlecocks_json JSONB NOT NULL,
          updated_at_ms     BIGINT NOT NULL DEFAULT 0,
          updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
    })().catch((err) => {
      designatedShuttlecocksSchemaReady = null;
      throw err;
    });
  }
  await designatedShuttlecocksSchemaReady;
}

/**
 * 모임 전체(모든 정모 일정 공통) 지정콕 목록 조회
 * GET /api/designated-shuttlecocks
 */
export async function GET() {
  await connection();
  try {
    const pool = getDbPool();
    await ensureDesignatedShuttlecocksSchema(pool);

    const { rows } = await pool.query<{
      shuttlecocks_json: unknown;
      updated_at_ms: string | number;
    }>(
      `
      SELECT shuttlecocks_json, updated_at_ms
      FROM club_designated_shuttlecocks
      WHERE id = 1;
      `
    );

    if (rows.length === 0) {
      return NextResponse.json({
        source: "default",
        shuttlecocks: DEFAULT_DESIGNATED_SHUTTLECOCKS,
        updatedAt: 0,
      });
    }

    return NextResponse.json({
      source: "db",
      shuttlecocks: normalizeDesignatedShuttlecockList(
        rows[0].shuttlecocks_json
      ),
      updatedAt: Number(rows[0].updated_at_ms) || 0,
    });
  } catch (err) {
    console.error("[GET /api/designated-shuttlecocks] DB fallback:", err);
    return NextResponse.json({
      source: "fallback",
      shuttlecocks: DEFAULT_DESIGNATED_SHUTTLECOCKS,
      updatedAt: 0,
    });
  }
}

/**
 * 모임 전체(모든 정모 일정 공통) 지정콕 목록 저장/동기화 (단조 증가 updatedAt 기준)
 * PUT /api/designated-shuttlecocks
 */
export async function PUT(request: Request) {
  await connection();
  try {
    const body = (await request.json()) as {
      shuttlecocks?: DesignatedShuttlecockItem[];
      updatedAt?: number;
    };

    if (!Array.isArray(body.shuttlecocks)) {
      return NextResponse.json(
        { error: "유효하지 않은 지정콕 목록 요청입니다." },
        { status: 400 }
      );
    }

    const normalized = normalizeDesignatedShuttlecockList(body.shuttlecocks);
    const nextUpdatedAt =
      Number.isFinite(Number(body.updatedAt)) && Number(body.updatedAt) > 0
        ? Math.floor(Number(body.updatedAt))
        : Date.now();

    const pool = getDbPool();
    await ensureDesignatedShuttlecocksSchema(pool);

    const { rows } = await pool.query<{
      shuttlecocks_json: unknown;
      updated_at_ms: string | number;
    }>(
      `
      INSERT INTO club_designated_shuttlecocks (
        id,
        shuttlecocks_json,
        updated_at_ms,
        updated_at
      )
      VALUES (1, $1::jsonb, $2, now())
      ON CONFLICT (id) DO UPDATE
      SET shuttlecocks_json = CASE
            WHEN $2 >= club_designated_shuttlecocks.updated_at_ms
              THEN EXCLUDED.shuttlecocks_json
            ELSE club_designated_shuttlecocks.shuttlecocks_json
          END,
          updated_at_ms = GREATEST(
            club_designated_shuttlecocks.updated_at_ms,
            $2
          ),
          updated_at = now()
      RETURNING shuttlecocks_json, updated_at_ms;
      `,
      [JSON.stringify(normalized), nextUpdatedAt]
    );

    const savedRow = rows[0];
    return NextResponse.json({
      success: true,
      shuttlecocks: savedRow
        ? normalizeDesignatedShuttlecockList(savedRow.shuttlecocks_json)
        : normalized,
      updatedAt: savedRow ? Number(savedRow.updated_at_ms) : nextUpdatedAt,
    });
  } catch (err) {
    console.error("[PUT /api/designated-shuttlecocks] DB fallback:", err);
    return NextResponse.json({
      success: false,
      fallback: true,
    });
  }
}
