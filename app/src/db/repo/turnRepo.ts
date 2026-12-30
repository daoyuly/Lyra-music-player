import type { DialogueTurn } from "../../types";
import { getDb } from "../client";
import { toRow, fromRow, DialogueTurnRow } from "../codec/dialogueTurn";

export async function insertTurn(t: DialogueTurn): Promise<void> {
  const row = toRow(t);
  const db = await getDb();
  await db.execute(
    `INSERT INTO dialogue_turns
     (id, timestamp, user_utterance_json, agent_response_json,
      user_reaction_json, current_emotion_json, emotion_delta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.timestamp,
      row.user_utterance_json,
      row.agent_response_json,
      row.user_reaction_json,
      row.current_emotion_json,
      row.emotion_delta_json,
    ],
  );
}

export async function getTurn(id: string): Promise<DialogueTurn | null> {
  const db = await getDb();
  const rows = await db.select<DialogueTurnRow[]>(
    `SELECT id, timestamp, user_utterance_json, agent_response_json,
            user_reaction_json, current_emotion_json, emotion_delta_json, turn_latency_ms
     FROM dialogue_turns WHERE id = ?`,
    [id],
  );
  return rows.length === 0 ? null : fromRow(rows[0]);
}

export async function listRecentTurns(limit: number): Promise<DialogueTurn[]> {
  const db = await getDb();
  const rows = await db.select<DialogueTurnRow[]>(
    `SELECT id, timestamp, user_utterance_json, agent_response_json,
            user_reaction_json, current_emotion_json, emotion_delta_json, turn_latency_ms
     FROM dialogue_turns ORDER BY timestamp DESC LIMIT ?`,
    [limit],
  );
  return rows.map(fromRow);
}

/** Context for get_recent_plays: only turns backed by a confirmed audio start. */
export async function listRecentPlayedTurns(limit: number): Promise<DialogueTurn[]> {
  const db = await getDb();
  const rows = await db.select<DialogueTurnRow[]>(
    `SELECT t.id, p.started_at AS timestamp, t.user_utterance_json, t.agent_response_json,
            t.user_reaction_json, t.current_emotion_json, t.emotion_delta_json, t.turn_latency_ms
     FROM playback_events p JOIN dialogue_turns t ON t.id = p.turn_id
     ORDER BY p.started_at DESC, p.rowid DESC LIMIT ?`,
    [limit],
  );
  return rows.map(fromRow);
}

export async function updateTurn(t: DialogueTurn): Promise<void> {
  const row = toRow(t);
  const db = await getDb();
  await db.execute(
    `UPDATE dialogue_turns SET
       user_utterance_json = ?,
       agent_response_json = ?,
       user_reaction_json = ?,
       current_emotion_json = ?,
       emotion_delta_json = ?
     WHERE id = ?`,
    [
      row.user_utterance_json,
      row.agent_response_json,
      row.user_reaction_json,
      row.current_emotion_json,
      row.emotion_delta_json,
      row.id,
    ],
  );
}

/** Sprint 11: record the end-to-end turn latency (user submit → song
 *  starts playing). Called from Orchestrator once runTurnWithEmotion
 *  resolves. Best-effort — a failing UPDATE just drops the sample. */
export async function setTurnLatency(id: string, ms: number): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE dialogue_turns SET turn_latency_ms = ? WHERE id = ?`,
    [ms, id],
  );
}

export async function countTurns(): Promise<number> {
  const db = await getDb();
  const rows = await db.select<{ n: number }[]>(
    `SELECT COUNT(*) as n FROM dialogue_turns`,
  );
  return rows[0]?.n ?? 0;
}

/** Only patch the note. An async explanation must never overwrite listening progress. */
export async function setRationale(id: string, rationale: string): Promise<void> {
  const db = await getDb();
  await db.execute(
    `UPDATE dialogue_turns SET agent_response_json = json_set(agent_response_json, '$.rationale', ?)
     WHERE id = ?`,
    [rationale, id],
  );
}
