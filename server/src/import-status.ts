import type { Ctx } from "@hatch/space-sdk";
import { setMeta, getMeta, getMetaMany } from "./core";
import type { Db } from "./core";
import { IMPORT_MESSAGE, buildSlugMessage } from "./mediator";
import { notifyErrorStopped } from "./notify";


// ------------------------------------------------------- 一括取り込みのステータス
// 取り込み状態は meta に保持する（import_state / import_started_at /
// import_finished_at / import_note）。kickImport が running を記録し、
// 実施中は二重起動しない。仲介は最後に reportImportResult で done /
// failed と追加・更新・スキップ件数を含む note を記録する。
// running のまま20分を超えたら時間切れとして failed に確定させる。
// 結果表示を閉じたことは import_dismissed_finished_at に、その結果の
// 終了時刻を記録する。画面側の状態だけに持たせると、画面を離れて
// 戻る／再読み込みするたびに同じ結果が再表示されてしまうため。
// 次の取り込みは終了時刻が変わるので、閉じた記録とは一致せず表示される。
export const IMPORT_TIMEOUT_MS = 20 * 60 * 1000;
const IMPORT_TIMEOUT_NOTE = "取り込みが20分以上終わらなかったため、時間切れとして終了しました。もう一度お試しください。";

export type ImportStatusData = {
  state: "idle" | "running" | "done" | "failed";
  started_at: string | null;
  finished_at: string | null;
  note: string;
};

/** 取り込みステータスの meta 書き込み（状態・終了時刻・note をまとめて書く）。
 * 開始時は startedAt と clearFinished を渡す（開始時刻を記録し、終了時刻を消す）。 */
export async function writeImportStatus(
  db: Db,
  state: "running" | "done" | "failed",
  note: string,
  opts?: { startedAt?: number; clearFinished?: boolean; finishedAt?: number },
) {
  await setMeta(db, "import_state", state);
  if (opts?.startedAt !== undefined) await setMeta(db, "import_started_at", String(opts.startedAt));
  await setMeta(
    db,
    "import_finished_at",
    opts?.clearFinished ? "" : String(opts?.finishedAt ?? Date.now()),
  );
  await setMeta(db, "import_note", note);
  if (state === "failed") {
    // 取り込みが止まった状態なので通知する（全体設定「エラーが出た時に
    // Museに通知する」、既定 ON）。同じ実行（開始時刻）の結果報告が
    // 重なっても1件だけにする。
    const startedRaw = (await getMeta(db, "import_started_at")) || note;
    await notifyErrorStopped(db, {
      key: `bulk-import:${startedRaw}`,
      what: "アバター管理からの一括取り込み",
      reason: "failed",
      detail: note,
    });
  }
}

export async function readImportStatus(
  db: Db,
): Promise<ImportStatusData & { dismissed: boolean }> {
  const m = await getMetaMany(db, [
    "import_state",
    "import_started_at",
    "import_finished_at",
    "import_note",
    "import_dismissed_finished_at",
  ]);
  const rawState = m.get("import_state") ?? "";
  const startedRaw = Number(m.get("import_started_at") || "0");
  const finishedRaw = Number(m.get("import_finished_at") || "0");
  const note = m.get("import_note") ?? "";
  const state: ImportStatusData["state"] =
    rawState === "running" || rawState === "done" || rawState === "failed" ? rawState : "idle";
  if (state === "running" && startedRaw > 0 && Date.now() - startedRaw > IMPORT_TIMEOUT_MS) {
    // 返す終了時刻と記録する終了時刻を同じ値にする（ずれていると、
    // この結果表示を閉じても閉じた記録と一致せず再表示されてしまう）。
    const finishedAt = Date.now();
    await writeImportStatus(db, "failed", IMPORT_TIMEOUT_NOTE, { finishedAt });
    return {
      state: "failed",
      started_at: new Date(startedRaw).toISOString(),
      finished_at: new Date(finishedAt).toISOString(),
      note: IMPORT_TIMEOUT_NOTE,
      dismissed: false,
    };
  }
  return {
    state,
    started_at: startedRaw > 0 ? new Date(startedRaw).toISOString() : null,
    finished_at: finishedRaw > 0 ? new Date(finishedRaw).toISOString() : null,
    note: state === "idle" ? "" : note,
    dismissed:
      (state === "done" || state === "failed") &&
      finishedRaw > 0 &&
      m.get("import_dismissed_finished_at") === String(finishedRaw),
  };
}

/** 結果表示を閉じたことを記録する。finishedAt は閉じた表示の終了時刻
 * （ISO文字列）で、現在の結果と一致する時だけ記録する。表示を見ている
 * 間に次の取り込み結果へ変わっていたら、新しい結果は閉じない。 */
export async function dismissImportStatus(db: Db, finishedAt: string): Promise<boolean> {
  const current = await readImportStatus(db);
  if (
    (current.state !== "done" && current.state !== "failed") ||
    !current.finished_at ||
    current.finished_at !== finishedAt
  ) {
    return false;
  }
  await setMeta(
    db,
    "import_dismissed_finished_at",
    String(new Date(current.finished_at).getTime()),
  );
  return true;
}

export async function kickImport(ctx: Ctx, db: Db): Promise<boolean> {
  const current = await readImportStatus(db);
  if (current.state === "running") return false;
  const now = Date.now();
  await writeImportStatus(db, "running", "", { startedAt: now, clearFinished: true });
  try {
    const message = await buildSlugMessage(ctx, db, IMPORT_MESSAGE);
    await ctx.agent.spawnTask(`${message}\n\n（batch_id: import-${now}）`);
    return true;
  } catch {
    await writeImportStatus(db, "failed", "取り込みの開始に失敗しました。もう一度お試しください。");
    return false;
  }
}
