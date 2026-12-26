import { useState } from "react";
import { TEXTS as T } from "./display-texts";
import type { NovelInputDraft } from "./novel-input-draft";

type Style = NovelInputDraft["style"];
const openStyles: Style[] = ["objective", "emotional", "minimal"];
const focusedStyles: Style[] = ["subjective", ...openStyles];

// 同じ本屋の閉店を、視点指定時は店主の娘・澪から描く。例文は生成には使わない。
const openExamples = {
  objective: "午後六時、最後の客が書店を出た。店主は入口の札を裏返し、娘の澪と二人で看板を下ろした。商店街で四十二年続いた店だった。",
  emotional: "夕日が棚の抜けた跡を金色に染めていた。父と娘が看板を下ろすと、壁には四十二年分の雨を免れた、白い長方形が残った。",
  minimal: "最後の客が出た。\n「そっち、持てるか」\n娘がうなずいた。\n二人で下ろした看板の裏に、ツバメの巣があった。",
};
const focused = {
  subjective: {
    label: "主観的", desc: "キャラ本人の語りで、その人らしい考え方や物の見方を描きます。",
    example: "「そっち、持てるか」だって。私がいくつになったと思ってるんだろう。脚立の上で膝を震わせてるのは、お父さんのほうじゃない。",
  },
  objective: {
    label: "観察的", desc: "三人称で、視点キャラが見聞きしたことや内面に沿って描きます。",
    example: "澪が看板の端を支えると、父は最後のねじを外した。受け取ろうと左手を差し出したのに、父はねじを一本ずつ作業着の胸ポケットにしまった。",
  },
  emotional: {
    label: "叙情的", desc: "キャラ本人の語りで、情景に気持ちを重ねて描きます。",
    example: "看板を抱えたら、頬に夕方のぬくもりが移った。学校帰り、角を曲がると真っ先に見えた赤い「本」の字に、今、私の頬がくっついている。",
  },
  minimal: {
    label: "ミニマル", desc: "キャラ本人の短い語りで、言葉の間に気持ちをにじませます。",
    example: "父と看板を下ろした。\n「捨てるぞ」\n「うん」\n私は車の後ろの座席を倒した。",
  },
};

export function NovelStyles({ hasViewpoint, value, onChange }: {
  hasViewpoint: boolean; value: Style; onChange: (key: Style) => void;
}) {
  const [open, setOpen] = useState<Style | null>(null);
  const keys = hasViewpoint ? focusedStyles : openStyles;
  return (
    <div className="mt-2 flex flex-col gap-2" onKeyDown={e => {
      if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(null); }
    }}>
      {keys.map(k => {
        const { label, desc } = hasViewpoint ? focused[k] : T.novel.stylePresets[k]!;
        const example = hasViewpoint || k === "subjective" ? focused[k].example : openExamples[k];
        return (
          <div key={k}>
            <div className="flex items-center gap-2 rounded-3xl pr-3"
              style={{ background: value === k ? "var(--accent-soft)" : "var(--surface)", border: "1px solid var(--border)" }}>
              <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 py-2.5 pl-3">
                <input type="radio" name="novel-style" checked={value === k} onChange={() => onChange(k)} className="mt-0.5 h-5 w-5 shrink-0" />
                <span>
                  <span className="block text-sm font-bold">
                    {label}
                    {k === keys[0] && <span className="ml-2" style={{ color: "var(--danger)" }}>{T.novel.styleRecommended}</span>}
                  </span>
                  <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{desc}</span>
                </span>
              </label>
              <button type="button" aria-label={label + "の例文"} aria-expanded={open === k}
                aria-controls={"novel-example-" + k} onClick={() => setOpen(open === k ? null : k)}
                className="shrink-0 rounded-full px-3 py-2 text-xs font-bold"
                style={{ background: "var(--surface-alt)", border: "1px solid var(--border)" }}>例文</button>
            </div>
            <div hidden={open !== k} id={"novel-example-" + k} className="relative mt-2 rounded-2xl px-4 py-3"
              style={{ background: "var(--surface-alt)" }}>
              <span aria-hidden="true" className="absolute -top-1 right-9 h-3 w-3 rotate-45" style={{ background: "inherit" }} />
              <p className="whitespace-pre-line text-sm leading-relaxed">{example}</p>
              <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>※例文はイメージです。</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}
