import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import type { ApiResponse } from "./api";
import { TEXTS as T } from "./display-texts";
import { CreatePageFieldLabel, CreatePageShell } from "./sheets";

type CatalogEntry = ApiResponse<typeof api, "getPromptCatalog">["entries"][number];

/**
 * プロンプト確認ページ（全体設定の「上級者向け」から開く）。
 * ウィンドウではなく一画面に広げ、小説の新規作成画面と同じ形式。
 * AIにプロンプトを与えて生成を行う場所を網羅し、各項目を展開すると
 * 上部に条件チェックボックス、その下に共通部分のプロンプトが出る。
 * 文面はサーバ側が実生成と同じ組み立て関数で作るため、表示と
 * 実生成が乖離しない。回ごとに変わる材料は〈…〉で示される。
 */
export function PromptsView({ back }: { back: () => void }) {
  const catalog = useQuery({
    queryKey: ["prompt-catalog"],
    queryFn: () => api.getPromptCatalog({}),
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  const entries = catalog.data?.entries ?? [];
  const categories: string[] = [];
  for (const entry of entries) {
    if (!categories.includes(entry.category)) categories.push(entry.category);
  }
  return (
    <CreatePageShell title={T.prompts.title} leftLabel={T.common.back} onLeft={back}>
      <section>
        <p className="text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
          {T.prompts.note}
        </p>
        {catalog.isPending && (
          <p className="mt-4 text-sm" style={{ color: "var(--dim)" }} role="status">
            {T.prompts.loading}
          </p>
        )}
        {catalog.isError && (
          <div className="mt-4">
            <p className="text-sm" style={{ color: "var(--danger)" }} role="alert">
              {T.prompts.loadFailed}
            </p>
            <button
              type="button"
              onClick={() => void catalog.refetch()}
              className="mt-2 rounded-full px-4 py-2 text-sm font-bold"
              style={{ background: "var(--surface-alt)", color: "var(--text)" }}
            >
              {T.prompts.retry}
            </button>
          </div>
        )}
      </section>
      {categories.map((category) => (
        <section key={category} aria-label={category}>
          <CreatePageFieldLabel>{category}</CreatePageFieldLabel>
          <div className="mt-3 flex flex-col gap-2">
            {entries
              .filter((entry) => entry.category === category)
              .map((entry) => (
                <PromptEntry key={entry.id} entry={entry} />
              ))}
          </div>
        </section>
      ))}
    </CreatePageShell>
  );
}

function PromptEntry({ entry }: { entry: CatalogEntry }) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Record<string, string>>(() =>
    Object.fromEntries(entry.groups.map((group) => [group.id, group.default_value])),
  );
  const preview = useQuery({
    queryKey: ["prompt-preview", entry.id, options],
    queryFn: () => api.getPromptPreview({ entry_id: entry.id, options }),
    enabled: open,
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });
  return (
    <div
      className="overflow-hidden rounded-3xl"
      style={{ background: "var(--surface)", border: "1px solid var(--border)" }}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="collapsible-header flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <span className="min-w-0">
          <span className="block text-sm font-bold" style={{ color: "var(--text)" }}>
            {entry.title}
          </span>
          <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {entry.description}
          </span>
        </span>
        <span aria-hidden="true" className="shrink-0 text-sm" style={{ color: "var(--dim)" }}>
          {open ? "▲" : "▼"}
        </span>
      </button>
      {open && (
        <div className="border-t px-4 py-3" style={{ borderColor: "var(--border)" }}>
          {entry.groups.length > 0 && (
            <div className="flex flex-col gap-3">
              {entry.groups.map((group) =>
                group.kind === "flag" ? (
                  <label key={group.id} className="flex cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={options[group.id] === "on"}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          [group.id]: e.target.checked ? "on" : "off",
                        }))
                      }
                      aria-label={`${entry.title}: ${group.label}`}
                      className="h-5 w-5 shrink-0"
                      style={{ accentColor: "var(--accent)" }}
                    />
                    <span className="text-sm font-bold" style={{ color: "var(--text)" }}>
                      {group.label}
                    </span>
                  </label>
                ) : (
                  <fieldset key={group.id}>
                    <legend className="text-sm font-bold" style={{ color: "var(--text)" }}>
                      {group.label}
                    </legend>
                    <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1.5">
                      {group.choices.map((choice) => (
                        <label
                          key={choice.value}
                          className="flex cursor-pointer items-center gap-2"
                        >
                          <input
                            type="checkbox"
                            checked={options[group.id] === choice.value}
                            onChange={() =>
                              setOptions((prev) => ({ ...prev, [group.id]: choice.value }))
                            }
                            aria-label={`${entry.title}: ${group.label} ${choice.label}`}
                            className="h-5 w-5 shrink-0"
                            style={{ accentColor: "var(--accent)" }}
                          />
                          <span className="text-sm" style={{ color: "var(--text)" }}>
                            {choice.label}
                          </span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ),
              )}
            </div>
          )}
          {preview.isPending && (
            <p className="mt-3 text-sm" style={{ color: "var(--dim)" }} role="status">
              {T.prompts.loading}
            </p>
          )}
          {preview.isError && (
            <div className="mt-3">
              <p className="text-sm" style={{ color: "var(--danger)" }} role="alert">
                {T.prompts.loadFailed}
              </p>
              <button
                type="button"
                onClick={() => void preview.refetch()}
                className="mt-2 rounded-full px-4 py-2 text-sm font-bold"
                style={{ background: "var(--surface-alt)", color: "var(--text)" }}
              >
                {T.prompts.retry}
              </button>
            </div>
          )}
          {preview.data?.sections.map((section) => (
            <div key={section.label} className="mt-4">
              <h4 className="text-sm" style={{ color: "var(--text)" }}>
                <b>{section.label}</b>
              </h4>
              <hr className="mt-1.5" style={{ borderColor: "var(--border)" }} />
              <pre
                className="mt-2 overflow-x-auto rounded-2xl p-3 text-xs leading-relaxed whitespace-pre-wrap"
                style={{
                  background: "var(--surface-alt)",
                  color: "var(--text)",
                  border: "1px solid var(--border)",
                }}
              >
                {section.text}
              </pre>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
