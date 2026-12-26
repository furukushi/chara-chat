// 新着吹き出しの表示制御（自動再生・高速文字送り・登場アニメーション）。
//
// 自動再生ONの端末では、音声を自動生成するチャット（resolved_mode=auto）の
// 新しい返信を、対象の音声が全部生成し終わるまで表示・再生せず、
// 古い順に一つずつ自動再生しながら吹き出しを出す。生成済みの分だけ
// 先に再生すると、再生中セルの番号（m/n）が全体の数にならず、
// まだ生成中の分へスキップもできないため。SE再生モード・自分のテキスト・
// なりきり発言も対象に含める。声が無い発言・音声生成に失敗した発言は、
// 同じバッチの音声生成が終わった後、読み上げ・SEのある発言と
// 同じ再生キューへ無音の高速文字送り（60fpsで1フレームに1文字）
// として入れ、その順番で出す。次が声の無い発言でも再生中セルに
// 「次へ」が出て、押すとその発言へ進める。
// 音声生成が終わった時点で他の音声を再生中なら自動再生を行わず、
// 高速文字送りで出す（再生中の音声を優先する）。生成を待つ間に他の
// 音声を再生して止めた場合は、生成完了時に通常通り自動再生する。
// 自動再生が自然に終われば次の新着へ進み、停止・失敗・別の再生への
// 切り替えで終われば、
// 生成済みの未表示分を全部出す。まだ音声生成中の後続バッチは伏せたままにし、
// 生成が終わってから高速文字送りで出す。
// 保留対象かどうかはサーバ側でも判定し（voice_withheld_*）、未読でなくても
// 生成中の最新バッチは入室・再入室時に伏せる。
//
// 自動再生で実際に音が鳴る並び（読み上げ・SEを含む）を始める前には、
// 「再生確認画面を出さない」設定（デバイス別、既定OFF）がONでない限り
// 「音声を再生しますか？」の確認画面を出す。はいならそのまま自動再生し、
// いいえなら自動再生せず未表示分を全部そのまま表示する。確認画面の
// 「今後は確認画面を出さずに再生する」をチェックして答えると設定がONに
// なり、以降は確認せずに再生する。声が無い発言だけの並びは音が鳴らない
// ため確認しない。手動の再生・連続再生では確認しない。
//
// 自動再生が無い場合（設定OFF・音声自動生成でないチャット等）でも、
// チャットに滞在中に届いた新着は高速文字送りで一つずつ出す。
// 開いた時点で既にあった未読は、自動再生の対象でなければ従来通り
// そのまま全部出す。自分で打った発言と議題カードは届いた時点で出し、
// 自分の発言は返信の自動再生の先頭に含める（吹き出しは出したまま、
// 声だけ先に再生する）。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey } from "./shared";
import {
SeTypewriterText,
useVoicePlayer,
useVoiceSettings,
voicePlayItems,
voiceSilentPlayItem,
type PlayChatInfo,
type VoiceItem,
type VoiceState,
} from "./voice";

// ------------------------------------------------------------ 高速文字送り

// 高速文字送り中の吹き出しキー→表示済み文字数（UTF-16長）。
// 再生に合わせた文字送り（voice.tsx の seRevealMap）と同じく外部
// ストアにし、該当の吹き出しだけが描き直される形にする。
const fastRevealMap = new Map<string, number>();
const fastRevealListeners = new Set<() => void>();
function setFastReveal(key: string, upTo: number | null) {
  if (upTo === null) {
    if (!fastRevealMap.delete(key)) return;
  } else {
    if (fastRevealMap.get(key) === upTo) return;
    fastRevealMap.set(key, upTo);
  }
  for (const listener of fastRevealListeners) listener();
}
function subscribeFastReveal(listener: () => void) {
  fastRevealListeners.add(listener);
  return () => {
    fastRevealListeners.delete(listener);
  };
}

/** 高速文字送りの間隔。参考動画に合わせ、60fpsで1フレームに1文字。 */
const FAST_REVEAL_FRAME_MS = 1000 / 60;

/**
 * 吹き出し本文。高速文字送り中は1文字ずつ出し（まだ出ていない分は
 * 場所だけ確保して隠し、吹き出しの大きさを変えない）、それ以外は
 * 再生に合わせた文字送り（SeTypewriterText）に任せる。
 */
export function RevealBodyText({ playKey, body }: { playKey: string; body: string }) {
  const upTo = useSyncExternalStore(
    subscribeFastReveal,
    () => fastRevealMap.get(playKey),
    () => fastRevealMap.get(playKey),
  );
  if (upTo === undefined) return <SeTypewriterText playKey={playKey} body={body} />;
  if (upTo >= body.length) return <span data-voice-play-key={playKey}>{body}</span>;
  return (
    <span data-voice-play-key={playKey}>
      <span>{body.slice(0, upTo)}</span>
      <span aria-hidden="true" style={{ visibility: "hidden" }}>
        {body.slice(upTo)}
      </span>
    </span>
  );
}

/**
 * 生成待ちの「…」。返信が表示される予定の場所（発言一覧の末尾）に置く。
 * 点が左から右へ順に上下するアニメーションは theme.css 側。
 * 音声生成待ちの時は読み上げ名も音声側に合わせる。
 */
export function TypingIndicator({ voiceGenerating = false }: { voiceGenerating?: boolean }) {
  return (
    <div
      className="typing-indicator"
      role="status"
      aria-label={voiceGenerating ? T.chat.voiceTypingAria : T.chat.typingAria}
    >
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </div>
  );
}

/**
 * 音声生成待ちのバナー。返信待ち・返信生成中のバナー（RequestBanner）と
 * 同じ上部の位置・見た目で出し、「…」だけでは何を待っているか
 * 分からない状態にしない。
 */
export function VoiceGeneratingBanner({ onShow }: { onShow: () => void }) {
  return (
    <div
      className="mx-3 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm"
      style={{ background: "var(--accent-soft)", color: "var(--text)" }}
      role="status"
    >
      {T.requestBanner.voiceGenerating}
      <button type="button" className="font-bold underline" onClick={onShow}>
        {T.requestBanner.showWithoutVoice}
      </button>
    </div>
  );
}

/**
 * 自動再生の開始前の確認画面。「音声を再生しますか？」にはい／いいえで
 * 答え、下のチェックボックスで今後の確認を止められる。閉じるボタンや
 * 背景タップでは閉じず、必ずどちらかを選ぶ。
 */
export function AutoplayConfirmDialog({
  onAnswer,
}: {
  onAnswer: (yes: boolean, neverAsk: boolean) => void;
}) {
  const [neverAsk, setNeverAsk] = useState(false);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.voice.autoplayConfirmTitle}
    >
      <div className="w-full max-w-lg rounded-3xl p-5" style={{ background: "var(--surface)" }}>
        <p className="text-center text-base font-bold" style={{ color: "var(--text)" }}>
          {T.voice.autoplayConfirmTitle}
        </p>
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={() => onAnswer(false, neverAsk)}
            className="flex-1 rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            {T.voice.autoplayConfirmNo}
          </button>
          <button
            type="button"
            onClick={() => onAnswer(true, neverAsk)}
            className="flex-1 rounded-full px-4 py-2.5 font-bold"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          >
            {T.voice.autoplayConfirmYes}
          </button>
        </div>
        <label className="mt-4 flex items-center gap-2 text-sm" style={{ color: "var(--text)" }}>
          <input
            type="checkbox"
            className="h-5 w-5 shrink-0"
            checked={neverAsk}
            onChange={(e) => setNeverAsk(e.target.checked)}
          />
          {T.voice.autoplayConfirmNeverAsk}
        </label>
      </div>
    </div>
  );
}

// ------------------------------------------------------------ 表示制御

export interface RevealMessage {
  id: number;
  seq: number;
  body: string;
  /** 生成バッチID。自分の発言・議題カードは null。 */
  requestId: number | null;
  /** 自分で打った発言（自分のテキスト・なりきり発言）。届いた時点で表示する。 */
  selfTyped: boolean;
  /** 議題カード。届いた時点で表示し、自動再生・文字送りの対象にしない。 */
  topic: boolean;
}

interface RevealStep {
  id: number;
  body: string;
  requestId: number | null;
  /** 既に表示済みで、声だけ再生する分（自分の発言）。 */
  alreadyShown: boolean;
  /**
   * 自動再生の対象か。false なら高速文字送りで出す。生成完了・順番が
   * 来た時点で他の音声が再生中なら、その時点で false へ切り替わる
   * （生成待ちの間に他の音声を再生して止めただけでは切り替えない）。
   */
  autoplay: boolean;
  /**
   * 自動再生はしないが、音声自動生成が終わるまでは表示もしないか。
   * 他の音声を再生中・自動再生を停止した後でも、生成中の返信本文を
   * 先に見せないために使う。
   */
  waitForVoice: boolean;
  /** この時刻より古い音声キャッシュだけで「声なし」を確定しない。 */
  enqueuedAt: number;
  wasWithheld?: boolean;
}

// 入室時も滞在時も、各返信の直前に連続する自分・なりきりの発言を
// その返信のバッチへ含める。未返信の入力は次の取得時に改めて拾う。
function revealSteps(
  messages: readonly RevealMessage[],
  candidates: readonly RevealMessage[],
  autoplay: boolean,
  waitForVoice: boolean,
  enqueuedAt: number,
  excluded = new Set<number>(),
): RevealStep[] {
  const ids = new Set(candidates.map((m) => m.id));
  const steps: RevealStep[] = [];
  let start = 0;
  for (const [i, reply] of messages.entries()) {
    if (reply.selfTyped) continue;
    if (ids.has(reply.id)) {
      for (let j = start; j <= i; j++) {
        const m = messages[j]!;
        if (excluded.has(m.id)) continue;
        steps.push({
          id: m.id,
          body: m.body,
          requestId: reply.requestId,
          alreadyShown: m.selfTyped,
          autoplay,
          waitForVoice,
          enqueuedAt,
        });
      }
    }
    start = i + 1;
  }
  return steps;
}

type StepClass = "playable" | "voiceless" | "waiting";

export function useMessageReveal(args: {
  targetKind: "chat" | "group";
  targetId: number;
  /** チャット状態を取得済みか。 */
  messagesLoaded: boolean;
  messages: RevealMessage[];
  unreadFromSeq: number | null;
  /** サーバ判定の自動再生対象か。未取得時は undefined。 */
  serverEligible: boolean | undefined;
  /** サーバ判定で音声自動生成完了まで伏せる生成発言ID。 */
  serverWithheldIds: readonly number[];
  /** サーバ判定で音声自動生成完了まで伏せる生成バッチID。 */
  serverWithheldRequestIds: readonly number[];
  /** チャット状態の再取得（サーバ側の保留解除を拾うため）。 */
  refetchState: () => void;
  voiceData: VoiceState | undefined;
  voiceByMessage: ReadonlyMap<number, VoiceItem>;
  /** 音声状態の最終取得時刻（react-query の dataUpdatedAt）。 */
  voiceUpdatedAt: number;
  voiceError: boolean;
  refetchVoice: () => void;
  chatInfo: PlayChatInfo | undefined;
  /** 返信を生成中か（「…」表示用）。 */
  requestProcessing: boolean;
}): {
  hiddenIds: ReadonlySet<number>;
  enteringIds: ReadonlySet<number>;
  showTyping: boolean;
  /** 新着のどれかの音声が生成待ち・生成中で、表示を保留している間 true。
   * 上部の「音声生成中です…」バナー表示用。声の有無を判定している
   * だけの間（音声項目がまだ無い）は含めない。 */
  voiceGenerating: boolean;
  /**
   * 音声自動生成を待って全文を伏せている間 true。次の発言の送信を
   * 止めるために使う。生成完了後の自動再生・高速文字送りで順番待ちに
   * なっている分は含めず、「音声を待たずに表示」で解除したら false。
   */
  voiceWithheld: boolean;
  showWithoutVoice: () => void;
  /** 自動再生の開始前の確認画面を出すか。 */
  autoplayConfirm: boolean;
  /** 確認画面への回答。neverAsk なら「再生確認画面を出さない」をONにする。 */
  answerAutoplayConfirm: (yes: boolean, neverAsk: boolean) => void;
  visibleCount: number;
  /** 既読にしてよい最大 seq。伏せている発言の手前で止める。 */
  visibleUptoSeq: number;
} {
  const { targetKind, targetId, messagesLoaded, messages, unreadFromSeq } = args;
  const settings = useVoiceSettings();
  const player = useVoicePlayer();
  const eligible =
    args.serverEligible ??
    !!(
      settings.data?.autoplay &&
      args.voiceData?.enabled &&
      args.voiceData.resolved_mode === "auto"
    );

  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<number>>(new Set());
  const [enteringIds, setEnteringIds] = useState<ReadonlySet<number>>(new Set());
  const [waitingVoice, setWaitingVoice] = useState(false);
  const [voiceGenerating, setVoiceGenerating] = useState(false);
  const [baselineDone, setBaselineDone] = useState(false);
  const [confirmPending, setConfirmPending] = useState(false);
  const queryClient = useQueryClient();
  const [decisionTimedOut, setDecisionTimedOut] = useState(false);

  const mountTimeRef = useRef(Date.now());
  const baselineRef = useRef(false);
  const oldestSeqRef = useRef<number | null>(null);
  const knownIdsRef = useRef<Set<number>>(new Set());
  // この画面で既に出した生成発言。サーバ側の保留情報が少し古くても、
  // 表示済みの吹き出しを再び伏せないために使う。
  const revealedIdsRef = useRef<Set<number>>(new Set());
  const queueRef = useRef<RevealStep[]>([]);
  const activeRef = useRef<
    | { kind: "typewriter"; id: number }
    | { kind: "playing"; ids: number[] }
    | { kind: "waiting" }
    | { kind: "confirm" }
    | null
  >(null);
  const sessionRef = useRef<{ keys: Set<string>; ids: number[]; preShown: Set<number> } | null>(null);
  // 今の新着の並びで再生済みの発言の数（声が無い発言の高速
  // 文字送りも含む）。並びが分かれても再生中セルの番号を全体の
  // m/n にするために使う。並びが終わったら 0 へ戻す。
  const autoplayPlayedCountRef = useRef(0);
  const typewriterRafRef = useRef<number | null>(null);
  const voiceRefetchRequestedRef = useRef(false);
  // 確認画面を表示中か（state の鏡。tryAdvance から読むため）。
  const confirmPendingRef = useRef(false);
  // 確認画面で「はい」と答えた並びの再生を許可する印。並びが始まるか
  // キューが空になったら消し、次の並びでは改めて確認する。
  const confirmApprovedRef = useRef(false);
  // 確認画面で「今後は確認画面を出さずに再生する」をチェックした後、
  // 設定の保存・再取得が終わる前でもこの画面では確認を出さないための印。
  const skipConfirmLocalRef = useRef(false);
  const lastEndSeqRef = useRef(player.playbackEnd?.seq ?? 0);

  // 最新の入力を ref でも持つ（非同期の続き・効果から読むため）。
  const latestRef = useRef(args);
  latestRef.current = args;
  const eligibleRef = useRef(eligible);
  eligibleRef.current = eligible;
  const playerRef = useRef(player);
  playerRef.current = player;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const revealIds = useCallback((ids: number[]) => {
    if (!ids.length) return;
    for (const id of ids) revealedIdsRef.current.add(id);
    setHiddenIds((prev) => {
      if (!ids.some((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      return next;
    });
    setEnteringIds((prev) => {
      if (ids.every((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
  }, []);

  // 音声待ちの状態をまとめて更新する。generating は音声項目が実際に
  // 生成待ち・生成中の時だけ true（声の有無の判定中はバナーを出さない）。
  const setWaiting = useCallback((waiting: boolean, generating = false) => {
    setWaitingVoice(waiting);
    setVoiceGenerating(waiting && generating);
  }, []);

  const classify = useCallback((step: RevealStep): StepClass => {
    if (!step.autoplay && !step.waitForVoice) return "voiceless";
    const item = latestRef.current.voiceByMessage.get(step.id);
    const serverWithheld =
      latestRef.current.serverWithheldIds.includes(step.id) ||
      (step.requestId != null &&
        latestRef.current.serverWithheldRequestIds.includes(step.requestId));
    // サーバ側でそのバッチの音声自動生成中と判定されている間は、
    // 声が無い発言・SE・生成済み・失敗した発言も含め、バッチ全体を
    // 伏せる。音声仕事がまだ作られていない返信保存直後もここで待つ。
    if (serverWithheld) {
      step.wasWithheld = true;
      return "waiting";
    }
    const pending = item?.status === "queued" || item?.status === "running";
    if (step.wasWithheld) {
      step.wasWithheld = false;
      // 会話の保留解除が音声状態の更新より先に届くことがある。
      if (!item || pending) step.enqueuedAt = Date.now();
    }
    if (latestRef.current.voiceError) return "voiceless";
    if (latestRef.current.voiceUpdatedAt < step.enqueuedAt) {
      // 音声状態の取得自体が停止しても、保留解除済みの本文は読めるようにする。
      return Date.now() - step.enqueuedAt < 6000 ? "waiting" : "voiceless";
    }
    // 保留期限切れ・ツール停止時は、残っている仕事で本文を再び止めない。
    if (!item || pending) return "voiceless";
    // 自動再生しない分は、生成が終わっていれば声があっても文字送り。
    if (!step.autoplay) return "voiceless";
    if (item.kind === "se") {
      return item.status === "ready" && item.se_url ? "playable" : "voiceless";
    }
    if ((item.status === "ready" || item.status === "stale") && item.audio_url) return "playable";
    // failed / none / expired / skip は保留しない（失敗時は本文を表示する）。
    return "voiceless";
  }, []);

  const tryAdvanceRef = useRef<() => void>(() => undefined);
  const startTypewriter = useCallback(
    (step: RevealStep) => {
      const key = `${targetKind}:${targetId}:${step.id}`;
      const chars = Array.from(step.body);
      const lengths: number[] = [];
      let utf16 = 0;
      for (const ch of chars) {
        utf16 += ch.length;
        lengths.push(utf16);
      }
      activeRef.current = { kind: "typewriter", id: step.id };
      setFastReveal(key, 0);
      const startedAt = performance.now();
      const tick = () => {
        const count = Math.min(
          chars.length,
          Math.floor((performance.now() - startedAt) / FAST_REVEAL_FRAME_MS) + 1,
        );
        if (count >= chars.length) {
          typewriterRafRef.current = null;
          setFastReveal(key, null);
          activeRef.current = null;
          tryAdvanceRef.current();
          return;
        }
        setFastReveal(key, lengths[count - 1] ?? 0);
        typewriterRafRef.current = window.requestAnimationFrame(tick);
      };
      typewriterRafRef.current = window.requestAnimationFrame(tick);
    },
    [targetKind, targetId],
  );

  const tryAdvance = useCallback(() => {
    const active = activeRef.current;
    if (active && active.kind !== "waiting" && active.kind !== "confirm") return;
    // 確認画面を表示中は回答を待つ（回答側が active を解除して呼び直す）。
    // active が confirm で画面が出ていない場合は、設定の取得待ちから
    // 戻ってきた時で、そのまま判定し直す。
    if (active?.kind === "confirm" && confirmPendingRef.current) return;
    activeRef.current = null;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // 対象の音声が全部生成し終わるまでは、生成済みの分も再生・表示
    // しない。先に再生を始めると、再生中セルの番号（m/n）が全体の
    // 数にならず、生成中の分へスキップもできないため。声が無い発言・
    // 生成に失敗した発言は待つ対象にしない（順番が来たら文字送り）。
    const waitingSteps = queueRef.current.filter((step) => classify(step) === "waiting");
    // 他の音声を再生中なら自動再生を行わず、残りを高速文字送りに
    // 切り替える（再生中の音声を優先する）。ただし切り替えは生成が
    // 終わって順番が来た時点の再生状態で決める。生成待ちの間に他の
    // 音声を再生して止めただけでは自動再生の対象から外さず、生成
    // 完了時に通常通り自動再生する。生成完了時点でまだ再生中なら
    // 割り込まず、ここで文字送りへ切り替える。
    if (
      !waitingSteps.length &&
      playerRef.current.currentKey !== null &&
      !sessionRef.current &&
      queueRef.current.some((step) => step.autoplay)
    ) {
      for (const step of queueRef.current) {
        if (step.autoplay) {
          step.autoplay = false;
          step.waitForVoice = eligibleRef.current;
        }
      }
      autoplayPlayedCountRef.current = 0;
    }
    if (waitingSteps.length) {
      activeRef.current = { kind: "waiting" };
      setWaiting(
        true,
        waitingSteps.some((step) => {
          const item = latestRef.current.voiceByMessage.get(step.id);
          return (
            item?.status === "queued" ||
            item?.status === "running" ||
            latestRef.current.serverWithheldIds.includes(step.id) ||
            (step.requestId != null &&
              latestRef.current.serverWithheldRequestIds.includes(step.requestId))
          );
        }),
      );
      return;
    }
    for (;;) {
      const head = queueRef.current[0];
      if (!head) {
        autoplayPlayedCountRef.current = 0;
        confirmApprovedRef.current = false;
        setWaiting(false);
        return;
      }
      const cls = classify(head);
      if (cls === "waiting") {
        // 上の全部待ちで弾いているため通常は来ない。念のため残す。
        activeRef.current = { kind: "waiting" };
        const item = latestRef.current.voiceByMessage.get(head.id);
        setWaiting(true, item?.status === "queued" || item?.status === "running");
        return;
      }
      if (cls === "voiceless" && !head.autoplay) {
        // 自動再生の対象でない新着は、従来通り高速文字送りで出す。
        queueRef.current.shift();
        if (head.alreadyShown) continue;
        revealIds([head.id]);
        if (reducedMotion || head.body.length === 0) continue;
        setWaiting(false);
        startTypewriter(head);
        return;
      }
      if (cls === "voiceless" && head.alreadyShown) {
        // 自分の発言で声が無い分は既に表示済みのため、並びに入れない。
        queueRef.current.shift();
        continue;
      }
      // 音が鳴る並びを始める前は確認画面を出す（「再生確認画面を
      // 出さない」がONの端末と、既に「はい」と答えた並びを除く）。
      // 声が無い発言だけの並びは音が鳴らないため確認しない。
      // 設定がまだ取れていない間は、確認が要るかどうか分かるまで
      // 並びを始めずに待つ（設定取得後に判定し直す）。
      if (!confirmApprovedRef.current && !skipConfirmLocalRef.current) {
        const peek: RevealStep[] = [];
        for (const step of queueRef.current) {
          if (!step.autoplay) break;
          const stepClass = classify(step);
          if (stepClass === "waiting") break;
          if (stepClass === "voiceless" && step.alreadyShown) continue;
          peek.push(step);
        }
        if (peek.some((step) => classify(step) === "playable")) {
          const settingsData = settingsRef.current.data;
          if (!settingsData && !settingsRef.current.isError) {
            activeRef.current = { kind: "confirm" };
            setWaiting(false);
            return;
          }
          if (!settingsData?.autoplay_skip_confirm) {
            activeRef.current = { kind: "confirm" };
            confirmPendingRef.current = true;
            setConfirmPending(true);
            setWaiting(false);
            return;
          }
        }
      }
      // 自動再生の並びをまとめて連続再生する。声が無い発言・生成に
      // 失敗した発言も無音の高速文字送りとして同じキューへ入れるため、
      // 次が声の無い発言でも再生中セルに「次へ」が出て、押すと
      // その発言へ進める。次の吹き出しはその再生が始まる時に表示する
      // ため、ここでは先頭だけ出す。番号は声の無い発言も含めた
      // 全体の m/n になるよう、再生済み分と残りの自動再生分から数える。
      const sequenceTotal =
        autoplayPlayedCountRef.current +
        queueRef.current.filter(
          (step) =>
            step.autoplay &&
            !(step.alreadyShown && classify(step) === "voiceless"),
        ).length;
      const run: RevealStep[] = [];
      while (queueRef.current.length) {
        const step = queueRef.current[0]!;
        if (!step.autoplay) break;
        const stepClass = classify(step);
        if (stepClass === "waiting") break;
        queueRef.current.shift();
        // 自分の発言で声が無い分は既に表示済みのため飛ばす。
        if (stepClass === "voiceless" && step.alreadyShown) continue;
        run.push(step);
      }
      if (!run.length) continue;
      const playItems = run.map((step, i) => {
        const item = latestRef.current.voiceByMessage.get(step.id);
        const playable =
          item && classify(step) === "playable"
            ? voicePlayItems(
                targetKind,
                targetId,
                [item],
                new Map([[step.id, step.body]]),
                latestRef.current.chatInfo,
              )[0]
            : undefined;
        const playItem =
          playable ??
          voiceSilentPlayItem(
            targetKind,
            targetId,
            step.id,
            step.body,
            latestRef.current.chatInfo,
            item,
          );
        return {
          ...playItem,
          position: {
            index: autoplayPlayedCountRef.current + i + 1,
            total: sequenceTotal,
          },
        };
      });
      sessionRef.current = {
        keys: new Set(run.map((step) => `${targetKind}:${targetId}:${step.id}`)),
        ids: run.map((step) => step.id),
        preShown: new Set(run.filter((step) => step.alreadyShown).map((step) => step.id)),
      };
      activeRef.current = { kind: "playing", ids: run.map((step) => step.id) };
      confirmApprovedRef.current = false;
      autoplayPlayedCountRef.current += playItems.length;
      setWaiting(false);
      if (!run[0]!.alreadyShown) revealIds([run[0]!.id]);
      playerRef.current.playQueue(playItems);
      return;
    }
  }, [classify, revealIds, setWaiting, startTypewriter, targetKind, targetId]);
  tryAdvanceRef.current = tryAdvance;

  /**
   * 生成済みの未表示分を全部出す（自動再生の停止・失敗・割り込み時）。
   * まだ音声自動生成中の後続バッチは伏せたままにし、生成が終わってから
   * 高速文字送りで出す。
   */
  const revealAllRemaining = useCallback(() => {
    const ids = [
      ...(sessionRef.current?.ids.filter((id) => !sessionRef.current!.preShown.has(id)) ?? []),
    ];
    const remaining: RevealStep[] = [];
    for (const step of queueRef.current) {
      if (eligibleRef.current && classify(step) === "waiting") {
        step.autoplay = false;
        step.waitForVoice = true;
        remaining.push(step);
      } else if (!step.alreadyShown) {
        ids.push(step.id);
      }
    }
    queueRef.current = remaining;
    sessionRef.current = null;
    autoplayPlayedCountRef.current = 0;
    confirmApprovedRef.current = false;
    confirmPendingRef.current = false;
    setConfirmPending(false);
    if (remaining.length) {
      activeRef.current = { kind: "waiting" };
      setWaiting(true, true);
    } else {
      if (activeRef.current?.kind !== "typewriter") activeRef.current = null;
      setWaiting(false);
    }
    revealIds(ids);
  }, [classify, revealIds, setWaiting]);

  // 自動再生の進行に合わせて吹き出しを出す。別の再生に切り替わったら
  // 未表示分を全部出す。
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    const key = player.currentKey;
    if (key && session.keys.has(key)) {
      const idx = session.ids.findIndex((id) => key === `${targetKind}:${targetId}:${id}`);
      if (idx >= 0) revealIds(session.ids.slice(0, idx + 1).filter((id) => !session.preShown.has(id)));
    } else if (key) {
      revealAllRemaining();
    }
  }, [player.currentKey, revealAllRemaining, revealIds, targetKind, targetId]);

  // 自動再生の終わり方で次を決める。自然に終われば次の新着へ進み
  // （音声生成待ちなら「…」で待つ）、停止・失敗・割り込みなら全部出す。
  useEffect(() => {
    const end = player.playbackEnd;
    if (!end || end.seq === lastEndSeqRef.current) return;
    lastEndSeqRef.current = end.seq;
    if (!sessionRef.current) return;
    if (end.reason === "ended") {
      sessionRef.current = null;
      activeRef.current = null;
      tryAdvance();
    } else {
      revealAllRemaining();
    }
  }, [player.playbackEnd, revealAllRemaining, tryAdvance]);

  // 保留中に他の音声の再生が始まっても、保留分は自動再生の対象から
  // 外さない。生成完了前に止めれば生成完了時に通常通り自動再生し、
  // 生成完了時点でまだ再生中なら tryAdvance がその時点で文字送りへ
  // 切り替えて割り込まない（判定は tryAdvance 側に一本化する）。

  // 音声状態・サーバ側の保留情報が更新されたら、生成待ちの続きを判定し直す。
  useEffect(() => {
    if (activeRef.current?.kind === "waiting") tryAdvance();
  }, [
    args.voiceData,
    args.voiceUpdatedAt,
    args.voiceError,
    args.serverWithheldIds,
    args.serverWithheldRequestIds,
    tryAdvance,
  ]);

  // 確認が要るか判定するために音声設定の取得を待っていた場合は、
  // 取れた時点で判定し直す（確認画面を表示中は回答を待つ）。
  useEffect(() => {
    if (activeRef.current?.kind === "confirm" && !confirmPendingRef.current) tryAdvance();
  }, [settings.data, settings.isError, tryAdvance]);

  // 生成待ちの間は音声状態とチャット状態を取り直し続ける（項目がまだ
  // 無い場合の確定、生成完了とサーバ側の保留解除の検知のため）。
  useEffect(() => {
    if (!waitingVoice) return;
    const timer = window.setInterval(() => {
      latestRef.current.refetchVoice();
      latestRef.current.refetchState();
      if (activeRef.current?.kind === "waiting") tryAdvanceRef.current();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [waitingVoice]);

  // 自動再生の対象でなくなったら（設定OFF・音声モード変更）、
  // 保留中の分は高速文字送りに切り替える。再生中の分はそのまま終える。
  useEffect(() => {
    if (!baselineRef.current || eligible) return;
    if (args.serverEligible === undefined) {
      if (!settings.data && !settings.isError) return;
      if (!args.voiceData && !args.voiceError) return;
    }
    let changed = false;
    for (const step of queueRef.current) {
      if (step.autoplay || step.waitForVoice) {
        step.autoplay = false;
        step.waitForVoice = false;
        changed = true;
      }
    }
    if (changed) {
      autoplayPlayedCountRef.current = 0;
      confirmApprovedRef.current = false;
      confirmPendingRef.current = false;
      setConfirmPending(false);
    }
    if (
      changed &&
      (activeRef.current?.kind === "waiting" || activeRef.current?.kind === "confirm")
    ) {
      activeRef.current = null;
      tryAdvance();
    }
  }, [
    eligible,
    args.serverEligible,
    settings.data,
    settings.isError,
    args.voiceData,
    args.voiceError,
    tryAdvance,
  ]);

  // 開いた時点の判定が長引いた場合の安全弁。サーバ側の保留判定が
  // 取れている通常経路では使わず、取れていない場合も全文を一気に
  // 出さず、生成中なら伏せたまま・終わっていれば文字送りにする。
  useEffect(() => {
    if (!messagesLoaded) return;
    const timer = window.setTimeout(() => setDecisionTimedOut(true), 6000);
    return () => window.clearTimeout(timer);
  }, [messagesLoaded]);

  // 開いた時点の基準を決める。自動再生の対象なら、未読と、未読でなくても
  // 音声自動生成中の最新バッチを伏せ、生成完了後に順に再生・表示する。
  // 対象でなければ未読もそのまま全部出す。
  useEffect(() => {
    if (baselineRef.current || !messagesLoaded) return;
    const serverKnown = args.serverEligible !== undefined;
    if (!serverKnown && !settings.data && !settings.isError && !decisionTimedOut) return;
    const autoplayOn = serverKnown ? eligible : !!settings.data?.autoplay;
    if (!serverKnown && unreadFromSeq !== null && autoplayOn && !decisionTimedOut) {
      const voiceReady =
        (args.voiceData && args.voiceUpdatedAt >= mountTimeRef.current) || args.voiceError;
      if (!voiceReady) {
        if (!voiceRefetchRequestedRef.current) {
          voiceRefetchRequestedRef.current = true;
          latestRef.current.refetchVoice();
        }
        return;
      }
    }
    baselineRef.current = true;
    setBaselineDone(true);
    oldestSeqRef.current = messages.length
      ? messages.reduce((min, m) => (m.seq < min ? m.seq : min), messages[0]?.seq ?? 0)
      : null;
    knownIdsRef.current = new Set(messages.map((m) => m.id));
    if (!eligible) return;
    const withheldIds = new Set(args.serverWithheldIds);
    const latestGenerated = [...messages]
      .reverse()
      .find((m) => !m.selfTyped && !m.topic);
    const candidates = messages.filter(
      (m) =>
        !m.selfTyped &&
        !m.topic &&
        ((unreadFromSeq !== null && m.seq >= unreadFromSeq) ||
          (withheldIds.has(m.id) &&
            (m.requestId === latestGenerated?.requestId || m.id === latestGenerated?.id))),
    );
    if (!candidates.length) return;
    // きっかけになった自分の発言（対象の直前に連続する分）も先頭で
    // 再生する。声が無ければ順番の判定で飛ばされる。
    queueRef.current = revealSteps(
      messages, candidates, !decisionTimedOut || serverKnown, true, mountTimeRef.current,
    );
    if (args.voiceUpdatedAt < mountTimeRef.current && !voiceRefetchRequestedRef.current) {
      voiceRefetchRequestedRef.current = true;
      latestRef.current.refetchVoice();
    }
    setHiddenIds(new Set(candidates.map((m) => m.id)));
    tryAdvance();
  }, [
    messagesLoaded,
    messages,
    unreadFromSeq,
    settings.data,
    settings.isError,
    args.serverEligible,
    args.serverWithheldIds,
    args.voiceData,
    args.voiceUpdatedAt,
    args.voiceError,
    decisionTimedOut,
    eligible,
    tryAdvance,
  ]);

  // 滞在中に届いた発言。自分の発言と議題カードはその場で出し、
  // 生成された発言は順番に自動再生・高速文字送りで出す。
  useEffect(() => {
    if (!baselineRef.current || !messagesLoaded) return;
    const currentIds = new Set(messages.map((m) => m.id));
    queueRef.current = queueRef.current.filter((s) => currentIds.has(s.id));
    // 会話の全削除などで空になったら基準をリセットする。
    if (!messages.length) {
      oldestSeqRef.current = null;
      knownIdsRef.current.clear();
      return;
    }
    // 上へスクロールして追加された過去の発言（既知の最小 seq 未満）は
    // 新着として扱わず、即座に knownIdsRef へ登録して二度と拾わない。
    // 一方で既知の最小 seq 以上の位置で差し替わった再生成発言は拾う。
    const oldest = oldestSeqRef.current;
    const fresh = messages.filter(
      (m) => !knownIdsRef.current.has(m.id) && (oldest === null || m.seq >= oldest),
    );
    for (const m of messages) {
      knownIdsRef.current.add(m.id);
      if (oldestSeqRef.current === null || m.seq < oldestSeqRef.current) {
        oldestSeqRef.current = m.seq;
      }
    }
    if (!fresh.length) return;
    const immediate = fresh.filter((m) => m.selfTyped || m.topic);
    if (immediate.length) {
      setEnteringIds((prev) => {
        const next = new Set(prev);
        for (const m of immediate) next.add(m.id);
        return next;
      });
    }
    const generated = fresh.filter((m) => !m.selfTyped && !m.topic);
    if (!generated.length) return;
    const eligibleNow = eligibleRef.current;
    // 他の音声を再生中でも、ここでは自動再生の対象から外さない。
    // 生成完了前に止めれば自動再生し、完了時点でまだ再生中なら
    // tryAdvance が文字送りへ切り替える。
    queueRef.current.push(
      ...revealSteps(messages, generated, eligibleNow, eligibleNow, Date.now()),
    );
    setHiddenIds((prev) => {
      const next = new Set(prev);
      for (const m of generated) next.add(m.id);
      return next;
    });
    if (eligibleNow) latestRef.current.refetchVoice();
    tryAdvance();
  }, [messages, messagesLoaded, tryAdvance]);

  // 手動再生を始めた吹き出しは表示済みとして扱い、後からサーバ側の
  // 保留情報が来ても再び伏せない。
  useEffect(() => {
    const prefix = `${targetKind}:${targetId}:`;
    if (!player.currentKey?.startsWith(prefix)) return;
    const id = Number(player.currentKey.slice(prefix.length));
    if (Number.isFinite(id)) revealedIdsRef.current.add(id);
  }, [player.currentKey, targetKind, targetId]);

  // 滞在中に自動再生ONへ切り替えた等で、既知の最新バッチが後から
  // サーバ側の保留対象になった場合も伏せて順番待ちへ入れる。
  useEffect(() => {
    if (!baselineDone || !eligible || !messagesLoaded) return;
    const withheldIds = new Set(args.serverWithheldIds);
    if (!withheldIds.size) return;
    const latestGenerated = [...messages].reverse().find((m) => !m.selfTyped && !m.topic);
    if (!latestGenerated) return;
    const queuedIds = new Set(queueRef.current.map((s) => s.id));
    const sessionIds = new Set(sessionRef.current?.ids ?? []);
    const candidates = messages.filter(
      (m) =>
        !m.selfTyped &&
        !m.topic &&
        withheldIds.has(m.id) &&
        (m.requestId === latestGenerated.requestId || m.id === latestGenerated.id) &&
        !revealedIdsRef.current.has(m.id) &&
        !queuedIds.has(m.id) &&
        !sessionIds.has(m.id),
    );
    if (!candidates.length) return;
    // 他の音声を再生中でも自動再生の対象として入れ、生成完了時点の
    // 再生状態で tryAdvance が判定する（滞在中に届いた分と同じ）。
    queueRef.current.push(...revealSteps(
      messages, candidates, true, true, Date.now(), new Set([...queuedIds, ...sessionIds]),
    ));
    setHiddenIds((prev) => {
      const next = new Set(prev);
      for (const m of candidates) next.add(m.id);
      return next;
    });
    if (!activeRef.current || activeRef.current.kind === "waiting") tryAdvance();
  }, [
    baselineDone,
    eligible,
    messages,
    messagesLoaded,
    args.serverWithheldIds,
    tryAdvance,
  ]);

  // 画面を離れたら文字送りを止める。自動再生の音声自体は再生中セルで
  // 操作できるよう止めない（生成中の最新バッチは戻った時も伏せられる）。
  useEffect(
    () => () => {
      if (typewriterRafRef.current !== null) {
        window.cancelAnimationFrame(typewriterRafRef.current);
      }
      const active = activeRef.current;
      if (active?.kind === "typewriter") {
        setFastReveal(`${targetKind}:${targetId}:${active.id}`, null);
      }
    },
    [targetKind, targetId],
  );

  // 基準が決まるまでは未読を出さず、サーバ側で保留対象の生成発言は
  // 既読かどうかによらず出さない（自動再生の対象かどうか分かる前や、
  // 生成中に一度入って離れた後の再入室で一瞬見えてしまうのを防ぐ）。
  // この画面で既に出した分だけは、保留情報が少し古くても再び伏せない。
  // 表示だけを解除する。音声仕事は後から手動再生できるよう残す。
  const showWithoutVoice = useCallback(() => {
    const ids = new Set(latestRef.current.serverWithheldIds);
    for (const step of queueRef.current) {
      if (!step.alreadyShown) ids.add(step.id);
    }
    queueRef.current = [];
    if (activeRef.current?.kind === "waiting" || activeRef.current?.kind === "confirm") {
      activeRef.current = null;
    }
    autoplayPlayedCountRef.current = 0;
    confirmApprovedRef.current = false;
    confirmPendingRef.current = false;
    setConfirmPending(false);
    setWaiting(false);
    revealIds([...ids]);
  }, [revealIds, setWaiting]);

  // 確認画面への回答。はいならそのまま自動再生へ進み、いいえなら
  // 自動再生せず未表示分を全部そのまま表示する（音声仕事は残すため
  // 後から手動再生できる）。「今後は確認画面を出さずに再生する」が
  // チェックされていたら、はい／いいえによらず設定をONにする。
  const answerAutoplayConfirm = useCallback(
    (yes: boolean, neverAsk: boolean) => {
      confirmPendingRef.current = false;
      setConfirmPending(false);
      if (activeRef.current?.kind === "confirm") activeRef.current = null;
      if (neverAsk) {
        skipConfirmLocalRef.current = true;
        void api
          .saveVoiceSettings({ device_key: deviceKey(), autoplay_skip_confirm: true })
          .then(() => queryClient.invalidateQueries({ queryKey: ["voice-settings"] }))
          .catch(() => {
            // 保存できなくてもこの画面では確認を出さない（次回開いた時に
            // 改めて確認が出る）。
          });
      }
      if (yes) {
        confirmApprovedRef.current = true;
        tryAdvanceRef.current();
      } else {
        showWithoutVoice();
      }
    },
    [queryClient, showWithoutVoice],
  );

  const effectiveHidden = new Set(hiddenIds);
  if (!baselineDone || eligible) {
    const withheldIds = new Set(args.serverWithheldIds);
    for (const m of messages) {
      if (m.selfTyped || m.topic || revealedIdsRef.current.has(m.id)) continue;
      if (
        withheldIds.has(m.id) ||
        (!baselineDone && unreadFromSeq !== null && m.seq >= unreadFromSeq)
      ) {
        effectiveHidden.add(m.id);
      }
    }
  }
  const visibleCount = messages.filter((m) => !effectiveHidden.has(m.id)).length;
  const firstHiddenSeq = messages
    .filter((m) => effectiveHidden.has(m.id))
    .reduce<number | null>((min, m) => (min === null || m.seq < min ? m.seq : min), null);
  const visibleUptoSeq =
    firstHiddenSeq !== null
      ? firstHiddenSeq - 1
      : (messages[messages.length - 1]?.seq ?? 0);
  const withheldHidden = messages.some(
    (m) => effectiveHidden.has(m.id) && args.serverWithheldIds.includes(m.id),
  );
  const showTyping =
    args.requestProcessing ||
    waitingVoice ||
    (!baselineDone && unreadFromSeq !== null && messagesLoaded && effectiveHidden.size > 0);
  return {
    hiddenIds: effectiveHidden,
    enteringIds,
    showTyping,
    voiceGenerating:
      !confirmPending &&
      (voiceGenerating || (baselineDone && eligible && withheldHidden && !sessionRef.current)),
    // 送信禁止はバナーより広く取る。声の有無を判定している間
    // （waitingVoice）と、自動再生・文字送りの途中で後続バッチが
    // 音声自動生成中の間（withheldHidden）も、全文が見えていない
    // 状態で次の発言を送れないようにする。
    voiceWithheld: waitingVoice || withheldHidden,
    visibleCount,
    visibleUptoSeq: messagesLoaded ? visibleUptoSeq : 0,
    showWithoutVoice,
    autoplayConfirm: confirmPending,
    answerAutoplayConfirm,
  };
}
