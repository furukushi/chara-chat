import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { FIELDS, errMsg, labelFrom } from "./shared";
import { CharacterAutoCreateForm } from "./character-auto-form";
import { ConfirmSheet, SendingOverlay, SheetHeader, useBackdropClose } from "./sheets";
import { CharacterDraftEditForm } from "./settings-form";
import { formatDateTime } from "./review";
import { CollapsibleFrame } from "./widgets";
import { listSnapshotInitialData, usePersistListSnapshot } from "./list-snapshot";

// キャラクター自動作成の画面部品。
// - CharacterCreateCells: 一覧上部の状態セルと、押した時の詳細・確認シート
// （入力フォームと作成直後の続けて作成ウィンドウは character-auto-form.tsx）
// 承認まではキャラ一覧へ出さず、下書き（character_create_drafts）だけを
// ここで扱う。生成は仲介（Muse）が行い、その後に全体設定のAIが
// 設定を見直してから確認待ちになる。

type DraftList = ApiResponse<typeof api, "listCharacterCreateDrafts">;
type DraftListItem = DraftList["drafts"][number];
type DraftDetail = ApiResponse<typeof api, "getCharacterCreateDraft">;

function cellText(d: DraftListItem): string {
  const rebuild = d.target_character_id != null;
  if (d.status === "awaiting_approval") {
    return rebuild ? T.characterAutoCreate.rebuildReadyCell(d.name) : T.characterAutoCreate.readyCell(d.name);
  }
  if (d.status === "failed") {
    return rebuild ? T.characterAutoCreate.rebuildFailedCell(d.name) : T.characterAutoCreate.failedCell(d.name);
  }
  // 生成後の設定見直し（全体設定のAI）の間は、作成中と分けて出す。
  if (d.phase === "review") {
    if (d.status === "auth_wait") {
      return rebuild ? T.characterAutoCreate.rebuildReviewingCellAuthWait(d.name) : T.characterAutoCreate.reviewingCellAuthWait(d.name);
    }
    if (d.status === "rate_wait") {
      return rebuild ? T.characterAutoCreate.rebuildReviewingCellRateWait(d.name) : T.characterAutoCreate.reviewingCellRateWait(d.name);
    }
    return rebuild ? T.characterAutoCreate.rebuildReviewingCell(d.name) : T.characterAutoCreate.reviewingCell(d.name);
  }
  if (d.status === "auth_wait") {
    return rebuild ? T.characterAutoCreate.rebuildingCellAuthWait(d.name) : T.characterAutoCreate.creatingCellAuthWait(d.name);
  }
  if (d.status === "rate_wait") {
    return rebuild ? T.characterAutoCreate.rebuildingCellRateWait(d.name) : T.characterAutoCreate.creatingCellRateWait(d.name);
  }
  return rebuild ? T.characterAutoCreate.rebuildingCell(d.name) : T.characterAutoCreate.creatingCell(d.name);
}

/** 一覧上部の自動作成セル（作成中・確認待ち・失敗）。
 * 確認待ちはレビュー確認待ちと同じ赤セル、作成中は青地で区別する。
 * 上のタブ（個人／グループ／小説）や他の確認セルとくっつかないよう、
 * レビュー確認待ちセルと同じく全体に上余白（mt-3）を付け、
 * セル同士は gap-2 で離す。 */
export function CharacterCreateCells() {
  const [openId, setOpenId] = useState<number | null>(null);
  const q = useQuery({
    queryKey: ["characterCreateDrafts"],
    queryFn: () => api.listCharacterCreateDrafts({}),
    refetchInterval: 10000,
    // 一覧へ戻った時に前回の作成中・確認待ちセルを即表示し、裏で取り直す。
    ...listSnapshotInitialData<DraftList>(
      "character-create-drafts",
      (v) => !!v && typeof v === "object" && Array.isArray((v as DraftList).drafts),
    ),
  });
  usePersistListSnapshot("character-create-drafts", q.data);
  const drafts = q.data?.drafts ?? [];
  if (drafts.length === 0 && openId === null) return null;
  return (
    <>
      {drafts.length > 0 && (
      <div className="mt-3 flex flex-col gap-2">
      {drafts.map((d) => {
        const ready = d.status === "awaiting_approval";
        const failed = d.status === "failed";
        return (
          <div
            key={d.id}
            className="flex items-center gap-2 rounded-2xl px-3 py-2.5"
            style={
              ready || failed
                ? { background: "var(--danger-soft)", border: "1px solid var(--danger)" }
                : { background: "var(--accent-soft)", border: "1px solid var(--accent)" }
            }
          >
            <p
              className="min-w-0 flex-1 text-sm font-bold"
              style={{ color: ready || failed ? "var(--danger)" : "var(--accent)" }}
            >
              {cellText(d)}
            </p>
            <button
              type="button"
              aria-label={d.target_character_id != null ? T.characterAutoCreate.rebuildCellAria(d.name) : T.characterAutoCreate.cellAria(d.name)}
              onClick={() => setOpenId(d.id)}
              className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold text-white"
              style={{ background: ready || failed ? "var(--danger)" : "var(--accent-bg)" }}
            >
              {T.characterAutoCreate.cellButton}
            </button>
          </div>
        );
      })}
      </div>
      )}
      {openId !== null && (
        <CharacterCreateDraftSheet draftId={openId} onClose={() => setOpenId(null)} />
      )}
    </>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  if (!value.trim()) return null;
  return (
    <div className="mt-3">
      <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{label}</p>
      <p className="mt-0.5 whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>{value}</p>
    </div>
  );
}

/** 生成された設定の詳細（空でない項目だけ、見出し付きで全文）。
 * 生成プロンプト（AI入力）に入る項目は全て出す: 名前・人物概要・
 * 演じる時期・状況・人物設定・過去の出来事・思い出・外見の特徴・
 * 一人称・一般的な二人称・話し方・話し方の補足規則・挨拶の例・
 * 他キャラとの関係・特徴の出やすさ・反応・振る舞いの特徴・
 * 行動・態度の補足（profile.ts の設定本文＋character-relations.ts の
 * 関係節と対応）。テーマカラーは設定フォームと同じく挨拶の例の下に
 * 出し、生成対象外の参考資料（参考リンク・参考リンクのまとめ・
 * 参考動画URL）は末尾に「参考資料」と区別して出す。関係が無い
 * キャラでは関係の欄自体を出さない。 */
function DraftProfileDetail({ form }: { form: NonNullable<DraftDetail["form"]> }) {
  const E = T.settingsEdit;
  const relations = (form.character_relations ?? []).filter(
    (r) => r.target_name.trim() && r.attitude.trim(),
  );
  const traits = form.traits.filter((tr) => tr.label.trim());
  const hasReference =
    form.background_links.some((l) => l.trim()) ||
    !!form.link_summary.trim() ||
    form.video_urls.some((l) => l.trim());
  return (
    <div>
      <DetailRow label={E.labelName} value={form.name} />
      <DetailRow label={E.labelSummary} value={form.summary} />
      <DetailRow label={E.labelPortrayalFocus} value={form.portrayal_focus} />
      <DetailRow label={E.labelBackgroundText} value={form.background_text} />
      {form.background_text.length > 4000 && (
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          {T.characterAutoCreate.backgroundTextTruncatedNote}
        </p>
      )}
      <DetailRow label={E.labelAvatarMemory} value={form.avatar_memory} />
      {form.elements.filter((el) => el.value.trim()).length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{E.sectionAppearance}</p>
          {form.elements.filter((el) => el.value.trim()).map((el) => (
            <p key={el.key} className="mt-0.5 whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>
              {el.key}: {el.value}
            </p>
          ))}
        </div>
      )}
      <DetailRow label={E.labelFirstPerson} value={form.speech_first_person} />
      <DetailRow label={E.labelSecondPerson} value={form.speech_second_person} />
      <DetailRow label={E.labelSpeechStyle} value={form.speech_style} />
      <DetailRow label={E.labelSpeechMemo} value={form.speech_memo} />
      <DetailRow label={E.labelGreeting} value={form.greeting} />
      {form.theme_color && (
        <div className="mt-3">
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{E.labelThemeColor}</p>
          <p className="mt-0.5 flex items-center gap-2 text-sm" style={{ color: "var(--text)" }}>
            <span
              aria-hidden="true"
              className="inline-block h-4 w-4 shrink-0 rounded-full"
              style={{ background: form.theme_color, border: "1px solid var(--border)" }}
            />
            {form.theme_color}
          </p>
        </div>
      )}
      {relations.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{E.sectionRelations}</p>
          <p className="mt-0.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {E.relationsNote}
          </p>
          {relations.map((r, i) => (
            <div key={i} className="mt-1.5">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                {r.target_name}
                <span className="ml-2 text-xs font-bold" style={{ color: "var(--dim)" }}>
                  {r.always_include ? E.relationsAlwaysIncludeShort : E.relationsSameSeatOnly}
                </span>
              </p>
              <p className="whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>{r.attitude}</p>
            </div>
          ))}
        </div>
      )}
      {traits.length > 0 && (
        <div className="mt-3">
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>{E.sectionFlavor}</p>
          <p className="mt-0.5 text-sm" style={{ color: "var(--text)" }}>
            {E.labelFlavorLevel} {form.flavor_level}/5
            {E.flavorLevelDescriptions[form.flavor_level] && (
              <span style={{ color: "var(--dim)" }}>
                （{E.flavorLevelDescriptions[form.flavor_level]}）
              </span>
            )}
          </p>
          {traits.map((tr) => (
            <div key={tr.id} className="mt-1">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                {tr.label}{tr.enabled ? "" : `（${E.traitDisabled}）`}
              </p>
              <p className="text-xs" style={{ color: "var(--dim)" }}>
                {E.traitFrequencyLabel} {tr.frequency ?? form.flavor_level}/5
                {tr.frequency === null && `（${E.traitFrequencyFollow}）`}
                {tr.scenes.length > 0 && ` ・ ${E.traitScenesLabel} ${tr.scenes.join("、")}`}
              </p>
              {tr.examples.filter(Boolean).map((ex, i) => (
                <p key={i} className="whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>・{ex}</p>
              ))}
            </div>
          ))}
        </div>
      )}
      <DetailRow label={E.labelVideoNotes} value={form.video_notes} />
      {hasReference && (
        <div className="mt-5">
          <p className="text-xs font-bold" style={{ color: "var(--dim)" }}>
            {E.sectionDetail}
            <span
              className="ml-2 inline-block rounded-full px-2 py-0.5 align-middle text-[11px] font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
            >
              {E.tagNotForGeneration}
            </span>
          </p>
          <DetailRow label={E.labelLinks} value={form.background_links.join("\n")} />
          <DetailRow label={E.labelLinkSummary} value={form.link_summary} />
          <DetailRow label={E.labelVideoUrls} value={form.video_urls.join("\n")} />
        </div>
      )}
    </div>
  );
}

function CharacterCreateDraftSheet({
  draftId,
  onClose,
}: {
  draftId: number;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const backdrop = useBackdropClose(onClose);
  const [confirm, setConfirm] = useState<"discard" | "cancel" | null>(null);
  const [editing, setEditing] = useState(false);
  const [editingInput, setEditingInput] = useState(false);
  const [editSaved, setEditSaved] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  const q = useQuery({
    queryKey: ["characterCreateDraft", draftId],
    queryFn: () => api.getCharacterCreateDraft({ draft_id: draftId }),
    refetchInterval: 10000,
  });
  const d = q.data;

  // 開いた時は一番上（キャラクター設定）から見せる。読み込み完了で
  // 内容が一気に伸びるとスクロール位置が下へ寄ることがあるため、
  // 初回表示の時に先頭へ戻す（定期再取得では戻さない）。
  const panelRef = useRef<HTMLDivElement>(null);
  const loaded = !!d;
  useEffect(() => {
    if (!loaded) return;
    const toTop = () => panelRef.current?.scrollTo({ top: 0 });
    toTop();
    // 入場アニメーション（200ms）や画像読み込みでレイアウトが
    // 落ち着いた後にもう一度先頭へ戻す。
    const timer = window.setTimeout(toTop, 350);
    return () => window.clearTimeout(timer);
  }, [loaded, draftId]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["characterCreateDrafts"] });
    void queryClient.invalidateQueries({ queryKey: ["characterCreateDraft", draftId] });
    void queryClient.invalidateQueries({ queryKey: ["home"] });
  };

  const approve = useMutation({
    mutationFn: () => api.approveCharacterCreateDraft({ draft_id: draftId }),
    onSuccess: (res) => {
      invalidate();
      // 承認応答のキャラIDは id。
      const targetId = q.data?.target_character_id ?? res?.id;
      if (targetId != null) {
        void queryClient.invalidateQueries({ queryKey: ["character-settings", targetId] });
        void queryClient.invalidateQueries({ queryKey: ["character-settings-form", targetId] });
        void queryClient.invalidateQueries({ queryKey: ["chat", targetId] });
        void queryClient.invalidateQueries({ queryKey: ["group"] });
      }
      // 次の作成の案内は受付直後に出すため、承認後はそのまま閉じる。
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.characterAutoCreate.approveFailed)),
  });
  const discard = useMutation({
    mutationFn: () => api.discardCharacterCreateDraft({ draft_id: draftId }),
    onSuccess: () => {
      invalidate();
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.characterAutoCreate.discardFailed)),
  });
  const retry = useMutation({
    mutationFn: () => api.retryCharacterCreateDraft({ draft_id: draftId }),
    onSuccess: invalidate,
    onError: (e) => setError(errMsg(e, T.characterAutoCreate.retryFailed)),
  });
  const rereview = useMutation({
    mutationFn: () => api.submitCharacterCreateReReview({ draft_id: draftId, feedback: feedback.trim() }),
    onSuccess: () => {
      setFeedback("");
      invalidate();
      // 新規作成でも作り直しでも、再レビューを送ったら承認画面を閉じる。
      onClose();
    },
    onError: (e) => setError(errMsg(e, T.characterAutoCreate.rereviewFailed)),
  });
  // 見直しに失敗して確認待ちの下書きだけ、見直しそのものを再実行する。
  // 画面は閉じず、見直し中の表示へ切り替わるのを見せる。
  const reviewRetry = useMutation({
    mutationFn: () => api.retryCharacterCreateReview({ draft_id: draftId }),
    onSuccess: invalidate,
    onError: (e) => setError(errMsg(e, T.characterAutoCreate.reviewRetryFailed)),
  });

  const ready = d?.status === "awaiting_approval";
  const failed = d?.status === "failed";
  const creating = !!d && !ready && !failed;
  const rebuild = d?.target_character_id != null;

  const approveButtons = (aria: string) =>
    ready ? (
      <button
        type="button"
        aria-label={aria}
        disabled={approve.isPending || reviewRetry.isPending}
        onClick={() => approve.mutate()}
        className="w-full rounded-full px-4 py-3 font-bold text-white disabled:opacity-50"
        style={{ background: "var(--danger)" }}
      >
        {approve.isPending ? T.characterAutoCreate.approving : rebuild ? T.characterAutoCreate.rebuildApproveButton : T.characterAutoCreate.approveButton}
      </button>
    ) : null;

  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={d ? (rebuild ? T.characterAutoCreate.rebuildSheetAria(d.name) : T.characterAutoCreate.sheetAria(d.name)) : T.characterAutoCreate.title} {...backdrop}>
      <div
        ref={panelRef}
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-4"
        // overflowAnchor: 読み込み完了で内容が伸びた時にスクロール
        // アンカリングで位置が下へ寄らないようにする（開いた時は
        // 一番上のキャラクター設定から見せるため）。
        style={{ background: "var(--surface)", color: "var(--text)", overflowAnchor: "none" }}
        onClick={(e) => e.stopPropagation()}
      >
        <SheetHeader
          title={d ? (rebuild ? T.characterAutoCreate.rebuildSheetTitle(d.name) : T.characterAutoCreate.sheetTitle(d.name)) : T.characterAutoCreate.title}
          closeAria={T.characterAutoCreate.closeAria}
          onClose={onClose}
        />
        {!d ? (
          <p className="py-8 text-center text-sm" style={{ color: "var(--dim)" }}>
            {q.isError ? T.characterAutoCreate.loadFailed : T.common.loading}
          </p>
        ) : editing && d.profile_json ? (
          <CharacterDraftEditForm
            initial={d.form}
            onCancel={() => setEditing(false)}
            onSaved={() => {
              setEditing(false);
              setEditSaved(true);
              invalidate();
            }}
            onSaveFields={async (fields) => {
              await api.updateCharacterCreateDraftProfile({ draft_id: draftId, ...fields });
            }}
          />
        ) : editingInput ? (
          <CharacterAutoCreateForm
            initial={{
              name: d.name,
              description: d.description,
              image: d.image_base64 ? { image_base64: d.image_base64, image_mime: d.image_mime ?? "image/jpeg" } : null,
            }}
            submitLabel={T.characterAutoCreate.editInputSubmit}
            submittingLabel={T.characterAutoCreate.submitting}
            failLabel={T.characterAutoCreate.editInputFailed}
            onSubmit={async (input) => {
              await api.updateCharacterCreateDraftInput({
                draft_id: draftId,
                name: input.name,
                description: input.description,
                image_base64: input.image?.image_base64 ?? "",
                image_mime: input.image?.image_mime ?? "",
              });
              setEditingInput(false);
              invalidate();
            }}
          />
        ) : (
          <div>
            {d.image_base64 && (
              <img
                src={`data:${d.image_mime ?? "image/jpeg"};base64,${d.image_base64}`}
                alt={d.name}
                draggable={false}
                width={96}
                height={96}
                className="mx-auto rounded-full object-cover"
                style={{ width: 96, height: 96 }}
              />
            )}
            <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
              {ready
                ? rebuild ? T.characterAutoCreate.rebuildStatusReady : T.characterAutoCreate.statusReady
                : failed
                  ? rebuild ? T.characterAutoCreate.rebuildStatusFailed : T.characterAutoCreate.statusFailed
                  : d.status === "auth_wait"
                    ? T.characterAutoCreate.statusAuthWait
                    : d.status === "rate_wait" && d.resume_at
                      ? T.characterAutoCreate.statusRateWait(formatDateTime(d.resume_at))
                      : d.phase === "review"
                        ? T.characterAutoCreate.statusReviewing
                        : T.characterAutoCreate.statusCreating}
            </p>
            {failed && d.fail_reason && (
              <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>
                {T.characterAutoCreate.failReasonLabel(
                  labelFrom(T.review.failReasons, d.fail_reason, T.review.failWithDetail, T.review.failFallback),
                )}
                {d.fail_detail ? `（${d.fail_detail}）` : ""}
              </p>
            )}
            {ready && d.fail_reason && (
              <p className="mt-1 text-sm" style={{ color: "var(--danger)" }}>
                {T.characterAutoCreate.reviewFailedNote(
                  labelFrom(T.review.failReasons, d.fail_reason, T.review.failWithDetail, T.review.failFallback),
                )}
              </p>
            )}
            {editSaved && (
              <p className="mt-2 text-sm" style={{ color: "var(--good)" }}>{T.characterAutoCreate.editSaved}</p>
            )}
            {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}

            <div className="mt-3">{approveButtons(rebuild ? T.characterAutoCreate.rebuildApproveButtonTopAria : T.characterAutoCreate.approveButtonTopAria)}</div>
            {ready && d.fail_reason && (
              <button
                type="button"
                disabled={reviewRetry.isPending || approve.isPending}
                onClick={() => reviewRetry.mutate()}
                className="mt-2 w-full rounded-full px-4 py-3 font-bold text-white disabled:opacity-50"
                style={{ background: "var(--accent-bg)" }}
              >
                {reviewRetry.isPending ? T.characterAutoCreate.reviewRetrySending : T.characterAutoCreate.reviewRetryButton}
              </button>
            )}

            {/* 完了後のキャラ設定がどうなっているかを見やすくするため、
                キャラクター設定を一番上（状態・承認ボタンの直後）に出し、
                入力した説明・作成の意図・見直しの意図は下の「詳細」に
                折りたたみ（初期状態は閉）で置く。 */}
            {d.profile_json !== "" && (
              <>
                <div className="mt-5 flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>
                    {T.characterAutoCreate.detailHeading}
                  </h3>
                  {ready && (
                    <button
                      type="button"
                      onClick={() => setEditing(true)}
                      className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
                      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    >
                      {T.characterAutoCreate.editButton}
                    </button>
                  )}
                </div>
                <DraftProfileDetail form={d.form} />
              </>
            )}

            <h3 className="mt-6 text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.characterAutoCreate.detailSectionHeading}
            </h3>
            <div className="mt-2 flex flex-col gap-2">
              <CollapsibleFrame title={T.characterAutoCreate.inputHeading}>
                <DetailRow label={T.characterAutoCreate.nameLabel} value={d.name} />
                <DetailRow label={T.characterAutoCreate.descriptionHeading} value={d.description} />
                {d.feedback && (
                  <DetailRow label={T.characterAutoCreate.rereviewHeading} value={d.feedback} />
                )}
              </CollapsibleFrame>
              {d.intent && (
                <CollapsibleFrame title={T.characterAutoCreate.intentHeading}>
                  <p className="mt-3 whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>{d.intent}</p>
                </CollapsibleFrame>
              )}
              {d.review_intent && (
                <CollapsibleFrame title={T.characterAutoCreate.reviewIntentHeading}>
                  <p className="mt-3 whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>{d.review_intent}</p>
                </CollapsibleFrame>
              )}
            </div>

            {d.history.length > 0 && (
              <>
                <h3 className="mt-5 text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.characterAutoCreate.historyHeading}
                </h3>
                {d.history.map((h, i) => (
                  <div key={i} className="mt-2 rounded-2xl p-3" style={{ background: "var(--surface-alt)" }}>
                    <p className="text-xs" style={{ color: "var(--dim)" }}>
                      {formatDateTime(h.created_at)}・
                      {h.status === "done" ? T.characterAutoCreate.historyDone : T.characterAutoCreate.historyFailed}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap text-sm" style={{ color: "var(--text)" }}>{h.feedback}</p>
                    {h.intent && (
                      <p className="mt-1 whitespace-pre-wrap text-sm" style={{ color: "var(--dim)" }}>{h.intent}</p>
                    )}
                  </div>
                ))}
              </>
            )}

            {(ready || (failed && d.profile_json !== "")) && (
              <div className="mt-5">
                <h3 className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.characterAutoCreate.rereviewHeading}
                </h3>
                <p className="text-xs" style={{ color: "var(--dim)" }}>{T.characterAutoCreate.rereviewDesc}</p>
                <label className="sr-only" htmlFor="auto-create-rereview">
                  {T.characterAutoCreate.rereviewLabel}
                </label>
                <textarea
                  id="auto-create-rereview"
                  rows={3}
                  placeholder={T.characterAutoCreate.rereviewPlaceholder}
                  aria-label={T.characterAutoCreate.rereviewLabel}
                  {...FIELDS.submitCharacterCreateReReview.feedback}
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  className="mt-2 w-full rounded-xl px-3 py-2.5 text-sm"
                  style={{ background: "var(--surface-alt)", color: "var(--text)", border: "1px solid var(--border)" }}
                />
                <button
                  type="button"
                  disabled={rereview.isPending || !feedback.trim()}
                  onClick={() => rereview.mutate()}
                  className="mt-2 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {rereview.isPending ? T.characterAutoCreate.rereviewSending : T.characterAutoCreate.rereviewSubmit}
                </button>
              </div>
            )}

            {failed && (
              <div className="mt-5 flex flex-col gap-2">
                <button
                  type="button"
                  disabled={retry.isPending}
                  onClick={() => retry.mutate()}
                  className="w-full rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
                  style={{ background: "var(--accent-bg)" }}
                >
                  {T.characterAutoCreate.retryButton}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingInput(true)}
                  className="w-full rounded-full px-4 py-2.5 font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                >
                  {T.characterAutoCreate.editInputButton}
                </button>
              </div>
            )}

            <div className="mt-5">{approveButtons(rebuild ? T.characterAutoCreate.rebuildApproveButtonBottomAria : T.characterAutoCreate.approveButtonBottomAria)}</div>

            <button
              type="button"
              disabled={discard.isPending}
              onClick={() => setConfirm(creating ? "cancel" : "discard")}
              className="mt-3 w-full rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
              style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
            >
              {creating ? (rebuild ? T.characterAutoCreate.rebuildCancelButton : T.characterAutoCreate.cancelButton) : T.characterAutoCreate.discardButton}
            </button>
          </div>
        )}
      </div>
      {confirm && (
        <ConfirmSheet
          title={confirm === "cancel" ? (rebuild ? T.characterAutoCreate.rebuildCancelButton : T.characterAutoCreate.cancelButton) : T.characterAutoCreate.discardButton}
          body={confirm === "cancel" ? (rebuild ? T.characterAutoCreate.rebuildCancelConfirm : T.characterAutoCreate.cancelConfirm) : rebuild ? T.characterAutoCreate.rebuildDiscardConfirm : T.characterAutoCreate.discardConfirm}
          confirmLabel={confirm === "cancel" ? T.characterAutoCreate.cancelDo : T.characterAutoCreate.discardDo}
          onConfirm={() => {
            setConfirm(null);
            discard.mutate();
          }}
          onCancel={() => setConfirm(null)}
        />
      )}
      {rereview.isPending && <SendingOverlay label={T.characterAutoCreate.rereviewSending} />}
    </div>
  );
}
