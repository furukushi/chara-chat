import { useEffect, useRef, useState } from "react";
import type { CSSProperties, InputHTMLAttributes } from "react";
import { ANTIGRAVITY_MODEL_OPTIONS, CLAUDE_MODEL_OPTIONS, CODEX_MODEL_OPTIONS, COPILOT_MODEL_OPTIONS, GEMINI_MODEL_OPTIONS, TEXTS as T } from "./display-texts";
import type { GlobalSettings } from "./shared";

// -------------------------------------------------- 生成AIの選択部品
//
// 全体設定・小説の作品別AI指定・再生成で共用する、モデル選択と
// 実行可否の赤色警告。
//
// ModelPicker: エンジンごとのモデル選択肢に「その他（モデル名を
// 直接入力）」を足し、自由入力したモデル文字列をそのまま親へ渡す。
// 選択肢に無い保存値（自由入力済み）は、その他＋入力欄にその文字列を
// 出した状態で開く。検証はサーバ側 reply-ai.ts の isValidModelName と
// 同じ形（空文字・100文字超・制御文字・空白・シェルで特別な意味を
// 持つ文字を弾く）。
// commitOn="change"（小説・再生成）: 入力のたびに親の状態へ反映し、
// 有効かどうかを onValidityChange で知らせる（親は送信前に弾く）。
// commitOn="blur"（全体設定）: 入力欄から離れた時／Enter で、
// 有効な値だけを親へ渡す（親は即保存するため、打鍵ごとに保存しない）。

export type EngineKey = "antigravity" | "claude" | "muse" | "copilot" | "codex" | "gemini";
export type EngineStatus = GlobalSettings["engine_status"];

const CUSTOM_VALUE = "__custom__";

// サーバ側 reply-ai.ts の MODEL_NAME_PATTERN / MODEL_NAME_MAX と揃えること。
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@+]*$/;
const MODEL_NAME_MAX = 100;

export function isValidModelName(v: string): boolean {
  return v.length >= 1 && v.length <= MODEL_NAME_MAX && MODEL_NAME_PATTERN.test(v);
}

function optionsForEngine(engine: EngineKey): { value: string; label: string }[] {
  if (engine === "copilot") return COPILOT_MODEL_OPTIONS;
  if (engine === "codex") return CODEX_MODEL_OPTIONS;
  if (engine === "gemini") return GEMINI_MODEL_OPTIONS;
  if (engine === "antigravity") return ANTIGRAVITY_MODEL_OPTIONS;
  return CLAUDE_MODEL_OPTIONS;
}

export function ModelPicker({
  engine,
  value,
  onChange,
  onValidityChange,
  commitOn = "change",
  disabled = false,
  ariaLabel,
  selectId,
  selectClassName,
  selectStyle,
  inputClassName,
  fieldProps,
}: {
  engine: EngineKey;
  value: string;
  onChange: (model: string) => void;
  onValidityChange?: (valid: boolean) => void;
  commitOn?: "change" | "blur";
  disabled?: boolean;
  ariaLabel?: string;
  selectId?: string;
  selectClassName?: string;
  selectStyle?: CSSProperties;
  inputClassName?: string;
  // サーバの入力制限（FIELDS の該当項目）を自由入力欄へ渡すための口。
  fieldProps?: InputHTMLAttributes<HTMLInputElement>;
}) {
  const options = optionsForEngine(engine);
  const isKnown = (v: string) => options.some((o) => o.value === v);
  const [custom, setCustom] = useState(() => value !== "" && !isKnown(value));
  const [draft, setDraft] = useState(() => (value !== "" && !isKnown(value) ? value : ""));
  const [touched, setTouched] = useState(false);
  // 親から渡る値が外側で変わった時（エンジン切替・保存後の再取得など）
  // だけ表示を合わせ直す。入力中の打鍵で value が draft と同じ値に
  // なる経路（commitOn="change"）では触らない。
  const prevValueRef = useRef(value);
  const prevEngineRef = useRef(engine);
  useEffect(() => {
    if (prevEngineRef.current !== engine) {
      prevEngineRef.current = engine;
      prevValueRef.current = value;
      const known = optionsForEngine(engine).some((o) => o.value === value);
      setCustom(value !== "" && !known);
      setDraft(value !== "" && !known ? value : "");
      setTouched(false);
      return;
    }
    if (prevValueRef.current !== value) {
      prevValueRef.current = value;
      if (value !== draft) {
        const known = isKnown(value);
        setCustom(value !== "" && !known);
        setDraft(value !== "" && !known ? value : draft);
        if (known) setTouched(false);
      }
    }
    // draft / isKnown はこの効果の判定材料で、依存に入れると入力の
    // たびに走ってしまうため、value / engine の変化だけを見る。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, engine]);

  const draftValid = isValidModelName(draft.trim());
  useEffect(() => {
    onValidityChange?.(!custom || draftValid);
  }, [custom, draftValid, onValidityChange]);

  const selectValue = custom ? CUSTOM_VALUE : isKnown(value) ? value : CUSTOM_VALUE;
  const showError = custom && touched && !draftValid;

  const commitDraft = () => {
    const v = draft.trim();
    if (isValidModelName(v) && v !== value) onChange(v);
  };

  return (
    <>
      <select
        id={selectId}
        aria-label={ariaLabel ?? T.enginePicker.modelLabel}
        value={selectValue}
        disabled={disabled}
        onChange={(e) => {
          const v = e.target.value;
          if (v === CUSTOM_VALUE) {
            setCustom(true);
            setTouched(false);
            if (commitOn === "change") onChange(draft.trim());
          } else {
            setCustom(false);
            setTouched(false);
            onChange(v);
          }
        }}
        className={selectClassName}
        style={selectStyle}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
        <option value={CUSTOM_VALUE}>{T.enginePicker.customOption}</option>
      </select>
      {custom && (
        <span className="flex flex-col gap-1">
          <input
            type="text"
            {...fieldProps}
            aria-label={T.enginePicker.customAria}
            value={draft}
            disabled={disabled}
            placeholder={T.enginePicker.customPlaceholder}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => {
              setDraft(e.target.value);
              setTouched(true);
              if (commitOn === "change") onChange(e.target.value.trim());
            }}
            onBlur={() => {
              setTouched(true);
              if (commitOn === "blur") commitDraft();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && commitOn === "blur") {
                e.preventDefault();
                setTouched(true);
                commitDraft();
              }
            }}
            className={inputClassName ?? selectClassName}
            style={selectStyle}
          />
          {showError && (
            <span className="text-xs font-bold" role="alert" style={{ color: "var(--danger)" }}>
              {draft.trim() === "" ? T.enginePicker.customRequired : T.enginePicker.customInvalid}
            </span>
          )}
        </span>
      )}
    </>
  );
}

/**
 * 未導入・未ログイン・ログイン切れのエンジンへの赤色警告。
 * 実行可能（または判定結果がまだ無い／Muse）なら何も出さない。
 * 選択自体は禁止しないため、警告文だけを表示する。
 * 呼び出し側は選択中のエンジンだけを渡すこと（選択していないAIの
 * 未設定警告は出さない）。
 */
export function EngineWarning({
  status,
  engine,
}: {
  status: EngineStatus | undefined;
  engine: string;
}) {
  if (!status) return null;
  if (engine !== "antigravity" && engine !== "claude" && engine !== "copilot" && engine !== "codex" && engine !== "gemini") return null;
  const s = status[engine];
  if (s.available) return null;
  const name = T.enginePicker.engineNames[engine] ?? engine;
  // Gemini はAPIキー方式: binary は同梱アダプタの有無、credentials は
  // キーの有無を表すため、文言もキー向けにする。
  const text =
    engine === "gemini"
      ? !s.binary || !s.credentials
        ? T.enginePicker.geminiNotSet
        : T.enginePicker.geminiAuthExpired
      : !s.binary
        ? T.enginePicker.notInstalled(name)
        : !s.credentials
          ? T.enginePicker.notLoggedIn(name)
          : T.enginePicker.authExpired(name);
  return (
    <p className="mt-2 text-xs font-bold leading-relaxed" role="alert" style={{ color: "var(--danger)" }}>
      {text}
    </p>
  );
}
