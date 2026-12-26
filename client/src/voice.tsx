// 音声読み上げ。
// 全体設定ウィンドウ内の音声ページ・キャラ声設定シート・チャット毎設定シート・
// 吹き出し下の再生ボタン・連続再生をここに集約する。
// 再生は画面全体で1つの <audio> を共有する（同時に2つ鳴らさない）。
// 全体OFFの環境では吹き出しのボタンを出さない。SE再生モードのキャラは
// 読み上げの代わりに指定SEを再生し、ツール無しの環境でも再生できる。
// 単体再生中に押すと一時停止ではなく停止して最初まで戻る。
// 読み上げを設定している台詞も、再生時はSEと同じように1文字ずつ
// 表示する（間隔は音声にかかわらず約54ms）。
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, fileToBase64 } from "@hatch/space-sdk/client";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { deviceKey, FIELDS } from "./shared";
import { SheetHeader, useBackdropClose } from "./sheets";
import { Avatar } from "./widgets";

/** 再生・停止ボタンの記号。文字の ▶ / ⏹ は端末によって絵文字として
 *  色付きで描かれるため、他のアイコンに合わせた単色のSVGにする。
 *  色はボタンの文字色（currentColor）に合わせる。 */
function PlayGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      style={{
        display: "inline-block",
        width: "0.85em",
        height: "0.85em",
        marginRight: "0.35em",
        verticalAlign: "-0.08em",
      }}
    >
      <path d="M7 4.5v15l13-7.5z" fill="currentColor" />
    </svg>
  );
}
function StopGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      style={{
        display: "inline-block",
        width: "0.85em",
        height: "0.85em",
        marginRight: "0.35em",
        verticalAlign: "-0.08em",
      }}
    >
      <rect x="5.5" y="5.5" width="13" height="13" rx="2" fill="currentColor" />
    </svg>
  );
}

export type VoiceSettings = ApiResponse<typeof api, "getVoiceSettings">;
export type VoiceState = ApiResponse<typeof api, "getVoiceState">;
export type VoiceItem = VoiceState["items"][number];

export function useVoiceSettings() {
  return useQuery({
    queryKey: ["voice-settings"],
    queryFn: () => api.getVoiceSettings({ device_key: deviceKey() }),
    staleTime: 30000,
    refetchOnWindowFocus: false,
  });
}

/**
 * 声ごとの固定サンプル「ボイスのサンプルです」の用意。
 * 実体ファイルがあるのに sample_url が無い声があれば、画面を開いた
 * 時点で裏で用意を依頼する（声ごとに1回だけ合成され、以降は即時
 * 再生）。同じ不足分への再依頼はこのマウント中1回までで、失敗時の
 * 再試行は retry（サンプルボタンの再タップ）から行う。
 */
function usePrepareVoiceSamples(
  voices:
    | { id: string; available: boolean; sample_url: string | null }[]
    | undefined,
  active: boolean,
) {
  const queryClient = useQueryClient();
  const attempted = useRef("");
  const prepare = useMutation({
    mutationFn: () => api.prepareVoiceSamples({}),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["character-voice"] });
    },
  });
  const mutateRef = useRef(prepare.mutate);
  mutateRef.current = prepare.mutate;
  const missingKey = (voices ?? [])
    .filter((v) => v.available && !v.sample_url)
    .map((v) => v.id)
    .join(",");
  useEffect(() => {
    if (!active || !missingKey || attempted.current === missingKey) return;
    attempted.current = missingKey;
    mutateRef.current();
  }, [active, missingKey]);
  return {
    preparing: prepare.isPending,
    failed: prepare.isError || (prepare.data != null && prepare.data.failed > 0),
    retry: () => {
      attempted.current = "";
      prepare.mutate();
    },
  };
}

/**
 * チャット／グループ画面の音声状態。生成待ち・生成中がある間だけ
 * 短い間隔で取り直し、完成したら再生ボタンへ切り替わる。
 * 自動生成は返信が生成されたタイミングでサーバ側が行うため、
 * 開いた時には依頼しない。
 */
export function useVoiceState(targetKind: "chat" | "group", targetId: number, fromSeq: number | undefined) {
  const query = useQuery({
    queryKey: ["voice-state", targetKind, targetId, fromSeq],
    enabled: fromSeq !== undefined,
    queryFn: () => api.getVoiceState({ target_kind: targetKind, target_id: targetId, from_seq: fromSeq }),
    placeholderData: keepPreviousData,
    refetchInterval: (q) => {
      const items = q.state.data?.items ?? [];
      return items.some((i) => i.status === "queued" || i.status === "running") ? 3000 : 15000;
    },
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const byMessage = useMemo(() => {
    const map = new Map<number, VoiceItem>();
    for (const item of data?.items ?? []) map.set(item.message_id, item);
    return map;
  }, [data]);
  return { query, data, byMessage };
}

// ------------------------------------------------------------ 再生

interface SePlayback {
  /** 鳴らす回数（文字数分なら台詞の文字数、一回だけなら1）。 */
  count: number;
  /** SE同士の再生間隔（ms）。 */
  intervalMs: number;
  /**
   * 台詞本文。渡すと文字数分の刻みを本文から組み、区切り記号の後に
   * 設定したSE間隔の3倍の間を空けて、文字を1文字ずつ表示する
   * （間引く文字数があっても、間引いた文字も同じ様に1文字ずつ出す）。
   * 渡さない場合は
   * 一定間隔で count 回鳴らすだけ（SE一覧の試聴など）。
   */
  text?: string;
  /** 一回だけ再生（text があっても1回鳴らして全文を一度に出す）。 */
  once?: boolean;
  /**
   * 間引く文字数。0=全文、1=1・3・5…文字目
   * だけ、2=1・4・7…文字目だけ鳴らす。空白があると数え直す。
   */
  thin?: number;
  /**
   * 音声の重複再生（SEごとの設定）。true なら間隔ごとに
   * 複数のSEを重ねて鳴らし、false（既定）なら次のSEが始まる時に前のSEを
   * 停止して次のSEを再生する。
   */
  overlap?: boolean;
}

/**
 * 再生中セル（画面下に常時出す）へ出す
 * 対象チャットの名前とアイコン。個人チャットはそのキャラ1人分、
 * グループは参加キャラのアイコンを重ねて出す。サンプル再生など
 * チャットでない再生には付けない（セルも出ない）。
 */
/** 再生中セルのボタン以外の部分を押した時の移動先。 */
export type PlayTarget =
  | { kind: "chat"; characterId: number }
  | { kind: "group"; groupId: number }
  | { kind: "novel"; novelId: number; chapterNo: number | null };

export interface PlayChatInfo {
  name: string;
  icons: { imageUrl: string | null; name: string; themeColor: string }[];
  /**
   * 今再生している吹き出しの話者のアイコン（縮小セルの表示用）。
   * 連続再生では吹き出しごとに付け替え、話者が変わるたびに縮小
   * セルの人物も変わる。モブ・ナレーション・自分の発言は画像なしで
   * 話者名の頭文字になる。小説など話者が無い再生では付けず、
   * icons の先頭（表紙）を使う。
   */
  speakerIcon?: { imageUrl: string | null; name: string; themeColor: string };
  /** 移動先（個人・グループ・小説の再生中の章）。 */
  target?: PlayTarget;
}

/** 対象チャットの表示情報に、その吹き出しの話者アイコンを付けた複製を返す。 */
function withSpeakerIcon(
  chat: PlayChatInfo | undefined,
  item: VoiceItem,
): PlayChatInfo | undefined {
  if (!chat || !item.speaker_label) return chat;
  return {
    ...chat,
    speakerIcon: {
      imageUrl: item.speaker_image_url,
      name: item.speaker_label,
      themeColor: item.speaker_theme_color,
    },
  };
}

interface PlayItem {
  key: string;
  /** 音声URL。無音の高速文字送り（silent）では空文字。 */
  url: string;
  /** 対象チャット（再生中セルの表示用）。 */
  chat?: PlayChatInfo;
  /** SE再生の時だけ付く（読み上げは無し）。 */
  se?: SePlayback;
  /**
   * 音声設定が無い発言などを、音を出さず高速文字送り
   * （60fpsで1フレームに1文字）で表示する項目か。自動再生と
   * 手動の連続再生で、読み上げ・SEのある発言と同じキューに入れて
   * 順番・「次へ」・一時停止をそろえるために使う。text が本文。
   */
  silent?: boolean;
  /**
   * 読み上げの吹き出し本文。渡すと再生時にSEと同じように1文字ずつ
   * 表示する（間隔は音声の長さ・再生速度にかかわらず約54ms固定）。サンプル再生など吹き出しでない
   * 読み上げには渡さない。
   */
  text?: string;
  /**
   * 連続再生の1件か。連続再生で再生が始まったら、その吹き出しの
   * 場所までスクロールする（SEで始め、
   * 読み上げの文字送りでも同じにする）。単体再生では付けない。
   */
  continuous?: boolean;
  /**
   * 連続再生でこの吹き出しの後に空ける間（ms）。吹き出しが読点系で
   * 終われば読点の間、句点系で終われば句点の間（その吹き出しで
   * 使う声ごとの設定、既定どちらも500。記号が連続しても1回分）、
   * そうでなければ400。
   * サーバの gap_after_ms を渡す。
   */
  gapAfterMs?: number;
  /**
   * 音声の長さ（ms）。再生中セルのシークバーで連続再生全体の
   * 位置を出すために使う。SE再生は刻みからの見積もり。
   */
  durationMs?: number;
  /**
   * 再生中セルへ出す番号。小説の塊の様に
   * 全体の何番目かが決まっている場合に渡す。渡さない連続再生は
   * キューの並びから数える（8個なら1/8、2/8…）。
   */
  position?: { index: number; total: number };
  /** 小説の読み上げか（本文フォーカス中は再生中セルを出さない）。 */
  novel?: boolean;
  /**
   * 小説のシーン番号（再生範囲の中の何番目のシーン／全シーン数）。
   * 音声設定の「小説の再生表示」がシーン分け（既定）の時、再生中セルの番号は
   * 塊番号（position）ではなくこちらを出す。
   */
  scenePosition?: { index: number; total: number };
  /**
   * 小説のシーンの識別子（章番号:シーン番号。章タイトルだけの塊は
   * 別扱い）。シーン分けの「次へ」は、今のシーンと違う最初の塊
   * （次のシーンの分かれ目の塊。生成済みでなければそのシーンで
   * 最初に再生できる塊）へ移る。
   */
  sceneGroup?: string;
  /**
   * 小説を章単位で再生している時の次の章。
   * 章の終わり（シーン分けでは最後のシーン、塊分けでは最後の塊）でも
   * 「次へ」を出し、押すと次の章へ移る。次の章に再生できる音声が
   * あればその章の再生に切り替え、無ければ本文表示だけ次の章へ
   * 移して再生を止める。items は再生開始時点の控えで、「次へ」を
   * 押した時に最新の状態を取り直して差し替える（再生中に次の章の
   * 音声が生成されても拾えるように）。全章再生では付けない
   * （キュー自体が章をまたぐため）。
   */
  novelNextChapter?: {
    novelId: number;
    chapterNo: number | null;
    items: PlayItem[];
  };
}

interface PlayerState {
  /** 再生中の吹き出しキー。null は停止中。 */
  currentKey: string | null;
  playing: boolean;
  /**
   * 一時停止中か（再生中セルの再生・
   * 一時停止ボタン用。小説の読み上げに加え、普通のチャットの
   * 音声再生（SE再生含む）でも使う）。一時停止中も再生中セルは
   * 出したままにし、位置・キューを保って再開できる。
   */
  paused: boolean;
  /**
   * 直近の再生の終わり方。自動再生の新着表示が、自然に終わった場合
   * （次の新着へ進む）と、停止・失敗・別の再生への切り替えで終わった
   * 場合（未表示分を全部出す）を区別するために使う。seq は終わるたびに
   * 増える通し番号。
   */
  playbackEnd: { seq: number; reason: "ended" | "stopped" | "failed" | "interrupted" } | null;
  /** 連続再生の残りキュー。 */
  queue: PlayItem[];
  /**
   * 再生中セルの表示内容。チャットの音声を再生中（取得中・連続再生の
   * 間も含む）だけ入り、停止・終了で消える。showNext は「次へ」
   * アイコンの表示条件で、次が残っている時だけでなく、個人・
   * グループの連続再生で最後の会話を再生中も true（その時は
   * nextKind が "stop" で、押すと再生を止める）。
   */
  nowPlaying: {
    chat: PlayChatInfo;
    showNext: boolean;
    /** 「次へ」の行き先の単位（読み上げ用ラベル用）。"stop" は最後の会話で押すと止まる場合。 */
    nextKind: "chat" | "scene" | "chunk" | "chapter" | "stop";
    /** 今再生中の番号と全体の数（まとめて再生で8個なら1/8）。 */
    index: number;
    total: number;
    /** 小説の読み上げか。 */
    novel: boolean;
  } | null;
  play: (key: string, url: string, se?: SePlayback, text?: string, chat?: PlayChatInfo) => void;
  playQueue: (items: PlayItem[]) => void;
  /** 再生中なら停止して最初まで戻し、そうでなければ最初から再生する。 */
  toggle: (key: string, url: string, se?: SePlayback, text?: string, chat?: PlayChatInfo) => void;
  /**
   * 連続再生の次へ即座に移る（再生中セルの「次へ」）。個人・
   * グループの連続再生で最後の会話を再生中の時は、次が無くても
   * ボタンを出したままにし、押すと再生を止める。小説で
   * 音声設定の「小説の再生表示」がシーン分け（既定）の時は次のシーンの
   * 分かれ目の塊へ、塊分けの時は従来通り次の塊へ移る。章単位再生の
   * 章の終わりでは次の章へ移り、次の章に音声があれば再生し、
   * 無ければ本文表示だけ移して再生を止める。
   */
  next: () => void;
  /**
   * 再生中セルのシークバーで任意の場所へ移る。連続再生では全体の中の位置（秒）、単体再生では
   * その音声の中の位置。前の吹き出し・塊へも戻れる。
   */
  seekTo: (positionSec: number) => void;
  /**
   * 一時停止と再開を切り替える（再生中セル。小説・チャット共通で、
   * SE再生も含む）。
   * 取得中・連続再生の間の待ちでも効き、次へ・シークで移っても
   * 一時停止したままになる。再開するまで音は出ない。
   */
  togglePause: () => void;
  stop: () => void;
  /** 再生前に音声を取得して控える（サンプルの即時再生用）。 */
  prefetch: (url: string) => void;
}

const PlayerContext = createContext<PlayerState>({
  currentKey: null,
  playing: false,
  paused: false,
  playbackEnd: null,
  queue: [],
  nowPlaying: null,
  play: () => undefined,
  playQueue: () => undefined,
  toggle: () => undefined,
  next: () => undefined,
  seekTo: () => undefined,
  togglePause: () => undefined,
  stop: () => undefined,
  prefetch: () => undefined,
});

export function useVoicePlayer(): PlayerState {
  return useContext(PlayerContext);
}

/**
 * 連続再生で吹き出しと吹き出しの間に空ける間の既定。前の吹き出しが区切り記号で終わっている時は、
 * サーバが渡す gap_after_ms（使う声ごとの読点・句点の設定に合わせた値。
 * 記号が連続しても1回分）を使う。吹き出し内の区切り記号の後の
 * 間は生成音声自体に入っている。
 */
const CONTINUOUS_GAP_MS = 400;

/**
 * SE再生で区切り記号の後に空ける間は、設定したSE間隔の3倍。
 * 記号が連続しても間は1回分だけ空ける。
 * 読み上げの間は声ごとの設定（読点・句点）で、SE側は間隔設定による。
 */
const SE_DELIMITER_PAUSE_MULTIPLIER = 3;

/**
 * 読み上げ再生時の文字表示間隔。
 * SEと同じように1文字ずつ表示し、間隔は音声の長さ・再生速度に
 * かかわらず約54ms固定にする（従来70msの約1.3倍速）。区切り記号
 * （改行含む）の後の間もSEと同じく間隔の3倍（約162ms）を1回分
 * だけ空ける。無音の高速文字送りとSE再生の間隔は変えない。
 */
const TTS_REVEAL_INTERVAL_MS = 70 / 1.3;
// 区切り記号と閉じ括弧。サーバ側 server/src/voice.ts の
// DELIMITER_CHARS / CLOSER_CHARS と同じ集合に保つこと。
const SE_DELIMITER_CHARS = new Set([..."。！？、!?，．.；;：:…‥"]);
const SE_CLOSER_CHARS = new Set([..."」』）)】〕〉》”’\"'"]);

/**
 * 無音の高速文字送りの間隔。自動再生で声が無い発言を出す時の
 * 高速文字送り（reveal.tsx）と同じく、60fpsで1フレームに1文字。
 */
const SILENT_REVEAL_FRAME_MS = 1000 / 60;

/** 無音の高速文字送りの刻み（1文字ごとに、その文字までの長さ）。 */
function silentRevealSteps(text: string): { offsetMs: number; revealUpTo: number }[] {
  const steps: { offsetMs: number; revealUpTo: number }[] = [];
  let utf16 = 0;
  for (const ch of text) {
    utf16 += ch.length;
    steps.push({ offsetMs: steps.length * SILENT_REVEAL_FRAME_MS, revealUpTo: utf16 });
  }
  return steps;
}

/**
 * 無音の高速文字送りにかかる時間（ms）。最後の文字が出た次の
 * フレームで終わる。動きを減らす設定では文字送りせず全文を
 * 一度に出すため、1フレーム分だけにする。
 */
function silentDurationMs(text: string): number {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return SILENT_REVEAL_FRAME_MS;
  }
  return Math.max(SILENT_REVEAL_FRAME_MS, Array.from(text).length * SILENT_REVEAL_FRAME_MS);
}

interface SeStep {
  /** 再生開始からの位置（ms）。 */
  offsetMs: number;
  /** この刻みで表示する文字数（本文の先頭からの長さ）。 */
  revealUpTo: number;
  /**
   * この刻みでSEを鳴らすか。文字表示の刻みは間引く文字数があっても
   * 全文字分あり、鳴らすのは間引きで残った文字の刻みだけ。
   */
  sound: boolean;
}

/**
 * SE再生で鳴らす回数（最低1回）。サーバ（sePlayCount）と同じ数え方:
 * 間引く文字数 thin が0なら空白・改行を除いた全文字、1なら
 * 1・3・5…文字目だけ、2なら1・4・7…文字目だけ数え、空白があると
 * 数え直す。
 */
function seSoundCount(text: string, thin: number): number {
  const step = Math.max(0, Math.round(thin)) + 1;
  let count = 0;
  let sinceReset = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) {
      sinceReset = 0;
      continue;
    }
    if (sinceReset % step === 0) count++;
    sinceReset++;
  }
  return Math.max(1, count);
}

/**
 * SE再生の刻みを台詞本文から組む。
 * 空白・改行を除く1文字ごとに刻みを作り、その文字を表示する。
 * 間引く文字数 thinが1なら1・3・5…文字目
 * だけ、2なら1・4・7…文字目だけ鳴らし、空白があると数え直す。
 * 間引いた文字も、間引かなかった時と同じ様に1文字ずつ表示する
 * （鳴らさないだけで、文字送りの速さと刻みは変わらない）。
 * ！・？・、・。などの区切り記号（改行含む）の後は次の文字まで、
 * 設定したSE間隔の3倍空ける。記号が連続しても（！？、……）間は
 * 1回分だけで、記号の直後の閉じ括弧（「行くよ！」の 」）は記号側に
 * 寄せてその後で空ける。
 * 小数点・時刻・桁区切り（3.14、12:30、1,000）は区切らない。
 * 一回だけ再生では1回鳴らして全文を一度に出す。
 */
function buildSeSteps(
  text: string,
  intervalMs: number,
  once: boolean,
  thin: number = 0,
): SeStep[] {
  if (once) return [{ offsetMs: 0, revealUpTo: text.length, sound: true }];
  const stepEvery = Math.max(0, Math.round(thin)) + 1;
  const chars = Array.from(text);
  const isDelimiterAt = (i: number): boolean => {
    const ch = chars[i];
    if (ch === undefined || !SE_DELIMITER_CHARS.has(ch)) return false;
    const digit = (c: string | undefined) => c !== undefined && /[0-9０-９]/.test(c);
    if (
      (ch === "." || ch === "．" || ch === "," || ch === "，" || ch === ":" || ch === "：") &&
      digit(chars[i - 1]) &&
      digit(chars[i + 1])
    ) {
      return false;
    }
    return true;
  };
  // 全文字の位置（時刻と、その文字の先頭までの長さと、鳴らすか）を
  // 集める。間引いた文字も表示の刻みを持ち、鳴らさないだけにする
  // ため、文字送りは間引かなかった時と全く同じになる。
  const entries: { offsetMs: number; utf16Start: number; sound: boolean }[] = [];
  let offsetMs = 0;
  let utf16 = 0;
  let seenAny = false;
  let sinceReset = 0;
  let afterDelimiter: boolean = false;
  let newlinePending: boolean = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (/\s/.test(ch)) {
      if (ch === "\n" && seenAny) newlinePending = true;
      // 空白があると間引きの数え直し（次の文字が1文字目になる）。
      sinceReset = 0;
      utf16 += ch.length;
      continue;
    }
    const delimiter: boolean = isDelimiterAt(i);
    const closerAfterDelimiter: boolean =
      !delimiter && afterDelimiter && SE_CLOSER_CHARS.has(ch);
    if (seenAny) {
      const pause = newlinePending || (afterDelimiter && !delimiter && !closerAfterDelimiter);
      offsetMs += pause ? intervalMs * SE_DELIMITER_PAUSE_MULTIPLIER : intervalMs;
    }
    entries.push({ offsetMs, utf16Start: utf16, sound: sinceReset % stepEvery === 0 });
    sinceReset++;
    seenAny = true;
    utf16 += ch.length;
    afterDelimiter = delimiter || closerAfterDelimiter;
    newlinePending = false;
    if (entries.length >= 2000) break;
  }
  if (!entries.length) return [{ offsetMs: 0, revealUpTo: text.length, sound: true }];
  // 各刻みでは次の文字の手前まで出し（直後の空白もその文字と一緒に
  // 出る。間引かなかった時の従来の出し方と同じ）、最後の刻みで
  // 末尾まで全文を出す。
  return entries.map((entry, i) => ({
    offsetMs: entry.offsetMs,
    revealUpTo: entries[i + 1]?.utf16Start ?? text.length,
    sound: entry.sound,
  }));
}

// 再生に合わせた文字送り表示の状態（吹き出しキー→表示済み文字数）。
// SE再生と読み上げ再生で共通（読み上げは約54ms間隔。）。
// 再生器の React 状態にすると刻みごとに画面全体が描き直されるため、
// 外部ストアにして該当の吹き出しだけが描き直される形にする。
// キーが無い吹き出しは全文表示、0 はまだ1文字も出ていない状態
// （連続再生で次に待つ吹き出しも0にして順に出す）。
const seRevealMap = new Map<string, number>();
const seRevealListeners = new Set<() => void>();
function notifySeReveal() {
  for (const listener of seRevealListeners) listener();
}
function setSeReveal(entries: Iterable<readonly [string, number]> | null) {
  seRevealMap.clear();
  if (entries) for (const [key, upTo] of entries) seRevealMap.set(key, upTo);
  notifySeReveal();
}
function updateSeReveal(key: string, upTo: number) {
  if (seRevealMap.get(key) === upTo) return;
  seRevealMap.set(key, upTo);
  notifySeReveal();
}
function subscribeSeReveal(listener: () => void) {
  seRevealListeners.add(listener);
  return () => {
    seRevealListeners.delete(listener);
  };
}

// 再生中セルのシークバー用の位置。
// 連続再生では全体（吹き出し・小説の塊の並び＋間の合計）の中の
// 位置と長さ、単体再生ではその音声の中の位置と長さ。再生器の
// React 状態にすると位置が進むたび画面全体が描き直されるため、
// 外部ストアにして再生中セルだけが描き直される形にする。
interface SeekState {
  positionSec: number;
  durationSec: number;
}
let seekState: SeekState | null = null;
const seekListeners = new Set<() => void>();
function setSeekState(next: SeekState | null) {
  if (
    next &&
    seekState &&
    Math.abs(next.positionSec - seekState.positionSec) < 0.05 &&
    Math.abs(next.durationSec - seekState.durationSec) < 0.05
  ) {
    return;
  }
  seekState = next;
  for (const listener of seekListeners) listener();
}
function subscribeSeek(listener: () => void) {
  seekListeners.add(listener);
  return () => {
    seekListeners.delete(listener);
  };
}

// 今鳴っている音の音量（その音声の中での相対値、0〜1）。縮小セルの
// 音量バーに使う。再生器の
// React 状態にすると刻みごとに画面全体が描き直されるため、
// 外部ストアにして縮小セルだけが描き直される形にする。
// 音量は再生経路へ割り込まず、取得済み音声をデコードして作った
// 音量の包絡（envelope）を再生位置で引いて求める（iOSの自動再生を
// AudioContext 経由に変えて壊さないため）。
let voiceLevel = 0;
const voiceLevelListeners = new Set<() => void>();
function setVoiceLevel(next: number) {
  const quantized = Math.round(next * 200) / 200;
  if (quantized === voiceLevel) return;
  voiceLevel = quantized;
  for (const listener of voiceLevelListeners) listener();
}
function subscribeVoiceLevel(listener: () => void) {
  voiceLevelListeners.add(listener);
  return () => {
    voiceLevelListeners.delete(listener);
  };
}

/** 音量の包絡。bucketSec ごとの RMS を、その音声の上位の区間
 *  （90パーセンタイル）を1として正規化したもの。音声ファイルごとの
 *  録音レベルの違い（生成音声は全体に小さい等）や、一瞬の大きな
 *  音に閾値が左右されないようにする。 */
interface LevelEnvelope {
  bucketSec: number;
  rms: Float32Array;
}
function envelopeFromBuffer(buffer: AudioBuffer): LevelEnvelope {
  // 長い音声でも包絡が際限なく大きくならないよう、区間の数を抑える。
  const bucketSec = Math.max(0.04, buffer.duration / 20000);
  const bucketCount = Math.max(1, Math.ceil(buffer.duration / bucketSec));
  const rms = new Float32Array(bucketCount);
  const samplesPerBucket = Math.max(1, Math.floor(buffer.sampleRate * bucketSec));
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    channels.push(buffer.getChannelData(ch));
  }
  for (let b = 0; b < bucketCount; b++) {
    const start = b * samplesPerBucket;
    const end = Math.min(buffer.length, start + samplesPerBucket);
    if (end <= start) break;
    let sum = 0;
    for (const data of channels) {
      for (let i = start; i < end; i++) {
        const v = data[i] ?? 0;
        sum += v * v;
      }
    }
    rms[b] = Math.sqrt(sum / ((end - start) * channels.length));
  }
  const sorted = Float32Array.from(rms).sort();
  const reference = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  // 無音に近い音声でノイズだけが最大になるのを防ぐ下限。
  const scale = 1 / Math.max(0.008, reference * 0.85);
  for (let b = 0; b < rms.length; b++) rms[b] = Math.min(1, (rms[b] ?? 0) * scale);
  return { bucketSec, rms };
}
function envelopeAt(env: LevelEnvelope, positionSec: number): number {
  if (positionSec < 0) return 0;
  const idx = Math.floor(positionSec / env.bucketSec);
  return idx < env.rms.length ? (env.rms[idx] ?? 0) : 0;
}

// 今再生中の項目の中の位置。小説本文が
// 再生中の場所へ追随するために使う。シークバー用の全体位置とは別に、
// 項目キーと項目内の位置・長さを持つ。描き直しを抑えるため
// 0.25秒未満の変化では通知しない。
export interface VoiceItemProgress {
  key: string;
  positionSec: number;
  durationSec: number;
}
let itemProgress: VoiceItemProgress | null = null;
const itemProgressListeners = new Set<() => void>();
function setItemProgress(next: VoiceItemProgress | null) {
  if (
    next &&
    itemProgress &&
    next.key === itemProgress.key &&
    Math.abs(next.positionSec - itemProgress.positionSec) < 0.25 &&
    Math.abs(next.durationSec - itemProgress.durationSec) < 0.05
  ) {
    return;
  }
  if (!next && !itemProgress) return;
  itemProgress = next;
  for (const listener of itemProgressListeners) listener();
}
function subscribeItemProgress(listener: () => void) {
  itemProgressListeners.add(listener);
  return () => {
    itemProgressListeners.delete(listener);
  };
}
/** 今再生中の項目の中の位置（停止中は null）。 */
export function useVoiceItemProgress(): VoiceItemProgress | null {
  return useSyncExternalStore(
    subscribeItemProgress,
    () => itemProgress,
    () => itemProgress,
  );
}

/**
 * 吹き出し本文。SE再生中・読み上げ再生中は刻みに合わせて1文字ずつ
 * 表示し（SEの間引いた文字も同じ様に1文字ずつ。読み上げは約54ms間隔）、
 * まだ出ていない分は場所だけ確保して隠す（吹き出しの大きさが
 * 変わらないように）。再生していない時は全文をそのまま出す。
 * data-voice-play-key は、連続再生で再生が始まった時にその
 * 吹き出しの場所までスクロールするための目印。
 */
export function SeTypewriterText({ playKey, body }: { playKey: string; body: string }) {
  // 自分の吹き出しの表示文字数だけを購読する。全体の版数を購読すると
  // 約54msごとの刻みで画面内の全吹き出しが描き直され、iOSでは再生中の
  // 処理を圧迫して音の途切れの一因になる。
  const upTo = useSyncExternalStore(
    subscribeSeReveal,
    () => seRevealMap.get(playKey),
    () => seRevealMap.get(playKey),
  );
  if (upTo === undefined || upTo >= body.length) {
    return <span data-voice-play-key={playKey}>{body}</span>;
  }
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
 * 連続再生で再生が始まった吹き出しの場所までスクロールする
 * （SEで始め、読み上げの文字送りでも
 * 同じにする）。既にチャット画面から離れている場合は
 * 吹き出しが画面に無いため何もしない。吹き出しが既に全部見えている
 * 時も動かさない。scrollIntoView は文書を含む全ての祖先スクロールを
 * 動かし画面全体がずれるため、チャットのスクロール領域の中だけで
 * 吹き出しが中央付近（背の高い吹き出しは先頭が上寄り）に来るよう
 * 計算する（新着区切りの初期スクロールと同じ理由）。
 */
function scrollToPlayingBubble(key: string) {
  const target = document.querySelector<HTMLElement>(`[data-voice-play-key="${key}"]`);
  if (!target) return;
  let el = target.parentElement;
  while (
    el &&
    !(
      el.scrollHeight > el.clientHeight &&
      /(auto|scroll)/.test(window.getComputedStyle(el).overflowY)
    )
  ) {
    el = el.parentElement;
  }
  if (!el) return;
  const containerRect = el.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  if (targetRect.top >= containerRect.top + 8 && targetRect.bottom <= containerRect.bottom - 8) {
    return;
  }
  const offset = Math.max(
    16,
    Math.min((el.clientHeight - targetRect.height) / 2, el.clientHeight * 0.35),
  );
  const top = el.scrollTop + (targetRect.top - containerRect.top) - offset;
  el.scrollTo({
    top,
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
  });
}

/**
 * 小説本文ページが登録する「次の章へ表示を移す」受け口。
 * 章単位再生の章の終わりで「次へ」を
 * 押し、次の章に再生できる音声が無い時は、再生を止めて本文表示
 * だけ次の章へ移す。本文ページを開いていない時は登録が無く、
 * 再生を止めるだけになる（別の画面から本文へ引き込まない。
 * 音声がある場合の章追随も本文ページ表示中だけなのと同じ扱い）。
 */
let novelChapterMoveHandler:
  | ((novelId: number, chapterNo: number | null) => void)
  | null = null;
export function setNovelChapterMoveHandler(
  handler: ((novelId: number, chapterNo: number | null) => void) | null,
) {
  novelChapterMoveHandler = handler;
}

/**
 * アプリ全体で1つの再生器。次の音声は先読みしておく。
 *
 * 再生は URL を直接 <audio> へ渡さず、先に全体を取得してから
 * オブジェクトURLで再生する（PCでは途中で止まる・再生されない
 * ことがあるが iOS では問題ない）。吹き出し1件の
 * MP3 は数十KBしかないため全体取得で十分速く、PCブラウザの
 * ストリーミング再生（Range取得の途中で止まる等）の不安定さに
 * 左右されなくなる。取得は失敗時に2回まで自動でやり直し、取得済みは
 * URLごとに控えて連続再生・再再生を即時にする。再生中に止まった
 * 場合（error／進行が止まった時）も、位置を保って読み直して再開する。
 */
export function VoicePlayerProvider({ children }: { children: ReactNode }) {
  const settings = useVoiceSettings();
  const rate = settings.data?.playback_rate ?? 1;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  // 小説の「小説の再生表示」の単位。既定は
  // シーン分けで、フッターの番号と「次へ」の行き先がシーン単位に
  // なる。塊分けでは従来通り塊単位。再生中に設定を変えても
  // その場で表示と移動が切り替わる。
  const novelPlaybackUnit = settings.data?.novel_playback_unit ?? "scene";
  const novelPlaybackUnitRef = useRef(novelPlaybackUnit);
  novelPlaybackUnitRef.current = novelPlaybackUnit;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [currentKey, setCurrentKey] = useState<string | null>(null);
  // 再生中セルの表示用に、現在の再生項目を状態でも持つ（ref は
  // 描き直しを引き起こさないため）。
  const [currentItem, setCurrentItem] = useState<PlayItem | null>(null);
  const [playing, setPlaying] = useState(false);
  // 一時停止（小説の読み上げフッター用）。
  // 取得完了・間のタイマーなど非同期の続きからも見るため ref でも持つ。
  const [paused, setPaused] = useState(false);
  const [playbackEnd, setPlaybackEnd] = useState<PlayerState["playbackEnd"]>(null);
  const playbackEndSeqRef = useRef(0);
  const markPlaybackEnd = useCallback(
    (reason: "ended" | "stopped" | "failed" | "interrupted") => {
      playbackEndSeqRef.current += 1;
      setPlaybackEnd({ seq: playbackEndSeqRef.current, reason });
    },
    [],
  );
  const pausedRef = useRef(false);
  const setPausedBoth = useCallback((value: boolean) => {
    pausedRef.current = value;
    setPaused(value);
  }, []);
  // 連続再生の間の待ちの最中に一時停止した時、再開で間を張り直すための控え。
  const gapPendingRef = useRef(false);
  const gapMsRef = useRef(CONTINUOUS_GAP_MS);
  const [queue, setQueue] = useState<PlayItem[]>([]);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  // 連続再生の番号: 再生中セルへ
  // 1/8 の様に出す。単体再生では null。
  const [queuePos, setQueuePos] = useState<{ index: number; total: number } | null>(null);
  const queuePosRef = useRef(queuePos);
  queuePosRef.current = queuePos;
  // シークバー用に再生リスト全体と現在位置を保持する。
  // queue は残りだけを持つため、前の吹き出し・塊へ
  // 戻るには全体が要る。
  const playlistRef = useRef<PlayItem[]>([]);
  const playlistIndexRef = useRef(0);
  // SE再生の位置をシークバーへ出すためのタイマー。
  const seSeekTimerRef = useRef<number | null>(null);
  // 取得済み音声の控え（URL→Blob）。古いものから捨てて上限を保つ。
  const blobCacheRef = useRef(new Map<string, Promise<Blob>>());
  // 再生要求の世代。古い取得が後から届いても再生を上書きしない。
  const tokenRef = useRef(0);
  // 現在の audio 要素の src に紐づいている再生トークン。次へ等で
  // 取得待ちの間や SE・無音再生中に、直前の音声の timeupdate /
  // loadedmetadata が新しい項目のシーク位置や長さを上書きするのを防ぐ。
  const audioBoundTokenRef = useRef<number | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const currentItemRef = useRef<PlayItem | null>(null);
  // SE再生（WebAudio）用: 重複ありでは間隔がSEの長さより短くても
  // 重ねて鳴らせるよう、<audio> ではなく AudioBufferSourceNode を
  // 並べて予約する。重複なしでは次のSEの開始時刻に前の音源を止める。
  const audioCtxRef = useRef<AudioContext | null>(null);
  const seSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const seTimerRef = useRef<number | null>(null);
  // SEの刻みに合わせて文字を出すタイマー群。
  const seRevealTimersRef = useRef<number[]>([]);
  const seActiveRef = useRef(false);
  // 無音の高速文字送りが進行中か（SEと同じタイマー・位置の控えを使う）。
  const silentActiveRef = useRef(false);
  // SE再生の一時停止。予約済みの音源は
  // その場で止められないため、一時停止では音源とタイマーを止めて
  // 位置を控え、再開ではその位置から残りの刻みを予約し直す。
  // seStartedAtRef は鳴り始めた時刻と開始位置（一時停止位置の計算用）、
  // sePausedRef は一時停止で控えた位置（再開・シーク・次への着地用）。
  const seStartedAtRef = useRef<{ perfMs: number; resumeAtSec: number } | null>(null);
  const sePausedRef = useRef<{ key: string; positionSec: number } | null>(null);
  // 章の終わりの「次へ」で次の章の音声状態を取り直している間、
  // 二重に押されても1回だけ処理するための印。
  const chapterCrossingRef = useRef(false);
  const seBufferCacheRef = useRef(new Map<string, Promise<AudioBuffer>>());
  // 音量表示（縮小セルの音量バー）用。
  // 読み上げは今の項目の包絡、SEはSE自体の包絡と鳴る刻みの位置を持つ。
  const levelEnvelopeRef = useRef<{ key: string; env: LevelEnvelope } | null>(null);
  const seLevelRef = useRef<{
    env: LevelEnvelope;
    soundOffsetsSec: number[];
    bufferDurationSec: number;
  } | null>(null);
  const envelopeCacheRef = useRef(new Map<string, Promise<LevelEnvelope | null>>());
  const decodeCtxRef = useRef<AudioContext | null>(null);
  // SEが鳴り終わった時に連続再生の次へ進む処理（onEnded と共用）。
  const advanceRef = useRef<() => void>(() => undefined);
  const lastTimeRef = useRef(0);
  const recoverCountRef = useRef(0);
  // 取得中かどうか（取得中の再タップを取り消しとして扱うため）。
  const loadingRef = useRef(false);
  // 連続再生の間（次の吹き出し開始までの待ち）のタイマー。
  // 間が空いている間は次をキューに残したままにし、停止・別の再生で
  // 取り消せるようにする。
  const gapTimerRef = useRef<number | null>(null);
  const clearGap = useCallback(() => {
    if (gapTimerRef.current !== null) {
      window.clearTimeout(gapTimerRef.current);
      gapTimerRef.current = null;
    }
    gapPendingRef.current = false;
  }, []);
  useEffect(() => clearGap, [clearGap]);

  // シークバーの位置計算。全項目の長さが
  // 分かれば連続再生全体の中の位置を出し、分からなければ今の音声の
  // 中の位置だけを出す。項目と項目の間（gapAfterMs）も全体に含める。
  const playlistTiming = useCallback((): { starts: number[]; totalSec: number } | null => {
    const playlist = playlistRef.current;
    if (!playlist.length) return null;
    const starts: number[] = [];
    let totalSec = 0;
    for (let i = 0; i < playlist.length; i++) {
      const item = playlist[i]!;
      if (!item.durationMs || item.durationMs <= 0) return null;
      starts.push(totalSec);
      totalSec += item.durationMs / 1000;
      // 次が無音の高速文字送りの時は間を空けず、前の会話が
      // 終わったらすぐ文字送りを始める（onEnded と同じ扱い）。
      if (i < playlist.length - 1 && !playlist[i + 1]!.silent) {
        totalSec += (item.gapAfterMs ?? CONTINUOUS_GAP_MS) / 1000;
      }
    }
    return { starts, totalSec };
  }, []);
  const publishSeek = useCallback(
    (positionInItemSec: number, itemDurationSecArg?: number) => {
      const playlist = playlistRef.current;
      const index = playlistIndexRef.current;
      const item = playlist[index];
      if (!item) {
        setSeekState(null);
        setItemProgress(null);
        return;
      }
      const itemDurationSec =
        itemDurationSecArg && Number.isFinite(itemDurationSecArg) && itemDurationSecArg > 0
          ? itemDurationSecArg
          : (item.durationMs ?? 0) / 1000;
      setItemProgress({
        key: item.key,
        positionSec: Math.min(
          Math.max(0, positionInItemSec),
          itemDurationSec > 0 ? itemDurationSec : Math.max(0, positionInItemSec),
        ),
        durationSec: itemDurationSec,
      });
      const timing = playlistTiming();
      if (timing) {
        const itemSec = (item.durationMs ?? 0) / 1000;
        setSeekState({
          positionSec: timing.starts[index]! + Math.min(Math.max(0, positionInItemSec), itemSec),
          durationSec: timing.totalSec,
        });
        return;
      }
      const durationSec =
        itemDurationSec && Number.isFinite(itemDurationSec) && itemDurationSec > 0
          ? itemDurationSec
          : (item.durationMs ?? 0) / 1000;
      if (durationSec > 0) {
        setSeekState({
          positionSec: Math.min(Math.max(0, positionInItemSec), durationSec),
          durationSec,
        });
      } else {
        setSeekState(null);
      }
    },
    [playlistTiming],
  );

  // 読み上げの文字送り（約54ms間隔）を指定位置から送り直す。
  // 再生開始時とシーク時に共用する。
  const scheduleTtsReveal = useCallback((item: PlayItem, offsetSec: number, token: number) => {
    for (const timer of seRevealTimersRef.current) window.clearTimeout(timer);
    seRevealTimersRef.current = [];
    if (item.text === undefined) return;
    const steps = buildSeSteps(item.text, TTS_REVEAL_INTERVAL_MS, false, 0);
    const offsetMs = offsetSec * 1000;
    const due = steps.filter((step) => step.offsetMs <= offsetMs);
    updateSeReveal(item.key, due.length ? due[due.length - 1]!.revealUpTo : 0);
    // 一時停止中は位置までの表示だけ合わせ、文字送りは再開時に送り直す。
    if (pausedRef.current) return;
    seRevealTimersRef.current = steps
      .filter((step) => step.offsetMs > offsetMs)
      .map((step) =>
        window.setTimeout(() => {
          if (tokenRef.current === token) updateSeReveal(item.key, step.revealUpTo);
        }, step.offsetMs - offsetMs),
      );
  }, []);

  const fetchBlob = useCallback((url: string): Promise<Blob> => {
    const cache = blobCacheRef.current;
    const hit = cache.get(url);
    if (hit) return hit;
    const promise = (async () => {
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`audio fetch ${res.status}`);
          const blob = await res.blob();
          if (blob.size === 0) throw new Error("audio fetch empty");
          return blob;
        } catch (e) {
          lastError = e;
          if (attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error("audio fetch failed");
    })();
    cache.set(url, promise);
    // 失敗した取得は控えに残さない（次のタップで取り直せるように）。
    promise.catch(() => {
      if (cache.get(url) === promise) cache.delete(url);
    });
    while (cache.size > 60) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return promise;
  }, []);

  // SE再生と無音の高速文字送りを止める（予約済みの音源と
  // 終了タイマーを取り消す）。文字送り表示も全文へ戻す。
  const stopSe = useCallback(() => {
    if (seTimerRef.current !== null) {
      window.clearTimeout(seTimerRef.current);
      seTimerRef.current = null;
    }
    if (seSeekTimerRef.current !== null) {
      window.clearInterval(seSeekTimerRef.current);
      seSeekTimerRef.current = null;
    }
    for (const timer of seRevealTimersRef.current) window.clearTimeout(timer);
    seRevealTimersRef.current = [];
    setSeReveal(null);
    for (const source of seSourcesRef.current) {
      try {
        source.stop();
      } catch {
        // 既に鳴り終わった音源は止められないが問題ない。
      }
      source.disconnect();
    }
    seSourcesRef.current = [];
    seActiveRef.current = false;
    silentActiveRef.current = false;
    seStartedAtRef.current = null;
    seLevelRef.current = null;
  }, []);
  useEffect(() => stopSe, [stopSe]);

  // 音量の包絡を取得する（URLごとに控える）。デコードできない
  // 形式では null になり、音量表示は再生中として扱う側へ倒れる。
  const loadEnvelope = useCallback((url: string, blob: Blob): Promise<LevelEnvelope | null> => {
    const cache = envelopeCacheRef.current;
    const hit = cache.get(url);
    if (hit) return hit;
    const promise = (async (): Promise<LevelEnvelope | null> => {
      try {
        const ctx =
          audioCtxRef.current ??
          decodeCtxRef.current ??
          new (window.AudioContext ??
            (window as unknown as { webkitAudioContext: typeof AudioContext })
              .webkitAudioContext)();
        decodeCtxRef.current = ctx;
        const bytes = await blob.arrayBuffer();
        const buffer = await ctx.decodeAudioData(bytes);
        return envelopeFromBuffer(buffer);
      } catch {
        return null;
      }
    })();
    cache.set(url, promise);
    while (cache.size > 24) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return promise;
  }, []);

  // 文字送り表示の控え（今の吹き出しは指定位置まで、連続再生で
  // 待つ分は0）。再生開始・SEの一時停止で共用する。再開・シークで
  // 途中から始める時は、位置までの文字を最初から出しておく
  // （一度隠してから出し直すと文字が点滅するため）。
  const revealEntriesFor = useCallback(
    (item: PlayItem, positionSec: number): [string, number][] => {
      const entries: [string, number][] = [];
      if (item.se?.text !== undefined || item.text !== undefined) {
        let upTo = 0;
        if (
          item.silent &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
          // 動きを減らす設定では無音の文字送りをせず全文を出す。
          upTo = item.text!.length;
        } else if (positionSec > 0) {
          const steps = item.silent
            ? silentRevealSteps(item.text!)
            : item.se?.text !== undefined
              ? buildSeSteps(
                  item.se.text,
                  Math.max(20, item.se.intervalMs),
                  item.se.once ?? false,
                  item.se.thin ?? 0,
                )
              : buildSeSteps(item.text!, TTS_REVEAL_INTERVAL_MS, false, 0);
          const due = steps.filter((step) => step.offsetMs <= positionSec * 1000);
          if (due.length) upTo = due[due.length - 1]!.revealUpTo;
        }
        entries.push([item.key, upTo]);
      }
      for (const queued of queueRef.current) {
        if (queued.se?.text !== undefined || queued.text !== undefined) {
          entries.push([queued.key, 0]);
        }
      }
      return entries;
    },
    [],
  );

  const startItem = useCallback(
    (item: PlayItem, resumeAt = 0, opts?: { suppressScroll?: boolean }) => {
      const audio = audioRef.current;
      if (!audio) return;
      // 別の再生が始まったら、連続再生の間の待ちとSE再生は取り消す
      // （間のタイマー自身から呼ばれた場合もここで消える）。
      clearGap();
      stopSe();
      audio.pause();
      levelEnvelopeRef.current = null;
      // 別の項目へ移る時は、前のSEの一時停止位置の控えを捨てる。
      if (sePausedRef.current && sePausedRef.current.key !== item.key) {
        sePausedRef.current = null;
      }
      // 文字送りする吹き出し（SE再生・読み上げ。再生中と連続再生で
      // 待つ分）は、文字が再生に合わせて出るよう先に隠しておく。
      // 途中から始める時（シーク・一時停止からの再開）は、位置までの
      // 文字を最初から出しておく。
      const revealEntries = revealEntriesFor(item, resumeAt);
      if (revealEntries.length) setSeReveal(revealEntries);
      const token = ++tokenRef.current;
      audioBoundTokenRef.current = null;
      loadingRef.current = true;
      currentItemRef.current = item;
      setCurrentItem(item);
      lastTimeRef.current = resumeAt;
      setCurrentKey(item.key);
      // 一時停止中に次へ・シークで移った場合は、取得が終わっても
      // 鳴らさず一時停止のままにする。
      setPlaying(!pausedRef.current);
      publishSeek(resumeAt, (item.durationMs ?? 0) / 1000);
      // 次の3件まで先に取得しておく（連続再生の継ぎ目を無くす）。
      // 次の1件だけだと、短い吹き出し（1〜2秒）の間に取得が終わらず
      // 継ぎ目の無音が延びて途切れて聞こえることがあったため、先読みを
      // 深くして取得に数吹き出し分の猶予を持たせる。
      for (const upcoming of queueRef.current.slice(0, 3)) {
        if (upcoming.url) void fetchBlob(upcoming.url).catch(() => undefined);
      }
      if (item.silent) {
        // 無音の高速文字送り: 音声設定が無い発言などを、読み上げ・
        // SEと同じキューで順に表示する。取得は無く、その場で
        // 1フレームに1文字ずつ出し、終わったら連続再生の次へ進む。
        const text = item.text ?? "";
        const totalMs = silentDurationMs(text);
        item.durationMs = totalMs;
        if (pausedRef.current) {
          // 一時停止中に次へ・シークで移った場合は、文字送りを
          // 始めず位置だけ控える。再開ボタンでこの位置から送る。
          audio.pause();
          sePausedRef.current = { key: item.key, positionSec: resumeAt };
          loadingRef.current = false;
          setPlaying(false);
          publishSeek(resumeAt, totalMs / 1000);
          return;
        }
        silentActiveRef.current = true;
        audio.pause();
        sePausedRef.current = null;
        seStartedAtRef.current = { perfMs: performance.now(), resumeAtSec: resumeAt };
        loadingRef.current = false;
        setPlaying(true);
        if (item.continuous && !opts?.suppressScroll) scrollToPlayingBubble(item.key);
        const resumeMs = resumeAt * 1000;
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
          updateSeReveal(item.key, text.length);
        } else {
          const steps = silentRevealSteps(text);
          const due = steps.filter((step) => step.offsetMs <= resumeMs);
          updateSeReveal(item.key, due.length ? due[due.length - 1]!.revealUpTo : 0);
          seRevealTimersRef.current = steps
            .filter((step) => step.offsetMs > resumeMs)
            .map((step) =>
              window.setTimeout(() => {
                if (tokenRef.current === token) updateSeReveal(item.key, step.revealUpTo);
              }, step.offsetMs - resumeMs),
            );
        }
        publishSeek(resumeAt, totalMs / 1000);
        const seekStartedAt = performance.now();
        seSeekTimerRef.current = window.setInterval(() => {
          if (tokenRef.current === token) {
            publishSeek(
              Math.min(totalMs / 1000, resumeAt + (performance.now() - seekStartedAt) / 1000),
              totalMs / 1000,
            );
          }
        }, 250);
        seTimerRef.current = window.setTimeout(() => {
          seTimerRef.current = null;
          if (seSeekTimerRef.current !== null) {
            window.clearInterval(seSeekTimerRef.current);
            seSeekTimerRef.current = null;
          }
          silentActiveRef.current = false;
          seStartedAtRef.current = null;
          if (tokenRef.current === token) advanceRef.current();
        }, Math.max(0, totalMs - resumeMs));
        return;
      }
      if (item.se) {
        // SE再生: 読み上げの代わりに指定SEを
        // 台詞の文字数分、または一回だけ、間隔を空けて鳴らす。
        // 重複ありでは間隔がSEの長さより短い場合も重ねて鳴らせるよう
        // WebAudio で予約し、重複なしでは次のSEの開始で前を止める。
        audio.pause();
        const se = item.se;
        void (async () => {
          try {
            const blob = await fetchBlob(item.url);
            if (tokenRef.current !== token) return;
            const ctx =
              audioCtxRef.current ??
              new (window.AudioContext ??
                (window as unknown as { webkitAudioContext: typeof AudioContext })
                  .webkitAudioContext)();
            audioCtxRef.current = ctx;
            await ctx.resume().catch(() => undefined);
            let bufferPromise = seBufferCacheRef.current.get(item.url);
            if (!bufferPromise) {
              bufferPromise = blob
                .arrayBuffer()
                .then((bytes) => ctx.decodeAudioData(bytes));
              seBufferCacheRef.current.set(item.url, bufferPromise);
              bufferPromise.catch(() => {
                if (seBufferCacheRef.current.get(item.url) === bufferPromise) {
                  seBufferCacheRef.current.delete(item.url);
                }
              });
            }
            const buffer = await bufferPromise;
            if (tokenRef.current !== token) return;
            const intervalMs = Math.max(20, se.intervalMs);
            // 本文があれば刻みを本文から組み、区切り記号の後に設定した
            // SE間隔の3倍空けて文字も出す。無ければ一定間隔。
            const steps: SeStep[] =
              se.text !== undefined
                ? buildSeSteps(se.text, intervalMs, se.once ?? false, se.thin ?? 0)
                : Array.from(
                    { length: Math.max(1, Math.min(2000, Math.round(se.count))) },
                    (_, i) => ({ offsetMs: i * intervalMs, revealUpTo: 0, sound: true }),
                  );
            const lastOffsetMs = steps[steps.length - 1]?.offsetMs ?? 0;
            const totalMs = lastOffsetMs + buffer.duration * 1000 + 60;
            if (!item.durationMs) item.durationMs = totalMs;
            // シーク・一時停止からの再開（resumeAt>0）では、その位置より
            // 前の刻みは鳴らさず、残りを位置の分だけ前へ詰めて鳴らす。
            const resumeMs = resumeAt * 1000;
            if (pausedRef.current) {
              // 取得中に一時停止された、または一時停止中に次へ・シークで
              // SEの項目へ移った場合は、鳴らさず位置だけ控える。
              // 再開ボタンでこの位置から鳴らし直す。
              sePausedRef.current = { key: item.key, positionSec: resumeAt };
              loadingRef.current = false;
              setPlaying(false);
              publishSeek(resumeAt, totalMs / 1000);
              return;
            }
            sePausedRef.current = null;
            const startAt = ctx.currentTime + 0.02;
            const sources: AudioBufferSourceNode[] = [];
            // 鳴らすのは間引きで残った文字の刻みだけ。表示の刻みは
            // 間引いた文字の分も含めて全文字分ある。
            const soundSteps = steps.filter(
              (step) => step.sound && step.offsetMs >= resumeMs,
            );
            for (let i = 0; i < soundSteps.length; i++) {
              const step = soundSteps[i]!;
              const source = ctx.createBufferSource();
              source.buffer = buffer;
              source.connect(ctx.destination);
              source.start(startAt + (step.offsetMs - resumeMs) / 1000);
              // 音声の重複再生なし: 次のSEが始まる時刻に前のSEを
              // 停止する（区切り記号の間や間引きで次の刻みが離れて
              // いる場合は、その開始まで鳴らし続ける）。最後のSEは
              // 最後まで鳴らす。
              const nextStep = soundSteps[i + 1];
              if (se.overlap === false && nextStep) {
                source.stop(startAt + (nextStep.offsetMs - resumeMs) / 1000);
              }
              sources.push(source);
            }
            seSourcesRef.current = sources;
            // 音量表示用に、SE自体の包絡と鳴る刻みの位置を控える。
            seLevelRef.current = {
              env: envelopeFromBuffer(buffer),
              soundOffsetsSec: steps.filter((s) => s.sound).map((s) => s.offsetMs / 1000),
              bufferDurationSec: buffer.duration,
            };
            seActiveRef.current = true;
            seStartedAtRef.current = { perfMs: performance.now(), resumeAtSec: resumeAt };
            loadingRef.current = false;
            setPlaying(true);
            // 連続再生では、SEが鳴り始めたらその吹き出しの場所まで
            // スクロールする。取得・デコード
            // の間ではなく、実際に鳴り始めるこの時点で動かす。既に
            // チャット画面から離れていれば吹き出しが無く何もしない。
            // 一時停止からの再開ではスクロールし直さない。
            if (item.continuous && !opts?.suppressScroll) scrollToPlayingBubble(item.key);
            if (se.text !== undefined) {
              const due = steps.filter((step) => step.offsetMs <= resumeMs);
              if (due.length) updateSeReveal(item.key, due[due.length - 1]!.revealUpTo);
              seRevealTimersRef.current = steps
                .filter((step) => step.offsetMs > resumeMs)
                .map((step) =>
                  window.setTimeout(() => {
                    if (tokenRef.current === token) updateSeReveal(item.key, step.revealUpTo);
                  }, 20 + step.offsetMs - resumeMs),
                );
            }
            publishSeek(resumeAt, totalMs / 1000);
            const seekStartedAt = performance.now();
            seSeekTimerRef.current = window.setInterval(() => {
              if (tokenRef.current === token) {
                publishSeek(resumeAt + (performance.now() - seekStartedAt) / 1000, totalMs / 1000);
              }
            }, 250);
            seTimerRef.current = window.setTimeout(() => {
              seTimerRef.current = null;
              if (seSeekTimerRef.current !== null) {
                window.clearInterval(seSeekTimerRef.current);
                seSeekTimerRef.current = null;
              }
              seSourcesRef.current = [];
              seActiveRef.current = false;
              seStartedAtRef.current = null;
              if (tokenRef.current === token) advanceRef.current();
            }, Math.max(0, totalMs - resumeMs));
          } catch {
            if (tokenRef.current === token) {
              markPlaybackEnd("failed");
              stopSe();
              sePausedRef.current = null;
              setSeekState(null);
              loadingRef.current = false;
              setPlaying(false);
              setPausedBoth(false);
              setCurrentKey(null);
              currentItemRef.current = null;
              setCurrentItem(null);
            }
          }
        })();
        return;
      }
      void (async () => {
        let blob: Blob;
        try {
          blob = await fetchBlob(item.url);
        } catch {
          if (tokenRef.current === token) {
            markPlaybackEnd("failed");
            // 文字送りで隠した分を全文へ戻す。
            setSeReveal(null);
            setSeekState(null);
            loadingRef.current = false;
            setPlaying(false);
            setPausedBoth(false);
            setCurrentKey(null);
            currentItemRef.current = null;
            setCurrentItem(null);
          }
          return;
        }
        if (tokenRef.current !== token) return;
        // 音量表示用の包絡は再生を待たせず裏で用意する。
        void loadEnvelope(item.url, blob).then((env) => {
          if (env && tokenRef.current === token) {
            levelEnvelopeRef.current = { key: item.key, env };
          }
        });
        const objectUrl = URL.createObjectURL(blob);
        const previous = objectUrlRef.current;
        objectUrlRef.current = objectUrl;
        // src を差し替える時点でこの再生トークンに紐づける。これが無いと
        // timeupdate 等のガードが常に不一致になり、シーク表示が止まる。
        audioBoundTokenRef.current = token;
        audio.src = objectUrl;
        audio.playbackRate = rateRef.current;
        if (resumeAt > 0) {
          const seek = () => {
            audio.removeEventListener("loadedmetadata", seek);
            if (tokenRef.current === token) {
              try {
                audio.currentTime = resumeAt;
              } catch {
                // 位置指定に失敗しても頭から再生する。
              }
            }
          };
          audio.addEventListener("loadedmetadata", seek);
        }
        try {
          if (pausedRef.current) {
            // 取得中に一時停止された、または一時停止中に次へ・シークで
            // 移った場合は、読み込んで位置だけ合わせて鳴らさない。
            // 再開ボタンでこの位置から再生する。
            if (tokenRef.current === token) {
              loadingRef.current = false;
              setPlaying(false);
              publishSeek(resumeAt, audio.duration);
              if (item.text !== undefined) scheduleTtsReveal(item, resumeAt, token);
            }
          } else {
            await audio.play();
            if (tokenRef.current === token) {
              loadingRef.current = false;
              // 連続再生では、読み上げが始まったらその吹き出しの場所
              // までスクロールする（SEと同じ。）。
              if (item.continuous && item.text !== undefined) {
                scrollToPlayingBubble(item.key);
              }
              publishSeek(audio.currentTime, audio.duration);
              if (item.text !== undefined) {
                // 読み上げもSEと同じように1文字ずつ表示する。間隔は
                // 音声の長さ・再生速度にかかわらず約54ms固定で、区切り
                // 記号の後はその3倍空ける。
                // 取得待ちの間ではなく、実際に再生が始まった時点から
                // 送る。異常復帰・シーク（resumeAt>0）では再生位置の
                // 分だけ進んだ所から送り直す。音声が先に終われば終了
                // 処理で全文へ戻り、文字送りが先に終われば全文のまま鳴る。
                scheduleTtsReveal(item, resumeAt, token);
              }
            }
          }
        } catch {
          // 別の再生・停止で割り込まれた場合はそちらを優先する。
          if (tokenRef.current === token) {
            loadingRef.current = false;
            // 再生できなかったら文字送りで隠した分を全文へ戻し、
            // 一時停止として残す（フッターの再開ボタンで鳴らし直せる）。
            setSeReveal(null);
            setPlaying(false);
            setPausedBoth(true);
          }
        }
        if (previous) URL.revokeObjectURL(previous);
      })();
    },
    [fetchBlob, clearGap, stopSe, publishSeek, scheduleTtsReveal, setPausedBoth, revealEntriesFor, markPlaybackEnd, loadEnvelope],
  );

  const play = useCallback(
    (key: string, url: string, se?: SePlayback, text?: string, chat?: PlayChatInfo) => {
      if (currentItemRef.current) markPlaybackEnd("interrupted");
      // 新しい再生は一時停止を引き継がない。
      setPausedBoth(false);
      sePausedRef.current = null;
      setQueue([]);
      queueRef.current = [];
      setQueuePos(null);
      const item: PlayItem = { key, url, se, text, chat };
      playlistRef.current = [item];
      playlistIndexRef.current = 0;
      recoverCountRef.current = 0;
      startItem(item);
    },
    [startItem, setPausedBoth, markPlaybackEnd],
  );

  const playQueue = useCallback(
    (items: PlayItem[]) => {
      if (!items.length) return;
      if (currentItemRef.current) markPlaybackEnd("interrupted");
      // 新しい再生は一時停止を引き継がない。
      setPausedBoth(false);
      sePausedRef.current = null;
      // 連続再生の印を付ける（再生が始まった時のスクロール用）。
      const playlist = items.map((item) => ({ ...item, continuous: true }));
      const [first, ...rest] = playlist;
      playlistRef.current = playlist;
      playlistIndexRef.current = 0;
      setQueue(rest);
      queueRef.current = rest;
      setQueuePos({ index: 1, total: items.length });
      recoverCountRef.current = 0;
      startItem(first!);
    },
    [startItem, setPausedBoth, markPlaybackEnd],
  );

  const stop = useCallback(() => {
    markPlaybackEnd("stopped");
    clearGap();
    stopSe();
    tokenRef.current++;
    loadingRef.current = false;
    setPausedBoth(false);
    sePausedRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      // 停止は最初まで戻す。
      try {
        audio.currentTime = 0;
      } catch {
        // 位置指定に失敗しても停止自体は効く。
      }
    }
    setPlaying(false);
    setCurrentKey(null);
    currentItemRef.current = null;
    setCurrentItem(null);
    setQueue([]);
    queueRef.current = [];
    setQueuePos(null);
    playlistRef.current = [];
    playlistIndexRef.current = 0;
    setSeekState(null);
    setItemProgress(null);
    levelEnvelopeRef.current = null;
    setVoiceLevel(0);
  }, [clearGap, stopSe, setPausedBoth, markPlaybackEnd]);

  const toggle = useCallback(
    (key: string, url: string, se?: SePlayback, text?: string, chat?: PlayChatInfo) => {
      // 単体のセリフの再生中に押したら、一時停止ではなく停止して
      // 最初まで戻す。取得中・連続再生の
      // 間の再タップも停止として扱う。
      if (currentKey === key) {
        stop();
        return;
      }
      play(key, url, se, text, chat);
    },
    [currentKey, play, stop],
  );

  // 再生中セルの「次へ」。今の会話（SE・
  // 読み上げ・連続再生の間の待ち）を止めて、連続再生の次の会話を
  // 間を空けずに再生する。個人・グループの連続再生で最後の会話を
  // 再生中は「次へ」を消さず、押すと再生を止める（単体再生と
  // 1件だけの連続再生では出さない）。一時停止中は
  // 次の塊の頭へ移るだけで、再開するまで鳴らさない。
  // 小説で音声設定の「小説の再生表示」がシーン分け（既定）の時は、今の
  // シーンの残りの塊を飛ばして、次のシーンの分かれ目の塊へ移る
  // （分かれ目の塊が未生成なら、そのシーンで最初に再生できる塊）。
  // 塊分けの時は従来通り次の塊へ移る。自動で次へ進む連続再生
  // 自体はどちらの設定でも塊を順に再生する。
  // 章単位再生の章の終わり（シーン分けでは最後のシーン、塊分けでは
  // 最後の塊）では「次へ」を消さず、次の章へ移る。
  // 次の章に再生できる音声があればその章の再生に
  // 切り替え（本文表示も追随する）、無ければ本文表示だけ次の章へ
  // 移して再生を止める。章が自然に終わった時は従来通りそこで
  // 止まり、自動では次の章へ進まない。
  const next = useCallback(() => {
    const queue = queueRef.current;
    const current = currentItemRef.current;
    let targetIndex = -1;
    if (queue.length) {
      targetIndex = 0;
      if (
        current?.novel &&
        current.sceneGroup &&
        novelPlaybackUnitRef.current === "scene"
      ) {
        targetIndex = queue.findIndex(
          (item) => item.novel && item.sceneGroup && item.sceneGroup !== current.sceneGroup,
        );
      }
    }
    if (targetIndex >= 0) {
      const head = queue[targetIndex]!;
      const rest = queue.slice(targetIndex + 1);
      const playlistIndex = playlistRef.current.indexOf(head);
      playlistIndexRef.current =
        playlistIndex >= 0
          ? playlistIndex
          : Math.min(
              playlistIndexRef.current + targetIndex + 1,
              Math.max(0, playlistRef.current.length - 1),
            );
      clearGap();
      stopSe();
      // 次の音声の取得待ちの間、今の読み上げが鳴り続けないよう止める。
      audioRef.current?.pause();
      setQueue(rest);
      queueRef.current = rest;
      if (queuePosRef.current) {
        setQueuePos({
          index: playlistIndexRef.current + 1,
          total: queuePosRef.current.total,
        });
      }
      recoverCountRef.current = 0;
      startItem(head);
      return;
    }
    // 個人・グループの連続再生の最後の会話: 次が無いので再生を止める。
    // 小説は従来通り（章の終わりの処理は下、最後の章では何もしない）。
    if (
      current &&
      !current.novel &&
      current.continuous &&
      queue.length === 0 &&
      playlistRef.current.length > 1
    ) {
      stop();
      return;
    }
    // 章の終わり: 次の章へ移る。再生開始時点の控えではなく最新の
    // 音声状態を取り直す（再生中に次の章の音声が生成された場合も
    // 拾う）。取得に失敗したら控えで判定する。
    const continuation = current?.novelNextChapter;
    if (!current || !continuation || chapterCrossingRef.current) return;
    chapterCrossingRef.current = true;
    void (async () => {
      let items = continuation.items;
      try {
        const data = await api.getNovelVoice({ novel_id: continuation.novelId });
        const index = data.chapters.findIndex(
          (c) => c.chapter_no === continuation.chapterNo,
        );
        if (index >= 0) {
          items = novelChapterPlayItems(
            continuation.novelId,
            current.chat?.name ?? "",
            current.chat?.icons[0]?.imageUrl ?? null,
            data.chapters,
            index,
          );
        }
      } catch {
        // 取り直せなければ再生開始時点の控えで判定する。
      }
      chapterCrossingRef.current = false;
      // 取得の間に停止・別の再生へ移っていたら、そちらを優先する。
      if (currentItemRef.current !== current) return;
      if (items.length) {
        const playlist = items.map((item) => ({ ...item, continuous: true }));
        const [head, ...rest] = playlist;
        clearGap();
        stopSe();
        audioRef.current?.pause();
        playlistRef.current = playlist;
        playlistIndexRef.current = 0;
        setQueue(rest);
        queueRef.current = rest;
        setQueuePos({ index: 1, total: playlist.length });
        recoverCountRef.current = 0;
        startItem(head!);
      } else {
        // 次の章に音声が無い: 再生を止め、本文表示だけ次の章へ移す
        // （本文ページを開いていない時は止めるだけ）。
        stop();
        novelChapterMoveHandler?.(continuation.novelId, continuation.chapterNo);
      }
    })();
  }, [clearGap, stopSe, startItem, stop]);

  // 再生中セルのシークバー。連続再生では
  // 全体の中の位置から対象の吹き出し・塊とその中の位置を求め、
  // 前へも戻れる。同じ音声の中の移動は読み直さず位置だけ変える。
  const seekTo = useCallback(
    (positionSec: number) => {
      const playlist = playlistRef.current;
      if (!playlist.length || !Number.isFinite(positionSec)) return;
      const timing = playlistTiming();
      let index = playlistIndexRef.current;
      let offsetSec = Math.max(0, positionSec);
      if (timing) {
        const target = Math.min(Math.max(0, positionSec), Math.max(0, timing.totalSec - 0.05));
        index = 0;
        for (let i = 0; i < timing.starts.length; i++) {
          if (timing.starts[i]! <= target) index = i;
        }
        offsetSec = target - timing.starts[index]!;
        const itemSec = (playlist[index]!.durationMs ?? 0) / 1000;
        if (offsetSec > itemSec) {
          // 項目と項目の間を指した場合は次の項目の頭へ移る。
          if (index + 1 < playlist.length) {
            index++;
            offsetSec = 0;
          } else {
            offsetSec = Math.max(0, itemSec - 0.05);
          }
        }
      } else {
        const item = playlist[index];
        const itemSec = (item?.durationMs ?? 0) / 1000;
        if (itemSec > 0) offsetSec = Math.min(offsetSec, Math.max(0, itemSec - 0.05));
      }
      const targetItem = playlist[index];
      if (!targetItem) return;
      const audio = audioRef.current;
      const sameItemLoaded =
        index === playlistIndexRef.current &&
        !targetItem.se &&
        !targetItem.silent &&
        gapTimerRef.current === null &&
        !gapPendingRef.current &&
        !loadingRef.current &&
        audio !== null &&
        audio.readyState >= 1 &&
        !audio.ended;
      if (sameItemLoaded) {
        try {
          audio.currentTime = offsetSec;
        } catch {
          // 位置指定に失敗した場合は下の読み直しへ倒す。
          startItem(targetItem, offsetSec);
          return;
        }
        lastTimeRef.current = offsetSec;
        scheduleTtsReveal(targetItem, offsetSec, tokenRef.current);
        publishSeek(offsetSec, audio.duration);
        // 一時停止中のシークは位置だけ移し、再開するまで鳴らさない。
        if (!pausedRef.current && audio.paused) {
          void audio.play().catch(() => {
            setPlaying(false);
            setPausedBoth(true);
          });
        }
        return;
      }
      clearGap();
      stopSe();
      audioRef.current?.pause();
      playlistIndexRef.current = index;
      const rest = playlist.slice(index + 1);
      setQueue(rest);
      queueRef.current = rest;
      if (playlist.length > 1) {
        setQueuePos({ index: index + 1, total: playlist.length });
      }
      recoverCountRef.current = 0;
      startItem(targetItem, offsetSec);
    },
    [playlistTiming, publishSeek, scheduleTtsReveal, clearGap, stopSe, startItem, setPausedBoth],
  );

  // 連続再生の間を空けて次の項目へ進むタイマーを張る。間の最中に
  // 一時停止された場合はタイマーを止めて控え、再開時にここから張り直す。
  const advanceAfterGap = useCallback(
    (gapMs: number) => {
      clearGap();
      gapMsRef.current = gapMs;
      gapTimerRef.current = window.setTimeout(() => {
        gapTimerRef.current = null;
        const [head, ...rest] = queueRef.current;
        if (!head) return;
        playlistIndexRef.current = Math.min(
          playlistIndexRef.current + 1,
          Math.max(0, playlistRef.current.length - 1),
        );
        setQueue(rest);
        queueRef.current = rest;
        if (queuePosRef.current) {
          setQueuePos({ index: queuePosRef.current.index + 1, total: queuePosRef.current.total });
        }
        recoverCountRef.current = 0;
        startItem(head);
      }, gapMs);
    },
    [clearGap, startItem],
  );

  const onEnded = useCallback(() => {
    const next = queueRef.current[0];
    if (next) {
      // 会話と会話の間に間を空ける。
      // 前の吹き出しが区切り記号で終わっていれば読点・句点の
      // 設定値（記号が連続しても1回分）、そうでなければ0.4秒。間が
      // 空いている間は次をキューに残し、再生中表示のままにする
      // （停止・別の再生で取り消せる）。次の音声は先に取得しておき、
      // 間が取得待ちで延びないようにする。
      // 次が無音の高速文字送りの時は間を空けず、前の会話が
      // 終わったらすぐ文字送りを始める。
      const gapMs = next.silent
        ? 0
        : (currentItemRef.current?.gapAfterMs ?? CONTINUOUS_GAP_MS);
      if (next.url) void fetchBlob(next.url).catch(() => undefined);
      if (pausedRef.current) {
        // 終了と一時停止が重なった場合は、再開まで次へ進まない。
        clearGap();
        gapPendingRef.current = true;
        gapMsRef.current = gapMs;
        setPlaying(false);
      } else {
        setPlaying(true);
        advanceAfterGap(gapMs);
      }
    } else {
      markPlaybackEnd("ended");
      // 文字送り表示を全文へ戻す（SE・読み上げとも）。
      setSeReveal(null);
      setPlaying(false);
      setPausedBoth(false);
      sePausedRef.current = null;
      setCurrentKey(null);
      currentItemRef.current = null;
      setCurrentItem(null);
      setQueuePos(null);
      playlistRef.current = [];
      playlistIndexRef.current = 0;
      setSeekState(null);
      setItemProgress(null);
    }
  }, [fetchBlob, clearGap, advanceAfterGap, setPausedBoth, markPlaybackEnd]);
  advanceRef.current = onEnded;

  // 再生中セルの再生・一時停止（小説の
  // 読み上げに加え、普通のチャットの音声再生でも使う）。
  // 再生中・取得中・連続再生の間の待ちのいずれでも一時停止でき、
  // 位置とキューを保ったまま再開できる。SE再生は予約済みの音源を
  // その場で止められないため、音源とタイマーを止めて位置を控え、
  // 再開ではその位置から残りの刻みを予約し直す。無音の高速
  // 文字送りも同じくタイマーを止めて位置を控える。
  const togglePause = useCallback(() => {
    const item = currentItemRef.current;
    if (!item) return;
    const audio = audioRef.current;
    if (pausedRef.current) {
      setPausedBoth(false);
      if (gapPendingRef.current) {
        // 間の待ちで止まっていた場合は、間を張り直して次へ進む。
        const gapMs = gapMsRef.current;
        gapPendingRef.current = false;
        setPlaying(true);
        advanceAfterGap(gapMs);
        return;
      }
      setPlaying(true);
      if (item.se || item.silent) {
        const pausedSe = sePausedRef.current;
        if (pausedSe && pausedSe.key === item.key) {
          // 控えた位置から残りの刻みを鳴らし直す（無音の文字送りは
          // 続きから送る）。吹き出しへのスクロールはし直さない。
          startItem(item, pausedSe.positionSec, { suppressScroll: true });
        }
        // 取得中なら、取得が終わった時点で一時停止でないことを見て鳴らす。
        return;
      }
      if (!loadingRef.current && audio) {
        if (item.text !== undefined) {
          scheduleTtsReveal(item, audio.currentTime, tokenRef.current);
        }
        void audio.play().catch(() => {
          setPlaying(false);
          setPausedBoth(true);
        });
      }
      // 取得中なら、取得が終わった時点で一時停止でないことを見て再生する。
    } else {
      setPausedBoth(true);
      setPlaying(false);
      if (gapTimerRef.current !== null) {
        window.clearTimeout(gapTimerRef.current);
        gapTimerRef.current = null;
        gapPendingRef.current = true;
      }
      if (item.se || item.silent) {
        if ((seActiveRef.current || silentActiveRef.current) && seStartedAtRef.current) {
          const positionSec =
            seStartedAtRef.current.resumeAtSec +
            (performance.now() - seStartedAtRef.current.perfMs) / 1000;
          sePausedRef.current = { key: item.key, positionSec };
          stopSe();
          // 文字送りは止めた位置までの分を出したままにし、シークバーの
          // 位置もそこで止める。
          const entries = revealEntriesFor(item, positionSec);
          if (entries.length) setSeReveal(entries);
          publishSeek(positionSec, (item.durationMs ?? 0) / 1000);
        }
        // 取得中なら、取得が終わった時点で一時停止を見て鳴らさず、
        // 位置の控えもその時点で入る。
        return;
      }
      for (const timer of seRevealTimersRef.current) window.clearTimeout(timer);
      seRevealTimersRef.current = [];
      audio?.pause();
    }
  }, [advanceAfterGap, scheduleTtsReveal, setPausedBoth, startItem, stopSe, revealEntriesFor, publishSeek]);

  // 再生中の異常（error）や進行停止からの復帰。位置を保って読み直す。
  const recover = useCallback(() => {
    const item = currentItemRef.current;
    if (!item || item.se || item.silent || recoverCountRef.current >= 2) {
      setPlaying(false);
      return;
    }
    recoverCountRef.current++;
    startItem(item, lastTimeRef.current);
  }, [startItem]);

  // 進行が止まったまま再生中表示になる状態を見張る（4秒進まなければ復帰）。
  // 判定は「同じ項目の再生位置が前回の確認から進んだか」で行い、項目が
  // 変わった時・位置が戻った時（次の吹き出し・シーク・再開）・間や
  // 取得待ちで止まっている時は基準を取り直す。前の吹き出しの
  // 終わり位置を基準に残したまま次の吹き出しを判定すると、長い
  // 吹き出しの後に短い吹き出しが続いた時に、正常に再生中でも位置が
  // 基準を超えず「止まった」と誤判定し、読み直して音が途切れる。
  useEffect(() => {
    if (!playing) return;
    let lastKey: string | null = null;
    let lastSeen = 0;
    let stalledSince: number | null = null;
    const timer = setInterval(() => {
      const audio = audioRef.current;
      const key = currentItemRef.current?.key ?? null;
      if (
        seActiveRef.current ||
        silentActiveRef.current ||
        loadingRef.current ||
        !audio ||
        audio.paused ||
        audio.ended ||
        key !== lastKey ||
        audio.currentTime < lastSeen - 0.5
      ) {
        lastKey = key;
        lastSeen = audio?.currentTime ?? 0;
        stalledSince = null;
        return;
      }
      if (audio.currentTime > lastSeen + 0.05) {
        lastSeen = audio.currentTime;
        stalledSince = null;
        return;
      }
      if (stalledSince === null) {
        stalledSince = Date.now();
      } else if (Date.now() - stalledSince >= 4000) {
        stalledSince = null;
        lastSeen = audio.currentTime;
        recover();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [playing, recover]);

  const prefetch = useCallback(
    (url: string) => {
      void fetchBlob(url).catch(() => undefined);
    },
    [fetchBlob],
  );

  // 音量表示用のレベル更新。再生中だけ50msごとに包絡を再生位置で
  // 引く。包絡がまだ無い（デコード中・デコード不可）間は、鳴って
  // いる間だけ中程度の値にして音量バーを出す側へ倒す。
  // 一時停止・間の待ち・取得中は0へ落とす（減衰で柔らかく消える）。
  useEffect(() => {
    if (!currentItem || paused) {
      setVoiceLevel(0);
      return;
    }
    const tick = () => {
      let raw = 0;
      const seLevel = seLevelRef.current;
      if (seActiveRef.current && seLevel && seStartedAtRef.current) {
        const pos =
          seStartedAtRef.current.resumeAtSec +
          (performance.now() - seStartedAtRef.current.perfMs) / 1000;
        // pos 以前で最後に鳴った刻みを探す（二分探索）。
        const offsets = seLevel.soundOffsetsSec;
        let lo = 0;
        let hi = offsets.length - 1;
        let last = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if ((offsets[mid] ?? 0) <= pos) {
            last = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (last >= 0) {
          const t = pos - (offsets[last] ?? 0);
          if (t < seLevel.bufferDurationSec) raw = envelopeAt(seLevel.env, t);
        }
      } else {
        const audio = audioRef.current;
        if (audio && !audio.paused && !audio.ended) {
          const env = levelEnvelopeRef.current?.env;
          // 包絡がまだ無い間は、鳴っている間だけ中程度の値にして
          // 音量バーを出す側へ倒す。
          raw = env ? envelopeAt(env, audio.currentTime) : 0.45;
        }
      }
      // 立ち上がりは即時、落ちは減衰させて点滅を抑える。
      setVoiceLevel(raw > voiceLevel ? raw : Math.max(raw, voiceLevel * 0.68));
    };
    tick();
    const timer = window.setInterval(tick, 50);
    return () => window.clearInterval(timer);
  }, [currentItem, paused, playing]);

  const value = useMemo<PlayerState>(() => {
    // 小説の番号表示と「次へ」の有無は、音声設定の「小説の再生表示」の単位で
    // 切り替える。シーン分け（既定）は
    // シーン番号を出し、次のシーンが残っている時に「次へ」を出す。
    // 塊分けは従来通り塊番号と次の塊の有無。章単位再生の章の終わり
    // （次のシーン・塊が無い時）は、次の章がある限り「次へ」を
    // 消さず、次の章への移動にする。個人・グループの連続再生では
    // 最後の会話でも「次へ」を消さず、押すと再生を止める
    // （単体再生と1件だけの連続再生では出さない）。
    const sceneMode =
      currentItem?.novel === true &&
      novelPlaybackUnit === "scene" &&
      currentItem.scenePosition !== undefined;
    const position = sceneMode ? currentItem.scenePosition : currentItem?.position;
    const queueHasNext = sceneMode
      ? queue.some(
          (item) =>
            item.novel && item.sceneGroup && item.sceneGroup !== currentItem.sceneGroup,
        )
      : queue.length > 0;
    const nextStops =
      !queueHasNext &&
      !currentItem?.novelNextChapter &&
      currentItem?.continuous === true &&
      !currentItem.novel &&
      (queuePos?.total ?? 1) > 1;
    const showNext = queueHasNext || !!currentItem?.novelNextChapter || nextStops;
    return {
      currentKey,
      playing,
      paused,
      playbackEnd,
      queue,
      nowPlaying: currentItem?.chat
        ? {
            chat: currentItem.chat,
            showNext,
            nextKind: nextStops
              ? "stop"
              : !queueHasNext && currentItem.novelNextChapter
                ? "chapter"
                : currentItem.novel
                  ? sceneMode
                    ? "scene"
                    : "chunk"
                  : "chat",
            index: position?.index ?? queuePos?.index ?? 1,
            total: position?.total ?? queuePos?.total ?? 1,
            novel: currentItem.novel === true,
          }
        : null,
      play,
      playQueue,
      toggle,
      next,
      seekTo,
      togglePause,
      stop,
      prefetch,
    };
  }, [currentKey, playing, paused, playbackEnd, queue, currentItem, queuePos, novelPlaybackUnit, play, playQueue, toggle, next, seekTo, togglePause, stop, prefetch]);
  return (
    <PlayerContext.Provider value={value}>
      {children}
      <audio
        ref={audioRef}
        preload="auto"
        onPlay={() => {
          if (audioBoundTokenRef.current !== tokenRef.current) return;
          setPlaying(true);
        }}
        onPause={() => {
          if (audioBoundTokenRef.current !== tokenRef.current) return;
          // 連続再生の間は再生中表示を保つ（終わった直後の pause で
          // 停止表示へ戻さない）。停止時は先に間を取り消してから
          // pause するため、ここは通常通り効く。
          if (
            gapTimerRef.current === null &&
            !seActiveRef.current &&
            !silentActiveRef.current
          ) {
            setPlaying(false);
          }
        }}
        onEnded={() => {
          if (audioBoundTokenRef.current !== tokenRef.current) return;
          onEnded();
        }}
        onLoadedMetadata={(e) => {
          if (
            seActiveRef.current ||
            silentActiveRef.current ||
            audioBoundTokenRef.current !== tokenRef.current
          ) {
            return;
          }
          const item = playlistRef.current[playlistIndexRef.current];
          if (item && !item.se && Number.isFinite(e.currentTarget.duration)) {
            item.durationMs = e.currentTarget.duration * 1000;
          }
          publishSeek(e.currentTarget.currentTime, e.currentTarget.duration);
        }}
        onTimeUpdate={(e) => {
          if (
            seActiveRef.current ||
            silentActiveRef.current ||
            audioBoundTokenRef.current !== tokenRef.current
          ) {
            return;
          }
          lastTimeRef.current = e.currentTarget.currentTime;
          publishSeek(e.currentTarget.currentTime, e.currentTarget.duration);
        }}
        onError={() => {
          if (audioBoundTokenRef.current !== tokenRef.current) return;
          if (currentItemRef.current) recover();
        }}
        className="hidden"
      />
    </PlayerContext.Provider>
  );
}

/**
 * 再生中セル。音声を再生中に一覧へ戻ると
 * 止める方法が無くなってしまうため、再生中はどの画面でも画面下に
 * 対象チャットのアイコンと名前を出し、連続再生の時だけ「次へ」
 * アイコン、停止ボタン（セルも消える）を出す。再生・一時停止ボタンも
 * 出し（小説の読み上げに加え、普通のチャットの音声再生でも。
 * SE再生含む）、一時停止中もセルは
 * 出したままにする。一覧の小説再開枠
 * （LastReadNovelFooter）と同じ浮いたセルの形で、小説フッターと
 * 被る時（一覧で小説フッターが出ている時）はその上に配置する。
 * 下端は小説フッターと同じく端末のセーフエリア分だけ空け、
 * ホスト側フッターは無視する。シークバーより上の部分は画面下の
 * 操作を塞がないよう従来の約80%に縮め、アイコンのイメージカラーの
 * 枠も細くした。閉じるボタンの左の縮小ボタンで小さなセル
 * （アイコン＋音量バー＋割合だけの細い線）にもできる。小さな
 * セルは本文カラムの左端に置き（横幅の広い画面で外側へ寄らない）、
 * ドラッグで場所を変えられ、タップで元のセルへ戻る。右上には枠を
 * またぐ×ボタンを置き、通常の閉じるボタンと同じく停止しながら
 * 閉じる。縮小したまま再生が終わったら、次の再生も縮小した状態
 * （同じ位置）で表示する。再生中である
 * ことは音量バーで示し、セルの外側の色は変えない。各種ボタン
 * を押している間はセル全体とそのボタンが少し大きくなり、離すと
 * 戻る。各種ボタンとシークバー以外の部分を押すと、対象の
 * チャット／小説の画面へ移動する。
 */
// 小説本文にフォーカスしている間（ヘッダー等が出ていない間）は、
// 小説の読み上げの再生中セルを出さない
// （ヘッダーなどが出ている状態なら出す）。本文ページがこの印を切り替える。
let novelBarSuppressed = false;
const novelBarListeners = new Set<() => void>();
export function setNovelNowPlayingSuppressed(suppressed: boolean) {
  if (novelBarSuppressed === suppressed) return;
  novelBarSuppressed = suppressed;
  for (const listener of novelBarListeners) listener();
}
function subscribeNovelBar(listener: () => void) {
  novelBarListeners.add(listener);
  return () => {
    novelBarListeners.delete(listener);
  };
}

/** シークバーの時間表示（分:秒、1時間以上は時:分:秒）。 */
function fmtSeekTime(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** 縮小セル。今再生している話者のアイコン＋音量バー＋割合だけの
 *  細い線で、話者が変わればアイコン（と音量バーの色）もその人物へ
 *  変わる。タップで元のセルへ戻り、ドラッグで場所を変えられる。既定の位置は本文
 *  カラム（max-w-2xl）の左端・画面下で、横幅の広い画面でも
 *  外側へ寄らない。再生中であることは音量バーで示し、セルの
 *  外側の色は音量で変えない。拡大縮小はセルの中心を基準にする。
 *  右上にはセルの枠をまたぐ×ボタンを置き、通常セルの閉じる
 *  ボタンと同じく停止しながら閉じる（×のタップでは拡大しない）。 */
function MinimizedNowPlayingCell({
  name,
  icon,
  seekRatio,
  bottom,
  cellStyle,
  pos,
  onPosChange,
  onExpand,
  onClose,
}: {
  name: string;
  icon: { imageUrl: string | null; name: string; themeColor: string } | undefined;
  seekRatio: number;
  bottom: string;
  cellStyle: React.CSSProperties;
  pos: { x: number; y: number } | null;
  onPosChange: (pos: { x: number; y: number }) => void;
  onExpand: () => void;
  onClose: () => void;
}) {
  const level = useSyncExternalStore(
    subscribeVoiceLevel,
    () => voiceLevel,
    () => voiceLevel,
  );
  const cellRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [pressed, setPressed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const clampPos = useCallback((x: number, y: number, width: number, height: number) => {
    // 右上の×ボタンがセルの枠から10pxはみ出す分、上と右は
    // 余白を広く取り、×が画面外へ出ないようにする。
    return {
      x: Math.min(Math.max(8, x), Math.max(8, window.innerWidth - width - 18)),
      y: Math.min(Math.max(18, y), Math.max(18, window.innerHeight - height - 8)),
    };
  }, []);
  // 画面回転・リサイズでセルが画面外へ出たら中へ戻す。
  // 非表示中の画面回転も考慮し、再表示時は描画前に座標を補正する。
  useLayoutEffect(() => {
    if (!pos) return;
    const onResize = () => {
      const cell = cellRef.current;
      if (!cell) return;
      const next = clampPos(pos.x, pos.y, cell.offsetWidth, cell.offsetHeight);
      if (next.x !== pos.x || next.y !== pos.y) onPosChange(next);
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [pos, clampPos, onPosChange]);
  const themeColor = icon?.themeColor || "var(--accent)";
  const eqFactors = [0.55, 0.9, 1, 0.75, 0.45];
  return (
    <div
      ref={cellRef}
      className="popover-menu now-playing-cell now-playing-press-scale fixed z-40 w-16"
      style={{
        ...(pos
          ? { left: pos.x, top: pos.y }
          : {
              // 本文カラム（max-w-2xl＋左右余白）の左端に合わせる。
              left: "max(0.75rem, calc((100vw - 42rem) / 2 + 0.75rem))",
              bottom,
            }),
        // 拡大縮小はセルの中心を基準にする（左下基準だと左下へ
        // 寄って見える）。外側の色は音量で変えない。
        transformOrigin: "center",
        transform: pressed || dragging ? "scale(1.06)" : "scale(1)",
        transition: "transform 150ms var(--ease-out)",
      }}
    >
      <button
        type="button"
        aria-label={T.voice.nowPlayingExpand(name)}
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          onExpand();
        }}
        onPointerDown={(e) => {
          if (e.button > 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          dragRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originX: rect.left,
            originY: rect.top,
            width: rect.width,
            height: rect.height,
            moved: false,
          };
          setPressed(true);
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== e.pointerId) return;
          const dx = e.clientX - drag.startX;
          const dy = e.clientY - drag.startY;
          if (!drag.moved && Math.hypot(dx, dy) < 6) return;
          drag.moved = true;
          setDragging(true);
          onPosChange(clampPos(drag.originX + dx, drag.originY + dy, drag.width, drag.height));
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          if (drag && drag.pointerId === e.pointerId && drag.moved) {
            suppressClickRef.current = true;
          }
          dragRef.current = null;
          setPressed(false);
          setDragging(false);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setPressed(false);
          setDragging(false);
        }}
        className="flex w-full flex-col items-center gap-1.5 rounded-[1.25rem] px-2 py-2"
        style={{
          ...cellStyle,
          touchAction: "none",
          cursor: dragging ? "grabbing" : "grab",
        }}
      >
        {icon && (
          <Avatar
            key={`${icon.name}:${icon.imageUrl ?? ""}`}
            imageUrl={icon.imageUrl}
            name={icon.name}
            themeColor={icon.themeColor}
            size={36}
            thinRing
          />
        )}
        {/* 音量バー: 音量に合わせてバーが上下する。 */}
        <span aria-hidden="true" className="flex h-3 items-end gap-[3px]">
          {eqFactors.map((factor, i) => (
            <span
              key={i}
              className="now-playing-eq-bar block h-3 w-[3px] rounded-full"
              style={{
                background: themeColor,
                transform: `scaleY(${Math.min(1, Math.max(0.12, 0.12 + 0.88 * level * factor))})`,
              }}
            />
          ))}
        </span>
        {/* 割合だけを示す細い線。シークはできない。 */}
        <span
          aria-hidden="true"
          className="relative block h-[3px] w-full overflow-hidden rounded-full"
          style={{ background: "var(--border)" }}
        >
          <span
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: `${seekRatio * 100}%`, background: "var(--seek-red)" }}
          />
        </span>
      </button>
      {/* 閉じる: セルの右上の角をまたぐ位置に置く。通常セルの
          閉じるボタンと同じく、停止しながら閉じる。押している間は
          セル全体も少し大きくなる（他のボタンと同じ）。見た目の
          丸は直径14px（以前の28pxの半分）。中心を右上角そのものに
          置くと、セルの丸みで角が欠けて丸が離れて見えるため、
          中心は角から左下へ4pxずつ寄せ、枠をまたいだままセルに
          くっついて見える位置にする。タップできる範囲は透明な
          外側を含めて以前と同じ28px四方に保ち、小さくしても
          押しにくくならないようにする。 */}
      <button
        type="button"
        aria-label={T.voice.nowPlayingStop(name)}
        onClick={onClose}
        onPointerDown={() => setPressed(true)}
        onPointerUp={() => setPressed(false)}
        onPointerCancel={() => setPressed(false)}
        onPointerLeave={() => setPressed(false)}
        className="now-playing-btn absolute -top-2.5 -right-2.5 flex h-7 w-7 min-h-0 items-center justify-center rounded-full"
        // 透明な外側はホバー・押下でも色を付けない（見た目の丸だけが
        // ボタンに見えるようにする）。
        style={{ color: "var(--dim)", background: "transparent" }}
      >
        <span
          aria-hidden="true"
          className="flex h-3.5 w-3.5 items-center justify-center rounded-full"
          style={{
            background: "var(--surface)",
            border: cellStyle.border,
            boxShadow: "0 1px 4px rgba(0, 0, 0, 0.25)",
          }}
        >
          <svg width="7" height="7" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </span>
      </button>
    </div>
  );
}

export function NowPlayingBar({
  homeVisible,
  onOpenTarget,
}: {
  homeVisible: boolean;
  /** ボタン以外の部分を押した時の移動先を開く。 */
  onOpenTarget: (target: PlayTarget) => void;
}) {
  const player = useVoicePlayer();
  // シークバーの位置。ドラッグ中は
  // 指の位置を表示し、離した時にその場所へ移る。
  const seek = useSyncExternalStore(subscribeSeek, () => seekState, () => seekState);
  const [scrubSec, setScrubSec] = useState<number | null>(null);
  // 縮小表示（小さなセル）かどうかと、ドラッグで移した位置。
  // 縮小したまま再生が終わったら（×で閉じた場合も含む）、次の
  // 再生も縮小した状態・同じ位置で表示する。元の大きさに戻して
  // から終われば、次の再生は通常の大きさで表示する。
  const [minimized, setMinimized] = useState(false);
  const [miniPos, setMiniPos] = useState<{ x: number; y: number } | null>(null);
  // 各種ボタンを押している間、セル全体を少し大きくする。
  const [cellPressed, setCellPressed] = useState(false);
  useEffect(() => {
    if (!cellPressed) return;
    const reset = () => setCellPressed(false);
    window.addEventListener("pointerup", reset);
    window.addEventListener("pointercancel", reset);
    return () => {
      window.removeEventListener("pointerup", reset);
      window.removeEventListener("pointercancel", reset);
    };
  }, [cellPressed]);
  // 小説フッターが出ているかどうかは、一覧画面の時だけ同じ
  // クエリで確かめる（フッター自身の取得と共有される）。
  const lastRead = useQuery({
    queryKey: ["last-read-novel"],
    queryFn: () => api.getLastReadNovel({ device_key: deviceKey() }),
    staleTime: 60000,
    refetchOnWindowFocus: false,
    enabled: homeVisible,
  });
  const suppressed = useSyncExternalStore(
    subscribeNovelBar,
    () => novelBarSuppressed,
    () => novelBarSuppressed,
  );
  const nowPlaying = player.nowPlaying;
  if (!nowPlaying) return null;
  if (suppressed && nowPlaying.novel) return null;
  const aboveNovelFooter = homeVisible && !!lastRead.data?.novel;
  // 縮小表示でも小説フッターより上に出す（下端の決め方は同じ）。
  const bottom = aboveNovelFooter
    ? // 小説フッター（下余白0.75rem＋セル高さ約4.375rem）の上に
      // 0.5rem空けて重ねる。
      "calc(var(--twsa-safe-area-inset-bottom, 0px) + 5.625rem)"
    : "calc(var(--twsa-safe-area-inset-bottom, 0px) + 0.75rem)";
  const cellStyle = {
    background: "color-mix(in srgb, var(--surface) 85%, transparent)",
    border: "1px solid color-mix(in srgb, var(--border) 55%, var(--dim))",
  };
  const seekRatio =
    seek && seek.durationSec > 0
      ? Math.min(1, Math.max(0, (scrubSec ?? seek.positionSec) / seek.durationSec))
      : 0;
  if (minimized) {
    return (
      <MinimizedNowPlayingCell
        name={nowPlaying.chat.name}
        icon={nowPlaying.chat.speakerIcon ?? nowPlaying.chat.icons[0]}
        seekRatio={seekRatio}
        bottom={bottom}
        cellStyle={cellStyle}
        pos={miniPos}
        onPosChange={setMiniPos}
        onExpand={() => setMinimized(false)}
        onClose={() => player.stop()}
      />
    );
  }
  const openTarget = () => {
    if (nowPlaying.chat.target) onOpenTarget(nowPlaying.chat.target);
  };
  return (
    <div className="pointer-events-none fixed inset-x-0 z-40 px-3" style={{ bottom }}>
      <div
        className="popover-menu now-playing-cell now-playing-press-scale pointer-events-auto mx-auto flex w-full max-w-2xl flex-col gap-1 rounded-[1.75rem] px-3 py-1.5"
        style={{
          ...cellStyle,
          transformOrigin: "center",
          // 各種ボタンを押している間はセル全体が少し大きくなり、
          // 離すと戻る（ボタン自体も .now-playing-btn で大きくなる）。
          transform: cellPressed ? "scale(1.015)" : "scale(1)",
          cursor: nowPlaying.chat.target ? "pointer" : undefined,
        }}
        role="status"
        aria-label={
          player.paused
            ? T.voice.nowPlayingPausedAria(nowPlaying.chat.name)
            : T.voice.nowPlayingAria(nowPlaying.chat.name)
        }
        onPointerDownCapture={(e) => {
          if ((e.target as HTMLElement).closest("button")) setCellPressed(true);
        }}
        onClick={(e) => {
          // 各種ボタンとシークバー以外の部分で対象の画面へ移動する。
          if ((e.target as HTMLElement).closest("button, input, [data-now-playing-seek]")) return;
          openTarget();
        }}
      >
        <div className="flex w-full items-center gap-2">
        {/* アイコン・名前・番号の部分も移動の入口にする
            （キーボードでも開けるようボタンにする）。 */}
        <button
          type="button"
          aria-label={T.voice.nowPlayingOpen(nowPlaying.chat.name)}
          onClick={(e) => {
            e.stopPropagation();
            openTarget();
          }}
          className="no-press flex min-w-0 flex-1 items-center gap-2.5 text-left"
          style={{ background: "transparent" }}
        >
          <span className="flex shrink-0 -space-x-1.5">
            {nowPlaying.chat.icons.slice(0, 3).map((icon, i) => (
              <Avatar
                key={i}
                imageUrl={icon.imageUrl}
                name={icon.name}
                themeColor={icon.themeColor}
                size={29}
                thinRing
              />
            ))}
          </span>
          <span
            className="font-display min-w-0 flex-1 truncate text-sm leading-5 font-black"
            style={{ color: "var(--text)" }}
          >
            {nowPlaying.chat.name}
          </span>
          {/* 今再生中の番号: まとめて再生で
              8個ある場合は1/8の様に表示する。 */}
          {nowPlaying.total > 1 && (
            <span
              className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold tabular-nums"
              style={{
                background: "color-mix(in srgb, var(--surface-alt) 85%, transparent)",
                color: "var(--dim)",
              }}
              aria-label={T.voice.nowPlayingPosition(nowPlaying.index, nowPlaying.total)}
            >
              {T.voice.nowPlayingPosition(nowPlaying.index, nowPlaying.total)}
            </span>
          )}
        </button>
        {/* 再生・一時停止（小説の読み上げに
            加え、普通のチャットの音声再生でも出す。SE再生含む）。
            一時停止中は再生アイコンになり、押すと止めた場所から再開する。 */}
        <button
          type="button"
          aria-label={player.paused ? T.voice.nowPlayingResume : T.voice.nowPlayingPause}
          onClick={() => player.togglePause()}
          className="now-playing-btn now-playing-control-btn flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
        >
          {player.paused ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M7 5.5v13l11-6.5-11-6.5Z" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          )}
        </button>
        {nowPlaying.showNext && (
          <button
            type="button"
            aria-label={
              nowPlaying.nextKind === "stop"
                ? T.voice.nowPlayingNextStop
                : nowPlaying.nextKind === "scene"
                  ? T.voice.nowPlayingNextScene
                  : nowPlaying.nextKind === "chunk"
                    ? T.voice.nowPlayingNextChunk
                    : nowPlaying.nextKind === "chapter"
                      ? T.voice.nowPlayingNextChapter
                      : T.voice.nowPlayingNext
            }
            onClick={() => player.next()}
            className="now-playing-btn now-playing-control-btn flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M6 5.5v13l8.5-6.5L6 5.5Z" />
              <rect x="16" y="5" width="2.6" height="14" rx="1" />
            </svg>
          </button>
        )}
        {/* 縮小: 左下の小さなセルへ移す（タップで戻る）。 */}
        <button
          type="button"
          aria-label={T.voice.nowPlayingMinimize}
          onClick={() => setMinimized(true)}
          className="now-playing-btn now-playing-control-btn now-playing-control-btn-dim flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          aria-label={T.voice.nowPlayingStop(nowPlaying.chat.name)}
          onClick={() => player.stop()}
          className="now-playing-btn now-playing-control-btn now-playing-control-btn-dim flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
        </div>
        {/* シークバー: 長い音声や連続再生で
            好きな場所へ移れる。連続再生では全体の中の位置で、前の
            吹き出し・小説の塊へも戻れる。 */}
        {seek && seek.durationSec > 0 && (
          <div data-now-playing-seek className="flex w-full items-center gap-2 px-1">
            <span
              className="w-11 shrink-0 text-right text-xs tabular-nums"
              style={{ color: "var(--dim)" }}
            >
              {fmtSeekTime(scrubSec ?? seek.positionSec)}
            </span>
            <input
              type="range"
              aria-label={T.voice.nowPlayingSeek}
              aria-valuetext={`${fmtSeekTime(scrubSec ?? seek.positionSec)} / ${fmtSeekTime(seek.durationSec)}`}
              className="now-playing-seek min-w-0 flex-1"
              style={
                {
                  "--now-playing-seek-fill": `${seekRatio * 100}%`,
                } as React.CSSProperties
              }
              min={0}
              max={seek.durationSec}
              step={seek.durationSec > 600 ? 1 : 0.1}
              value={Math.min(scrubSec ?? seek.positionSec, seek.durationSec)}
              onChange={(e) => setScrubSec(Number(e.currentTarget.value))}
              onPointerUp={() => {
                if (scrubSec !== null) player.seekTo(scrubSec);
                setScrubSec(null);
              }}
              onKeyUp={() => {
                if (scrubSec !== null) player.seekTo(scrubSec);
                setScrubSec(null);
              }}
              onBlur={() => {
                // Tab移動などでは keyup がこの要素へ届かないため、
                // フォーカスが外れた時にも確定する。
                if (scrubSec !== null) player.seekTo(scrubSec);
                setScrubSec(null);
              }}
            />
            <span
              className="w-11 shrink-0 text-xs tabular-nums"
              style={{ color: "var(--dim)" }}
            >
              {fmtSeekTime(seek.durationSec)}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ 吹き出しボタン

function chipStyle(active: boolean): React.CSSProperties {
  return {
    background: active ? "var(--accent-soft)" : "var(--surface-alt)",
    color: "var(--dim)",
  };
}

/**
 * 音声状態の読み込み中に、再生ボタンと同じ大きさの枠を確保する
 * スケルトン。本文が先に描かれてボタンが遅れて出ると、吹き出し列の
 * 高さが増えてスクロール位置がずれるため、ボタンが出る見込みの
 * 吹き出しでは読み込み前からこの枠を置く。高さは生成済み音声の
 * 再生行に合わせる（ボタンはテーマ側で最小高さ32px）。
 */
function VoiceBubbleSkeleton({ align }: { align: "left" | "center" | "right" }) {
  const wrapClass =
    align === "center"
      ? "mt-1 flex justify-center"
      : align === "right"
        ? "mt-1 flex justify-end"
        : "mt-1 flex";
  return (
    <div className={wrapClass} aria-hidden="true">
      <div className="flex items-center gap-1.5">
        <span
          className="h-8 w-[62px] animate-pulse rounded-full"
          style={{ background: "var(--surface-alt)" }}
        />
        <span
          className="h-8 w-8 animate-pulse rounded-full"
          style={{ background: "var(--surface-alt)" }}
        />
      </div>
    </div>
  );
}

/** 連続再生バーの読み込み中スケルトン（バーと同じ高さの枠）。 */
function VoiceBarSkeleton({ all = false }: { all?: boolean }) {
  return (
    <div
      className={`my-2 flex flex-wrap items-center gap-1.5 ${all ? "px-4" : ""}`}
      aria-hidden="true"
    >
      <span
        className={`h-8 animate-pulse rounded-full ${all ? "w-48" : "w-28"}`}
        style={{ background: "var(--surface-alt)" }}
      />
      <span
        className="h-8 w-24 animate-pulse rounded-full"
        style={{ background: "var(--surface-alt)" }}
      />
    </div>
  );
}

/**
 * 音声状態の読み込み中に連続再生バーのスケルトンを出す生成バッチ
 * （request_id）の集合。実際のバーは対象2件以上のバッチにだけ出て、
 * バッチのきっかけになった直前の自分で打った発言（音声ボタンが
 * 出る分）も件数に入るため、その数え方に合わせる。
 */
export function voiceSkeletonBatchIds(
  messages: readonly { id: number; requestId: number | null; selfTyped: boolean }[],
  expectedIds: ReadonlySet<number>,
): Set<number> {
  const batches = new Map<number, { count: number; expected: boolean }>();
  let pendingSelfExpected = 0;
  for (const m of messages) {
    if (m.requestId != null) {
      const batch = batches.get(m.requestId) ?? { count: 0, expected: false };
      if (batch.count === 0 && pendingSelfExpected > 0) {
        batch.count += pendingSelfExpected;
        batch.expected = true;
      }
      batch.count += 1;
      if (expectedIds.has(m.id)) batch.expected = true;
      batches.set(m.requestId, batch);
      pendingSelfExpected = 0;
    } else if (m.selfTyped) {
      if (expectedIds.has(m.id)) pendingSelfExpected += 1;
    } else {
      pendingSelfExpected = 0;
    }
  }
  const result = new Set<number>();
  for (const [requestId, batch] of batches) {
    if (batch.count >= 2 && batch.expected) result.add(requestId);
  }
  return result;
}

/**
 * 吹き出し下の音声ボタン。状態に応じて生成／生成中／再生／再試行を出す。
 * 全体OFF・ツール無し・対象外（item 無し）では何も出さない。
 * このチャットの音声モードがオフの時も、生成・再生のボタンは
 * 出さない（生成済み音声があっても出さない）。
 * skeleton=true（ボタンが出る見込みで音声状態を読み込み中）の間は、
 * item が無くても同じ大きさのスケルトンで枠を確保する。
 */
export function VoiceBubbleButton({
  targetKind,
  targetId,
  messageId,
  item,
  body,
  align = "left",
  voiceOff = false,
  skeleton = false,
  chat,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  messageId: number;
  item: VoiceItem | undefined;
  /** 対象チャット（再生中セルの表示用）。 */
  chat?: PlayChatInfo;
  /** 吹き出し本文。SE再生の刻み（区切り記号の後はSE間隔の3倍・文字送り）と、読み上げ再生の文字送り（約54ms間隔）に使う。 */
  body?: string;
  align?: "left" | "center" | "right";
  /** このチャットの音声モードがオフなら生成・再生ボタンを出さない。 */
  voiceOff?: boolean;
  /** 音声状態の読み込み中にスケルトンで枠を確保するか。 */
  skeleton?: boolean;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  const [error, setError] = useState("");
  const request = useMutation({
    mutationFn: (force: boolean) =>
      api.requestVoice({
        target_kind: targetKind,
        target_id: targetId,
        message_id: messageId,
        force,
      }),
    onSuccess: () => {
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["voice-state", targetKind, targetId] });
    },
    onError: () => setError(T.voice.requestFailed),
  });
  if (!item || voiceOff) {
    return skeleton && !voiceOff ? <VoiceBubbleSkeleton align={align} /> : null;
  }
  const key = `${targetKind}:${targetId}:${messageId}`;
  const isCurrent = player.currentKey === key;
  // 縮小セルのアイコンは、この吹き出しの話者にする。
  const chatWithSpeaker = withSpeakerIcon(chat, item);
  const wrapClass =
    align === "center"
      ? "mt-1 flex justify-center"
      : align === "right"
        ? "mt-1 flex justify-end"
        : "mt-1 flex";
  const buttonClass =
    "flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-bold disabled:opacity-60";

  if (item.status === "skip") {
    // 音声設定が未設定・読まない指定の分と、声ファイルが無い分は、
    // 連続再生の並びに入れるためだけに項目があり、吹き出し下には
    // 何も出さない（声が無い発言は連続再生・自動再生で高速文字送り
    // になる）。SEの実体が無い時と使える声が無い時だけ、その旨を
    // 表示する。
    if (item.reason !== "se_missing" && item.reason !== "no_voice") {
      return null;
    }
    return (
      <div className={wrapClass}>
        <span className="rounded-full px-2.5 py-0.5 text-xs" style={chipStyle(false)}>
          {item.reason === "se_missing" ? T.voice.seMissing : T.voice.noVoice}
        </span>
      </div>
    );
  }
  if (item.status === "queued" || item.status === "running") {
    return (
      <div className={wrapClass}>
        <span className="rounded-full px-2.5 py-0.5 text-xs" style={chipStyle(true)} aria-live="polite">
          {item.status === "queued" ? T.voice.queued : T.voice.generating}
        </span>
      </div>
    );
  }
  if (item.kind === "se" && item.status === "ready" && item.se_url) {
    // SE再生モード: 生成は無く、指定SEを
    // 台詞の文字数分（既定）、または一回だけ再生する。文字数分では区切り
    // 記号の後にSE間隔の3倍空け、文字をSEに合わせて表示する。
    // 再生中に押すと停止する。
    const seUrl = item.se_url;
    return (
      <div className={wrapClass}>
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(isCurrent)}
          aria-label={
            isCurrent && (player.playing || player.paused)
              ? T.voice.stopAria(item.speaker_label)
              : T.voice.playAria(item.speaker_label)
          }
          onClick={() =>
            player.toggle(
              key,
              seUrl,
              {
                count: item.se_count,
                intervalMs: item.se_interval_ms,
                text: body,
                once: item.se_play === "once",
                thin: item.se_thin,
                overlap: item.se_overlap,
              },
              undefined,
              chatWithSpeaker,
            )
          }
        >
          {isCurrent && (player.playing || player.paused) ? <><StopGlyph />{T.voice.stop}</> : <><PlayGlyph />{T.voice.play}</>}
        </button>
      </div>
    );
  }
  if ((item.status === "ready" || item.status === "stale") && item.audio_url) {
    return (
      <div className={wrapClass}>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={buttonClass}
            style={chipStyle(isCurrent)}
            aria-label={
              isCurrent && (player.playing || player.paused)
                ? T.voice.stopAria(item.speaker_label)
                : T.voice.playAria(item.speaker_label)
            }
            onClick={() => player.toggle(key, item.audio_url!, undefined, body, chatWithSpeaker)}
          >
            {isCurrent && (player.playing || player.paused) ? <><StopGlyph />{T.voice.stop}</> : <><PlayGlyph />{T.voice.play}</>}
          </button>
          {/* 音声生成だった場合のみ、再生ボタンの横にリロード
              アイコンを出し、押すと再生成できる。SE再生には生成が無いため出さない。
              再生中の音声を作り直す時は先に止める。 */}
          <button
            type="button"
            className="flex h-6 w-6 items-center justify-center rounded-full disabled:opacity-60"
            style={chipStyle(false)}
            aria-label={T.voice.regenerateAria(item.speaker_label)}
            title={T.voice.regenerate}
            disabled={request.isPending}
            onClick={() => {
              if (isCurrent) player.stop();
              request.mutate(true);
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className={request.isPending ? "animate-spin" : undefined}
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
          {item.status === "stale" && (
            <span className="rounded-full px-2.5 py-0.5 text-xs" style={chipStyle(false)}>
              {T.voice.stale}
            </span>
          )}
          {error && (
            <span className="text-xs" style={{ color: "var(--danger)" }}>
              {error}
            </span>
          )}
        </div>
      </div>
    );
  }
  // none / failed / expired
  const label =
    item.status === "failed"
      ? `${T.voice.failed}・${T.voice.retry}`
      : item.status === "expired"
        ? T.voice.expired
        : `🔊 ${T.voice.generate}`;
  return (
    <div className={wrapClass}>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(false)}
          aria-label={T.voice.generateAria(item.speaker_label)}
          disabled={request.isPending}
          onClick={() => request.mutate(item.status !== "none")}
        >
          {request.isPending ? T.voice.generating : label}
        </button>
        {error && (
          <span className="text-xs" style={{ color: "var(--danger)" }}>
            {error}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * 音声設定が無い発言などの無音の高速文字送り項目を組む。
 * 自動再生（reveal.tsx）で声が無い発言を同じキューへ入れる時と、
 * 手動の連続再生で音声なしの吹き出しを順番に表示する時に使う。
 * item があれば話者アイコンを付ける（縮小セルの人物が追随する）。
 */
export function voiceSilentPlayItem(
  targetKind: "chat" | "group",
  targetId: number,
  messageId: number,
  body: string,
  chat?: PlayChatInfo,
  item?: VoiceItem,
): PlayItem {
  return {
    key: `${targetKind}:${targetId}:${messageId}`,
    url: "",
    silent: true,
    text: body,
    gapAfterMs: item?.gap_after_ms ?? CONTINUOUS_GAP_MS,
    durationMs: silentDurationMs(body),
    chat: item ? withSpeakerIcon(chat, item) : chat,
  };
}

/** 音声状態の項目列から連続再生の並びを組む。生成済み・SE再生分は
 *  音声として、音声設定が無い分（status=skip）は無音の高速
 *  文字送りとして同じ並びに入れる（先の会話だけ見えている状態に
 *  しないため）。未生成・生成失敗・期限切れの分は入れない。
 *  各項目の対象チャット表示には、その吹き出しの話者アイコンを付ける
 *  （縮小セルの人物が話者の切り替わりに追随する）。 */
export function voicePlayItems(
  targetKind: "chat" | "group",
  targetId: number,
  items: VoiceItem[],
  bodies?: ReadonlyMap<number, string>,
  chat?: PlayChatInfo,
): PlayItem[] {
  return items.flatMap((i): PlayItem[] => {
    const key = `${targetKind}:${targetId}:${i.message_id}`;
    if (i.kind === "se" && i.status === "ready" && i.se_url) {
      const text = bodies?.get(i.message_id);
      // シークバーの全体位置用に、刻みから長さを見積もる。
      const steps =
        text !== undefined
          ? buildSeSteps(text, Math.max(20, i.se_interval_ms), i.se_play === "once", i.se_thin)
          : [];
      const durationMs =
        (steps.length
          ? steps[steps.length - 1]!.offsetMs
          : Math.max(1, i.se_count) * Math.max(20, i.se_interval_ms)) + 400;
      return [
        {
          key,
          url: i.se_url,
          se: {
            count: i.se_count,
            intervalMs: i.se_interval_ms,
            text,
            once: i.se_play === "once",
            thin: i.se_thin,
            overlap: i.se_overlap,
          },
          gapAfterMs: i.gap_after_ms,
          durationMs,
          chat: withSpeakerIcon(chat, i),
        },
      ];
    }
    if ((i.status === "ready" || i.status === "stale") && i.audio_url) {
      return [
        {
          key,
          url: i.audio_url,
          text: bodies?.get(i.message_id),
          gapAfterMs: i.gap_after_ms,
          durationMs: i.duration_ms,
          chat: withSpeakerIcon(chat, i),
        },
      ];
    }
    if (i.status === "skip") {
      const body = bodies?.get(i.message_id);
      if (body !== undefined) {
        return [voiceSilentPlayItem(targetKind, targetId, i.message_id, body, chat, i)];
      }
    }
    return [];
  });
}

/**
 * 連続再生を、対象の音声が全部生成し終わってから始めるための待ち合わせ。
 * 生成中に連続再生を押したら、生成済みの分だけで先に再生せず、
 * 生成待ち・生成中が無くなった時点で、その時点の生成済み分を
 * まとめて再生する（再生中セルの番号 m/n が全体の数になり、
 * 生成中だった分へもスキップできる）。待っている間にもう一度押すと
 * 取り消す。生成に失敗した分は除いて再生する。
 */
function usePlayAfterGeneration(args: {
  /** 待ち合わせの対象を識別するキー。変わったら待ち合わせは無効になる。 */
  key: string;
  enabled: boolean;
  generating: boolean;
  sequenceItems: PlayItem[];
}): { waiting: boolean; startWaiting: () => void; cancelWaiting: () => void } {
  const player = useVoicePlayer();
  const [waitingKey, setWaitingKey] = useState<string | null>(null);
  const waiting = waitingKey === args.key;
  const latestRef = useRef(args);
  latestRef.current = args;
  const playerRef = useRef(player);
  playerRef.current = player;
  useEffect(() => {
    if (!waiting) return;
    if (!args.enabled) {
      setWaitingKey(null);
      return;
    }
    if (args.generating) return;
    setWaitingKey(null);
    const items = latestRef.current.sequenceItems;
    if (items.length) playerRef.current.playQueue(items);
  }, [waiting, args.enabled, args.generating]);
  return {
    waiting,
    startWaiting: () => setWaitingKey(args.key),
    cancelWaiting: () => setWaitingKey(null),
  };
}

/**
 * チャットの全部を最初から最後まで連続再生するボタン。
 * チャット欄の一番上（古い側）に置く。
 * 未生成分がある時は「全て生成」も並べる。
 */
function VoiceAllPlayButtons({
  targetKind,
  targetId,
  state,
  bodies,
  chat,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  state: VoiceState | undefined;
  bodies?: ReadonlyMap<number, string>;
  chat?: PlayChatInfo;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  const request = useMutation({
    mutationFn: () =>
      api.requestVoice({ target_kind: targetKind, target_id: targetId, all: true }),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: ["voice-state", targetKind, targetId] }),
  });
  const items = state?.items ?? [];
  // 並びには音声設定が無い分も無音の高速文字送りとして入る。
  // ボタンの件数も、音声設定が無いキャラの会話を含めて
  // 連続再生できる分を数える（未生成・生成失敗等は含めない）。
  // ボタンを出すかどうかは従来通り音声がある分で決める。
  const sequenceItems = voicePlayItems(targetKind, targetId, items, bodies, chat);
  const playableCount = sequenceItems.length;
  const audioReadyCount = sequenceItems.filter((i) => !i.silent).length;
  const generating = items.some((i) => i.status === "queued" || i.status === "running");
  const enabled = !!state?.enabled && state.resolved_mode !== "off" && items.length > 0;
  const { waiting, startWaiting, cancelWaiting } = usePlayAfterGeneration({
    key: `all:${targetKind}:${targetId}`,
    enabled,
    generating,
    sequenceItems,
  });
  if (!enabled || !state) return null;
  const generatable =
    state.tool_available &&
    items.some(
      (i) =>
        i.status === "none" || i.status === "failed" || i.status === "expired" || i.status === "stale",
    );
  const allPlaying =
    player.currentKey != null &&
    player.nowPlaying?.total === sequenceItems.length &&
    sequenceItems.some((i) => i.key === player.currentKey) &&
    (player.playing || player.paused || player.queue.length > 0);
  return (
    <>
      {(audioReadyCount > 0 || generating) && (
        <button
          type="button"
          className="rounded-full px-3 py-1 text-xs font-bold"
          style={chipStyle(allPlaying || waiting)}
          aria-label={waiting ? T.voice.allPlayWaitingAria : T.voice.allPlayAria}
          onClick={() =>
            waiting
              ? cancelWaiting()
              : allPlaying
                ? player.stop()
                : generating
                  ? startWaiting()
                  : player.playQueue(sequenceItems)
          }
        >
          {waiting
            ? `⏳ ${T.voice.playAfterGeneration}（${playableCount}/${items.length}）`
            : allPlaying
              ? <><StopGlyph />{T.voice.batchStop}</>
              : <><PlayGlyph />{T.voice.allPlay}（{playableCount}/{items.length}）</>}
        </button>
      )}
      {generatable && (
        <button
          type="button"
          className="rounded-full px-3 py-1 text-xs font-bold disabled:opacity-60"
          style={chipStyle(false)}
          aria-label={T.voice.allGenerateAria}
          disabled={request.isPending}
          onClick={() => request.mutate()}
        >
          {`🔊 ${T.voice.allGenerate}`}
        </button>
      )}
      {generating && !waiting && (
        <span className="text-xs" style={{ color: "var(--dim)" }} aria-live="polite">
          {T.voice.generating}
        </span>
      )}
    </>
  );
}

/** チャット欄の一番上（古い側）に置く全連続再生の行。 */
export function VoiceAllPlayBar(props: {
  targetKind: "chat" | "group";
  targetId: number;
  state: VoiceState | undefined;
  bodies?: ReadonlyMap<number, string>;
  chat?: PlayChatInfo;
  /** 音声状態の読み込み中にスケルトンで枠を確保するか。 */
  skeleton?: boolean;
}) {
  const { state } = props;
  if (!state && props.skeleton) return <VoiceBarSkeleton all />;
  // ボタンが何も出ない時（音声オフ・対象なし等）は行自体を出さない。
  // 一番上に常時置くため、空の余白だけが残らないようにする。
  if (!state?.enabled || state.resolved_mode === "off" || !state.items.length) return null;
  const hasButton =
    voicePlayItems(props.targetKind, props.targetId, state.items, props.bodies, props.chat).some(
      (i) => !i.silent,
    ) ||
    state.items.some((i) => i.status === "queued" || i.status === "running") ||
    (state.tool_available &&
      state.items.some(
        (i) =>
          i.status === "none" || i.status === "failed" || i.status === "expired" || i.status === "stale",
      ));
  if (!hasButton) return null;
  return (
    <div className="my-2 flex flex-wrap items-center gap-1.5 px-4">
      <VoiceAllPlayButtons {...props} />
    </div>
  );
}

/**
 * 生成分（request_id 単位）の連続再生・まとめて生成ボタン。
 * 対象が2件以上の生成分にだけ出す。このチャットの音声モードが
 * オフの時は出さない。
 */
export function VoiceBatchBar({
  targetKind,
  targetId,
  state,
  requestId,
  bodies,
  chat,
  skeleton = false,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  state: VoiceState | undefined;
  requestId: number | null;
  /** 対象チャット（再生中セルの表示用）。 */
  chat?: PlayChatInfo;
  /** message_id→本文。SE再生の刻み（区切り記号の後はSE間隔の3倍・文字送り）と、読み上げ再生の文字送り（約54ms間隔）に使う。 */
  bodies?: ReadonlyMap<number, string>;
  /** 音声状態の読み込み中にスケルトンで枠を確保するか。 */
  skeleton?: boolean;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  const request = useMutation({
    mutationFn: () =>
      api.requestVoice({ target_kind: targetKind, target_id: targetId, request_id: requestId! }),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: ["voice-state", targetKind, targetId] }),
  });
  const batch =
    requestId == null ? undefined : state?.batches.find((b) => b.request_id === requestId);
  const items = (batch?.message_ids ?? [])
    .map((id) => state?.items.find((i) => i.message_id === id))
    .filter((i): i is VoiceItem => !!i);
  // 並びには音声設定が無い分も無音の高速文字送りとして入る。
  // ボタンの件数も、音声設定が無いキャラの会話を含めて
  // 連続再生できる分を数える（未生成・生成失敗等は含めない）。
  // ボタンを出すかどうかは従来通り音声がある分で決める。
  const sequenceItems = voicePlayItems(targetKind, targetId, items, bodies, chat);
  const playableCount = sequenceItems.length;
  const audioReadyCount = sequenceItems.filter((i) => !i.silent).length;
  const generating = items.some((i) => i.status === "queued" || i.status === "running");
  const enabled =
    !!state?.enabled && state.resolved_mode !== "off" && !!batch && batch.total_count >= 2;
  const { waiting, startWaiting, cancelWaiting } = usePlayAfterGeneration({
    key: `batch:${targetKind}:${targetId}:${requestId}`,
    enabled,
    generating,
    sequenceItems,
  });
  if (!state && skeleton) return <VoiceBarSkeleton />;
  if (!enabled || !state || !batch) return null;
  // stale（本文変更・区切り記号の間が0.5秒でない旧音声）も
  // まとめて生成の対象にする。生成済みの最新分はサーバ側で飛ばす。
  const generatable =
    state.tool_available &&
    items.some(
      (i) =>
        i.status === "none" || i.status === "failed" || i.status === "expired" || i.status === "stale",
    );
  // 音声がある分が無く、生成もできない生成分（音声なしだけ等）では
  // 空の行を出さない。
  if (audioReadyCount === 0 && !generating && !generatable) return null;
  const batchPlaying =
    player.currentKey != null &&
    sequenceItems.some((i) => i.key === player.currentKey) &&
    (player.playing || player.paused || player.queue.length > 0);
  return (
    <div className="my-2 flex flex-wrap items-center gap-1.5">
      {(audioReadyCount > 0 || generating) && (
        <button
          type="button"
          className="rounded-full px-3 py-1 text-xs font-bold"
          style={chipStyle(batchPlaying || waiting)}
          aria-label={waiting ? T.voice.batchPlayWaitingAria : T.voice.batchAria}
          onClick={() =>
            waiting
              ? cancelWaiting()
              : batchPlaying
                ? player.stop()
                : generating
                  ? startWaiting()
                  : player.playQueue(sequenceItems)
          }
        >
          {waiting
            ? `⏳ ${T.voice.playAfterGeneration}（${playableCount}/${batch.total_count}）`
            : batchPlaying
              ? <><StopGlyph />{T.voice.batchStop}</>
              : <><PlayGlyph />{T.voice.batchPlay}（{playableCount}/{batch.total_count}）</>}
        </button>
      )}
      {generatable && (
        <button
          type="button"
          className="rounded-full px-3 py-1 text-xs font-bold disabled:opacity-60"
          style={chipStyle(false)}
          aria-label={T.voice.batchGenerateAria}
          disabled={request.isPending}
          onClick={() => request.mutate()}
        >
          {`🔊 ${T.voice.batchGenerate}`}
        </button>
      )}
      {generating && !waiting && (
        <span className="text-xs" style={{ color: "var(--dim)" }} aria-live="polite">
          {T.voice.generating}
        </span>
      )}
    </div>
  );
}

// ------------------------------------------------------------ 共通部品

function ToggleRow({
  label,
  desc,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  desc?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label
      className={`flex items-start justify-between gap-3 py-2 ${disabled ? "opacity-50" : ""}`}
    >
      <span className="min-w-0">
        <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>
          {label}
        </span>
        {desc && (
          <span className="block text-xs" style={{ color: "var(--dim)" }}>
            {desc}
          </span>
        )}
      </span>
      <input
        type="checkbox"
        className="mt-1 h-5 w-5 shrink-0"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

function SelectRow({
  label,
  desc,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  desc?: string;
  value: string;
  options: { value: string; label: string }[];
  disabled?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <label className={`flex items-center justify-between gap-3 py-2 ${disabled ? "opacity-50" : ""}`}>
      {/* 説明文が長い行でも選択欄が縮んで「シーン分け」が切れないよう、
          左側を伸縮側にして説明文を折り返す。 */}
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>
          {label}
        </span>
        {desc && (
          <span className="block text-xs" style={{ color: "var(--dim)" }}>
            {desc}
          </span>
        )}
      </span>
      <select
        className="max-w-[68%] shrink-0 rounded-full px-3 py-1.5 text-sm"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/**
 * 声ごとの読点・句点の間のスライダー（声の編集欄に置く）。
 * 値はミリ秒で保持し、表示は秒。声の編集欄の保存ボタンで他の
 * 項目と一緒に保存する。範囲はサーバ側スキーマ（FIELDS）から取る。
 */
function PauseSliderRow({
  label,
  ariaLabel,
  desc,
  field,
  valueMs,
  onChange,
  onCommit,
}: {
  label: string;
  ariaLabel: string;
  desc?: string;
  field: typeof FIELDS.updateVoice.comma_pause_ms;
  valueMs: number;
  onChange: (ms: number) => void;
  onCommit?: (ms: number) => void;
}) {
  return (
    <div className="py-2">
      <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
        {label}
      </p>
      {desc && (
        <p className="text-xs" style={{ color: "var(--dim)" }}>
          {desc}
        </p>
      )}
      <input
        {...field}
        type="range"
        className="w-full"
        aria-label={ariaLabel}
        step={50}
        value={valueMs}
        onChange={(e) => onChange(Number(e.target.value))}
        onMouseUp={(e) => onCommit?.(Number(e.currentTarget.value))}
        onTouchEnd={(e) => onCommit?.(Number(e.currentTarget.value))}
        onKeyUp={(e) => onCommit?.(Number(e.currentTarget.value))}
        onBlur={(e) => onCommit?.(Number(e.currentTarget.value))}
      />
    </div>
  );
}

// ------------------------------------------------------------ 全体設定

type VoiceEntry = VoiceSettings["voices"][number];

/**
 * 声の一覧の並び。表示名のあいうえお順
 * （日本語ロケールの照合。キャラ一覧の五十音順と同じ）にし、同名の
 * 場合は識別子順で安定させる。対象は全体設定の声の一覧だけで、
 * 声やSEを選ぶ選択欄の並びは従来通り変えない。
 */
function sortByDisplayName<T extends { id: string; display_name: string }>(
  items: readonly T[],
): T[] {
  return [...items].sort(
    (a, b) =>
      a.display_name.localeCompare(b.display_name, "ja") ||
      a.id.localeCompare(b.id, "ja"),
  );
}

/**
 * SEの一覧の並び。内蔵SE「デフォルト
 * (電子音)」だけはあいうえお順を無視して一番上に置き、残りは
 * 表示名のあいうえお順（同名は識別子順）にする。対象は全体設定の
 * SEの一覧だけで、SEを選ぶ選択欄の並びは従来通り変えない。
 */
function sortSoundEffects<
  T extends { id: string; display_name: string; builtin: boolean },
>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) =>
      Number(b.builtin) - Number(a.builtin) ||
      a.display_name.localeCompare(b.display_name, "ja") ||
      a.id.localeCompare(b.id, "ja"),
  );
}

/**
 * 全体設定の音声ページに置く一覧への入口。
 * 声の一覧とSEの一覧はページ内に並べず、ここからそれぞれ別ウィンドウを
 * 開いて管理する。入口には名前と件数だけを出す。
 */
/**
 * 声一覧の操作（登録・編集・削除）の失敗表示。一覧ウィンドウではなく親（VoiceGlobalSettings）が
 * 持つため、処理中に一覧を閉じても音声設定ページで失敗が分かり、
 * 再度一覧を開いた時も残る。voiceId は操作対象の声（登録は対象が
 * 無いため null）、fromEditForm は編集フォームの保存失敗かどうか
 * （登録・削除の失敗は一覧の下部に出す）。対象を持つのは、声Aの
 * 保存中に声Bの編集を開いた場合に、Aの失敗をBのフォーム内へ
 * 出さないため。エラーの対象と
 * 編集中の声が一致する場合のみフォーム内に出し、一致しない場合は
 * 一覧下部（閉じていれば音声設定ページ側）に出す。成功時の
 * エラー消去も対象が一致する分だけに限る（別の操作の成功で
 * 未確認の失敗表示を消さないため）。
 */
type VoiceListError = {
  message: string;
  voiceId: string | null;
  fromEditForm: boolean;
};

/**
 * SE一覧の操作（追加・名前編集・削除）の失敗表示。声一覧と同じく
 * 親が持ち、対象のSE（seId。追加は対象が無いため null）と
 * 名前編集の失敗かどうか（fromEditForm）を持つ。SEの失敗は
 * 編集欄内ではなく一覧下部に出すため表示位置の判定には使わないが、
 * 別の操作の成功で未確認の失敗表示を消さないための対象判定に使う
 * （への対応で声側と揃えた）。
 */
type SeListError = {
  message: string;
  seId: string | null;
  fromEditForm: boolean;
};

/** 一覧を閉じた後に音声設定ページ側へ出す失敗表示。閉じて消せる。 */
function VoiceListErrorRow({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  return (
    <div className="mt-1 flex items-start justify-between gap-2">
      <p className="min-w-0 text-sm" style={{ color: "var(--danger)" }} role="alert">
        {message}
      </p>
      <button
        type="button"
        className="shrink-0 rounded-full px-2 py-0.5 text-sm font-bold"
        style={{ color: "var(--dim)" }}
        aria-label={T.voice.listErrorDismissAria}
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

function VoiceListEntryRow({
  label,
  count,
  ariaLabel,
  onOpen,
}: {
  label: string;
  count: number;
  ariaLabel: string;
  onOpen: () => void;
}) {
  return (
    <div className="mt-3 flex items-center justify-between gap-3">
      <span className="min-w-0">
        <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>
          {label}
        </span>
        <span className="block text-xs" style={{ color: "var(--dim)" }}>
          {T.voice.voiceListCount(count)}
        </span>
      </span>
      <button
        type="button"
        className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold"
        style={{ background: "var(--surface-alt)", color: "var(--text)" }}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        onClick={onOpen}
      >
        {T.voice.openVoiceList}
      </button>
    </div>
  );
}

/**
 * 声・SEの一覧を管理する別ウィンドウ。
 * 全体設定ウィンドウの上に重ねて開き、声とSEで別々に使う。見出しと
 * 下部の閉じるボタンは固定し、一覧だけをスクロールさせる。下余白は
 * 他のウィンドウと同じく Muse のフッター分を避ける（sheet-overlay）。
 */
function VoiceListSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const backdropClose = useBackdropClose(onClose);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{ zIndex: 60 }}
      {...backdropClose}
    >
      <div
        className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <div className="shrink-0">
          <SheetHeader title={title} closeAria={T.common.close} onClose={onClose} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          {children}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="mt-4 w-full shrink-0 rounded-full px-4 py-2.5 font-bold"
          style={{
            background: "var(--surface)",
            color: "var(--text)",
            border: "1px solid var(--border)",
          }}
        >
          {T.common.close}
        </button>
      </div>
    </div>
  );
}

/**
 * 声の選択欄での不足表示。声ファイルが無い声は
 * 「声ファイルがありません」と出す。
 */
function voiceOptionLabel(v: { display_name: string; available: boolean }): string {
  return v.available ? v.display_name : `${v.display_name}（${T.voice.voiceUnavailable}）`;
}

/**
 * 声の設定編集。表示名・ファイル名・
 * 声の説明・seed・読点／句点の間を変更できる。間は声ごとに設定し、
 * キャラ毎には設定できない。声自体に種類や性別感の設定は無く、
 * 声の説明が特徴の正本。id は識別子として変更せず表示だけする
 * （表示名を変えても Muse は id で識別できる）。
 */
type VoiceEditDraft = {
  displayName: string;
  fileName: string;
  caption: string;
  seed: string;
  commaPauseMs: number;
  periodPauseMs: number;
};

function voiceEditDraftFrom(voice: VoiceEntry): VoiceEditDraft {
  return {
    displayName: voice.display_name,
    fileName: voice.file_name,
    caption: voice.caption,
    seed: voice.seed == null ? "" : String(voice.seed),
    commaPauseMs: voice.comma_pause_ms,
    periodPauseMs: voice.period_pause_ms,
  };
}

function sameVoiceEditDraft(a: VoiceEditDraft, b: VoiceEditDraft): boolean {
  return (
    a.displayName === b.displayName &&
    a.fileName === b.fileName &&
    a.caption === b.caption &&
    a.seed === b.seed &&
    a.commaPauseMs === b.commaPauseMs &&
    a.periodPauseMs === b.periodPauseMs
  );
}

function VoiceEditForm({
  voice,
  draft,
  onDraftChange,
  error,
  onError,
  onSaveSuccess,
  onCancel,
}: {
  voice: VoiceEntry;
  /**
   * 入力途中の下書き。フォームではなく一覧（VoicesSection）が声ごとに
   * 持つため、保存中に別の声の編集へ移って戻ってきても入力が消えない。
   */
  draft: VoiceEditDraft;
  onDraftChange: (draft: VoiceEditDraft) => void;
  /** 親（VoiceGlobalSettings）が持つ失敗表示。一覧を閉じても残る。 */
  error: string;
  onError: (message: string) => void;
  /** 保存成功時。閉じるかどうか・下書きを消すかどうかは親が判定する。 */
  onSaveSuccess: (submitted: VoiceEditDraft) => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const { displayName, fileName, caption, seed, commaPauseMs, periodPauseMs } =
    draft;
  const update = (patch: Partial<VoiceEditDraft>) =>
    onDraftChange({ ...draft, ...patch });
  const save = useMutation({
    mutationFn: (submitted: VoiceEditDraft) =>
      api.updateVoice({
        id: voice.id,
        display_name: submitted.displayName.trim(),
        file_name: submitted.fileName.trim(),
        caption: submitted.caption.trim(),
        seed: submitted.seed.trim() === "" ? null : Number(submitted.seed),
        comma_pause_ms: submitted.commaPauseMs,
        period_pause_ms: submitted.periodPauseMs,
      }),
    onSuccess: (_data, submitted) => {
      onError("");
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["character-voice"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
      onSaveSuccess(submitted);
    },
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const seedValid = seed.trim() === "" || /^\d+$/.test(seed.trim());
  const inputClass = "mt-1 w-full rounded-2xl px-3 py-2 text-sm";
  const inputStyle = { background: "var(--surface)", color: "var(--text)" };
  const labelClass = "block py-1 text-sm font-bold";
  return (
    <div className="mt-2 flex flex-col gap-1">
      <p className="text-xs break-all" style={{ color: "var(--dim)" }}>
        {T.voice.voiceIdLabel(voice.id)}
      </p>
      <label className={labelClass} style={{ color: "var(--text)" }}>
        {T.voice.registerName}
        <input
          {...FIELDS.updateVoice.display_name}
          className={inputClass}
          style={inputStyle}
          value={displayName}
          onChange={(e) => update({ displayName: e.target.value })}
        />
      </label>
      <label className={labelClass} style={{ color: "var(--text)" }}>
        {T.voice.registerFile}
        <input
          {...FIELDS.updateVoice.file_name}
          className={inputClass}
          style={inputStyle}
          value={fileName}
          onChange={(e) => update({ fileName: e.target.value })}
        />
      </label>
      <label className={labelClass} style={{ color: "var(--text)" }}>
        {T.voice.voiceCaption}
        <textarea
          {...FIELDS.updateVoice.caption}
          className={inputClass}
          style={inputStyle}
          rows={2}
          placeholder={T.voice.voiceCaptionPlaceholder}
          value={caption}
          onChange={(e) => update({ caption: e.target.value })}
        />
      </label>
      <label className={labelClass} style={{ color: "var(--text)" }}>
        {T.voice.voiceSeed}
        <input
          {...FIELDS.updateVoice.seed}
          className={inputClass}
          style={inputStyle}
          inputMode="numeric"
          value={seed}
          onChange={(e) => update({ seed: e.target.value })}
        />
      </label>
      {/* 読点・句点の間。声ごとに設定し、
          次に生成する音声から反映される。生成済み音声は作り直さない。
          小説側は対象外。 */}
      <PauseSliderRow
        label={T.voice.commaPause((commaPauseMs / 1000).toFixed(2))}
        ariaLabel={T.voice.commaPauseAria}
        field={FIELDS.updateVoice.comma_pause_ms}
        valueMs={commaPauseMs}
        onChange={(v) => update({ commaPauseMs: v })}
      />
      <PauseSliderRow
        label={T.voice.periodPause((periodPauseMs / 1000).toFixed(2))}
        ariaLabel={T.voice.periodPauseAria}
        desc={T.voice.pauseDesc}
        field={FIELDS.updateVoice.period_pause_ms}
        valueMs={periodPauseMs}
        onChange={(v) => update({ periodPauseMs: v })}
      />
      {error && (
        <p className="text-sm" style={{ color: "var(--danger)" }} role="alert">
          {error}
        </p>
      )}
      <div className="mt-1 flex gap-2">
        <button
          type="button"
          className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
          style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          disabled={
            !displayName.trim() ||
            !fileName.trim() ||
            !seedValid ||
            save.isPending
          }
          onClick={() => save.mutate(draft)}
        >
          {T.common.save}
        </button>
        <button
          type="button"
          className="rounded-full px-4 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface)", color: "var(--text)" }}
          onClick={onCancel}
        >
          {T.common.cancel}
        </button>
      </div>
    </div>
  );
}

type VoiceRoleEntry = VoiceSettings["voice_roles"][number];

/**
 * モブ・ナレーター枠の設定編集画面。
 * キャラの音声設定と同じく、使う声・話し方・速さ・感情付けを
 * 枠ごとに指定できる。速さの既定は1.30、感情付けの「全体に従う」は
 * 全体設定の感情付けを使う。
 * 下余白は音声設定の各ウィンドウ共通で Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照）。
 */
function VoiceRoleEditSheet({
  data,
  role,
  purpose,
  label,
  onClose,
  onError,
}: {
  data: VoiceSettings;
  role: VoiceRoleEntry | null;
  purpose: VoiceRoleEntry["purpose"];
  label: string;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const backdropClose = useBackdropClose(onClose);
  const queryClient = useQueryClient();
  const [voiceId, setVoiceId] = useState(role?.voice_id ?? "");
  const [style, setStyle] = useState(role?.style ?? "");
  const [speed, setSpeed] = useState(role?.speed ?? 1.3);
  const [emotion, setEmotion] = useState<VoiceRoleEntry["emotion"]>(
    role?.emotion ?? "inherit",
  );
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: () =>
      api.saveVoiceRole({
        ...(role ? { id: role.id } : {}),
        purpose,
        voice_id: voiceId,
        style,
        speed,
        emotion,
      }),
    onSuccess: () => {
      onError("");
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
      onClose();
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const emotionLabel = (level: VoiceSettings["emotion_level"]) =>
    level === "off"
      ? T.voice.emotionOff
      : level === "weak"
        ? T.voice.emotionWeak
        : T.voice.emotionStandard;
  const selectedVoice = data.voices.find((v) => v.id === voiceId);
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.voice.roleSettingsTitle(label)}
      {...backdropClose}
    >
      <div
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <SheetHeader
          title={T.voice.roleSettingsTitle(label)}
          closeAria={T.common.close}
          onClose={onClose}
        />
        <div className="mt-2">
          <SelectRow
            label={T.voice.voiceAssign}
            value={voiceId}
            options={[
              { value: "", label: T.voice.roleVoiceUnset },
              ...data.voices.map((v) => ({
                value: v.id,
                label: voiceOptionLabel(v),
              })),
            ]}
            onChange={setVoiceId}
          />
          {selectedVoice?.caption && (
            <p className="py-1 text-xs" style={{ color: "var(--dim)" }}>
              {selectedVoice.caption}
            </p>
          )}
          <div className="py-2">
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.voice.styleLabel}
            </p>
            <input
              {...FIELDS.saveVoiceRole.style}
              className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              aria-label={T.voice.styleLabel}
              placeholder={T.voice.stylePlaceholder}
              value={style}
              onChange={(e) => setStyle(e.target.value)}
            />
          </div>
          <div className="py-2">
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.voice.speedLabel}: {speed.toFixed(2)}
            </p>
            <input
              type="range"
              className="w-full"
              aria-label={T.voice.speedLabel}
              min={0.7}
              max={1.4}
              step={0.05}
              value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))}
            />
          </div>
          <SelectRow
            label={T.voice.emotion}
            value={emotion}
            options={[
              {
                value: "inherit",
                label: T.voice.roleEmotionInherit(emotionLabel(data.emotion_level)),
              },
              { value: "off", label: T.voice.emotionOff },
              { value: "weak", label: T.voice.emotionWeak },
              { value: "standard", label: T.voice.emotionStandard },
            ]}
            onChange={(v) => setEmotion(v as VoiceRoleEntry["emotion"])}
          />
        </div>
        {error && (
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {error}
          </p>
        )}
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            className="rounded-full px-5 py-2 text-sm font-bold disabled:opacity-60"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
            disabled={save.isPending}
            onClick={() => save.mutate()}
          >
            {T.common.save}
          </button>
          <button
            type="button"
            className="rounded-full px-5 py-2 text-sm font-bold"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            onClick={onClose}
          >
            {T.common.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 自分の声。モブ・ナレーターの一つ上に置く。
 * ON/OFFと使う声を全体設定で指定し、話し方・速さ・感情付けは
 * モブ・ナレーター枠と同じ編集画面で指定する。ONの時は自分で打った
 * テキストも生成して読み上げられ、各チャットの音声設定では全体に
 * 従うか個別の声へ変更するかを選べる。なりきり発言は対象外で、
 * なりきったキャラの音声設定で生成・再生する。
 */
function SelfVoiceSection({
  data,
  onToggle,
  togglePending,
  onError,
}: {
  data: VoiceSettings;
  onToggle: (enabled: boolean) => void;
  togglePending: boolean;
  onError: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const role = data.voice_roles.find((r) => r.purpose === "self") ?? null;
  const saveRole = useMutation({
    mutationFn: (args: Parameters<typeof api.saveVoiceRole>[0]) => api.saveVoiceRole(args),
    onSuccess: () => {
      onError("");
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
    },
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const emotionSummary = role
    ? role.emotion === "inherit"
      ? T.voice.roleEmotionInherit(
          data.emotion_level === "off"
            ? T.voice.emotionOff
            : data.emotion_level === "weak"
              ? T.voice.emotionWeak
              : T.voice.emotionStandard,
        )
      : role.emotion === "off"
        ? T.voice.emotionOff
        : role.emotion === "weak"
          ? T.voice.emotionWeak
          : T.voice.emotionStandard
    : "";
  return (
    <>
      {/* 見出し「自分のテキスト」はトグル名と重複するため置かず、
          説明文はトグルの説明として出す。 */}
      <ToggleRow
        label={T.voice.selfVoiceEnabled}
        desc={T.voice.selfVoiceDesc}
        checked={data.self_voice_enabled}
        disabled={togglePending}
        onChange={onToggle}
      />
      {data.self_voice_enabled && (
        <ul className="mt-1 flex flex-col gap-1">
          <li className="rounded-2xl px-3 py-2" style={{ background: "var(--surface-alt)" }}>
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-sm font-bold" style={{ color: "var(--text)" }}>
                {T.voice.selfVoiceUse}
              </span>
              <span className="flex min-w-0 items-center gap-1">
                <select
                  className="min-w-0 max-w-full rounded-full px-3 py-1.5 text-sm"
                  style={{ background: "var(--surface)", color: "var(--text)" }}
                  aria-label={T.voice.roleVoiceAria(T.voice.selfVoice)}
                  value={role?.voice_id ?? ""}
                  disabled={saveRole.isPending}
                  onChange={(e) =>
                    saveRole.mutate({
                      ...(role ? { id: role.id } : {}),
                      purpose: "self",
                      voice_id: e.target.value,
                    })
                  }
                >
                  <option value="">{T.voice.roleVoiceUnset}</option>
                  {data.voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {voiceOptionLabel(v)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold"
                  style={{ color: "var(--text)" }}
                  aria-label={T.voice.roleSettingsAria(T.voice.selfVoice)}
                  onClick={() => setEditing(true)}
                >
                  {T.voice.roleSettings}
                </button>
              </span>
            </div>
            {role?.voice_caption && (
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                {role.voice_caption}
              </p>
            )}
            {role && (
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                {T.voice.speedLabel}: {role.speed.toFixed(2)}・{T.voice.emotion}: {emotionSummary}
                {role.style ? `・${role.style}` : ""}
              </p>
            )}
          </li>
        </ul>
      )}
      {editing && (
        <VoiceRoleEditSheet
          key={role?.id ?? "self"}
          data={data}
          role={role}
          purpose="self"
          label={T.voice.selfVoice}
          onClose={() => setEditing(false)}
          onError={onError}
        />
      )}
    </>
  );
}

/**
 * モブ・ナレーターの声。声自体に種類や
 * 性別感の設定は無く、別枠の役割ごとに使う声を選ぶ。特徴の
 * 選択肢は作らず、選んだ声の説明文を参照表示する（特徴の正本は
 * 声の説明で、使い分けはそれを読んで判断する）。ナレーターは
 * 1枠だけ。モブは枠を増やせる。未設定キャラ用の枠は無い
 * （未設定のキャラは読み上げを生成しないため）。
 * 音声設定画面では「細かい設定」の枠内に、自分のテキストの下に置く。
 * 話し方・速さ・感情付けは枠ごとの編集画面（「設定」）で指定する。
 */
function VoiceRolesSection({
  data,
  onError,
}: {
  data: VoiceSettings;
  onError: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{
    role: VoiceRoleEntry | null;
    purpose: VoiceRoleEntry["purpose"];
    label: string;
  } | null>(null);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
    void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
  };
  const saveRole = useMutation({
    mutationFn: (args: Parameters<typeof api.saveVoiceRole>[0]) => api.saveVoiceRole(args),
    onSuccess: () => {
      onError("");
      invalidate();
    },
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const deleteRole = useMutation({
    mutationFn: (id: string) => api.deleteVoiceRole({ id }),
    onSuccess: invalidate,
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const purposeLabel = (purpose: VoiceRoleEntry["purpose"]) =>
    purpose === "mob" ? T.voice.roleMob : T.voice.roleNarrator;
  const voiceOptions = data.voices.map((v) => ({
    value: v.id,
    label: voiceOptionLabel(v),
  }));
  const emotionSummary = (role: VoiceRoleEntry) =>
    role.emotion === "inherit"
      ? T.voice.roleEmotionInherit(
          data.emotion_level === "off"
            ? T.voice.emotionOff
            : data.emotion_level === "weak"
              ? T.voice.emotionWeak
              : T.voice.emotionStandard,
        )
      : role.emotion === "off"
        ? T.voice.emotionOff
        : role.emotion === "weak"
          ? T.voice.emotionWeak
          : T.voice.emotionStandard;
  const renderSlot = (role: VoiceRoleEntry | null, purpose: VoiceRoleEntry["purpose"], label: string) => (
    <li
      key={role?.id ?? purpose}
      className="rounded-2xl px-3 py-2"
      style={{ background: "var(--surface-alt)" }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-sm font-bold" style={{ color: "var(--text)" }}>
          {label}
        </span>
        <span className="flex min-w-0 items-center gap-1">
          <select
            className="min-w-0 max-w-full rounded-full px-3 py-1.5 text-sm"
            style={{ background: "var(--surface)", color: "var(--text)" }}
            aria-label={T.voice.roleVoiceAria(label)}
            value={role?.voice_id ?? ""}
            disabled={saveRole.isPending}
            onChange={(e) =>
              saveRole.mutate({
                ...(role ? { id: role.id } : {}),
                purpose,
                voice_id: e.target.value,
              })
            }
          >
            <option value="">{T.voice.roleVoiceUnset}</option>
            {voiceOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold"
            style={{ color: "var(--text)" }}
            aria-label={T.voice.roleSettingsAria(label)}
            onClick={() => setEditing({ role, purpose, label })}
          >
            {T.voice.roleSettings}
          </button>
          {role && purpose !== "narrator" && (
            <button
              type="button"
              className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-bold"
              style={{ color: "var(--danger)" }}
              aria-label={T.voice.deleteRoleAria(label)}
              disabled={deleteRole.isPending}
              onClick={() => deleteRole.mutate(role.id)}
            >
              {T.voice.deleteVoice}
            </button>
          )}
        </span>
      </div>
      {role?.voice_caption && (
        <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
          {role.voice_caption}
        </p>
      )}
      {role && (
        <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
          {T.voice.speedLabel}: {role.speed.toFixed(2)}・{T.voice.emotion}:{" "}
          {emotionSummary(role)}
          {role.style ? `・${role.style}` : ""}
        </p>
      )}
    </li>
  );
  const narrator = data.voice_roles.find((r) => r.purpose === "narrator") ?? null;
  const mobRoles = data.voice_roles.filter((r) => r.purpose === "mob");
  return (
    <>
      <h4 className="mt-3 text-sm font-bold" style={{ color: "var(--text)" }}>
        {T.voice.rolesHeading}
      </h4>
      <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
        {T.voice.rolesDesc}
      </p>
      <ul className="mt-1 flex flex-col gap-1">
        {renderSlot(narrator, "narrator", purposeLabel("narrator"))}
        {mobRoles.map((role, i) =>
          renderSlot(role, "mob", `${purposeLabel("mob")}${i + 1}`),
        )}
      </ul>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          disabled={saveRole.isPending}
          onClick={() => saveRole.mutate({ purpose: "mob", voice_id: "" })}
        >
          {T.voice.addRoleMob}
        </button>
      </div>
      {editing && (
        <VoiceRoleEditSheet
          key={editing.role?.id ?? editing.purpose}
          data={data}
          role={editing.role}
          purpose={editing.purpose}
          label={editing.label}
          onClose={() => setEditing(null)}
          onError={onError}
        />
      )}
    </>
  );
}


type SoundEffectEntry = VoiceSettings["sound_effects"][number];

// ------------------------------------------------------------ SE取り込み編集
// SEを取り込む時のトリミングとピッチ変更。
// 選んだファイルをブラウザでデコードし、波形で取り込む範囲を決め、
// ピッチ（半音単位）を変えてから追加できる。調整した場合は調整結果を
// WAVに書き出して取り込むため、再生側は従来通りでよい。ピッチは
// 再生速度の変更として効く（上げると短く、下げると長くなる）。
// 調整しなければ元のファイルのまま取り込む。

/** 秒数の表示。短いSEではミリ秒まで見せる。 */
function fmtSeSec(sec: number, duration: number): string {
  return sec.toFixed(duration < 5 ? 3 : 2);
}

function arrayBufferToBase64(bytes: ArrayBuffer): string {
  return bytesToBase64(new Uint8Array(bytes));
}

/** AudioBuffer を16ビットPCMのWAVへ書き出す。 */
function encodeWav(buffer: AudioBuffer): Blob {
  const channels = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const frames = buffer.length;
  const bytesPerFrame = channels * 2;
  const out = new ArrayBuffer(44 + frames * bytesPerFrame);
  const view = new DataView(out);
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + frames * bytesPerFrame, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerFrame, true);
  view.setUint16(32, bytesPerFrame, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, frames * bytesPerFrame, true);
  const channelData = Array.from({ length: channels }, (_, c) =>
    buffer.getChannelData(c),
  );
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const sample = Math.max(-1, Math.min(1, channelData[c]?.[i] ?? 0));
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([out], { type: "audio/wav" });
}

/** トリミングとピッチを適用した結果をWAVで書き出す。 */
async function renderEditedSe(
  buffer: AudioBuffer,
  start: number,
  end: number,
  pitchSemitones: number,
): Promise<Blob> {
  const rate = 2 ** (pitchSemitones / 12);
  const sampleRate = buffer.sampleRate;
  const channels = Math.min(2, buffer.numberOfChannels);
  const length = Math.max(1, Math.ceil(((end - start) / rate) * sampleRate));
  const offline = new OfflineAudioContext(channels, length, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  source.connect(offline.destination);
  // 終了位置はオフライン描画の長さで切る（duration 引数は
  // playbackRate との兼ね合いで解釈が割れるため使わない）。
  source.start(0, start);
  return encodeWav(await offline.startRendering());
}

/**
 * SE取り込み時のトリミング・ピッチ調整。波形のドラッグでも
 * スライダーでも範囲を決められ、調整結果を再生して確認できる。
 */
function SeImportEditor({
  buffer,
  start,
  end,
  pitch,
  onRange,
  onPitch,
  onPreviewStart,
}: {
  buffer: AudioBuffer;
  start: number;
  end: number;
  pitch: number;
  onRange: (start: number, end: number) => void;
  onPitch: (pitch: number) => void;
  /** プレビュー開始時に全体の再生器を止めるための通知。 */
  onPreviewStart: () => void;
}) {
  const duration = buffer.duration;
  const step = duration > 10 ? 0.05 : duration > 2 ? 0.01 : 0.001;
  const minLength = Math.max(0.01, step);
  const rate = 2 ** (pitch / 12);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragAnchorRef = useRef<number | null>(null);
  const previewCtxRef = useRef<AudioContext | null>(null);
  const previewSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const stopPreview = useCallback(() => {
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    if (previewSourceRef.current) {
      try {
        previewSourceRef.current.stop();
      } catch {
        // 鳴り終わった音源は止められないが問題ない。
      }
      previewSourceRef.current.disconnect();
      previewSourceRef.current = null;
    }
    setPreviewing(false);
  }, []);
  // 調整を変えたら古い調整のプレビューは止める。画面を離れた時も止める。
  useEffect(() => stopPreview, [buffer, start, end, pitch, stopPreview]);

  // 波形。取り込む範囲はアクセント色、範囲外は薄く描く。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    const style = getComputedStyle(canvas);
    const accent = style.getPropertyValue("--accent").trim() || "#2a6baa";
    const dim = style.getPropertyValue("--dim").trim() || "#888888";
    ctx.clearRect(0, 0, width, height);
    const startX = (start / duration) * width;
    const endX = (end / duration) * width;
    ctx.globalAlpha = 0.12;
    ctx.fillStyle = accent;
    ctx.fillRect(startX, 0, Math.max(1, endX - startX), height);
    const data = buffer.getChannelData(0);
    const framesPerColumn = Math.max(1, Math.floor(data.length / width));
    for (let x = 0; x < width; x++) {
      let peak = 0;
      const from = x * framesPerColumn;
      const to = Math.min(data.length, from + framesPerColumn);
      // 長いファイルでは全サンプルを見ずに間引く（描画を軽くする）。
      const stride = Math.max(1, Math.floor((to - from) / 64));
      for (let i = from; i < to; i += stride) {
        const v = Math.abs(data[i] ?? 0);
        if (v > peak) peak = v;
      }
      const barHeight = Math.max(2, peak * (height - 4));
      const inRange = x >= startX && x <= endX;
      ctx.globalAlpha = inRange ? 1 : 0.4;
      ctx.fillStyle = inRange ? accent : dim;
      ctx.fillRect(x, (height - barHeight) / 2, 1, barHeight);
    }
    ctx.globalAlpha = 1;
  }, [buffer, start, end, duration]);

  const ratioAt = (e: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  };
  const applyDrag = (ratio: number) => {
    const anchor = dragAnchorRef.current;
    if (anchor === null) return;
    const a = anchor * duration;
    const b = ratio * duration;
    let nextStart = Math.min(a, b);
    let nextEnd = Math.max(a, b);
    if (nextEnd - nextStart < minLength) {
      nextEnd = Math.min(duration, nextStart + minLength);
      nextStart = Math.max(0, nextEnd - minLength);
    }
    onRange(nextStart, nextEnd);
  };

  const togglePreview = () => {
    if (previewing) {
      stopPreview();
      return;
    }
    onPreviewStart();
    const ctx =
      previewCtxRef.current ??
      new (window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext)();
    previewCtxRef.current = ctx;
    void ctx.resume().catch(() => undefined);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.connect(ctx.destination);
    const playSec = (end - start) / rate;
    source.start(0, start);
    source.stop(ctx.currentTime + playSec);
    previewSourceRef.current = source;
    setPreviewing(true);
    previewTimerRef.current = window.setTimeout(stopPreview, playSec * 1000 + 80);
  };

  const pitchLabel = pitch > 0 ? `+${pitch}` : `${pitch}`;
  return (
    <div
      className="rounded-2xl p-3"
      style={{ background: "var(--surface)", color: "var(--text)" }}
    >
      <p className="text-sm font-bold">{T.voice.seEditHeading}</p>
      <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
        {T.voice.seEditDesc}
      </p>
      <canvas
        ref={canvasRef}
        width={720}
        height={128}
        role="img"
        aria-label={T.voice.seWaveformAria}
        className="mt-2 h-16 w-full touch-none rounded-xl"
        style={{ background: "var(--surface-alt)" }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragAnchorRef.current = ratioAt(e);
          applyDrag(ratioAt(e));
        }}
        onPointerMove={(e) => {
          if (dragAnchorRef.current !== null) applyDrag(ratioAt(e));
        }}
        onPointerUp={() => {
          dragAnchorRef.current = null;
        }}
        onPointerCancel={() => {
          dragAnchorRef.current = null;
        }}
      />
      <div className="mt-2">
        <p className="text-sm font-bold">
          {T.voice.seTrimStart(fmtSeSec(start, duration))}
        </p>
        <input
          type="range"
          className="w-full"
          aria-label={T.voice.seTrimStartAria}
          min={0}
          max={duration}
          step={step}
          value={start}
          onChange={(e) =>
            onRange(Math.min(Number(e.target.value), end - minLength), end)
          }
        />
      </div>
      <div>
        <p className="text-sm font-bold">
          {T.voice.seTrimEnd(fmtSeSec(end, duration))}
        </p>
        <input
          type="range"
          className="w-full"
          aria-label={T.voice.seTrimEndAria}
          min={0}
          max={duration}
          step={step}
          value={end}
          onChange={(e) =>
            onRange(start, Math.max(Number(e.target.value), start + minLength))
          }
        />
      </div>
      <div>
        <p className="text-sm font-bold">{T.voice.sePitch(pitchLabel)}</p>
        <input
          type="range"
          className="w-full"
          aria-label={T.voice.sePitchAria}
          min={-12}
          max={12}
          step={0.5}
          value={pitch}
          onChange={(e) => onPitch(Number(e.target.value))}
        />
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="rounded-full px-4 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          aria-label={T.voice.seEditPreviewAria}
          onClick={togglePreview}
        >
          {previewing ? <><StopGlyph />{T.voice.stop}</> : <><PlayGlyph />{T.voice.seEditPreview}</>}
        </button>
        <button
          type="button"
          className="rounded-full px-4 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          onClick={() => {
            onRange(0, duration);
            onPitch(0);
          }}
        >
          {T.voice.seEditReset}
        </button>
        <span className="text-xs" style={{ color: "var(--dim)" }}>
          {T.voice.seResultDuration(fmtSeSec((end - start) / rate, duration))}
        </span>
      </div>
    </div>
  );
}

/**
 * SEの一覧と追加。全体設定の音声ページから
 * 開くSE専用の別ウィンドウの中身で、声の一覧とは分けて管理する。
 * 並びは表示名のあいうえお順。キャラの
 * 音声設定でSE再生モードを選ぶと、読み上げの代わりにここで追加した
 * SEを再生する。音声生成ツールが無い環境でも、全体OFFの間でも
 * 追加・試聴できる。失敗は親（VoiceGlobalSettings）が持ち、
 * 一覧を閉じた後でも音声設定ページに表示する。
 * 名前編集の入力はSEごとの下書きとして保持し、保存中に別のSEへ移って
 * 戻ってきても消えない。保存が返った時に編集欄を閉じるのは、保存を
 * 始めた編集（同じSE・同じ session）が今も開いていて、送信後に
 * 続けて編集していない場合のみ（声側と同じ扱い）。
 */
function SoundEffectsSection({
  effects,
  error,
  onError,
}: {
  effects: SoundEffectEntry[];
  /** 親（VoiceGlobalSettings）が持つ失敗表示。一覧を閉じても残る。 */
  error: SeListError;
  onError: (message: string, seId?: string | null, fromEditForm?: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  // 取り込み時のトリミング・ピッチ調整。
  // 選んだファイルをデコードできたら調整欄を出し、調整した場合は
  // 調整結果のWAVを取り込む。デコードできない形式はそのまま取り込む。
  const [editBuffer, setEditBuffer] = useState<AudioBuffer | null>(null);
  const [decoding, setDecoding] = useState(false);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(0);
  const [pitch, setPitch] = useState(0);
  const pickTokenRef = useRef(0);
  // 編集中のSEと、その編集を開いた回（session）。声側と同じく、
  // 保存中に別のSEへ移り、再び同じSEを開き直した場合に先の保存成功が
  // 開き直した編集を閉じないよう、閉じる判定はIDと session で行う。
  const [editing, setEditing] = useState<{ id: string; session: number } | null>(
    null,
  );
  const editingId = editing?.id ?? "";
  // SEごとの名前編集の下書き。編集を切り替えても保持し、保存成功で
  // 送信内容と一致している場合だけ消す。
  const [draftNames, setDraftNames] = useState<Record<string, string>>({});
  const draftNamesRef = useRef(draftNames);
  draftNamesRef.current = draftNames;
  const sessionRef = useRef(0);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
    void queryClient.invalidateQueries({ queryKey: ["character-voice"] });
    void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
  };
  const resetImport = () => {
    pickTokenRef.current++;
    setFile(null);
    setEditBuffer(null);
    setDecoding(false);
    setDecodeFailed(false);
    setTrimStart(0);
    setTrimEnd(0);
    setPitch(0);
  };
  const pickFile = (picked: File | null) => {
    resetImport();
    if (!picked) return;
    if (picked.size > 30 * 1024 * 1024) {
      onError(T.voice.seSourceTooLarge);
      return;
    }
    onError("");
    setFile(picked);
    if (!name.trim()) {
      setName(picked.name.replace(/\.[^.]+$/, ""));
    }
    const token = pickTokenRef.current;
    setDecoding(true);
    void (async () => {
      const ctx = new (window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext)();
      try {
        const buffer = await ctx.decodeAudioData(await picked.arrayBuffer());
        if (pickTokenRef.current !== token) return;
        setEditBuffer(buffer);
        setTrimStart(0);
        setTrimEnd(buffer.duration);
        setPitch(0);
      } catch {
        if (pickTokenRef.current === token) setDecodeFailed(true);
      } finally {
        void ctx.close().catch(() => undefined);
        if (pickTokenRef.current === token) setDecoding(false);
      }
    })();
  };
  // 音声の重複再生は追加欄には出さず、既定（重複なし）で追加する。
  // 変更は各SEの編集ボタンから行う。
  const add = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error(T.voice.seAddFailed);
      const edited =
        editBuffer !== null &&
        (pitch !== 0 ||
          trimStart > 0.001 ||
          trimEnd < editBuffer.duration - 0.001);
      if (edited) {
        const blob = await renderEditedSe(editBuffer, trimStart, trimEnd, pitch);
        if (blob.size > 5 * 1024 * 1024) {
          throw new Error(T.voice.seEditedTooLarge);
        }
        return api.addSoundEffect({
          display_name: name.trim(),
          audio_base64: arrayBufferToBase64(await blob.arrayBuffer()),
          mime: "audio/wav",
        });
      }
      return api.addSoundEffect({
        display_name: name.trim(),
        audio_base64: (await fileToBase64(file)).dataBase64,
        mime: file.type || "audio/mpeg",
      });
    },
    onSuccess: () => {
      onError("");
      setName("");
      resetImport();
      invalidate();
    },
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.seAddFailed),
  });
  const update = useMutation({
    mutationFn: (args: { id: string; display_name: string; session: number }) =>
      api.updateSoundEffect({ id: args.id, display_name: args.display_name }),
    onSuccess: (_data, args) => {
      onError("", args.id, true);
      // 保存後に続けて編集した分がある場合は、下書きも編集欄も残す。
      const current = draftNamesRef.current[args.id];
      if (current !== undefined && current.trim() === args.display_name) {
        setDraftNames((prev) => {
          const next = { ...prev };
          delete next[args.id];
          return next;
        });
        // 閉じるのは保存を始めた編集が今も開いている場合のみ。
        setEditing((prev) =>
          prev?.id === args.id && prev.session === args.session ? null : prev,
        );
      }
      invalidate();
    },
    onError: (e, args) =>
      onError(
        e instanceof Error && e.message ? e.message : T.voice.saveFailed,
        args.id,
        true,
      ),
  });
  // 音声の重複再生はSEごとに保存する（内蔵SEも変更できる）。
  const updateOverlap = useMutation({
    mutationFn: (args: { id: string; overlap: boolean }) =>
      api.updateSoundEffect({ id: args.id, overlap: args.overlap }),
    onSuccess: (_data, args) => {
      onError("", args.id);
      invalidate();
    },
    onError: (e, args) =>
      onError(
        e instanceof Error && e.message ? e.message : T.voice.saveFailed,
        args.id,
      ),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteSoundEffect({ id }),
    onSuccess: (_data, id) => {
      onError("", id);
      setDraftNames((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setEditing((prev) => (prev?.id === id ? null : prev));
      invalidate();
    },
    onError: (e, id) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed, id),
  });
  const sortedEffects = sortSoundEffects(effects);
  return (
    <div
      className="mt-2 rounded-3xl p-3"
      style={{ background: "var(--surface-alt)" }}
    >
      <p className="text-xs" style={{ color: "var(--dim)" }}>
        {T.voice.seDesc}
      </p>
      {sortedEffects.length === 0 && (
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          {T.voice.seEmpty}
        </p>
      )}
      <ul className="mt-2 flex flex-col gap-1">
        {sortedEffects.map((se) => {
          const key = `se:${se.id}`;
          const isPlaying = player.currentKey === key && player.playing;
          const editName = draftNames[se.id] ?? se.display_name;
          return (
            <li
              key={se.id}
              className="rounded-2xl px-3 py-2 text-sm"
              style={{ background: "var(--surface)", color: "var(--text)" }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 font-bold break-all">{se.display_name}</span>
                <span className="flex shrink-0 items-center gap-1">
                  {se.url && (
                    <button
                      type="button"
                      className="rounded-full px-2.5 py-0.5 text-xs font-bold"
                      style={{ color: "var(--text)" }}
                      aria-label={T.voice.sePlayAria(se.display_name)}
                      onClick={() =>
                        player.toggle(key, se.url!, { count: 1, intervalMs: 0 })
                      }
                    >
                      {isPlaying ? <><StopGlyph />{T.voice.stop}</> : <><PlayGlyph />{T.voice.play}</>}
                    </button>
                  )}
                  {/* 音声の重複再生は編集ボタンを押した時だけ出す。
                      内蔵SE「デフォルト(電子音)」も重複再生の変更用に
                      編集ボタンを出すが、名前の編集と削除はできない。 */}
                  <button
                    type="button"
                    className="rounded-full px-2.5 py-0.5 text-xs font-bold"
                    style={{ color: "var(--text)" }}
                    aria-label={T.voice.seEditAria(se.display_name)}
                    aria-expanded={editingId === se.id}
                    onClick={() => {
                      if (editingId === se.id) {
                        setEditing(null);
                        return;
                      }
                      if (!se.builtin) {
                        setDraftNames((prev) =>
                          prev[se.id] !== undefined
                            ? prev
                            : { ...prev, [se.id]: se.display_name },
                        );
                      }
                      sessionRef.current += 1;
                      setEditing({ id: se.id, session: sessionRef.current });
                    }}
                  >
                    {T.voice.editVoice}
                  </button>
                  {!se.builtin && (
                  <button
                    type="button"
                    className="rounded-full px-2.5 py-0.5 text-xs font-bold"
                    style={{ color: "var(--danger)" }}
                    aria-label={T.voice.seDeleteAria(se.display_name)}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(se.id)}
                  >
                    {T.voice.deleteVoice}
                  </button>
                  )}
                </span>
              </div>
              {editingId === se.id && (
              <div className="mt-2 flex flex-col gap-2">
              <label className="flex items-center justify-between gap-3">
                <span className="text-xs font-bold" style={{ color: "var(--text)" }}>
                  {T.voice.seOverlap}
                </span>
                <select
                  className="shrink-0 rounded-full px-3 py-1 text-xs"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  aria-label={T.voice.seOverlapAria(se.display_name)}
                  value={se.overlap ? "on" : "off"}
                  disabled={
                    updateOverlap.isPending &&
                    updateOverlap.variables?.id === se.id
                  }
                  onChange={(e) =>
                    updateOverlap.mutate({
                      id: se.id,
                      overlap: e.target.value === "on",
                    })
                  }
                >
                  <option value="on">{T.voice.seOverlapOn}</option>
                  <option value="off">{T.voice.seOverlapOff}</option>
                </select>
              </label>
              {!se.builtin && (
                <div className="flex items-center gap-2">
                  <input
                    {...FIELDS.updateSoundEffect.display_name}
                    className="min-w-0 flex-1 rounded-full px-3 py-1.5 text-sm"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    aria-label={T.voice.seName}
                    value={editName}
                    onChange={(e) =>
                      setDraftNames((prev) => ({
                        ...prev,
                        [se.id]: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                    style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
                    disabled={!editName.trim() || update.isPending}
                    onClick={() =>
                      update.mutate({
                        id: se.id,
                        display_name: editName.trim(),
                        session: editing?.session ?? 0,
                      })
                    }
                  >
                    {T.common.save}
                  </button>
                </div>
              )}
              </div>
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-3 flex flex-col gap-2">
        <div>
          <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
            {T.voice.seFileLabel}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <label
              className="cursor-pointer rounded-full px-4 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface)", color: "var(--text)" }}
            >
              {T.voice.seFileChoose}
              <input
                type="file"
                accept="audio/*,.mp3,.wav,.m4a,.aac,.ogg"
                aria-label={T.voice.seFileChoose}
                className="hidden"
                onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
              />
            </label>
            {file && (
              <span className="min-w-0 text-xs break-all" style={{ color: "var(--dim)" }}>
                {file.name}
              </span>
            )}
          </div>
        </div>
        {file && decoding && (
          <p className="text-xs" style={{ color: "var(--dim)" }} aria-live="polite">
            {T.voice.seDecoding}
          </p>
        )}
        {file && decodeFailed && (
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            {T.voice.seDecodeFailed}
          </p>
        )}
        {file && editBuffer && (
          <SeImportEditor
            buffer={editBuffer}
            start={trimStart}
            end={trimEnd}
            pitch={pitch}
            onRange={(s, e) => {
              setTrimStart(s);
              setTrimEnd(e);
            }}
            onPitch={setPitch}
            onPreviewStart={() => player.stop()}
          />
        )}
        <input
          {...FIELDS.addSoundEffect.display_name}
          className="rounded-2xl px-3 py-2 text-sm"
          style={{ background: "var(--surface)", color: "var(--text)" }}
          placeholder={T.voice.seName}
          aria-label={T.voice.seName}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <div>
          <button
            type="button"
            className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
            style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
            disabled={!file || !name.trim() || add.isPending || decoding}
            onClick={() => add.mutate()}
          >
            {T.voice.seAdd}
          </button>
        </div>
      </div>
      {error.message && (
        <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
          {error.message}
        </p>
      )}
    </div>
  );
}

/**
 * 声の一覧と登録。全体設定の音声ページから
 * 開く声専用の別ウィンドウの中身で、SEの一覧とは分けて管理する。
 * 並びは表示名のあいうえお順。編集・削除・
 * サンプル再生・未登録ファイルの登録・手動登録をここで行う。失敗は
 * 親（VoiceGlobalSettings）が持ち、一覧を閉じた後でも音声設定ページに
 * 表示する。表示条件（全体ONでツールが
 * ある時だけ入口を出す）は従来通り。
 */
function VoicesSection({
  data,
  samples,
  listError,
  onError,
}: {
  data: VoiceSettings;
  samples: ReturnType<typeof usePrepareVoiceSamples>;
  /** 親が持つ失敗表示。一覧を閉じても残り、再度開いた時も出る。 */
  listError: VoiceListError;
  onError: (message: string, voiceId?: string | null, fromEditForm?: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  // 編集中の声と、その編集を開いた回（session）。保存中に別の声へ移り、
  // 再び同じ声を開き直した場合に、先の保存成功が開き直した編集を
  // 勝手に閉じないよう、閉じる判定は声IDと session の両方で行う。
  const [editing, setEditing] = useState<{ id: string; session: number } | null>(
    null,
  );
  const editingVoiceId = editing?.id ?? "";
  // 声ごとの入力途中の下書き。編集を切り替えても保持し、保存成功で
  // 送信内容と一致している場合だけ消す（保存後に続けて編集した分は残す）。
  // キャンセルした声の下書きだけは破棄する。
  const [drafts, setDrafts] = useState<Record<string, VoiceEditDraft>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const sessionRef = useRef(0);
  const toggleEditing = (v: VoiceEntry) => {
    if (editingVoiceId === v.id) {
      setEditing(null);
      return;
    }
    setDrafts((prev) =>
      prev[v.id] ? prev : { ...prev, [v.id]: voiceEditDraftFrom(v) },
    );
    sessionRef.current += 1;
    setEditing({ id: v.id, session: sessionRef.current });
  };
  const [showRegister, setShowRegister] = useState(false);
  const [regName, setRegName] = useState("");
  const [regFile, setRegFile] = useState("");
  // 未登録の声ファイル（声フォルダに在る .voice.gguf）への表示名入力。
  const [unregNames, setUnregNames] = useState<Record<string, string>>({});
  const register = useMutation({
    mutationFn: (args: { name: string; file: string }) =>
      api.registerVoice({
        id: `voice_${Date.now().toString(36)}`,
        display_name: args.name.trim(),
        file_name: args.file.trim(),
      }),
    onSuccess: () => {
      onError("");
      setShowRegister(false);
      setRegName("");
      setRegFile("");
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["character-voice"] });
    },
    onError: (e) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const removeVoice = useMutation({
    mutationFn: (id: string) => api.deleteVoice({ id }),
    onSuccess: (_data, id) => {
      onError("", id);
      setDrafts((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setEditing((prev) => (prev?.id === id ? null : prev));
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
    },
    onError: (e, id) =>
      onError(e instanceof Error && e.message ? e.message : T.voice.saveFailed, id),
  });
  const sortedVoices = sortByDisplayName(data.voices);
  return (
    <>
      {/* 声ファイルの置き場所（サーバが環境ごとに解決したパス。ここへ .voice.gguf を置いて登録すれば使える）。 */}
      <p className="mt-1 text-xs break-all" style={{ color: "var(--dim)" }}>
        {T.voice.voiceDirDesc(data.voice_dir)}
      </p>
      {sortedVoices.length === 0 && (
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          {T.voice.voicesEmpty}
        </p>
      )}
      <ul className="mt-1 flex flex-col gap-1">
        {sortedVoices.map((v) => (
          <li
            key={v.id}
            className="rounded-2xl px-3 py-2 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="font-bold">{v.display_name}</span>
                <span className="ml-2 text-xs" style={{ color: "var(--dim)" }}>
                  {v.available ? T.voice.voiceAvailable : T.voice.voiceUnavailable}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  className="rounded-full px-2.5 py-0.5 text-xs font-bold"
                  style={{ color: "var(--text)" }}
                  aria-label={T.voice.editVoiceAria(v.display_name)}
                  aria-expanded={editingVoiceId === v.id}
                  onClick={() => toggleEditing(v)}
                >
                  {T.voice.editVoice}
                </button>
                <button
                  type="button"
                  className="rounded-full px-2.5 py-0.5 text-xs font-bold"
                  style={{ color: "var(--danger)" }}
                  onClick={() => removeVoice.mutate(v.id)}
                >
                  {T.voice.deleteVoice}
                </button>
              </span>
            </div>
            {/* 判別用に説明と識別子（id・ファイル名）を常時出す
                。 */}
            {v.caption && (
              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                {v.caption}
              </p>
            )}
            <p className="mt-0.5 text-xs break-all" style={{ color: "var(--dim)" }}>
              {v.id}
              {v.file_name ? `・${v.file_name}` : ""}
            </p>
            {/* 声の一覧からも固定サンプルを聴けるようにする
                。再生・用意中・失敗時の
                再試行はキャラ音声設定のサンプルボタンと同じ扱い。 */}
            {v.available && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="rounded-full px-3 py-1 text-xs font-bold disabled:opacity-60"
                  style={{ background: "var(--surface)", color: "var(--text)" }}
                  aria-label={T.voice.sampleAria(v.display_name)}
                  disabled={!v.sample_url && samples.preparing}
                  onClick={() => {
                    if (v.sample_url) {
                      player.toggle(`sample:${v.id}`, v.sample_url);
                    } else {
                      samples.retry();
                    }
                  }}
                >
                  {v.sample_url
                    ? player.currentKey === `sample:${v.id}` && player.playing
                      ? <><StopGlyph />{T.voice.stop}</>
                      : <><PlayGlyph />{T.voice.samplePlay}</>
                    : samples.preparing
                      ? T.voice.samplePreparing
                      : <><PlayGlyph />{T.voice.samplePlay}</>}
                </button>
                {!v.sample_url && !samples.preparing && samples.failed && (
                    <span className="text-xs" style={{ color: "var(--danger)" }}>
                      {T.voice.sampleFailed}
                    </span>
                  )}
              </div>
            )}
            {editingVoiceId === v.id && (
              <VoiceEditForm
                key={v.id}
                voice={v}
                draft={drafts[v.id] ?? voiceEditDraftFrom(v)}
                onDraftChange={(draft) =>
                  setDrafts((prev) => ({ ...prev, [v.id]: draft }))
                }
                // 失敗は対象の声を編集中の場合のみフォーム内に出す。
                // 別の声の保存失敗は一覧下部に出す（下の表示参照）。
                error={
                  listError.fromEditForm && listError.voiceId === v.id
                    ? listError.message
                    : ""
                }
                onError={(message) => onError(message, v.id, true)}
                // 保存成功で閉じるのは、保存を始めた編集（同じ声・同じ
                // session）が今も開いている場合のみ。保存中に別の声へ
                // 移った場合も、同じ声を開き直した場合も閉じない。
                // 下書きは送信内容と一致している場合だけ消し、保存後に
                // 続けて編集した分は残す。
                onSaveSuccess={(submitted) => {
                  const session = editing?.session;
                  // 保存後に続けて編集した分がある場合は、下書きも
                  // 編集画面も残す（閉じるのは送信内容のままの場合だけ）。
                  const current = draftsRef.current[v.id];
                  if (!current || !sameVoiceEditDraft(current, submitted)) {
                    return;
                  }
                  setDrafts((prev) => {
                    const next = { ...prev };
                    delete next[v.id];
                    return next;
                  });
                  setEditing((prev) =>
                    prev?.id === v.id && prev.session === session ? null : prev,
                  );
                }}
                // キャンセルは今開いている編集の下書きを破棄して閉じる。
                onCancel={() => {
                  const session = editing?.session;
                  setDrafts((prev) => {
                    if (!(v.id in prev)) return prev;
                    const next = { ...prev };
                    delete next[v.id];
                    return next;
                  });
                  setEditing((prev) =>
                    prev?.id === v.id && prev.session === session ? null : prev,
                  );
                }}
              />
            )}
          </li>
        ))}
      </ul>
      {data.unregistered_files.length > 0 && (
        <>
          <h4 className="mt-3 text-sm font-bold" style={{ color: "var(--text)" }}>
            {T.voice.unregisteredHeading}
          </h4>
          <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
            {T.voice.unregisteredDesc(data.voice_dir)}
          </p>
          <ul className="mt-1 flex flex-col gap-1">
            {data.unregistered_files.map((file) => {
              const name = unregNames[file] ?? file.replace(/\.voice\.gguf$/, "");
              return (
                <li
                  key={file}
                  className="rounded-2xl px-3 py-2"
                  style={{ background: "var(--surface-alt)" }}
                >
                  <p className="text-xs break-all" style={{ color: "var(--dim)" }}>
                    {file}
                  </p>
                  <div className="mt-1 flex items-center gap-2">
                    <input
                      {...FIELDS.registerVoice.display_name}
                      className="min-w-0 flex-1 rounded-full px-3 py-1.5 text-sm"
                      style={{ background: "var(--surface)", color: "var(--text)" }}
                      placeholder={T.voice.registerName}
                      aria-label={T.voice.unregisteredNameAria(file)}
                      value={name}
                      onChange={(e) =>
                        setUnregNames((prev) => ({ ...prev, [file]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="shrink-0 rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                      style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
                      aria-label={T.voice.registerFileAria(file)}
                      disabled={!name.trim() || register.isPending}
                      onClick={() => register.mutate({ name, file })}
                    >
                      {T.voice.registerVoice}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {showRegister ? (
        <div className="mt-2 flex flex-col gap-2">
          <input
            {...FIELDS.registerVoice.display_name}
            className="rounded-2xl px-3 py-2 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            placeholder={T.voice.registerName}
            aria-label={T.voice.registerName}
            value={regName}
            onChange={(e) => setRegName(e.target.value)}
          />
          <input
            {...FIELDS.registerVoice.file_name}
            className="rounded-2xl px-3 py-2 text-sm"
            style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            placeholder={T.voice.registerFile}
            aria-label={T.voice.registerFile}
            value={regFile}
            onChange={(e) => setRegFile(e.target.value)}
          />
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
              style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
              disabled={!regName.trim() || !regFile.trim() || register.isPending}
              onClick={() => register.mutate({ name: regName, file: regFile })}
            >
              {T.voice.registerVoice}
            </button>
            <button
              type="button"
              className="rounded-full px-4 py-1.5 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              onClick={() => setShowRegister(false)}
            >
              {T.common.cancel}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="mt-2 rounded-full px-4 py-1.5 text-sm font-bold"
          style={{ background: "var(--surface-alt)", color: "var(--text)" }}
          onClick={() => setShowRegister(true)}
        >
          {T.voice.registerVoice}
        </button>
      )}
      {/* 編集フォームの失敗は、対象の声を編集中の場合のみフォーム内に
          出すため、その間はここでは重ねて出さない。別の声を編集中
          （対象と不一致）やフォームを閉じた後はここに出る。 */}
      {listError.message &&
        !(listError.fromEditForm && listError.voiceId === editingVoiceId) && (
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {listError.message}
          </p>
        )}
    </>
  );
}

/**
 * 音声ページ内のまとまり（音声設定／再生方法／細かい設定）。
 * 枠で括って見出しを付け、まとまり同士と「音声読み上げを使う」を
 * 区別する。見出しは項目名と同じ文字の大きさ（text-sm）で、
 * <b> による太さだけを付け、見出しとその下の項目の間に
 * 薄い線（hr）を入れて区別する。
 * 中身の表示条件は項目ごとの従来条件のまま。
 */
function VoiceSettingsGroup({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="mt-3 rounded-2xl px-3 py-2"
      style={{ border: "1px solid var(--border)" }}
    >
      <h3 className="text-sm" style={{ color: "var(--text)" }}>
        <b>{title}</b>
      </h3>
      <hr
        className="mt-1.5 border-t"
        style={{ borderColor: "var(--border)" }}
      />
      {children}
    </section>
  );
}

/**
 * 全体設定ウィンドウ内の音声ページ。
 * 「音声読み上げを使う」の下に、音声設定（声の一覧・SEの一覧・
 * 感情付け）、再生方法（デフォルトの音声設定・新しい
 * 返信を自動再生する・再生確認画面を出さない・小説の再生表示）、
 * 細かい設定（自分のテキストを読み上げる・モブ・ナレーターの声）の
 * 順で枠に括って並べる。声の一覧とSEの一覧はページ内に並べず、
 * 入口からそれぞれ別ウィンドウを開いて管理する。
 */
export function VoiceGlobalSettings() {
  const queryClient = useQueryClient();
  const settings = useVoiceSettings();
  const [error, setError] = useState("");
  const [openList, setOpenList] = useState<"voices" | "soundEffects" | null>(null);
  // 声・SE一覧の操作（声の登録・編集・削除、SEの追加・編集・削除）の
  // 失敗は一覧ウィンドウではなくここで持つ。処理中に一覧を閉じても
  // このページの入口の下に表示され、
  // 再度一覧を開いた時も一覧内に残る。同じ操作が成功するか、表示を
  // 閉じると消える。失敗には操作対象（声／SEのID）を持たせ、別の
  // 声・SEを編集中に返ってきた結果が今の編集へ干渉しないようにする
  // （空メッセージは成功時の消去で、
  // 対象が一致する失敗表示だけを消す）。
  const [voiceListError, setVoiceListError] = useState<VoiceListError>({
    message: "",
    voiceId: null,
    fromEditForm: false,
  });
  const [seListError, setSeListError] = useState<SeListError>({
    message: "",
    seId: null,
    fromEditForm: false,
  });
  const reportVoiceListError = (
    message: string,
    voiceId: string | null = null,
    fromEditForm = false,
  ) =>
    setVoiceListError((prev) =>
      message
        ? { message, voiceId, fromEditForm }
        : prev.voiceId === voiceId && prev.fromEditForm === fromEditForm
          ? { message: "", voiceId: null, fromEditForm: false }
          : prev,
    );
  const reportSeListError = (
    message: string,
    seId: string | null = null,
    fromEditForm = false,
  ) =>
    setSeListError((prev) =>
      message
        ? { message, seId, fromEditForm }
        : prev.seId === seId && prev.fromEditForm === fromEditForm
          ? { message: "", seId: null, fromEditForm: false }
          : prev,
    );
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.saveVoiceSettings>[0]) =>
      api.saveVoiceSettings({ device_key: deviceKey(), ...args }),
    onSuccess: () => {
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["voice-settings"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
      // 自動再生のON/OFFで一覧の新着バッジ・並び順の扱いが変わる
      // （音声自動生成中の返信は自動再生ONの間だけ未着扱い）ため、
      // 一覧も取り直す。途中で自動再生を切ったらバッジがすぐ戻る。
      void queryClient.invalidateQueries({ queryKey: ["home"] });
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  // サンプル音源は音声ページを開いた時点で裏で用意しておく（声の
  // 一覧とキャラ音声設定で即時再生できるように。、
  // 一覧での再生は）。
  const samples = usePrepareVoiceSamples(
    settings.data?.voices,
    !!settings.data?.enabled && !!settings.data?.tool_available,
  );
  const player = useVoicePlayer();
  // 一覧のサンプルは表示された時点で取得して控え、タップで即時再生する。
  const sampleUrls = (settings.data?.voices ?? [])
    .map((v) => v.sample_url)
    .filter((url): url is string => !!url)
    .join("\n");
  useEffect(() => {
    for (const url of sampleUrls.split("\n")) {
      if (url) player.prefetch(url);
    }
  }, [player, sampleUrls]);
  const data = settings.data;
  if (!data) return null;
  const toolMissing = !data.tool_available;
  return (
    <section aria-label={T.voice.heading}>
      <ToggleRow
        label={T.voice.enabled}
        desc={T.voice.enabledDesc}
        checked={data.enabled}
        disabled={save.isPending}
        onChange={(v) => save.mutate({ enabled: v })}
      />
      {toolMissing && (
        <p className="py-1 text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
          {T.voice.toolRequired}
        </p>
      )}
      {/* 音声設定: 声の一覧・SEの一覧・感情付け。
          SEの入口は全体OFF・ツール無しの間でも開いて追加・試聴できる
          従来の表示条件のまま枠内に出し、声の一覧と感情付けは
          全体ONでツールがある時だけ出す。 */}
      <VoiceSettingsGroup title={T.voice.groupVoice}>
        {data.enabled && !toolMissing && (
          <>
            <VoiceListEntryRow
              label={T.voice.voicesHeading}
              count={data.voices.length}
              ariaLabel={T.voice.openVoiceListAria}
              onOpen={() => setOpenList("voices")}
            />
            {openList !== "voices" && voiceListError.message && (
              <VoiceListErrorRow
                message={voiceListError.message}
                onDismiss={() =>
                  setVoiceListError({ message: "", voiceId: null, fromEditForm: false })
                }
              />
            )}
          </>
        )}
        {/* SEの一覧は声の一覧とは別のウィンドウで管理する。 */}
        <VoiceListEntryRow
          label={T.voice.seHeading}
          count={data.sound_effects.length}
          ariaLabel={T.voice.openSeListAria}
          onOpen={() => setOpenList("soundEffects")}
        />
        {openList !== "soundEffects" && seListError.message && (
          <VoiceListErrorRow
            message={seListError.message}
            onDismiss={() =>
              setSeListError({ message: "", seId: null, fromEditForm: false })
            }
          />
        )}
        {/* 声の入口が隠れている間（全体OFF・ツール無し）に失敗が返っても
            見失わないよう、その場合はSEの入口の下に出す。 */}
        {!(data.enabled && !toolMissing) &&
          openList !== "voices" &&
          voiceListError.message && (
            <VoiceListErrorRow
              message={voiceListError.message}
              onDismiss={() =>
                setVoiceListError({ message: "", voiceId: null, fromEditForm: false })
              }
            />
          )}
        {data.enabled && !toolMissing && (
          <SelectRow
            label={T.voice.emotion}
            value={data.emotion_level}
            options={[
              { value: "off", label: T.voice.emotionOff },
              { value: "weak", label: T.voice.emotionWeak },
              { value: "standard", label: T.voice.emotionStandard },
            ]}
            onChange={(v) =>
              save.mutate({ emotion_level: v as "off" | "weak" | "standard" })
            }
          />
        )}
      </VoiceSettingsGroup>
      {/* 再生方法: デフォルトの音声設定・新しい返信を
          自動再生する・再生確認画面を出さない・小説の再生表示。
          ツールがなくても自動再生の解除はできるため、自動生成と
          小説の再生表示だけツールがある時に出す。 */}
      {data.enabled && (
        <VoiceSettingsGroup title={T.voice.groupPlayback}>
          {!toolMissing && (
            <>
              <SelectRow
                label={T.voice.defaultMode}
                desc={T.voice.defaultModeDesc}
                value={data.default_voice_mode}
                options={[
                  { value: "off", label: T.voice.modeOff },
                  { value: "manual", label: T.voice.modeManual },
                  { value: "auto", label: T.voice.modeAuto },
                ]}
                onChange={(v) =>
                  save.mutate({ default_voice_mode: v as "off" | "manual" | "auto" })
                }
              />
              {data.default_voice_mode === "auto" && (
                <p className="py-1 text-xs" style={{ color: "var(--dim)" }}>
                  {T.voice.autoTiming}・{T.voice.autoTargetCount(data.auto_target_count)}
                </p>
              )}
            </>
          )}
          <ToggleRow
            label={T.voice.autoplay}
            desc={T.voice.autoplayDesc}
            checked={data.autoplay}
            onChange={(v) => save.mutate({ autoplay: v })}
          />
          {/* 自動再生のすぐ下。自動再生がオフの間はグレーアウトして
              選択できない（ToggleRow の disabled で半透明になる）。 */}
          <ToggleRow
            label={T.voice.autoplaySkipConfirm}
            desc={T.voice.autoplaySkipConfirmDesc}
            checked={data.autoplay_skip_confirm}
            disabled={!data.autoplay}
            onChange={(v) => save.mutate({ autoplay_skip_confirm: v })}
          />
          {!toolMissing && (
            /* 小説のフッター表示・「次へ」移動の単位。既定はシーン分けで、塊分けは従来通り。 */
            <SelectRow
              label={T.voice.novelPlaybackUnit}
              desc={T.voice.novelPlaybackUnitDesc}
              value={data.novel_playback_unit}
              options={[
                { value: "scene", label: T.voice.novelPlaybackScene },
                { value: "chunk", label: T.voice.novelPlaybackChunk },
              ]}
              onChange={(v) =>
                save.mutate({ novel_playback_unit: v as "scene" | "chunk" })
              }
            />
          )}
        </VoiceSettingsGroup>
      )}
      {/* 細かい設定: 自分のテキストを読み上げる・モブ・ナレーターの声。
          全体ONでツールがある時だけ出す（従来の表示条件のまま）。
          モブ・ナレーションの全体ON/OFFは無く、声が未設定なら読まない。 */}
      {data.enabled && !toolMissing && (
        <VoiceSettingsGroup title={T.voice.groupDetail}>
          <SelfVoiceSection
            data={data}
            onToggle={(v) => save.mutate({ self_voice_enabled: v })}
            togglePending={save.isPending}
            onError={setError}
          />
          <VoiceRolesSection data={data} onError={setError} />
        </VoiceSettingsGroup>
      )}
      {error && (
        <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
          {error}
        </p>
      )}
      {openList === "voices" && (
        <VoiceListSheet
          title={T.voice.voicesHeading}
          onClose={() => setOpenList(null)}
        >
          <VoicesSection
            data={data}
            samples={samples}
            listError={voiceListError}
            onError={reportVoiceListError}
          />
        </VoiceListSheet>
      )}
      {openList === "soundEffects" && (
        <VoiceListSheet title={T.voice.seHeading} onClose={() => setOpenList(null)}>
          <SoundEffectsSection
            effects={data.sound_effects}
            error={seListError}
            onError={reportSeListError}
          />
        </VoiceListSheet>
      )}
    </section>
  );
}

// ------------------------------------------------------------ チャット毎設定

/**
 * チャット／グループ毎の音声設定シート。
 * 参加キャラの「キャラ名の音声設定」ボタンも置き、押すとそのキャラの
 * 音声設定へ遷移する。個人チャットは1人分、
 * グループチャットは現在の参加キャラの数だけ並ぶ。
 * 下余白は Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照）。
 */
export function ChatVoiceSettingsSheet({
  targetKind,
  targetId,
  state,
  characters,
  onClose,
}: {
  targetKind: "chat" | "group";
  targetId: number;
  state: VoiceState | undefined;
  characters: readonly { id: number; name: string }[];
  onClose: () => void;
}) {
  const backdropClose = useBackdropClose(onClose);
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  // 自分の声の全体設定と声の一覧。全体がONの時だけ
  // このチャットの指定（全体に従う／個別に変更する）を出す。
  const voiceSettings = useVoiceSettings();
  const [error, setError] = useState("");
  const [readingText, setReadingText] = useState<string | null>(null);
  const [selectedCharacter, setSelectedCharacter] = useState<{
    id: number;
    name: string;
  } | null>(null);
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.setChatVoiceSettings>[0]) =>
      api.setChatVoiceSettings(args),
    onSuccess: (_data, args) => {
      setError("");
      // オフにしたら再生ボタンが消えるため、このチャットの再生中
      // 音声も止める（止める手段が画面に残らなくなるため）。
      if (
        args.voice_mode === "off" &&
        player.currentKey?.startsWith(`${targetKind}:${targetId}:`)
      ) {
        player.stop();
      }
      void queryClient.invalidateQueries({ queryKey: ["voice-state", targetKind, targetId] });
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  if (selectedCharacter) {
    return (
      <CharacterVoiceSheet
        characterId={selectedCharacter.id}
        characterName={selectedCharacter.name}
        onBack={() => setSelectedCharacter(null)}
        onClose={onClose}
      />
    );
  }
  if (!state) return null;
  // 「全体に従う（現在: …）」の括弧内はデフォルトの音声設定
  // （オフ／手動／自動）で決める。resolved_mode は現在の保存値を
  // 解決した実効値なので、それで表示すると手動のチャットでは
  // デフォルトが自動でも「手動」と出て、全体に従うへ切り替えた
  // 途端に自動生成が始まってしまう。
  const inheritModeLabel =
    state.global_default_mode === "auto"
      ? T.voice.modeAuto
      : state.global_default_mode === "off"
        ? T.voice.modeOff
        : T.voice.modeManual;
  // モブ・ナレーションの全体設定は無い。「全体に従う」は声の設定に
  // 従う意味で、モブ・ナレーターの
  // 声が未設定なら読まない。
  const overrideOptions = () => [
    { value: "inherit", label: T.voice.overrideInheritRole },
    { value: "read", label: T.voice.overrideRead },
    { value: "skip", label: T.voice.overrideSkip },
  ];
  const readingValue =
    readingText ?? state.reading.map((r) => `${r.from}=${r.to}`).join("\n");
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.voice.chatSettingsTitle}
      {...backdropClose}
    >
      <div
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <SheetHeader title={T.voice.chatSettingsTitle} closeAria={T.common.close} onClose={onClose} />
        {!state.tool_available &&
          !state.items.some((i) => i.kind === "se" && i.status === "ready") && (
          <p className="mt-3 shrink-0 text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
            {T.voice.toolRequired}
          </p>
        )}
        <div className="mt-2">
          <SelectRow
            label={T.voice.mode}
            value={state.mode}
            options={[
              { value: "inherit", label: T.voice.modeInherit(inheritModeLabel) },
              { value: "off", label: T.voice.modeOff },
              { value: "manual", label: T.voice.modeManual },
              { value: "auto", label: T.voice.modeAuto },
            ]}
            onChange={(v) =>
              save.mutate({
                target_kind: targetKind,
                target_id: targetId,
                voice_mode: v as "inherit" | "off" | "manual" | "auto",
              })
            }
          />
          {/* 未設定の表示はチャット画面ではなくこのメニューに出す
              。個人チャットでモードが
              手動・自動の時だけ「音声設定がありません」と表示し、
              全体に従う・オフの時とグループでは出さない。 */}
          {targetKind === "chat" &&
            state.character_voice_unset &&
            (state.mode === "manual" || state.mode === "auto") && (
              <p
                className="rounded-xl px-3 py-2 text-sm"
                style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                role="status"
              >
                {T.voice.voiceUnsetNotice}
              </p>
            )}
          {characters.length > 0 && (
            <div className="flex flex-col gap-2 py-2">
              {characters.map((character) => (
                <button
                  key={character.id}
                  type="button"
                  className="flex w-full items-center justify-between gap-3 rounded-2xl px-4 py-2.5 text-left text-sm font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  onClick={() => setSelectedCharacter(character)}
                >
                  <span className="min-w-0">{T.voice.characterTitle(character.name)}</span>
                  <span aria-hidden="true" className="shrink-0">
                    ›
                  </span>
                </button>
              ))}
            </div>
          )}
          {state.self_voice_enabled && (
            <>
              <SelectRow
                label={T.voice.selfVoice}
                value={state.self_voice_mode}
                options={[
                  {
                    value: "inherit",
                    label: T.voice.selfVoiceInherit(
                      voiceSettings.data?.voice_roles.find((r) => r.purpose === "self")
                        ?.voice_name || T.voice.roleVoiceUnset,
                    ),
                  },
                  { value: "custom", label: T.voice.selfVoiceCustom },
                ]}
                onChange={(v) =>
                  save.mutate({
                    target_kind: targetKind,
                    target_id: targetId,
                    self_voice_mode: v as "inherit" | "custom",
                    // 個別へ切り替えた直後は全体の声を初期値にする
                    // （声が変わらないまま個別指定になる）。
                    ...(v === "custom"
                      ? {
                          self_voice_id:
                            state.self_voice_id ||
                            voiceSettings.data?.voice_roles.find(
                              (r) => r.purpose === "self",
                            )?.voice_id ||
                            "",
                        }
                      : {}),
                  })
                }
              />
              {state.self_voice_mode === "custom" && (
                <SelectRow
                  label={T.voice.selfVoiceChatVoice}
                  value={state.self_voice_id}
                  options={[
                    { value: "", label: T.voice.roleVoiceUnset },
                    ...(voiceSettings.data?.voices ?? []).map((v) => ({
                      value: v.id,
                      label: voiceOptionLabel(v),
                    })),
                  ]}
                  onChange={(v) =>
                    save.mutate({
                      target_kind: targetKind,
                      target_id: targetId,
                      self_voice_mode: "custom",
                      self_voice_id: v,
                    })
                  }
                />
              )}
            </>
          )}
          {targetKind === "group" && (
            <>
              <SelectRow
                label={T.voice.mobVoice}
                value={state.mob_voice}
                options={overrideOptions()}
                onChange={(v) =>
                  save.mutate({
                    target_kind: targetKind,
                    target_id: targetId,
                    mob_voice: v as "inherit" | "read" | "skip",
                  })
                }
              />
              <SelectRow
                label={T.voice.narrationVoice}
                value={state.narration_voice}
                options={overrideOptions()}
                onChange={(v) =>
                  save.mutate({
                    target_kind: targetKind,
                    target_id: targetId,
                    narration_voice: v as "inherit" | "read" | "skip",
                  })
                }
              />
            </>
          )}
          <SelectRow
            label={T.voice.actionDesc}
            value={state.voice_action_desc}
            options={[
              { value: "inherit", label: T.voice.overrideInherit(T.voice.overrideSkip) },
              { value: "read", label: T.voice.overrideRead },
              { value: "skip", label: T.voice.overrideSkip },
            ]}
            onChange={(v) =>
              save.mutate({
                target_kind: targetKind,
                target_id: targetId,
                voice_action_desc: v as "inherit" | "read" | "skip",
              })
            }
          />
          {targetKind === "group" && (
            <div className="py-2">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                {T.voice.readingHeading}
              </p>
              <p className="text-xs" style={{ color: "var(--dim)" }}>
                {T.voice.readingDesc}
              </p>
              <textarea
                className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                rows={3}
                aria-label={T.voice.readingHeading}
                value={readingValue}
                onChange={(e) => setReadingText(e.target.value)}
                onBlur={() => {
                  if (readingText == null) return;
                  const reading = readingText
                    .split("\n")
                    .map((line) => line.split("="))
                    .filter((parts) => parts.length >= 2 && parts[0]!.trim() && parts[1]!.trim())
                    .map((parts) => ({ from: parts[0]!.trim(), to: parts.slice(1).join("=").trim() }));
                  save.mutate({ target_kind: targetKind, target_id: targetId, reading });
                  setReadingText(null);
                }}
              />
            </div>
          )}
        </div>
        {error && (
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ キャラ声設定

/**
 * キャラ毎の音声設定シート（個人タブの「…」メニューと、個人／
 * グループチャットの音声設定から）。チャット内から遷移した時は
 * onBack で元の音声設定へ戻れる。
 * 下余白は Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照。
 * 読み込み中表示も同じ）。
 */
export function CharacterVoiceSheet({
  characterId,
  characterName,
  onBack,
  onClose,
}: {
  characterId: number;
  characterName: string;
  onBack?: () => void;
  onClose: () => void;
}) {
  const backdropClose = useBackdropClose(onClose);
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["character-voice", characterId],
    queryFn: () => api.getCharacterVoice({ character_id: characterId }),
    refetchOnWindowFocus: false,
  });
  const data = query.data;
  const [error, setError] = useState("");
  const [style, setStyle] = useState<string | null>(null);
  const [speed, setSpeed] = useState<number | null>(null);
  const [seed, setSeed] = useState<string | null>(null);
  const [readingText, setReadingText] = useState<string | null>(null);
  // SE再生モードの編集中の値。保存前でも
  // プレビューで実際に再生した時の結果を確認できるよう手元に持つ。
  const [mode, setMode] = useState<"unset" | "tts" | "se" | null>(null);
  const [seId, setSeId] = useState<string | null>(null);
  const [sePlay, setSePlay] = useState<"chars" | "once" | null>(null);
  const [seInterval, setSeInterval] = useState<number | null>(null);
  const [seThin, setSeThin] = useState<number | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["character-voice", characterId] });
    void queryClient.invalidateQueries({ queryKey: ["voice-state"] });
  };
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.saveCharacterVoice>[0]) =>
      api.saveCharacterVoice(args),
    onSuccess: () => {
      setError("");
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  // 速度別サンプルは「全サンプル生成」で選べる全速度分をまとめて
  // 用意する。生成済みの速度は、速さを
  // その値にした時にサンプルボタンで再生できる。
  const speedSamples = useMutation({
    mutationFn: (voiceId: string) => api.prepareVoiceSpeedSamples({ voice_id: voiceId }),
    onSuccess: (result) => {
      setError(result.failed > 0 ? T.voice.speedSamplesPartialFailed : "");
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.speedSamplesFailed),
  });
  const player = useVoicePlayer();
  // 選んだ声のサンプルは開いた時点で用意しておき、タップで即時再生
  // する。
  const samples = usePrepareVoiceSamples(
    data?.voices,
    !!data?.enabled && !!data?.tool_available,
  );
  // サンプルは表示された時点で取得して控え、タップで即時再生する。
  const sampleUrl = data?.voices.find((v) => v.id === data.voice_id)?.sample_url;
  const speedSampleUrl = data?.speed_samples.find(
    (sample) => Math.round(sample.speed * 100) === Math.round((speed ?? data.speed) * 100),
  )?.url;
  useEffect(() => {
    if (sampleUrl) player.prefetch(sampleUrl);
  }, [player, sampleUrl]);
  useEffect(() => {
    if (speedSampleUrl) player.prefetch(speedSampleUrl);
  }, [player, speedSampleUrl]);
  const seUrl = data?.sound_effects.find((se) => se.id === (seId ?? data.se_id))?.url;
  useEffect(() => {
    if (seUrl) player.prefetch(seUrl);
  }, [player, seUrl]);
  const backButton = onBack ? (
    <button
      type="button"
      onClick={onBack}
      className="mt-2 rounded-full px-3 py-1.5 text-sm font-bold"
      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
    >
      ← {T.voice.backToChatSettings}
    </button>
  ) : null;
  if (!data) {
    return (
      <div
        className="sheet-overlay"
        role="dialog"
        aria-modal="true"
        aria-label={T.voice.characterTitle(characterName)}
        {...backdropClose}
      >
        <div
          className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
          style={{ background: "var(--surface)" }}
        >
          <SheetHeader
            title={T.voice.characterTitle(characterName)}
            closeAria={T.common.close}
            onClose={onClose}
          />
          {backButton}
          <p
            className="mt-3 text-sm"
            style={{ color: query.isError ? "var(--danger)" : "var(--dim)" }}
            role={query.isError ? "alert" : "status"}
          >
            {query.isError ? T.common.loadFailed : T.common.loading}
          </p>
        </div>
      </div>
    );
  }
  const currentVoice = data.voices.find((v) => v.id === data.voice_id);
  const currentSpeed = speed ?? data.speed;
  const currentSpeedSample = data.speed_samples.find(
    (sample) => Math.round(sample.speed * 100) === Math.round(currentSpeed * 100),
  );
  const speedSampleKey = currentVoice
    ? `speed-sample:${currentVoice.id}:${Math.round(currentSpeed * 100)}`
    : "";
  const selectValue = data.voice_id ? data.voice_id : "__unset";
  const currentMode = mode ?? data.mode;
  const currentSeId = seId ?? data.se_id;
  const currentSePlay = sePlay ?? data.se_play;
  const currentSeInterval = seInterval ?? data.se_interval_ms;
  const currentSeThin = seThin ?? data.se_thin;
  const currentSe = data.sound_effects.find((se) => se.id === currentSeId);
  const previewValue = previewText ?? T.voice.sePreviewDefault;
  // 文字数と鳴らす回数の数え方はサーバ（sePlayCount）と同じ。
  // 間引く文字数が1なら1・3・5…文字目だけ、2なら1・4・7…文字目
  // だけ鳴らし、空白があると数え直す。
  const previewTextLength = Math.max(
    1,
    Array.from(previewValue.replace(/\s/g, "")).length,
  );
  const previewCount = seSoundCount(previewValue, currentSeThin);
  const sePreviewKey = `se-preview:${characterId}`;
  const readingValue =
    readingText ?? data.reading.map((r) => `${r.from}=${r.to}`).join("\n");
  const saveProfile = (patch: Partial<Parameters<typeof api.saveCharacterVoice>[0]>) => {
    save.mutate({
      character_id: characterId,
      voice_id: data.voice_id,
      mode: currentMode,
      se_id: currentSeId,
      se_play: currentSePlay,
      se_interval_ms: currentSeInterval,
      se_thin: currentSeThin,
      style: style ?? data.style,
      speed: speed ?? data.speed,
      seed: seed == null ? data.seed : seed.trim() === "" ? null : Number(seed),
      reading: readingValue
        .split("\n")
        .map((line) => line.split("="))
        .filter((parts) => parts.length >= 2 && parts[0]!.trim() && parts[1]!.trim())
        .map((parts) => ({ from: parts[0]!.trim(), to: parts.slice(1).join("=").trim() })),
      ...patch,
    });
  };
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.voice.characterTitle(characterName)}
      {...backdropClose}
    >
      <div
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <SheetHeader
          title={T.voice.characterTitle(characterName)}
          closeAria={T.common.close}
          onClose={onClose}
        />
        {backButton}
        {!data.tool_available && currentMode === "tts" && (
          <p className="mt-3 shrink-0 text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
            {T.voice.toolRequired}
          </p>
        )}
        <div className="mt-2">
          <SelectRow
            label={T.voice.characterMode}
            value={currentMode}
            options={[
              // 未設定が一番上でデフォルト。
              { value: "unset", label: T.voice.characterModeUnset },
              { value: "tts", label: T.voice.characterModeTts },
              { value: "se", label: T.voice.characterModeSe },
            ]}
            onChange={(v) => {
              const next = v as "unset" | "tts" | "se";
              setMode(next);
              saveProfile({ mode: next });
            }}
          />
          {currentMode === "unset" ? null : currentMode === "se" ? (
            <>
              <SelectRow
                label={T.voice.seAssign}
                value={currentSeId ? currentSeId : "__unset"}
                options={[
                  { value: "__unset", label: T.voice.seUnset },
                  ...data.sound_effects.map((se) => ({
                    value: se.id,
                    label: se.display_name,
                  })),
                ]}
                onChange={(v) => {
                  const next = v === "__unset" ? "" : v;
                  setSeId(next);
                  saveProfile({ se_id: next });
                }}
              />
              {data.sound_effects.length === 0 && (
                <p className="py-1 text-xs" style={{ color: "var(--dim)" }}>
                  {T.voice.seNoneRegistered}
                </p>
              )}
              {/* 台詞の文字数分再生を1番目にし、デフォルトにする
                  。 */}
              <SelectRow
                label={T.voice.sePlayMode}
                value={currentSePlay}
                options={[
                  { value: "chars", label: T.voice.sePlayChars },
                  { value: "once", label: T.voice.sePlayOnce },
                ]}
                onChange={(v) => {
                  const next = v as "chars" | "once";
                  setSePlay(next);
                  saveProfile({ se_play: next });
                }}
              />
              {currentSePlay === "chars" && (
                <div className="py-2">
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                    {T.voice.seInterval(currentSeInterval)}
                  </p>
                  <input
                    type="range"
                    className="w-full"
                    aria-label={T.voice.seIntervalAria}
                    min={30}
                    max={300}
                    step={10}
                    value={currentSeInterval}
                    onChange={(e) => setSeInterval(Number(e.target.value))}
                    onMouseUp={() =>
                      seInterval != null && saveProfile({ se_interval_ms: seInterval })
                    }
                    onTouchEnd={() =>
                      seInterval != null && saveProfile({ se_interval_ms: seInterval })
                    }
                  />
                  {/* 間引く文字数: 0=全文、
                      1=1・3・5…文字目だけ、2=1・4・7…文字目だけ
                      鳴らす。空白があると数え直す。 */}
                  <p className="mt-2 text-sm font-bold" style={{ color: "var(--text)" }}>
                    {T.voice.seThin(currentSeThin)}
                  </p>
                  <input
                    type="range"
                    className="w-full"
                    aria-label={T.voice.seThinAria}
                    min={0}
                    max={10}
                    step={1}
                    value={currentSeThin}
                    onChange={(e) => setSeThin(Number(e.target.value))}
                    onMouseUp={() => seThin != null && saveProfile({ se_thin: seThin })}
                    onTouchEnd={() => seThin != null && saveProfile({ se_thin: seThin })}
                    onBlur={() => seThin != null && saveProfile({ se_thin: seThin })}
                  />
                </div>
              )}
              <div className="py-2">
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.voice.sePreviewTextLabel}
                </p>
                <input
                  className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  aria-label={T.voice.sePreviewTextLabel}
                  value={previewValue}
                  onChange={(e) => setPreviewText(e.target.value)}
                />
                <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                  {T.voice.sePreviewCount(previewTextLength)}
                  {currentSePlay === "chars" &&
                    currentSeThin > 0 &&
                    `（${T.voice.sePreviewSoundCount(previewCount)}）`}
                </p>
                {/* 実際に再生した時の見え方。再生中は文字が1文字ずつ
                    出て（間引いた文字も同じ）、区切り記号の後は
                    設定したSE間隔の3倍空く。 */}
                <div
                  className="mt-2 rounded-3xl rounded-bl-md px-4 py-2.5 text-sm whitespace-pre-wrap"
                  style={{
                    background: "var(--surface)",
                    color: "var(--text)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <SeTypewriterText playKey={sePreviewKey} body={previewValue} />
                </div>
                <div className="mt-2">
                  <button
                    type="button"
                    className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    aria-label={T.voice.sePreviewAria}
                    disabled={!currentSe?.url}
                    onClick={() =>
                      currentSe?.url &&
                      player.toggle(sePreviewKey, currentSe.url, {
                        count: currentSePlay === "chars" ? previewCount : 1,
                        intervalMs: currentSeInterval,
                        text: previewValue,
                        once: currentSePlay === "once",
                        thin: currentSeThin,
                        overlap: currentSe.overlap,
                      })
                    }
                  >
                    {player.currentKey === sePreviewKey && player.playing
                      ? <><StopGlyph />{T.voice.stop}</>
                      : <><PlayGlyph />{T.voice.sePreviewPlay}</>}
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
          <SelectRow
            label={T.voice.voiceAssign}
            value={selectValue}
            options={[
              { value: "__unset", label: T.voice.voiceUnset },
              ...data.voices.map((v) => ({
                  value: v.id,
                label: voiceOptionLabel(v),
              })),
            ]}
            onChange={(v) => {
              // 「なし（読まない）」は無く、未設定は読み上げを生成しない。
              saveProfile({ voice_id: v === "__unset" ? "" : v });
            }}
          />
          {currentVoice?.caption && (
            <p className="py-0.5 text-xs" style={{ color: "var(--dim)" }}>
              {currentVoice.caption}
            </p>
          )}
          {currentVoice?.available && (
            <div className="flex flex-wrap items-center gap-2 py-1">
              <button
                type="button"
                className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                aria-label={T.voice.sampleAria(currentVoice.display_name)}
                disabled={!currentVoice.sample_url && samples.preparing}
                onClick={() => {
                  if (currentVoice.sample_url) {
                    player.toggle(`sample:${currentVoice.id}`, currentVoice.sample_url);
                  } else {
                    samples.retry();
                  }
                }}
              >
                {currentVoice.sample_url
                  ? player.currentKey === `sample:${currentVoice.id}` && player.playing
                    ? <><StopGlyph />{T.voice.stop}</>
                    : <><PlayGlyph />{T.voice.samplePlay}</>
                  : samples.preparing
                    ? T.voice.samplePreparing
                    : <><PlayGlyph />{T.voice.samplePlay}</>}
              </button>
              {!currentVoice.sample_url && !samples.preparing && samples.failed && (
                <span className="text-xs" style={{ color: "var(--danger)" }}>
                  {T.voice.sampleFailed}
                </span>
              )}
            </div>
          )}
          {data.auto_assigned && currentVoice && (
            <p className="py-1 text-xs" style={{ color: "var(--dim)" }}>
              {T.voice.voiceAutoAssigned(currentVoice.display_name)}
            </p>
          )}
          <div className="py-2">
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.voice.styleLabel}
            </p>
            <input
              {...FIELDS.saveCharacterVoice.style}
              className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              aria-label={T.voice.styleLabel}
              placeholder={T.voice.stylePlaceholder}
              value={style ?? data.style}
              onChange={(e) => setStyle(e.target.value)}
              onBlur={() => style != null && saveProfile({})}
            />
          </div>
          <div className="py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                {T.voice.speedLabel}: {currentSpeed.toFixed(2)}
              </p>
              <button
                type="button"
                className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                disabled={
                  !currentVoice?.available ||
                  !data.tool_available ||
                  speedSamples.isPending ||
                  data.speed_samples.length >= 15
                }
                onClick={() => currentVoice && speedSamples.mutate(currentVoice.id)}
              >
                {speedSamples.isPending
                  ? T.voice.speedSamplesGenerating
                  : data.speed_samples.length >= 15
                    ? T.voice.speedSamplesGenerated
                    : T.voice.speedSamplesGenerate}
              </button>
            </div>
            <input
              type="range"
              className="w-full"
              aria-label={T.voice.speedLabel}
              min={0.7}
              max={1.4}
              step={0.05}
              value={currentSpeed}
              onChange={(e) => setSpeed(Number(e.target.value))}
              onMouseUp={() => speed != null && saveProfile({})}
              onTouchEnd={() => speed != null && saveProfile({})}
            />
            {currentVoice?.available && currentSpeedSample && (
              <div className="flex flex-wrap items-center gap-2 py-1">
                <button
                  type="button"
                  className="rounded-full px-4 py-1.5 text-sm font-bold"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  aria-label={T.voice.speedSampleAria(
                    currentVoice.display_name,
                    currentSpeed.toFixed(2),
                  )}
                  onClick={() =>
                    currentSpeedSample &&
                        player.toggle(speedSampleKey, currentSpeedSample.url)
                  }
                >
                  {player.currentKey === speedSampleKey && player.playing
                    ? <><StopGlyph />{T.voice.stop}</>
                    : <><PlayGlyph />{T.voice.speedSamplePlay(currentSpeed.toFixed(2))}</>}
                </button>
              </div>
            )}
          </div>
          <div className="py-2">
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.voice.seedLabel}
            </p>
            <input
              {...FIELDS.saveCharacterVoice.seed}
              className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              aria-label={T.voice.seedLabel}
              inputMode="numeric"
              value={seed ?? (data.seed == null ? "" : String(data.seed))}
              onChange={(e) => setSeed(e.target.value)}
              onBlur={() => seed != null && saveProfile({})}
            />
          </div>
          <div className="py-2">
            <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
              {T.voice.readingLabel}
            </p>
            <textarea
              className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              rows={3}
              aria-label={T.voice.readingLabel}
              placeholder={T.voice.readingPlaceholder}
              value={readingValue}
              onChange={(e) => setReadingText(e.target.value)}
              onBlur={() => {
                if (readingText != null) {
                  saveProfile({});
                  setReadingText(null);
                }
              }}
            />
          </div>
            </>
          )}
        </div>
        {error && (
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------ 小説の読み上げ
//
// 本文ページの設定欄の「音声設定」から開く設定ウィンドウで、未設定か
// 生成するボイスを選ぶ（SEは指定できない。速さなどは通常のキャラと
// 同じ）。有効化している状態では、本文ヘッダーにその章の音声生成・
// 再生ボタン、目次の各章セルと上部に全章の音声生成ボタンが出る。
// 生成ボタン（再生成アイコン・生成中表示を含む）はすぐには生成せず、
// 生成ウィンドウを開く。生成予定・済みの
// 塊の見出し（1行だけ表示し残りは省略）と行数をセルで並べ、どこが
// 生成されるのかが分かり、ウィンドウの「まとめて生成する」を押すと
// 生成が始まる。まとめて生成はまだ生成していない分（未生成・失敗・
// 旧形式）だけが対象で、生成済みの塊は作り直さない
// （再生成予定のタグも出さない）。生成済みの塊を作り直す
// のは各セルの再生成だけ。
// 再生ボタンは従来通りすぐ再生する。
// 章本文は文や段落の区切りで約500字の塊に小分けして生成し（シーンの
// 境目では必ず塊を分ける）、出来た塊から順に
// 連続再生する。フッターの番号と「次へ」は音声設定の「小説の再生表示」で
// シーン分け（既定。次のシーンの分かれ目の塊へ移る）／塊分け
// （従来通り次の塊へ移る）を選べる。章単位再生の章の終わりでも
// 「次へ」は消えず、次の章に音声があれば移って再生し、無ければ
// 本文表示だけ次の章へ移して止まる。
// 再生中セルはフッターに出るが、
// 本文にフォーカスしている間（ヘッダー等が出ていない間）は出ない
// （setNovelNowPlayingSuppressed）。

export type NovelVoiceState = ApiResponse<typeof api, "getNovelVoice">;
export type NovelVoiceChapter = NovelVoiceState["chapters"][number];

export function useNovelVoiceState(novelId: number) {
  return useQuery({
    queryKey: ["novel-voice", novelId],
    queryFn: () => api.getNovelVoice({ novel_id: novelId }),
    refetchInterval: (q) => {
      const chapters = q.state.data?.chapters ?? [];
      return chapters.some((c) => c.queued_count > 0) ? 3000 : 15000;
    },
    refetchOnWindowFocus: false,
  });
}

/** 小説の読み上げが有効か（全体ON＋ボイス選択済み）。 */
export function novelVoiceEnabled(data: NovelVoiceState | undefined): boolean {
  return !!data?.enabled && !!data.voice_id;
}

function novelPlayItems(
  novelId: number,
  novelTitle: string,
  coverUrl: string | null,
  chapters: NovelVoiceChapter[],
): PlayItem[] {
  const total = chapters.reduce((sum, c) => sum + c.total_chunks, 0);
  const totalScenes = chapters.reduce((sum, c) => sum + c.total_scenes, 0);
  const items: PlayItem[] = [];
  let offset = 0;
  let sceneOffset = 0;
  chapters.forEach((chapter, chapterIndex) => {
    for (const chunk of chapter.chunks) {
      if ((chunk.status === "ready" || chunk.status === "stale") && chunk.audio_url) {
        items.push({
          key: `novel:${novelId}:${chapter.chapter_no ?? 0}:${chunk.index}`,
          url: chunk.audio_url!,
          chat: {
            name: novelTitle,
            icons: [{ imageUrl: coverUrl, name: novelTitle, themeColor: "" }],
            target: { kind: "novel", novelId, chapterNo: chapter.chapter_no },
          },
          novel: true,
          position: { index: offset + chunk.index + 1, total },
          // シーン分け（既定）の番号表示と「次へ」移動用。塊は
          // シーンの境目で分かれているため、次のシーンの分かれ目は
          // scene_start の塊になる。章タイトルだけの塊は最初の
          // シーンと別グループにし、「次へ」で最初のシーンへ移れる。
          scenePosition: {
            index: sceneOffset + chunk.scene_index + 1,
            total: totalScenes,
          },
          sceneGroup: `${chapter.chapter_no ?? 0}:${
            chunk.index === 0 && chunk.scene_start && chunk.scene_index === 0 &&
            chapter.chunks[1]?.scene_start && chapter.chunks[1]?.scene_index === 0
              ? "title"
              : chunk.scene_index
          }`,
          // 塊の境目の強さで間を変え、章の境目は更に長く空ける。
          gapAfterMs:
            chunk.index === chapter.total_chunks - 1 && chapterIndex < chapters.length - 1
              ? 1200
              : chunk.gap_after_ms,
          durationMs: chunk.duration_ms,
        });
      }
    }
    offset += chapter.total_chunks;
    sceneOffset += chapter.total_scenes;
  });
  return items;
}

/**
 * 章単位再生の再生リスト。その章の
 * 再生できる塊だけを並べ、各項目に次の章（本文のある次の章。
 * 未生成の章は飛ばす）の情報を付ける。章の終わりでもフッターの
 * 「次へ」が消えず、押すと次の章へ移る。次の章の項目にもその
 * 次の章の情報が付くため、章をまたいで「次へ」を続けられる。
 * 番号表示は章の中の番号のまま（全章通しにはしない）。
 */
function novelChapterPlayItems(
  novelId: number,
  novelTitle: string,
  coverUrl: string | null,
  allChapters: NovelVoiceChapter[],
  chapterIndex: number,
): PlayItem[] {
  const chapter = allChapters[chapterIndex];
  if (!chapter) return [];
  let nextIndex = chapterIndex + 1;
  while (
    nextIndex < allChapters.length &&
    allChapters[nextIndex]!.total_chunks === 0
  ) {
    nextIndex++;
  }
  const nextChapter = allChapters[nextIndex];
  const continuation = nextChapter
    ? {
        novelId,
        chapterNo: nextChapter.chapter_no,
        items: novelChapterPlayItems(
          novelId,
          novelTitle,
          coverUrl,
          allChapters,
          nextIndex,
        ),
      }
    : undefined;
  return novelPlayItems(novelId, novelTitle, coverUrl, [chapter]).map((item) => ({
    ...item,
    novelNextChapter: continuation,
  }));
}

type NovelVoiceChunk = NovelVoiceChapter["chunks"][number];

/**
 * その塊が「まとめて生成する」で生成される予定か。まだ生成して
 * いない分（未生成・失敗・旧形式）だけが対象で、生成済みは
 * 作り直さない。
 */
function novelChunkPlanned(chunk: NovelVoiceChunk): boolean {
  return chunk.job_status === "none" && chunk.status !== "ready";
}

/** 生成ウィンドウのセルの状態バッジ（再生成予定のタグは出さない）。 */
function novelChunkBadge(
  chunk: NovelVoiceChunk,
): { label: string; style: React.CSSProperties } {
  if (chunk.job_status === "queued") {
    return {
      label: T.voice.novelVoiceChunkQueued,
      style: { background: "var(--surface)", color: "var(--info)" },
    };
  }
  if (chunk.job_status === "running") {
    return {
      label: T.voice.novelVoiceChunkRunning,
      style: { background: "var(--surface)", color: "var(--info)" },
    };
  }
  if (chunk.status === "ready") {
    return {
      label: T.voice.novelVoiceChunkDone,
      style: { background: "var(--surface-alt)", color: "var(--dim)" },
    };
  }
  if (chunk.status === "failed") {
    return {
      label: T.voice.novelVoiceChunkFailedPlanned,
      style: { background: "var(--danger-soft)", color: "var(--danger)" },
    };
  }
  return {
    label: T.voice.novelVoiceChunkPlanned,
    style: { background: "var(--accent-bg)", color: "var(--on-accent)" },
  };
}

/**
 * 小説の音声生成ウィンドウ。生成ボタンでは
 * すぐ生成せずこのウィンドウを開き、生成予定・済みの塊の見出し
 * （1行だけ表示し残りは省略）と行数をセルで並べて、どこが生成
 * されるのかが分かるようにする。「まとめて生成する」を押すと生成が
 * 始まり、ウィンドウは開いたまま各塊の状態が生成待ち・生成中・
 * 生成済みへ移っていく（閉じても生成は続く）。まとめて生成はまだ
 * 生成していない分だけが対象で、生成済みは作り直さない。各セルの
 * 再生成を押すと、その塊だけ再生成される。
 */
function NovelVoiceGenerateSheet({
  label,
  subtitle,
  chapters,
  toolAvailable,
  starting,
  error,
  onGenerate,
  onRegenerateChunk,
  regeneratingKey,
  onClose,
}: {
  /** 対象の名前（章タイトル、または全章なら作品名）。 */
  label: string;
  subtitle: string;
  chapters: NovelVoiceChapter[];
  toolAvailable: boolean;
  /** 生成依頼の送信中。 */
  starting: boolean;
  error: string;
  onGenerate: () => void;
  /** セルの再生成。その塊だけ再生成する。 */
  onRegenerateChunk: (chapter: NovelVoiceChapter, chunk: NovelVoiceChunk) => void;
  /** 再生成依頼中の塊（章番号:塊番号）。 */
  regeneratingKey: string | null;
  onClose: () => void;
}) {
  const total = chapters.reduce((sum, c) => sum + c.total_chunks, 0);
  const done = chapters.reduce(
    (sum, c) => sum + c.chunks.filter((chunk) => chunk.status === "ready").length,
    0,
  );
  const queued = chapters.reduce((sum, c) => sum + c.queued_count, 0);
  // 生成中表示の数は外のボタンと同じ数え方（旧形式の音声も含む。
  // 生成開始で数が減って見えないようにする）。
  const ready = chapters.reduce((sum, c) => sum + c.ready_count, 0);
  const planned = chapters.reduce(
    (sum, c) => sum + c.chunks.filter((chunk) => novelChunkPlanned(chunk)).length,
    0,
  );
  const backdropClose = useBackdropClose(onClose);
  const title = T.voice.novelVoiceGenerateWindowTitle(label);
  // 本文ヘッダーの中から開くと、ヘッダーの transform が fixed の
  // 基準になってシートがヘッダー枠に閉じ込められるため、テーマ
  // 変数の効く外枠へポータルして出す。
  const portalTarget =
    document.querySelector("[data-theme-color]") ?? document.body;
  return createPortal(
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      {...backdropClose}
    >
      <div
        className="flex max-h-full w-full max-w-2xl flex-col rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <div className="shrink-0">
          <SheetHeader
            title={title}
            titleTruncate
            closeAria={T.common.close}
            onClose={onClose}
          />
          <p className="mt-1 truncate text-xs" style={{ color: "var(--dim)" }}>
            {subtitle}
          </p>
          <p className="mt-2 text-sm font-bold" style={{ color: "var(--text)" }} aria-live="polite">
            {T.voice.novelVoiceGenerateSummary(planned, done, total)}
          </p>
        </div>
        <div className="mt-3 flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain pr-1">
          {chapters.map((chapter) => (
            <div key={chapter.chapter_no ?? "whole"}>
              {chapters.length > 1 && (
                <p
                  className="mt-3 mb-1.5 flex items-baseline gap-2 text-xs font-bold first:mt-0"
                  style={{ color: "var(--dim)" }}
                >
                  <span className="min-w-0 flex-1 truncate">{chapter.label}</span>
                  <span className="shrink-0 tabular-nums">
                    {T.voice.novelVoiceProgress(chapter.ready_count, chapter.total_chunks)}
                  </span>
                </p>
              )}
              <ul className="flex flex-col gap-1.5">
                {chapter.chunks.map((chunk) => {
                  const badge = novelChunkBadge(chunk);
                  const isPlanned = novelChunkPlanned(chunk);
                  const isGenerating = chunk.job_status !== "none";
                  const regenerating =
                    regeneratingKey === `${chapter.chapter_no ?? 0}:${chunk.index}`;
                  return (
                    <li
                      key={chunk.index}
                      className="rounded-2xl px-3 py-2"
                      style={{
                        background: isGenerating
                          ? "var(--info-soft)"
                          : isPlanned
                            ? "var(--accent-soft)"
                            : "transparent",
                        border: "1px solid var(--border)",
                        opacity: !isPlanned && !isGenerating ? 0.75 : 1,
                      }}
                    >
                      {/* 見出しは1行だけ表示し残りは省略する。状態と行数は
                          下の段へ置き、スマホ幅でも見出しが読める幅を保つ。 */}
                      <div className="flex items-center gap-2">
                        <span
                          className="w-7 shrink-0 text-right text-xs tabular-nums"
                          style={{ color: "var(--dim)" }}
                        >
                          {chunk.index + 1}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-sm"
                          style={{ color: "var(--text)" }}
                          title={chunk.heading}
                        >
                          {chunk.heading}
                        </span>
                        <button
                        type="button"
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full disabled:opacity-60"
                        style={{ background: "var(--surface-alt)", color: "var(--dim)" }}
                        aria-label={T.voice.novelVoiceChunkRegenerateAria(chunk.index + 1)}
                        title={T.voice.regenerate}
                        disabled={!toolAvailable || isGenerating || regenerating}
                        onClick={() => onRegenerateChunk(chapter, chunk)}
                      >
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.4"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          className={
                            regenerating || chunk.job_status === "running"
                              ? "animate-spin"
                              : undefined
                          }
                        >
                          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                          <path d="M21 3v6h-6" />
                        </svg>
                        </button>
                      </div>
                      <div className="mt-1 flex items-center gap-2 pl-9">
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-xs font-bold whitespace-nowrap"
                          style={badge.style}
                        >
                          {badge.label}
                        </span>
                        <span
                          className="shrink-0 text-xs tabular-nums"
                          style={{ color: "var(--dim)" }}
                        >
                          {T.voice.novelVoiceChunkLines(chunk.lines)}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
        {!toolAvailable && (
          <p className="mt-3 shrink-0 text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
            {T.voice.toolRequired}
          </p>
        )}
        {error && (
          <p className="mt-3 shrink-0 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {error}
          </p>
        )}
        <button
          type="button"
          className="mt-4 w-full shrink-0 rounded-full py-3 font-bold disabled:opacity-60"
          style={{ background: "var(--accent-bg)", color: "var(--on-accent)" }}
          disabled={!toolAvailable || starting || planned === 0}
          onClick={onGenerate}
        >
          {starting
            ? T.voice.novelVoiceGenerateStarting
            : planned > 0
              ? T.voice.novelVoiceGenerateAtOnce(planned)
              : queued > 0
                ? T.voice.novelVoiceGenerating(ready, total, queued)
                : T.voice.novelVoiceGenerateNonePlanned}
        </button>
      </div>
    </div>,
    portalTarget,
  );
}

/**
 * 章（または全章）の音声生成・再生ボタン群。本文ヘッダー（compact）と
 * 目次の章セル・上部で共用する。有効化していない時は出さない。
 * 生成ボタンはすぐ生成せず生成ウィンドウを開く（再生はすぐ再生）。
 */
export function NovelVoiceControls({
  novelId,
  novelTitle,
  coverUrl,
  data,
  chapter,
  compact = false,
}: {
  novelId: number;
  novelTitle: string;
  coverUrl: string | null;
  data: NovelVoiceState | undefined;
  /** 対象の章。省略時は全章。 */
  chapter?: NovelVoiceChapter;
  compact?: boolean;
}) {
  const queryClient = useQueryClient();
  const player = useVoicePlayer();
  const [error, setError] = useState("");
  // 生成ウィンドウ。生成ボタンでは開くだけで、
  // 生成はウィンドウの「まとめて生成する」で始まる。まとめて生成は
  // まだ生成していない分だけが対象で、生成済みの塊は作り直さない
  // （force は付けない。再生成アイコンから開いても同じで、生成済みの
  // 塊を作り直すのは各セルの再生成だけ）。
  const [generateOpen, setGenerateOpen] = useState(false);
  const openGenerate = () => {
    setError("");
    setGenerateOpen(true);
  };
  const request = useMutation({
    mutationFn: () =>
      api.requestNovelVoice({
        novel_id: novelId,
        ...(chapter ? { chapter_no: chapter.chapter_no } : {}),
      }),
    onSuccess: () => {
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["novel-voice", novelId] });
    },
    onError: () => setError(T.voice.requestFailed),
  });
  // 生成ウィンドウの各セルの再生成。その塊だけ作り直す。
  const requestChunk = useMutation({
    mutationFn: (args: { chapterNo: number | null; chunkIndex: number }) =>
      api.requestNovelVoice({
        novel_id: novelId,
        chapter_no: args.chapterNo,
        chunk_index: args.chunkIndex,
        force: true,
      }),
    onSuccess: () => {
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["novel-voice", novelId] });
    },
    onError: () => setError(T.voice.requestFailed),
  });
  const cancel = useMutation({
    mutationFn: () => api.cancelVoiceJobs({ target_kind: "novel", target_id: novelId }),
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: ["novel-voice", novelId] }),
  });
  if (!novelVoiceEnabled(data) || !data) return null;
  const chapters = chapter ? [chapter] : data.chapters;
  const total = chapters.reduce((sum, c) => sum + c.total_chunks, 0);
  if (total === 0) return null;
  const ready = chapters.reduce((sum, c) => sum + c.ready_count, 0);
  const queued = chapters.reduce((sum, c) => sum + c.queued_count, 0);
  const label = chapter ? chapter.label : novelTitle;
  // 章単位再生では次の章の情報も付ける（章の終わりの「次へ」で
  // 次の章へ移れるように）。全章再生は
  // キュー自体が章をまたぐため従来通り。
  const chapterIndex = chapter
    ? data.chapters.findIndex((c) => c.chapter_no === chapter.chapter_no)
    : -1;
  const playItems =
    chapter && chapterIndex >= 0
      ? novelChapterPlayItems(
          novelId,
          novelTitle,
          coverUrl,
          data.chapters,
          chapterIndex,
        )
      : novelPlayItems(novelId, novelTitle, coverUrl, chapters);
  const playingThis =
    player.currentKey != null &&
    player.nowPlaying?.novel === true &&
    playItems.some((i) => i.key === player.currentKey) &&
    // 一時停止中も「停止」を出す（押すと最初から再生し直さず止まる）。
    (player.playing || player.paused || player.queue.length > 0);
  const buttonClass = compact
    ? "flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold disabled:opacity-60"
    : "flex items-center gap-1 rounded-full px-3 py-1 text-xs font-bold disabled:opacity-60";
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {ready > 0 && (
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(playingThis)}
          aria-label={T.voice.novelVoicePlayAria(label)}
          onClick={() => (playingThis ? player.stop() : player.playQueue(playItems))}
        >
          {playingThis
            ? <><StopGlyph />{T.voice.novelVoiceStop}</>
            : <><PlayGlyph />{chapter ? T.voice.novelVoicePlay : T.voice.novelVoicePlayAll}</>}
        </button>
      )}
      {queued > 0 ? (
        // 生成中表示も押すと生成ウィンドウが開き、塊ごとの進み具合が分かる。
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(false)}
          aria-label={T.voice.novelVoiceGenerateAria(label)}
          aria-haspopup="dialog"
          onClick={openGenerate}
        >
          <span aria-live="polite">
            {compact
              ? T.voice.novelVoiceGeneratingCompact(queued)
              : T.voice.novelVoiceGenerating(ready, total, queued)}
          </span>
        </button>
      ) : ready < total ? (
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(false)}
          aria-label={T.voice.novelVoiceGenerateAria(label)}
          aria-haspopup="dialog"
          onClick={openGenerate}
        >
          {`🔊 ${chapter ? T.voice.novelVoiceGenerate : T.voice.novelVoiceGenerateAll}（${T.voice.novelVoiceProgress(ready, total)}）`}
        </button>
      ) : (
        <button
          type="button"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full disabled:opacity-60"
          style={chipStyle(false)}
          aria-label={T.voice.novelVoiceRegenerateAria}
          aria-haspopup="dialog"
          title={T.voice.regenerate}
          onClick={openGenerate}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={request.isPending ? "animate-spin" : undefined}
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
        </button>
      )}
      {!chapter && queued > 0 && (
        <button
          type="button"
          className={buttonClass}
          style={chipStyle(false)}
          disabled={cancel.isPending}
          onClick={() => cancel.mutate()}
        >
          {T.voice.novelVoiceCancelGenerate}
        </button>
      )}
      {!data.tool_available && (
        <span className="basis-full text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
          {T.voice.toolRequired}
        </span>
      )}
      {error && !generateOpen && (
        <span className="text-xs" style={{ color: "var(--danger)" }}>
          {error}
        </span>
      )}
      {generateOpen && (
        <NovelVoiceGenerateSheet
          label={label}
          subtitle={chapter ? novelTitle : T.voice.novelVoiceAllChapters}
          chapters={chapters}
          toolAvailable={data.tool_available}
          starting={request.isPending}
          error={error}
          onGenerate={() => request.mutate()}
          onRegenerateChunk={(targetChapter, chunk) =>
            requestChunk.mutate({
              chapterNo: targetChapter.chapter_no,
              chunkIndex: chunk.index,
            })
          }
          regeneratingKey={
            requestChunk.isPending && requestChunk.variables
              ? `${requestChunk.variables.chapterNo ?? 0}:${requestChunk.variables.chunkIndex}`
              : null
          }
          onClose={() => setGenerateOpen(false)}
        />
      )}
    </span>
  );
}

/**
 * 小説の音声設定ウィンドウ。本文ページの
 * 設定欄の「音声設定」から開く。未設定か生成するボイスを選び、SEは
 * 指定できない。声の速さなどは通常のキャラと同じように決められる。
 * 下余白は Muse のフッター分を避ける
 * （theme.css の sheet-overlay 参照。
 * 読み込み中表示も同じ）。
 */
export function NovelVoiceSheet({
  novelId,
  novelTitle,
  onClose,
}: {
  novelId: number;
  novelTitle: string;
  onClose: () => void;
}) {
  const backdropClose = useBackdropClose(onClose);
  const queryClient = useQueryClient();
  const query = useNovelVoiceState(novelId);
  const data = query.data;
  const [error, setError] = useState("");
  const [style, setStyle] = useState<string | null>(null);
  const [speed, setSpeed] = useState<number | null>(null);
  const [seed, setSeed] = useState<string | null>(null);
  const [readingText, setReadingText] = useState<string | null>(null);
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["novel-voice", novelId] });
  };
  const save = useMutation({
    mutationFn: (args: Parameters<typeof api.saveNovelVoice>[0]) => api.saveNovelVoice(args),
    onSuccess: () => {
      setError("");
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.saveFailed),
  });
  const speedSamples = useMutation({
    mutationFn: (voiceId: string) => api.prepareVoiceSpeedSamples({ voice_id: voiceId }),
    onSuccess: (result) => {
      setError(result.failed > 0 ? T.voice.speedSamplesPartialFailed : "");
      invalidate();
    },
    onError: (e) =>
      setError(e instanceof Error && e.message ? e.message : T.voice.speedSamplesFailed),
  });
  const player = useVoicePlayer();
  const samples = usePrepareVoiceSamples(
    data?.voices,
    !!data?.enabled && !!data?.tool_available,
  );
  const sampleUrl = data?.voices.find((v) => v.id === data.voice_id)?.sample_url;
  const speedSampleUrl = data?.speed_samples.find(
    (sample) => Math.round(sample.speed * 100) === Math.round((speed ?? data.speed) * 100),
  )?.url;
  useEffect(() => {
    if (sampleUrl) player.prefetch(sampleUrl);
  }, [player, sampleUrl]);
  useEffect(() => {
    if (speedSampleUrl) player.prefetch(speedSampleUrl);
  }, [player, speedSampleUrl]);
  if (!data) {
    return (
      <div
        className="sheet-overlay"
        role="dialog"
        aria-modal="true"
        aria-label={T.voice.novelVoiceTitle}
        {...backdropClose}
      >
        <div
          className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
          style={{ background: "var(--surface)" }}
        >
          <SheetHeader title={T.voice.novelVoiceTitle} closeAria={T.common.close} onClose={onClose} />
          <p
            className="mt-3 text-sm"
            style={{ color: query.isError ? "var(--danger)" : "var(--dim)" }}
            role={query.isError ? "alert" : "status"}
          >
            {query.isError ? T.common.loadFailed : T.common.loading}
          </p>
        </div>
      </div>
    );
  }
  const currentVoice = data.voices.find((v) => v.id === data.voice_id);
  const currentSpeed = speed ?? data.speed;
  const currentSpeedSample = data.speed_samples.find(
    (sample) => Math.round(sample.speed * 100) === Math.round(currentSpeed * 100),
  );
  const speedSampleKey = currentVoice
    ? `speed-sample:${currentVoice.id}:${Math.round(currentSpeed * 100)}`
    : "";
  const readingValue =
    readingText ?? data.reading.map((r) => `${r.from}=${r.to}`).join("\n");
  const saveProfile = (patch: Partial<Parameters<typeof api.saveNovelVoice>[0]>) => {
    save.mutate({
      novel_id: novelId,
      voice_id: data.voice_id,
      style: style ?? data.style,
      speed: speed ?? data.speed,
      seed: seed == null ? data.seed : seed.trim() === "" ? null : Number(seed),
      reading: readingValue
        .split("\n")
        .map((line) => line.split("="))
        .filter((parts) => parts.length >= 2 && parts[0]!.trim() && parts[1]!.trim())
        .map((parts) => ({ from: parts[0]!.trim(), to: parts.slice(1).join("=").trim() })),
      emotion: data.emotion,
      ...patch,
    });
  };
  const emotionLabel = (v: string) =>
    v === "off" ? T.voice.emotionOff : v === "standard" ? T.voice.emotionStandard : T.voice.emotionWeak;
  return (
    <div
      className="sheet-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={T.voice.novelVoiceTitle}
      {...backdropClose}
    >
      <div
        className="max-h-full w-full max-w-2xl overflow-y-auto rounded-3xl p-5"
        style={{ background: "var(--surface)" }}
      >
        <SheetHeader title={T.voice.novelVoiceTitle} closeAria={T.common.close} onClose={onClose} />
        <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
          {novelTitle}
        </p>
        {!data.tool_available && (
          <p className="mt-3 shrink-0 text-xs font-bold leading-relaxed" style={{ color: "var(--danger)" }} role="alert">
            {T.voice.toolRequired}
          </p>
        )}
        <div className="mt-2">
          <SelectRow
            label={T.voice.voiceAssign}
            value={data.voice_id ? data.voice_id : "__unset"}
            options={[
              { value: "__unset", label: T.voice.voiceUnset },
              ...data.voices.map((v) => ({
                value: v.id,
                label: voiceOptionLabel(v),
              })),
            ]}
            onChange={(v) => saveProfile({ voice_id: v === "__unset" ? "" : v })}
          />
          {data.voice_id && (
            <>
              <p className="py-1 text-xs" style={{ color: "var(--dim)" }}>
                {T.voice.novelVoiceDesc}
              </p>
              {currentVoice?.caption && (
                <p className="py-0.5 text-xs" style={{ color: "var(--dim)" }}>
                  {currentVoice.caption}
                </p>
              )}
              {currentVoice?.available && (
                <div className="flex flex-wrap items-center gap-2 py-1">
                  <button
                    type="button"
                    className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    aria-label={T.voice.sampleAria(currentVoice.display_name)}
                    disabled={!currentVoice.sample_url && samples.preparing}
                    onClick={() => {
                      if (currentVoice.sample_url) {
                        player.toggle(`sample:${currentVoice.id}`, currentVoice.sample_url);
                      } else {
                        samples.retry();
                      }
                    }}
                  >
                    {currentVoice.sample_url
                      ? player.currentKey === `sample:${currentVoice.id}` && player.playing
                        ? <><StopGlyph />{T.voice.stop}</>
                        : <><PlayGlyph />{T.voice.samplePlay}</>
                      : samples.preparing
                        ? T.voice.samplePreparing
                        : <><PlayGlyph />{T.voice.samplePlay}</>}
                  </button>
                  {!currentVoice.sample_url && !samples.preparing && samples.failed && (
                    <span className="text-xs" style={{ color: "var(--danger)" }}>
                      {T.voice.sampleFailed}
                    </span>
                  )}
                </div>
              )}
              <div className="py-2">
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.voice.styleLabel}
                </p>
                <input
                  {...FIELDS.saveNovelVoice.style}
                  className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  aria-label={T.voice.styleLabel}
                  placeholder={T.voice.stylePlaceholder}
                  value={style ?? data.style}
                  onChange={(e) => setStyle(e.target.value)}
                  onBlur={() => style != null && saveProfile({})}
                />
              </div>
              <div className="py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                    {T.voice.speedLabel}: {currentSpeed.toFixed(2)}
                  </p>
                  <button
                    type="button"
                    className="rounded-full px-4 py-1.5 text-sm font-bold disabled:opacity-60"
                    style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                    disabled={
                      !currentVoice?.available ||
                      !data.tool_available ||
                      speedSamples.isPending ||
                      data.speed_samples.length >= 15
                    }
                    onClick={() => currentVoice && speedSamples.mutate(currentVoice.id)}
                  >
                    {speedSamples.isPending
                      ? T.voice.speedSamplesGenerating
                      : data.speed_samples.length >= 15
                        ? T.voice.speedSamplesGenerated
                        : T.voice.speedSamplesGenerate}
                  </button>
                </div>
                <input
                  type="range"
                  className="w-full"
                  aria-label={T.voice.speedLabel}
                  min={0.7}
                  max={1.4}
                  step={0.05}
                  value={currentSpeed}
                  onChange={(e) => setSpeed(Number(e.target.value))}
                  onMouseUp={() => speed != null && saveProfile({})}
                  onTouchEnd={() => speed != null && saveProfile({})}
                />
                {currentVoice?.available && currentSpeedSample && (
                  <div className="flex flex-wrap items-center gap-2 py-1">
                    <button
                      type="button"
                      className="rounded-full px-4 py-1.5 text-sm font-bold"
                      style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                      aria-label={T.voice.speedSampleAria(
                        currentVoice.display_name,
                        currentSpeed.toFixed(2),
                      )}
                      onClick={() =>
                        currentSpeedSample &&
                        player.toggle(speedSampleKey, currentSpeedSample.url)
                      }
                    >
                      {player.currentKey === speedSampleKey && player.playing
                        ? <><StopGlyph />{T.voice.stop}</>
                        : <><PlayGlyph />{T.voice.speedSamplePlay(currentSpeed.toFixed(2))}</>}
                    </button>
                  </div>
                )}
              </div>
              <SelectRow
                label={T.voice.novelVoiceEmotion}
                value={data.emotion}
                options={[
                  {
                    value: "inherit",
                    label: T.voice.roleEmotionInherit(emotionLabel(data.global_emotion)),
                  },
                  { value: "off", label: T.voice.emotionOff },
                  { value: "weak", label: T.voice.emotionWeak },
                  { value: "standard", label: T.voice.emotionStandard },
                ]}
                onChange={(v) =>
                  saveProfile({ emotion: v as "inherit" | "off" | "weak" | "standard" })
                }
              />
              <div className="py-2">
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.voice.seedLabel}
                </p>
                <input
                  {...FIELDS.saveNovelVoice.seed}
                  className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  aria-label={T.voice.seedLabel}
                  inputMode="numeric"
                  value={seed ?? (data.seed == null ? "" : String(data.seed))}
                  onChange={(e) => setSeed(e.target.value)}
                  onBlur={() => seed != null && saveProfile({})}
                />
              </div>
              <div className="py-2">
                <p className="text-sm font-bold" style={{ color: "var(--text)" }}>
                  {T.voice.readingLabel}
                </p>
                <textarea
                  className="mt-1 w-full rounded-2xl px-3 py-2 text-sm"
                  style={{ background: "var(--surface-alt)", color: "var(--text)" }}
                  rows={3}
                  aria-label={T.voice.readingLabel}
                  placeholder={T.voice.readingPlaceholder}
                  value={readingValue}
                  onChange={(e) => setReadingText(e.target.value)}
                  onBlur={() => {
                    if (readingText != null) {
                      saveProfile({});
                      setReadingText(null);
                    }
                  }}
                />
              </div>
            </>
          )}
        </div>
        {error && (
          <p className="mt-2 text-sm" style={{ color: "var(--danger)" }} role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
