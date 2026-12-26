import { useHistoryRange, useOlderMessages } from "./history-window";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { AutoTopicSheet, WebSearchInputNote } from "./auto-topic";
import { buildAutoReviewBatches, GearIcon, MessageReviewHistoryButton, AutoReviewResultButton, AutoReviewResultSheet, CellMenuPopover, popoverIcons, ActiveSettingBadges } from "./character-menu";
import type { PopoverAnchor } from "./character-menu";
import { FlavorSheet } from "./flavor";
import { useDraftRestore } from "./image-edit";
import { RegenBatchBar, RegenSheet, RegenHistorySheet, DeleteBatchSheet } from "./regen";
import type { RegenBatch } from "./regen";
import { ReviewPanel, ReviewHistorySheet, ConversationReviewHistorySheet } from "./review";
import { CharacterIconMenu } from "./character-icon-menu";
import { useLockBodyScroll, errMsg, formatClock, loudBubbleClass, FIELDS, isTouchPrimary, CHAT_BOTTOM_PADDING, deviceKey } from "./shared";
import type { ChatState } from "./shared";
import { groupIntoSegments, SegmentBand, NewMessageDivider, ExportSheet, ConfirmSheet } from "./sheets";
import { Avatar, RequestBanner, TopicCard, CancelSendButton, DismissibleNotice, LoadingIndicator, SendAutoButton } from "./widgets";
import { ChatVoiceSettingsSheet, VoiceAllPlayBar, VoiceBatchBar, VoiceBubbleButton, useVoiceState, voiceSkeletonBatchIds } from "./voice";
import { AutoplayConfirmDialog, RevealBodyText, TypingIndicator, VoiceGeneratingBanner, useMessageReveal } from "./reveal";


/** 1対1チャットの入力欄。文字入力のたびに発言一覧全体が再描画されないよう
 *  draft 状態をここへ閉じ込める。 */
function ChatComposer({
  serverDraft,
  clearSignal,
  restoredDraft,
  waiting,
  voiceWithheld,
  topicPending,
  topicBusy,
  postBusy,
  onTopic,
  onSubmit,
  onError,
}: {
  serverDraft: { body: string; fail_reason: string } | null | undefined;
  clearSignal: number;
  restoredDraft: { seq: number; text: string } | null;
  waiting: boolean;
  voiceWithheld: boolean;
  topicPending: boolean;
  topicBusy: boolean;
  postBusy: boolean;
  onTopic: () => void;
  onSubmit: (body: string) => void;
  onError: (msg: string) => void;
}) {
  const [draft, setDraft] = useState("");
  useDraftRestore(serverDraft, setDraft);
  useEffect(() => {
    if (clearSignal > 0) setDraft("");
  }, [clearSignal]);
  useEffect(() => {
    if (restoredDraft) {
      setDraft((prev) => (prev.trim() ? `${restoredDraft.text}\n${prev}` : restoredDraft.text));
    }
  }, [restoredDraft]);
  const submitDraft = () => {
    if (postBusy) return;
    if (waiting) { onError(T.chat.waitingError); return; }
    if (voiceWithheld) { onError(T.chat.voiceWaitingError); return; }
    if (!draft.trim()) { onError(T.chat.emptyMessageError); return; }
    onSubmit(draft.trim());
  };
  // 送信ボタンは、未入力で送信可能な時だけ「自動」ボタンになる
  // （生成中など送信できない時は送信ボタンのまま無効表示）。
  // 何か入力されると送信ボタンへ戻る。自動の間、議題の投下待ち・
  // 送信中は押せない（入力すれば送信ボタンとして使える）。
  const sendable = !postBusy && !waiting && !voiceWithheld;
  const autoMode = draft === "" && sendable;
  return (
    <div className="flex items-end gap-2 pb-2">
      <label className="sr-only" htmlFor="chat-input">{T.chat.inputLabel}</label>
      <textarea
        id="chat-input"
        {...FIELDS.postMessage.body}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          // PC では Enter で送信、Shift+Enter で改行。スマホでは Enter は
          // 改行（既定動作）にし、送信は送信ボタンで行う。日本語入力の
          // 変換確定 Enter では送信しない。「自動」の間は Enter では
          // 何も起きない（自動はボタンを押した時だけ）。
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isTouchPrimary()) {
            e.preventDefault();
            if (!autoMode) submitDraft();
          }
        }}
        rows={2}
        placeholder={waiting ? T.chat.waitingPlaceholder : voiceWithheld ? T.chat.voiceWaitingPlaceholder : T.chat.inputPlaceholder}
        className="min-w-0 flex-1 rounded-3xl px-4 py-2.5 text-base"
        style={{ background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)" }}
      />
      <SendAutoButton
        auto={autoMode}
        sendLabel={T.chat.send}
        disabled={autoMode ? topicPending || topicBusy : !sendable}
        onAuto={onTopic}
        onSend={submitDraft}
      />
    </div>
  );
}

export function ChatView({ characterId, unreadFromSeq, back }: { characterId: number; unreadFromSeq: number | null; back: () => void }) {
  const queryClient = useQueryClient();
  useLockBodyScroll();
  const range = useHistoryRange();
  const state = useQuery({
    queryKey: ["chat", characterId],
    queryFn: () => api.getChatState({ ...range.current, character_id: characterId, device_key: deviceKey() }),
    // 返信の到着はサーバ側の無効化ではなく定期再取得で拾う
    // （無効化のたびに再読み込みされる症状のため）。返信待ちと
    // 音声自動生成の表示保留中は短くする。
    refetchInterval: (q) => {
      const data = q.state.data;
      const r = data?.request;
      if (data && data.voice_withheld_message_ids.length > 0) return 3000;
      return r && (r.status === "pending" || r.status === "processing") ? 5000 : 10000;
    },
    staleTime: 5000,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const [clearSignal, setClearSignal] = useState(0);
  const [restoredDraft, setRestoredDraft] = useState<{ seq: number; text: string } | null>(null);
  const [sendError, setSendError] = useState("");
  const [topicError, setTopicError] = useState("");
  const [cancelNotice, setCancelNotice] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  // 設定吹き出し: 開いている間だけ「設定」ボタンの位置を持つ。
  const [chatMenuAnchor, setChatMenuAnchor] = useState<PopoverAnchor | null>(null);
  const [showChatAutoTopic, setShowChatAutoTopic] = useState(false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const voice = useVoiceState("chat", characterId, state.data?.messages[0]?.seq);
  const [showExport, setShowExport] = useState(false);
  const [showFlavors, setShowFlavors] = useState(false);
  const [reviewMode, setReviewMode] = useState(false);
  const [selectedReviewId, setSelectedReviewId] = useState<number | null>(null);
  const [reviewError, setReviewError] = useState("");
  const [reviewNotice, setReviewNotice] = useState("");
  const [showReviewHistory, setShowReviewHistory] = useState(false);
  // キャラのアイコン（ヘッダー・発言）のタップで開く設定吹き出し
  // （個人タブの「⋯」と同じ項目で、削除だけ省く）。同じアイコンを
  // もう一度タップすると閉じる。
  const [iconMenu, setIconMenu] = useState<{ anchor: PopoverAnchor; anchorId: string } | null>(null);
  const toggleIconMenu = (anchorId: string) => (anchor: PopoverAnchor) =>
    setIconMenu((prev) => (prev?.anchorId === anchorId ? null : { anchor, anchorId }));
  // 吹き出し下のボタンから開く、発言ごとのレビュー履歴シートの対象発言。
  const [reviewMessageId, setReviewMessageId] = useState<number | null>(null);
  // 再生成シート（作成／履歴）の対象バッチ。
  const [regenSheet, setRegenSheet] = useState<{ mode: "create" | "history"; requestId: number } | null>(null);
  // バッチ削除の確認ダイアログの対象と、削除範囲の件数（表示用に押下時点で数える）。
  const [deleteSheet, setDeleteSheet] = useState<{ requestId: number; messageCount: number; batchCount: number; hasActive: boolean } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const older = useOlderMessages(range, scrollRef, state.data, state.isFetching, state.refetch);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const initialScrollDoneRef = useRef(false);
  const prevMsgCountRef = useRef(0);

  // レビューモードはチャットごとにサーバへ保持される。初回の状態取得で
  // 保持値を取り込み、切り替えのたびに setReviewMode で保存する。送信時の
  // 自動レビューの起動判定は、サーバ側が保持値で行う。
  const reviewModeInitRef = useRef(false);
  useEffect(() => {
    if (state.data && !reviewModeInitRef.current) {
      reviewModeInitRef.current = true;
      setReviewMode(state.data.review_mode);
    }
  }, [state.data]);
  const reviewModeSave = useMutation({
    mutationFn: async (v: boolean) => await api.setReviewMode({ target_kind: "chat", target_id: characterId, review_mode: v }),
    onError: () => {
      // 保存できなかったら、表示も元の状態へ戻す。
      setReviewMode((v) => !v);
      setSendError(T.review.reviewModeSaveFailed);
    },
  });
  const toggleReviewMode = () => {
    const next = !reviewMode;
    setReviewMode(next);
    setSelectedReviewId(null);
    setReviewError("");
    reviewModeSave.mutate(next);
  };

  const post = useMutation({
    mutationFn: async (body: string) => await api.postMessage({ character_id: characterId, body }),
    onSuccess: () => {
      setClearSignal((n) => n + 1);
      setSendError("");
      setCancelNotice("");
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.sendFailed)),
  });
  // 「自動」ボタン: 押すと議題の仲介が起動し、少し遅れて
  // 議題が投稿される。投稿されれば既存の経路で返信生成が始まる。
  const topic = useMutation({
    mutationFn: async () => await api.requestTopic({ target_kind: "chat", target_id: characterId }),
    onSuccess: () => {
      setTopicError("");
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
    },
    onError: (e) => setTopicError(errMsg(e, T.autoTopic.postFailed)),
  });
  const cancelSend = useMutation({
    mutationFn: async () => await api.cancelPendingSend({ target_kind: "chat", target_id: characterId }),
    onSuccess: (res) => {
      if (res.cancelled) {
        // 取り消した文章を入力欄へ戻す。入力途中の文章があれば、その前に連結する。
        setRestoredDraft((prev) => ({ seq: (prev?.seq ?? 0) + 1, text: res.restored_text }));
        setSendError("");
        setCancelNotice(T.chat.cancelDoneNotice);
      } else {
        setCancelNotice(T.chat.cancelTooLateNotice);
      }
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.cancelFailed)),
  });
  const clear = useMutation({
    mutationFn: async () => await api.clearChatHistory({ character_id: characterId }),
    onSuccess: () => {
      setConfirmClear(false);
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  // 履歴の使用設定の切り替え。「使わない」へ切り替えた時点で
  // サーバ側が境界と新しい区間を記録する。
  const historyToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setUseHistory({ target_kind: "chat", target_id: characterId, use_history: v }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
    },
    onError: (e) => setSendError(errMsg(e, T.chat.historyChangeFailed)),
  });
  // お気に入りの登録／解除: チャット内の設定メニューから切り替える。
  const favoriteToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setFavorite({ target_kind: "chat", target_id: characterId, is_favorite: v }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) => setSendError(errMsg(e, T.favorite.saveFailed)),
  });
  // Web検索の切り替え: 別ウィンドウを出さず、
  // 設定吹き出しの項目を押した瞬間に ON/OFF を切り替える。入力欄の
  // 「Web検索機能が有効です」表示もその場で追随するよう、キャッシュを
  // 先に書き換え（楽観更新）、保存に失敗したら元へ戻して知らせる。
  const webSearchToggle = useMutation({
    mutationFn: async (v: boolean) => await api.setWebSearch({ target_kind: "chat", target_id: characterId, web_search_enabled: v }),
    onMutate: async (v) => {
      await queryClient.cancelQueries({ queryKey: ["chat", characterId] });
      const prev = queryClient.getQueryData<ChatState>(["chat", characterId]);
      queryClient.setQueryData<ChatState>(["chat", characterId], (old) =>
        old ? { ...old, web_search_enabled: v } : old,
      );
      return { prev };
    },
    onError: (e, _v, context) => {
      if (context?.prev) queryClient.setQueryData<ChatState>(["chat", characterId], context.prev);
      setSendError(errMsg(e, T.webSearch.saveFailed));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  const submitReview = useMutation({
    mutationFn: async (args: { message_id: number; feedback: string; verdict: "good" | "bad" }) =>
      await api.submitReview({ target_kind: "chat", target_id: characterId, message_id: args.message_id, feedback: args.feedback, verdict: args.verdict }),
    onSuccess: (_res, args) => {
      setSelectedReviewId(null);
      setReviewError("");
      setReviewNotice(args.verdict === "good" ? T.review.goodRegisteredNotice : T.review.registeredNotice);
      queryClient.invalidateQueries({ queryKey: ["reviewHistory", characterId] });
      // 一覧上部の進行中セル（レビュー中）へすぐ反映する。
      queryClient.invalidateQueries({ queryKey: ["pendingReviewApprovals"] });
    },
    onError: (e) => setReviewError(errMsg(e, T.review.submitFailed)),
  });

  const data: ChatState | undefined = state.data;
  const req = data?.request;
  // 失敗バナーは×ボタンか送信でだけ消える。閉じた直後は再取得前でも
  // 消えたままにするため、閉じたリクエストIDを控える。
  const [dismissedFailureId, setDismissedFailureId] = useState<number | null>(null);
  const dismissFailure = useMutation({
    mutationFn: async (requestId: number) =>
      await api.dismissRequestFailure({ target_kind: "chat", target_id: characterId, request_id: requestId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["chat", characterId] });
      queryClient.invalidateQueries({ queryKey: ["home"] });
    },
  });
  const dismissCurrentFailure = () => {
    if (req?.status === "failed" && req.request_id != null) {
      setDismissedFailureId(req.request_id);
      dismissFailure.mutate(req.request_id);
    }
  };
  const chatSegments = groupIntoSegments(data?.messages ?? []);
  // SE再生の刻み（区切り記号の後はSE間隔の3倍・文字送り表示）と読み上げ再生の文字送り（約54ms間隔）用に本文を引く。
  const voiceBodies = new Map((data?.messages ?? []).map((m) => [m.id, m.body]));
  // 音声状態が届くまでの間、再生ボタンが出る見込みの吹き出し・
  // 連続再生バーはスケルトンで同じ大きさの枠を確保し、ボタンが
  // 遅れて出てもスクロール位置がずれないようにする。
  const voiceButtonIds = new Set(data?.voice_button_message_ids ?? []);
  const voiceLoading = voice.query.isPending;
  const voiceSkeletonBatches = voiceSkeletonBatchIds(
    (data?.messages ?? []).map((m) => ({
      id: m.id,
      requestId: m.request_id,
      selfTyped: m.speaker === "user" && !m.is_topic,
    })),
    voiceButtonIds,
  );
  // 区間フレーム内の発言描画で使うキャラ情報。発言がある時点で data は必ずある。
  const chatCharacter = data?.character;
  // 再生中セル（画面下）へ出す対象チャット。
  const voiceChatInfo = chatCharacter
    ? {
        name: chatCharacter.display_name,
        target: { kind: "chat" as const, characterId },
        icons: [
          {
            imageUrl: chatCharacter.image_url,
            name: chatCharacter.display_name,
            themeColor: chatCharacter.theme_color,
          },
        ],
      }
    : undefined;
  // 新着の表示制御（自動再生・高速文字送り・登場アニメーション）。
  const revealMessages = useMemo(
    () =>
      (data?.messages ?? []).map((m) => ({
        id: m.id,
        seq: m.seq,
        body: m.body,
        requestId: m.request_id,
        selfTyped: m.speaker === "user" && !m.is_topic,
        topic: m.is_topic,
      })),
    [data?.messages],
  );
  const refetchVoice = useCallback(() => {
    void voice.query.refetch({ cancelRefetch: false });
  }, [voice.query]);
  const refetchState = useCallback(() => {
    void state.refetch({ cancelRefetch: false });
  }, [state]);
  const reveal = useMessageReveal({
    targetKind: "chat",
    targetId: characterId,
    messagesLoaded: !!data && state.isFetchedAfterMount,
    messages: revealMessages,
    unreadFromSeq: state.isFetchedAfterMount ? data?.first_unread_seq ?? null : unreadFromSeq,
    serverEligible: data?.voice_autoplay_eligible,
    serverWithheldIds: data?.voice_withheld_message_ids ?? [],
    serverWithheldRequestIds: data?.voice_withheld_request_ids ?? [],
    refetchState,
    voiceData: voice.data,
    voiceByMessage: voice.byMessage,
    voiceUpdatedAt: voice.query.isFetchedAfterMount ? voice.query.dataUpdatedAt : 0,
    voiceError: voice.query.isError,
    refetchVoice,
    chatInfo: voiceChatInfo,
    requestProcessing: req?.status === "processing",
  });
  const { hiddenIds, enteringIds, showTyping, voiceGenerating, voiceWithheld, visibleCount, visibleUptoSeq } = reveal;
  // 開いている間に見えた発言まで既読を明示する。音声自動生成中で
  // 伏せている返信は既読にせず、生成中に離れて戻っても未読として扱う。
  const markChatRead = useMutation({
    mutationFn: async (uptoSeq: number) =>
      await api.markChatRead({ character_id: characterId, upto_seq: uptoSeq }),
  });
  const markedChatSeqRef = useRef(0);
  const markChatReadMutate = markChatRead.mutate;
  useEffect(() => {
    if (visibleUptoSeq > markedChatSeqRef.current) {
      markedChatSeqRef.current = visibleUptoSeq;
      markChatReadMutate(visibleUptoSeq);
    }
  }, [visibleUptoSeq, markChatReadMutate]);
  const newestVisibleSeq = useMemo(() => {
    let max = 0;
    for (const m of data?.messages ?? []) {
      if (!reveal.hiddenIds.has(m.id) && m.seq > max) max = m.seq;
    }
    return max;
  }, [data?.messages, reveal.hiddenIds]);
  const prevNewestSeqRef = useRef(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !state.data) return;
    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      prevMsgCountRef.current = visibleCount;
      prevNewestSeqRef.current = newestVisibleSeq;
      // 「新着」区切りがある時は、開いた直後に区切りの位置が見えるようにする。
      if (unreadFromSeq != null && dividerRef.current) {
        const target = dividerRef.current;
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop += delta - (el.clientHeight - target.clientHeight) / 2;
        return;
      }
      el.scrollTop = el.scrollHeight;
      return;
    }
    const grewAtBottom = newestVisibleSeq > prevNewestSeqRef.current;
    prevMsgCountRef.current = visibleCount;
    prevNewestSeqRef.current = newestVisibleSeq;
    if (grewAtBottom || showTyping) {
      // 下端付近を見ている時だけ、新着・「…」に合わせて下へ送る（上への履歴遡りでは動かさない）。
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 480) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [visibleCount, newestVisibleSeq, showTyping, state.data, unreadFromSeq]);
  // 自動レビュー: その回の生成バッチ（request_id が同じ生成発言の並び）の
  // 最後の発言の後ろに「レビュー結果」ボタンを置く。表示の有無は、その回に
  // 自動レビューが走ったかどうかだけで決まる（現在の ON/OFF には連動しない）。
  const [autoReviewRequestId, setAutoReviewRequestId] = useState<number | null>(null);
  const { map: autoReviewMap, batchEndIds: autoReviewBatchEndIds } = buildAutoReviewBatches(
    data?.messages ?? [],
    data?.auto_reviews ?? [],
  );
  // レビュー対象になった発言の集合。その発言の吹き出しの下にだけ
  // 「レビュー履歴」ボタンを出す（ヘッダーには出さない）。
  const reviewedMessageIds = new Set(data?.reviewed_message_ids ?? []);
  // 再生成: バッチ（request_id が同じキャラ発言の並び）の
  // 先頭発言のID集合と、バッチごとの再生成情報。レビューモードの時だけ、
  // 先頭発言の上にボタンを出す。
  const regenBatchMap = new Map((data?.regen_batches ?? []).map((b) => [b.request_id, b]));
  const regenBatchStartIds = new Set<number>();
  (data?.messages ?? []).forEach((m, i, arr) => {
    if (m.speaker === "character" && m.request_id != null) {
      const prev = arr[i - 1];
      if (!prev || prev.speaker !== "character" || prev.request_id !== m.request_id) regenBatchStartIds.add(m.id);
    }
  });
  const regenBarBatchByMsgId = new Map<number, RegenBatch>();
  for (const m of data?.messages ?? []) {
    if (m.request_id != null && regenBatchStartIds.has(m.id)) {
      const b = regenBatchMap.get(m.request_id);
      if (b && (b.can_regenerate || b.has_history)) regenBarBatchByMsgId.set(m.id, b);
    }
  }
  const selectedReviewMsg = data?.messages.find((m) => m.id === selectedReviewId && m.speaker === "character") ?? null;

  // 返信待ち（pending / 生成中）の間は送信できない。取り消しボタンは
  // 生成が始まる前（pending の間）だけ、未確認の利用者発言の最後の発言の
  // 下に出す。生成が始まったら（processing）もう取り消せないので出さない。
  const waiting = req?.status === "pending" || req?.status === "processing";
  const chatUserMsgs = (data?.messages ?? []).filter((m) => m.speaker === "user");
  const unrepliedMsgs = req?.status === "pending" && req.origin !== "auto" && req.unreplied_count > 0 ? chatUserMsgs.slice(-req.unreplied_count) : [];
  const cancelTargetId = unrepliedMsgs.length ? unrepliedMsgs[unrepliedMsgs.length - 1]!.id : null;

  const handleSubmitMessage = (body: string) => {
    // 送信したら失敗バナーは消える（×ボタンと同じ扱い）。
    dismissCurrentFailure();
    post.mutate(body);
  };

  return (
    <div
      className="fixed right-0 left-0 mx-auto flex w-full max-w-2xl flex-col"
      style={{ top: "var(--header-height, 0px)", bottom: 0, background: "var(--bg)" }}
    >
      {/* 上余白はセーフエリア＋0.5rem。セーフエリア分だけだと、
          アバターの枠（box-shadow で外側4px）がヘッダー上端に
          掛かり、上側が見切れる。 */}
      <header
        className="shrink-0 px-3 pb-2"
        style={{ background: "var(--bg)", paddingTop: "calc(var(--twsa-safe-area-inset-top, 0px) + 0.5rem)" }}
      >
        <div className="flex items-center gap-3">
          <button type="button" onClick={back} aria-label={T.common.backToList} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
            ←
          </button>
          {data && (
            <>
              <Avatar
                imageUrl={data.character.image_url}
                name={data.character.display_name}
                themeColor={data.character.theme_color}
                size={40}
                onTapMenu={toggleIconMenu("chat-char-icon-header")}
                menuAnchorId="chat-char-icon-header"
                menuExpanded={iconMenu?.anchorId === "chat-char-icon-header"}
              />
              <h2 className="font-display min-w-0 flex-1 truncate text-lg font-black" style={{ color: "var(--text)" }}>{data.character.display_name}</h2>
              <button
                type="button"
                onClick={(e) => {
                  if (chatMenuAnchor) {
                    setChatMenuAnchor(null);
                  } else {
                    const r = e.currentTarget.getBoundingClientRect();
                    setChatMenuAnchor({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
                  }
                }}
                data-cell-menu-anchor="chat-settings"
                aria-haspopup="menu"
                aria-expanded={chatMenuAnchor != null}
                aria-label={T.chat.settingsAria}
                className="flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-bold"
                style={{ background: "var(--surface)", color: "var(--dim)" }}
              >
                <GearIcon />
                {T.chat.settings}
              </button>
            </>
          )}
        </div>
        {data && (data.auto_topic_enabled || data.flavors.length > 0) && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {/*自動設定・フレーバーは
                設定されている場合だけ「自動」「フレーバー：N」と
                表示し、どちらも無い時はこの行自体を出さない。 */}
            <ActiveSettingBadges autoEnabled={data.auto_topic_enabled} flavorCount={data.flavors.length} />
          </div>
        )}
      </header>

      {reviewMode && (
        <div className="mx-3 mt-1 flex items-center gap-2 rounded-xl px-3 py-2" style={{ background: "var(--surface)" }} role="status">
          <p className="min-w-0 flex-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.review.chatBanner}
          </p>
          <button
            type="button"
            onClick={() => setShowReviewHistory(true)}
            className="shrink-0 rounded-full px-3 py-1.5 text-xs font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.review.historyButton}
          </button>
        </div>
      )}

      {req && !(req.status === "failed" && req.request_id === dismissedFailureId) && <RequestBanner request={req} onDismissFailure={dismissCurrentFailure} />}

      {/* 音声生成待ちで返信を保留している間は、返信待ち・生成中の
          バナーと同じ上部に音声生成中であることを出す。 */}
      {voiceGenerating && <VoiceGeneratingBanner onShow={reveal.showWithoutVoice} />}
      {reveal.autoplayConfirm && (
        <AutoplayConfirmDialog onAnswer={reveal.answerAutoplayConfirm} />
      )}

      {data?.topic_pending && (
        <div className="mx-3 mt-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
          {T.autoTopic.pendingBanner}
        </div>
      )}


      <div ref={scrollRef} onScroll={older.onScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-none py-3" style={{ touchAction: "pan-y", overflowAnchor: "none" }}>
        {data?.has_older && (
          <button type="button" className="mx-auto block px-4 py-2 text-sm" disabled={state.isFetching} onClick={older.load}>
            以前のメッセージを読み込む
          </button>
        )}
        {state.isPending && <LoadingIndicator label={T.common.loadingChat} className="flex h-full flex-col items-center justify-center gap-3" />}
        {state.error && <p className="py-8 text-center text-sm" style={{ color: "var(--danger)" }}>{T.common.loadFailed}</p>}
        {data && data.messages.length === 0 && (
          <p className="py-8 text-center text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
            {T.chat.emptyLine1}
            <br />{T.chat.emptyLine2}
          </p>
        )}
        {/* 「最初から全て連続再生」はチャットの一番上（古い側）に置く。 */}
        {data && !data.has_older && (
          <VoiceAllPlayBar targetKind="chat" targetId={characterId} state={voice.data} bodies={voiceBodies} chat={voiceChatInfo} skeleton={voiceLoading && voiceButtonIds.size > 0} />
        )}
        <div className="flex flex-col">
          {chatSegments.map((seg, segIndex) => (
            <Fragment key={seg.segmentNo}>
              {/* 日時の帯は、その区間の発言が1つでも出てから出す。
                  自動再生・文字送りで区間の発言が全て順番待ちの間は、
                  次の日付だけ先に見えないようにする。 */}
              {segIndex > 0 && seg.messages.some((m) => !hiddenIds.has(m.id)) && (
                <SegmentBand date={seg.date} />
              )}
              <div
                className={`relative z-10 flex flex-col gap-3 px-4 py-3 ${segIndex > 0 ? "rounded-t-3xl" : ""} ${segIndex < chatSegments.length - 1 ? "rounded-b-3xl" : ""}`}
                style={{ background: "var(--segment)" }}
              >
              {seg.messages.map((m, mi) => {
              const divider =
                unreadFromSeq != null && m.seq === unreadFromSeq ? (
                  <div ref={(el) => { dividerRef.current = el; }}>
                    <NewMessageDivider />
                  </div>
                ) : null;
              // 自動再生・文字送りの順番が来るまでは吹き出しを出さない。
              if (hiddenIds.has(m.id)) return <Fragment key={m.id}>{divider}</Fragment>;
              return (
            <Fragment key={m.id}>
              {divider}
              {reviewMode && regenBarBatchByMsgId.get(m.id) && (
                <RegenBatchBar
                  batch={regenBarBatchByMsgId.get(m.id)!}
                  onRegen={() => setRegenSheet({ mode: "create", requestId: regenBarBatchByMsgId.get(m.id)!.request_id })}
                  onHistory={() => setRegenSheet({ mode: "history", requestId: regenBarBatchByMsgId.get(m.id)!.request_id })}
                  onDelete={() => {
                    const b = regenBarBatchByMsgId.get(m.id)!;
                    // 削除範囲はサーバ側（deleteBatchAndFollowing）に合わせ、
                    // バッチのきっかけになった利用者発言も含める: バッチ先頭の
                    // 直前に連続する利用者発言まで遡ってから数える。
                    const allMsgs = data?.messages ?? [];
                    const batchIdx = allMsgs.findIndex((x) => x.id === m.id);
                    let startSeq = m.seq;
                    if (batchIdx > 0) {
                      let i = batchIdx;
                      while (i > 0) {
                        const prev = allMsgs[i - 1]!;
                        if (prev.speaker === "user" && prev.request_id == null) {
                          startSeq = prev.seq;
                          i--;
                        } else break;
                      }
                    }
                    const range = allMsgs.filter((x) => x.seq >= startSeq);
                    const batchIds = new Set(range.map((x) => x.request_id).filter((v): v is number => v != null));
                    setDeleteSheet({
                      requestId: b.request_id,
                      messageCount: range.length,
                      batchCount: batchIds.size,
                      hasActive: !!req && (req.status === "pending" || req.status === "processing") && req.request_id != null && req.request_id > b.request_id,
                    });
                  }}
                />
              )}
              {m.is_topic ? (
              <div className={`flex flex-col items-center ${enteringIds.has(m.id) ? "bubble-enter" : ""}`}>
                <TopicCard body={m.body} source={m.topic_source} />
                <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{formatClock(m.created_at)}</span>
                {m.id === cancelTargetId && (
                  <CancelSendButton onCancel={() => cancelSend.mutate()} pending={cancelSend.isPending} />
                )}
              </div>
            ) : m.speaker === "user" ? (
              <div className={`flex flex-col items-end ${enteringIds.has(m.id) ? "bubble-enter-self" : ""}`}>
                {/* 自分のテキストの再生でも1文字ずつ表示するため、本文は
                    文字送り表示にする。 */}
                <div className="max-w-[82%] rounded-3xl rounded-br-md px-4 py-2.5 text-base whitespace-pre-wrap text-white" style={{ background: "var(--accent-bg)" }}>
                  <RevealBodyText playKey={`chat:${characterId}:${m.id}`} body={m.body} />
                </div>
                <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{formatClock(m.created_at)}</span>
                {/* 自分の声: 全体ONの時だけ item が付き、
                    自分で打ったテキストも生成・再生できる。 */}
                <VoiceBubbleButton targetKind="chat" targetId={characterId} messageId={m.id} item={voice.byMessage.get(m.id)} body={m.body} align="right" voiceOff={voice.data?.resolved_mode === "off"} skeleton={voiceLoading && voiceButtonIds.has(m.id)} chat={voiceChatInfo} />
                {m.id === cancelTargetId && (
                  <CancelSendButton onCancel={() => cancelSend.mutate()} pending={cancelSend.isPending} />
                )}
              </div>
            ) : (
              <div className={`flex items-start gap-2 ${enteringIds.has(m.id) ? "bubble-enter" : ""}`}>
                <Avatar
                  imageUrl={chatCharacter?.image_url ?? null}
                  name={chatCharacter?.display_name ?? ""}
                  themeColor={chatCharacter?.theme_color ?? ""}
                  size={32}
                  onTapMenu={chatCharacter ? toggleIconMenu(`chat-char-icon-${m.id}`) : undefined}
                  menuAnchorId={`chat-char-icon-${m.id}`}
                  menuExpanded={iconMenu?.anchorId === `chat-char-icon-${m.id}`}
                />
                <div className="flex max-w-[82%] flex-col">
                  {reviewMode ? (
                    <button
                      type="button"
                      onClick={() => { setSelectedReviewId(m.id); setReviewError(""); setReviewNotice(""); }}
                      aria-pressed={selectedReviewId === m.id}
                      aria-label={T.review.selectMessageAria(m.body.slice(0, 40))}
                      className={`rounded-3xl rounded-bl-md px-4 py-2.5 text-left whitespace-pre-wrap ${loudBubbleClass(m.is_loud, m.body)}`}
                      style={{
                        background: selectedReviewId === m.id ? "var(--accent-soft)" : "var(--surface)",
                        color: "var(--text)",
                        outline: selectedReviewId === m.id ? "2px solid var(--accent)" : "1.5px dashed var(--border)",
                        outlineOffset: 2,
                      }}
                    >
                      <RevealBodyText playKey={`chat:${characterId}:${m.id}`} body={m.body} />
                    </button>
                  ) : (
                    <div className={`rounded-3xl rounded-bl-md px-4 py-2.5 whitespace-pre-wrap ${loudBubbleClass(m.is_loud, m.body)}`} style={{ background: "var(--surface)", color: "var(--text)" }}>
                      <RevealBodyText playKey={`chat:${characterId}:${m.id}`} body={m.body} />
                    </div>
                  )}
                  <span className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{formatClock(m.created_at)}</span>
                  <VoiceBubbleButton targetKind="chat" targetId={characterId} messageId={m.id} item={voice.byMessage.get(m.id)} body={m.body} voiceOff={voice.data?.resolved_mode === "off"} skeleton={voiceLoading && voiceButtonIds.has(m.id)} chat={voiceChatInfo} />
                  {reviewedMessageIds.has(m.id) && (
                    <MessageReviewHistoryButton onOpen={() => setReviewMessageId(m.id)} />
                  )}
                </div>
              </div>
              )}
              {autoReviewBatchEndIds.has(m.id) && (
                <AutoReviewResultButton onOpen={() => setAutoReviewRequestId(m.request_id)} />
              )}
              {m.request_id != null && seg.messages[mi + 1]?.request_id !== m.request_id && (
                <VoiceBatchBar
                  targetKind="chat"
                  targetId={characterId}
                  state={voice.data}
                  requestId={m.request_id}
                  bodies={voiceBodies}
                  chat={voiceChatInfo}
                  skeleton={voiceLoading && voiceSkeletonBatches.has(m.request_id)}
                />
              )}
            </Fragment>
              );
              })}
              </div>
            </Fragment>
          ))}
        </div>
        {showTyping && <TypingIndicator voiceGenerating={voiceGenerating} />}
      </div>

      <div className="shrink-0 px-3" style={{ background: "var(--bg)", paddingBottom: CHAT_BOTTOM_PADDING }}>
        {data && !data.use_history && (
          <p className="mb-2 rounded-xl px-3 py-2 text-sm" style={{ background: "var(--surface)", color: "var(--dim)", border: "1px solid var(--border)" }} role="note">
            {T.chat.historyOffNote}
          </p>
        )}
        <DismissibleNotice text={reviewNotice} onDismiss={() => setReviewNotice("")} />
        {reviewMode && selectedReviewMsg && data && (
          <ReviewPanel
            speakerName={data.character.display_name}
            messageBody={selectedReviewMsg.body}
            busy={submitReview.isPending}
            error={reviewError}
            onSubmit={(feedback, verdict) => submitReview.mutate({ message_id: selectedReviewMsg.id, feedback, verdict })}
            onCancel={() => { setSelectedReviewId(null); setReviewError(""); }}
            onOpenHistory={() => setShowReviewHistory(true)}
          />
        )}
        <DismissibleNotice text={cancelNotice} onDismiss={() => setCancelNotice("")} />
        <WebSearchInputNote enabled={data?.web_search_enabled ?? false} />
        <ChatComposer
          serverDraft={state.data?.draft}
          clearSignal={clearSignal}
          restoredDraft={restoredDraft}
          waiting={waiting}
          voiceWithheld={voiceWithheld}
          topicPending={!!data?.topic_pending}
          topicBusy={topic.isPending}
          postBusy={post.isPending}
          onTopic={() => topic.mutate()}
          onSubmit={handleSubmitMessage}
          onError={setSendError}
        />
        {sendError && <p className="pb-2 text-sm" style={{ color: "var(--danger)" }}>{sendError}</p>}
        {topicError && <p className="pb-2 text-sm" style={{ color: "var(--danger)" }}>{topicError}</p>}
      </div>

      {showExport && data && (
        <ExportSheet
          title={T.exportSheet.chatTitle(data.character.display_name)}
          queryKey={["export-chat", String(characterId)]}
          fetchText={(showNames) => api.exportChatText({ character_id: characterId, show_names: showNames })}
          onClose={() => setShowExport(false)}
        />
      )}

      {showFlavors && data && (
        <FlavorSheet
          targetKind="chat"
          targetId={characterId}
          current={data.flavors}
          onClose={() => setShowFlavors(false)}
        />
      )}

      {showReviewHistory && data && (
        <ReviewHistorySheet
          characterId={characterId}
          characterName={data.character.display_name}
          onClose={() => setShowReviewHistory(false)}
        />
      )}

      {reviewMessageId != null && data && (
        <ConversationReviewHistorySheet
          targetKind="chat"
          targetId={characterId}
          messageId={reviewMessageId}
          onClose={() => setReviewMessageId(null)}
        />
      )}

      {autoReviewRequestId != null && autoReviewMap.get(autoReviewRequestId) && (
        <AutoReviewResultSheet
          reviews={autoReviewMap.get(autoReviewRequestId)!}
          onClose={() => setAutoReviewRequestId(null)}
        />
      )}

      {chatMenuAnchor && data && (
        <CellMenuPopover
          ariaLabel={T.chatMenu.menuAria}
          anchor={chatMenuAnchor}
          anchorId="chat-settings"
          items={[
            {
              label: T.chatMenu.autoTopic,
              icon: popoverIcons.autoTopic,
              active: data.auto_topic_enabled,
              trailing: data.auto_topic_enabled ? T.common.on : T.common.off,
              onSelect: () => setShowChatAutoTopic(true),
            },
            {
              // 別ウィンドウは出さず、押した瞬間に ON/OFF を切り替える。
              label: T.webSearch.button,
              icon: popoverIcons.webSearch,
              active: data.web_search_enabled,
              trailing: data.web_search_enabled ? T.common.on : T.common.off,
              disabled: webSearchToggle.isPending,
              onSelect: () => webSearchToggle.mutate(!data.web_search_enabled),
            },
            {
              label: T.flavors.button,
              icon: popoverIcons.flavor,
              active: data.flavors.length > 0,
              trailing: data.flavors.length > 0 ? String(data.flavors.length) : T.common.off,
              onSelect: () => setShowFlavors(true),
            },
            {
              // レビューモードも設定の中へ（グループ側と同じ単体項目で、その場で切り替わる）。
              label: T.review.mode,
              icon: popoverIcons.reviewMode,
              active: reviewMode,
              trailing: reviewMode ? T.common.on : T.common.off,
              onSelect: toggleReviewMode,
            },
            {
              label: T.chat.history,
              icon: popoverIcons.history,
              active: data.use_history,
              trailing: data.use_history ? T.common.on : T.common.off,
              disabled: historyToggle.isPending,
              onSelect: () => historyToggle.mutate(!data.use_history),
            },
            ...(voice.data?.enabled
              ? [{
                  label: T.voice.settingsButton,
                  icon: popoverIcons.voice,
                  active: voice.data.resolved_mode !== "off",
                  trailing: voice.data.resolved_mode === "auto" ? T.voice.modeAuto : voice.data.resolved_mode === "off" ? T.voice.modeOff : T.voice.modeManual,
                  onSelect: () => setShowVoiceSettings(true),
                }]
              : []),
            {
              label: data.is_favorite ? T.favorite.remove : T.favorite.add,
              icon: data.is_favorite ? popoverIcons.favoriteRemove : popoverIcons.favoriteAdd,
              separatorBefore: true,
              disabled: favoriteToggle.isPending,
              onSelect: () => favoriteToggle.mutate(!data.is_favorite),
            },
            {
              label: T.chat.export,
              icon: popoverIcons.exportText,
              onSelect: () => setShowExport(true),
            },
            {
              label: T.chatMenu.clearHistory,
              icon: popoverIcons.delete,
              danger: true,
              onSelect: () => setConfirmClear(true),
            },
          ]}
          onClose={() => setChatMenuAnchor(null)}
        />
      )}

      {showVoiceSettings && (
        <ChatVoiceSettingsSheet
          targetKind="chat"
          targetId={characterId}
          state={voice.data}
          characters={
            data ? [{ id: characterId, name: data.character.display_name }] : []
          }
          onClose={() => setShowVoiceSettings(false)}
        />
      )}

      {showChatAutoTopic && data && (
        <AutoTopicSheet
          targetKind="chat"
          targetId={characterId}
          targetName={T.autoTopic.chatTargetName(data.character.display_name)}
          currentEnabled={data.auto_topic_enabled}
          currentUnrelated={data.auto_topic_unrelated}
          currentRequest={data.auto_topic_request}
          onClose={() => setShowChatAutoTopic(false)}
        />
      )}

      {iconMenu && data && (
        <CharacterIconMenu
          character={data.character}
          anchor={iconMenu.anchor}
          anchorId={iconMenu.anchorId}
          onClose={() => setIconMenu(null)}
        />
      )}

      {confirmClear && (
        <ConfirmSheet
          title={T.chat.clearConfirmTitle}
          body={T.chat.clearConfirmBody}
          confirmLabel={T.chat.clearConfirm}
          busy={clear.isPending}
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => clear.mutate()}
        />
      )}

      {regenSheet?.mode === "create" && (
        <RegenSheet
          target={{ kind: "chat", id: characterId, requestId: regenSheet.requestId }}
          onClose={() => setRegenSheet(null)}
        />
      )}
      {regenSheet?.mode === "history" && (
        <RegenHistorySheet
          target={{ kind: "chat", id: characterId, requestId: regenSheet.requestId }}
          onClose={() => setRegenSheet(null)}
        />
      )}
      {deleteSheet && (
        <DeleteBatchSheet
          target={{ kind: "chat", id: characterId, requestId: deleteSheet.requestId }}
          messageCount={deleteSheet.messageCount}
          batchCount={deleteSheet.batchCount}
          hasActive={deleteSheet.hasActive}
          onClose={() => setDeleteSheet(null)}
        />
      )}
    </div>
  );
}
