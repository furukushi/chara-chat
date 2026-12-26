import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { errMsg, useTopScrollRef } from "./shared";
import { SheetHeader } from "./sheets";
import { DiffList, RevisionJsonDetails } from "./review";
import { listSnapshotInitialData, usePersistListSnapshot } from "./list-snapshot";

// 取り込み待ちの通知セルと承認ウィンドウ。
// 一括取り込み・手動のJSON取り込みで既存キャラに差分があった分は
// まだ適用されず、一覧上に「取り込み待ちのキャラがn人います」と出る。
// 押すと承認ウィンドウが開き、変更があったキャラを名前だけ一覧表示する。
// セルをタップするとレビュー承認と同じ形式で差分が見られ、
// 1人ごとに承認・却下できる。ウィンドウ自体にも全て承認・全て却下がある。
// 承認・却下で人数が減り、0人で通知もウィンドウも閉じる。

type PendingList = ApiResponse<typeof api, "listPendingImports">;
type PendingItem = PendingList["items"][number];

function PendingItemCell({
  item,
  busy,
  onApprove,
  onReject,
  approvingId,
  rejectingId,
}: {
  item: PendingItem;
  busy: boolean;
  onApprove: (item: PendingItem) => void;
  onReject: (item: PendingItem) => void;
  approvingId: number | null;
  rejectingId: number | null;
}) {
  const [open, setOpen] = useState(false);
  const detail = useQuery({
    queryKey: ["pendingImport", item.id],
    queryFn: () => api.getPendingImport({ id: item.id }),
    enabled: open,
    refetchOnWindowFocus: false,
  });
  return (
    <div className="rounded-2xl" style={{ background: "var(--surface-alt)" }}>
      <button
        type="button"
        aria-label={T.importApproval.itemAria(item.character_name)}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left"
      >
        <span className="min-w-0 flex-1 truncate text-sm font-bold" style={{ color: "var(--text)" }}>
          {item.character_name}
        </span>
        <span aria-hidden="true" className="shrink-0 text-sm" style={{ color: "var(--dim)" }}>
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && (
        <div className="px-3 pb-3">
          {detail.isPending && (
            <p className="text-sm" style={{ color: "var(--dim)" }}>{T.common.loading}</p>
          )}
          {detail.error && (
            <p className="text-sm" style={{ color: "var(--danger)" }}>{T.importApproval.loadFailed}</p>
          )}
          {detail.data?.stale && <p role="alert" style={{ color: "var(--danger)" }}>{T.importApproval.stale}</p>}
          {detail.data && !detail.data.stale && (
            <>
              <DiffList diff={detail.data.diff} />
              <RevisionJsonDetails beforeJson={detail.data.before_json} afterJson={detail.data.after_json} />
            </>
          )}
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              aria-label={T.importApproval.approveAria(item.character_name)}
              disabled={busy || !detail.data || detail.data.stale || detail.isError}
              onClick={() => onApprove(item)}
              className="flex-1 rounded-full px-4 py-2.5 font-bold text-white disabled:opacity-50"
              style={{ background: "var(--accent-bg)" }}
            >
              {approvingId === item.id ? T.importApproval.approving : T.importApproval.approve}
            </button>
            <button
              type="button"
              aria-label={T.importApproval.rejectAria(item.character_name)}
              disabled={busy}
              onClick={() => onReject(item)}
              className="flex-1 rounded-full px-4 py-2.5 font-bold disabled:opacity-50"
              style={{ background: "var(--surface)", color: "var(--danger)" }}
            >
              {rejectingId === item.id ? T.importApproval.rejecting : T.importApproval.reject}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ImportApprovalSheet({
  items,
  onClose,
}: {
  items: PendingItem[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const panelRef = useTopScrollRef<HTMLDivElement>();
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["pendingImports"] });
    queryClient.invalidateQueries({ queryKey: ["home"] });
  };
  const approve = useMutation({
    mutationFn: async (item: PendingItem) => await api.approvePendingImport({ id: item.id }),
    onSuccess: (r) => {
      invalidate();
      const imageFailed = r.image_status === "failed_kept_existing" || r.image_status === "failed";
      if (imageFailed) {
        setNotice(T.importApproval.imageFailedNote(r.display_name));
      }
      if (r.remaining === 0 && !imageFailed) onClose();
    },
    onError: (e) => setError(errMsg(e, T.importApproval.approveFailed)),
  });
  const reject = useMutation({
    mutationFn: async (item: PendingItem) => await api.rejectPendingImport({ id: item.id }),
    onSuccess: (r) => {
      invalidate();
      if (r.remaining === 0) onClose();
    },
    onError: (e) => setError(errMsg(e, T.importApproval.rejectFailed)),
  });
  const approveAll = useMutation({
    mutationFn: async () => await api.approveAllPendingImports({ ids: items.map(item => item.id) }),
    onSuccess: (r) => {
      invalidate();
      const notes: string[] = [];
      if (r.image_failed_count > 0) notes.push(T.importApproval.allImageFailedNote(r.image_failed_count));
      if (r.failures.length > 0) {
        notes.push(T.importApproval.allFailedNote(r.failures.map((f) => f.name).filter(Boolean)));
      }
      setNotice(notes.join("\n"));
      if (r.remaining === 0 && notes.length === 0) onClose();
    },
    onError: (e) => setError(errMsg(e, T.importApproval.approveFailed)),
  });
  const rejectAll = useMutation({
    mutationFn: async () => await api.rejectAllPendingImports({ ids: items.map(item => item.id) }),
    onSuccess: (r) => {
      invalidate();
      if (r.failures.length > 0) {
        setNotice(T.importApproval.allFailedNote(r.failures.map((f) => f.name).filter(Boolean)));
      }
      if (r.remaining === 0 && r.failures.length === 0) onClose();
    },
    onError: (e) => setError(errMsg(e, T.importApproval.rejectFailed)),
  });
  const busy = approve.isPending || reject.isPending || approveAll.isPending || rejectAll.isPending;
  const allButtons = (position: "top" | "bottom") => (
    <div className="flex gap-2">
      <button
        type="button"
        aria-label={position === "top" ? T.importApproval.approveAllTopAria : T.importApproval.approveAllBottomAria}
        disabled={busy || items.length === 0}
        onClick={() => { setError(""); setNotice(""); approveAll.mutate(); }}
        className="flex-1 rounded-full px-4 py-3 font-bold text-white disabled:opacity-50"
        style={{ background: "var(--accent-bg)" }}
      >
        {approveAll.isPending ? T.importApproval.approvingAll : T.importApproval.approveAll}
      </button>
      <button
        type="button"
        aria-label={position === "top" ? T.importApproval.rejectAllTopAria : T.importApproval.rejectAllBottomAria}
        disabled={busy || items.length === 0}
        onClick={() => { setError(""); setNotice(""); rejectAll.mutate(); }}
        className="flex-1 rounded-full px-4 py-3 font-bold disabled:opacity-50"
        style={{ background: "var(--surface-alt)", color: "var(--danger)" }}
      >
        {rejectAll.isPending ? T.importApproval.rejectingAll : T.importApproval.rejectAll}
      </button>
    </div>
  );
  return (
    <div className="sheet-overlay" role="dialog" aria-modal="true" aria-label={T.importApproval.sheetAria}>
      <div ref={panelRef} className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <SheetHeader title={T.importApproval.sheetTitle} closeAria={T.importApproval.closeAria} onClose={onClose} size="sm" />
        <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.importApproval.note}
        </p>
        <div className="mt-3">{allButtons("top")}</div>
        {error && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">{error}</p>}
        {notice && (
          <p className="mt-2 text-sm whitespace-pre-wrap" style={{ color: "var(--dim)" }} role="status">{notice}</p>
        )}
        <div className="mt-4 flex flex-col gap-2">
          {items.map((item) => (
            <PendingItemCell
              key={item.id}
              item={item}
              busy={busy}
              approvingId={approve.isPending ? (approve.variables?.id ?? null) : null}
              rejectingId={reject.isPending ? (reject.variables?.id ?? null) : null}
              onApprove={(it) => { setError(""); setNotice(""); approve.mutate(it); }}
              onReject={(it) => { setError(""); setNotice(""); reject.mutate(it); }}
            />
          ))}
        </div>
        {error && <p className="mt-3 text-sm" style={{ color: "var(--danger)" }}>{error}</p>}
        <div className="mt-4">{allButtons("bottom")}</div>
      </div>
    </div>
  );
}

/** 一覧上部の取り込み待ち通知。差分があるキャラがいる間だけ出し、
 * 押すと承認ウィンドウを開く。承認・却下で人数が減り、0人で消える。 */
export function ImportApprovalCell() {
  const pending = useQuery({
    queryKey: ["pendingImports"],
    queryFn: () => api.listPendingImports({}),
    refetchInterval: 10000,
    refetchOnWindowFocus: false,
    // 一覧へ戻った時に前回の取り込み待ちセルを即表示し、裏で取り直す。
    ...listSnapshotInitialData<PendingList>(
      "pending-imports",
      (v) => !!v && typeof v === "object" && Array.isArray((v as PendingList).items),
    ),
  });
  usePersistListSnapshot("pending-imports", pending.data);
  const [open, setOpen] = useState(false);
  const items = pending.data?.items ?? [];
  if (items.length === 0 && !open) return null;
  return (
    <>
      {items.length > 0 && (
        <div
          className="mt-3 flex w-full items-center gap-3 rounded-2xl px-4 py-3"
          style={{ background: "var(--danger-soft)", border: "1px solid var(--danger)" }}
        >
          <button
            type="button"
            aria-label={T.importApproval.cellAria(items.length)}
            onClick={() => setOpen(true)}
            className="min-w-0 flex-1 text-left text-sm font-bold"
            style={{ color: "var(--danger)" }}
          >
            {T.importApproval.cellText(items.length)}
          </button>
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold text-white"
            style={{ background: "var(--danger)" }}
          >
            {T.importApproval.cellButton}
          </button>
        </div>
      )}
      {open && <ImportApprovalSheet items={items} onClose={() => setOpen(false)} />}
    </>
  );
}
