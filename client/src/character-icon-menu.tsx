import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { CharacterCellMenuPopover } from "./character-menu";
import type { PopoverAnchor } from "./character-menu";
import { CategoryAssignSheet } from "./categories";
import { ImageEditSheet } from "./image-edit";
import { CharacterSettingsEditSheet, RenameCharacterSheet } from "./settings-form";
import { deviceKey } from "./shared";
import { CharacterVoiceSheet } from "./voice";

/**
 * チャット画面（個人／グループ）のキャラアイコンをタップした時に出す
 * 設定吹き出し。個人タブの各キャラの「⋯」と同じ項目で、各設定の
 * ウィンドウへ移れる。ただし「キャラクターを削除」は省く。
 *
 * 画像変更（保持JSONの画像URL）とカテゴリ設定は一覧データの項目が
 * 要るため、吹き出しを開いた時に listHome を取得する（通常は一覧から
 * 来ているためキャッシュ済み）。取得が終わるまではその2項目だけ
 * 選べない。
 */
export function CharacterIconMenu({
  character,
  anchor,
  anchorId,
  groupMembers,
  onClose,
}: {
  character: { id: number; display_name: string; image_url: string | null };
  anchor: PopoverAnchor;
  anchorId: string;
  /** グループチャットから開いた時の同席メンバー一覧（関係性のすぐ追加用）。 */
  groupMembers?: { id: number; display_name: string }[];
  onClose: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(true);
  const [sheet, setSheet] = useState<"settings" | "image" | "rename" | "category" | "voice" | null>(null);
  const home = useQuery({
    queryKey: ["home"],
    queryFn: () => api.listHome({ device_key: deviceKey() }),
    refetchOnWindowFocus: false,
  });
  const fullCharacter = home.data?.characters.find((c) => c.id === character.id) ?? null;
  const categories = home.data?.categories ?? [];

  // 吹き出しを閉じた時、項目を選んでシートを開いたのでなければ
  // （外側タップ・Esc・スクロール等）この部品ごと閉じる。項目選択時は
  // CellMenuPopover が onClose の直後に onSelect を呼ぶため、同じ描画で
  // sheet が入っており、ここでは閉じない。
  useEffect(() => {
    if (!popoverOpen && !sheet) onClose();
  }, [popoverOpen, sheet, onClose]);

  const target = { id: character.id, display_name: character.display_name };
  return (
    <>
      {popoverOpen && (
        <CharacterCellMenuPopover
          character={character}
          anchor={anchor}
          anchorId={anchorId}
          onClose={() => setPopoverOpen(false)}
          onEditSettings={() => setSheet("settings")}
          onEditImage={fullCharacter ? () => setSheet("image") : undefined}
          onRename={() => setSheet("rename")}
          onSetCategory={fullCharacter ? () => setSheet("category") : undefined}
          onVoiceSettings={() => setSheet("voice")}
        />
      )}
      {sheet === "settings" && (
        <CharacterSettingsEditSheet character={target} groupMembers={groupMembers} onClose={onClose} />
      )}
      {sheet === "image" && fullCharacter && (
        <ImageEditSheet
          characterId={character.id}
          characterName={character.display_name}
          currentImageUrl={fullCharacter.image_url}
          sourceImageUrl={fullCharacter.source_image_url}
          onClose={onClose}
        />
      )}
      {sheet === "rename" && (
        <RenameCharacterSheet character={target} onClose={onClose} />
      )}
      {sheet === "category" && fullCharacter && (
        <CategoryAssignSheet character={fullCharacter} categories={categories} onClose={onClose} />
      )}
      {sheet === "voice" && (
        <CharacterVoiceSheet characterId={character.id} characterName={character.display_name} onClose={onClose} />
      )}
    </>
  );
}
