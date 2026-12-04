import { defineAction, z } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { categoryDescendantIds, pruneAncestorCategoryIds } from "./category-tree";
import { okResponse } from "./action-shared";
import { addAppLog } from "./app-log";
import { getDb, getMeta, setMeta, getCharacterOrThrow } from "./core";
import { sweepTimeouts } from "./failures";
import { profileSourceImageFileUrl } from "./import-profile";
import { parseAvatarProfile } from "./profile";
import { resolveRequestState, buildRequestInfo } from "./requests";
import { characterOut, categoryIdsByCharacter, chatHomeStats, charImageUrl, groupMemberRows, groupHomeStats, allCategoryRows, normalizeAllCharacterCategories, replaceCharacterCategories } from "./state-builders";
import { TOPIC_MAX_AUTO, autoTopicActive } from "./topics";
export const homeActions = {
  listHome: defineAction({
    description: "キャラ一覧とグループ一覧（未返信数・リクエスト状態つき）を返します。",
    request: z.object({}),
    response: z.object({
      char_sort: z.enum(["added", "gojuon", "recent"]),
      char_sort_dir: z.enum(["asc", "desc"]),
      char_compact: z.boolean(),
      categories: z.array(z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() })),
      characters: z.array(characterOut),
      groups: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          status: z.string(),
          member_names: z.array(z.string()),
          member_image_urls: z.array(z.string().nullable()),
          unreplied_count: z.number(),
          unread_count: z.number(),
          request_status: z.string(),
          // お気に入り（2026-12-04）: 一覧の⭐️表示と、お気に入り優先の
          // 並び替えに使う（characters 側と同じ意味）。
          is_favorite: z.boolean(),
          // 「自動設定」（自動投稿）が有効かどうか。一覧で有効なグループの
          // 行の枠色を変えて見分けるために使う（characters 側と同じ意味）。
          auto_topic_enabled: z.boolean(),
          // 自動投稿の残り回数（characters 側と同じ意味）。自動がオンでも
          // 残り0なら一覧の枠色とバッジは付けず、通常表示に戻す。
          auto_topic_remaining: z.number(),
          // 自動投稿が実際に発火し得る状態かどうか（characters 側と
          // 同じ意味）。一覧の「自動：N」バッジと枠色はこの値で表示する。
          auto_topic_active: z.boolean(),
          // このグループを対象にするスケジュール（既存グループ型）が1個以上
          // あるかどうか。一覧で自動より暗い青の枠色と「スケジュール」の
          // バッジを付けて見分けるために使う（自動と両方ある時は自動の
          // 枠色を優先し、バッジは両方付ける）。
          scheduled: z.boolean(),
          first_unread_seq: z.number().nullable(),
          // 一覧の更新順ソート用（設計書 v2.0 / A）: 最終発言時刻（自動生成分も
          // 含む）。発言が無い場合はグループ作成時刻で代用する。
          last_activity_at: z.string(),
          // 最後の発言のプレビュー（一覧用、LINE風）: 最後の発言本文（空白・
          // 改行を畳んで先頭200文字まで）と、キャラ発言の時の発言者表示名
          // （それ以外は空文字）。発言が無い場合は本文は空文字。
          last_message_preview: z.string(),
          last_message_speaker: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = getDb(ctx);
      await sweepTimeouts(db);
      const chars = await db.select().from(schema.characters).orderBy(asc(schema.characters.id));
      const catMap = await categoryIdsByCharacter(db);
      const charList = [];
      for (const c of chars) {
        const stats = await chatHomeStats(db, c);
        const { active, latest } = await resolveRequestState(db, "chat", c.id);
        const info = await buildRequestInfo(db, "chat", c.id, active, latest, stats.unrepliedCount);
        const catIds = catMap.get(c.id) ?? [];
        charList.push({
          id: c.id,
          name: c.name,
          display_name: c.displayName,
          image_url: await charImageUrl(ctx, c),
          has_image: !!c.imageBlobKey,
          source_image_url: (() => {
            const p = parseAvatarProfile(c.sourceJson);
            return p ? (profileSourceImageFileUrl(p) ?? null) : null;
          })(),
          theme_color: c.themeColor,
          is_favorite: c.isFavorite === 1,
          unreplied_count: stats.unrepliedCount,
          unread_count: stats.unreadCount,
          request_status: info.status,
          category_ids: catIds,
          first_unread_seq: stats.firstUnreadSeq,
          last_activity_at: stats.lastActivityAt,
          last_message_preview: stats.lastMessagePreview,
          auto_topic_enabled: c.autoTopicEnabled === 1,
          auto_topic_remaining: Math.max(0, TOPIC_MAX_AUTO - c.autoTopicCount),
          auto_topic_active: autoTopicActive({
            enabled: c.autoTopicEnabled,
            count: c.autoTopicCount,
            lastIsCharacter: stats.lastIsCharacter,
            latestStatus: active?.status ?? latest?.status ?? null,
          }),
        });
      }
      const groupRows = await db.select().from(schema.groups).orderBy(asc(schema.groups.id));
      // 既存グループ型スケジュールの対象になっているグループIDの集合。
      // スケジュールが1個でもあれば、そのグループは一覧で枠色＋バッジ表示する。
      const schedRows = await db.select().from(schema.schedules);
      const scheduledGroupIds = new Set(
        schedRows
          .filter((s) => s.targetType === "existing" && s.targetGroupId != null)
          .map((s) => s.targetGroupId as number),
      );
      const groupList = [];
      for (const g of groupRows) {
        const members = await groupMemberRows(db, g.id);
        const stats = await groupHomeStats(db, g);
        const { active, latest } = await resolveRequestState(db, "group", g.id);
        const info = await buildRequestInfo(db, "group", g.id, active, latest, stats.unrepliedCount);
        groupList.push({
          id: g.id,
          name: g.name,
          status: g.status,
          member_names: members.map((m) => m.character?.displayName ?? "（削除済み）"),
          member_image_urls: await Promise.all(members.map((m) => (m.character ? charImageUrl(ctx, m.character) : Promise.resolve(null)))),
          unreplied_count: stats.unrepliedCount,
          unread_count: stats.unreadCount,
          request_status: info.status,
          is_favorite: g.isFavorite === 1,
          auto_topic_enabled: g.autoTopicEnabled === 1,
          auto_topic_remaining: Math.max(0, TOPIC_MAX_AUTO - g.autoTopicCount),
          auto_topic_active: autoTopicActive({
            enabled: g.autoTopicEnabled,
            count: g.autoTopicCount,
            lastIsCharacter: stats.lastIsCharacter,
            latestStatus: active?.status ?? latest?.status ?? null,
          }),
          scheduled: scheduledGroupIds.has(g.id),
          first_unread_seq: stats.firstUnreadSeq,
          last_activity_at: stats.lastActivityAt ?? g.createdAt.toISOString(),
          last_message_preview: stats.lastMessagePreview,
          last_message_speaker: stats.lastMessageSpeaker,
        });
      }
      const savedSortRaw = await getMeta(db, "pref_char_sort");
      const savedSort: "added" | "gojuon" | "recent" =
        savedSortRaw === "gojuon" ? "gojuon" : savedSortRaw === "recent" ? "recent" : "added";
      const categoryRows = await db.select().from(schema.categories).orderBy(asc(schema.categories.id));
      return {
        char_sort: savedSort,
        char_sort_dir: ((await getMeta(db, "pref_char_sort_dir")) === "desc" ? "desc" : "asc") as "asc" | "desc",
        char_compact: (await getMeta(db, "pref_char_compact")) === "1",
        categories: categoryRows.map((c) => ({ id: c.id, name: c.name, parent_id: c.parentId ?? null })),
        characters: charList,
        groups: groupList,
      };
    },
  }),

  setFavorite: defineAction({
    description: "チャット（1対1またはグループ）のお気に入り登録／解除を切り替えます。お気に入りのチャットは一覧で⭐️が付き、並び替えでは非お気に入りより常に前に並びます。",
    request: z.object({
      target_kind: z.enum(["chat", "group"]),
      target_id: z.number().int().positive(),
      is_favorite: z.boolean(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      if (args.target_kind === "chat") {
        const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.target_id));
        if (!rows[0]) throw new Error("キャラクターが見つかりません");
        await db
          .update(schema.characters)
          .set({ isFavorite: args.is_favorite ? 1 : 0 })
          .where(eq(schema.characters.id, args.target_id));
      } else {
        const rows = await db.select().from(schema.groups).where(eq(schema.groups.id, args.target_id));
        if (!rows[0]) throw new Error("グループが見つかりません");
        await db
          .update(schema.groups)
          .set({ isFavorite: args.is_favorite ? 1 : 0 })
          .where(eq(schema.groups.id, args.target_id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  saveListPrefs: defineAction({
    description: "キャラ一覧の並び替え（種類と昇順／降順）・簡易表示の選択をサーバ側に保存し、次回開いた時も保持します。",
    request: z.object({
      char_sort: z.enum(["added", "gojuon", "recent"]),
      char_sort_dir: z.enum(["asc", "desc"]),
      char_compact: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = getDb(ctx);
      await setMeta(db, "pref_char_sort", args.char_sort);
      await setMeta(db, "pref_char_sort_dir", args.char_sort_dir);
      await setMeta(db, "pref_char_compact", args.char_compact ? "1" : "0");
      return { ok: true };
    },
  }),

  createCategory: defineAction({
    description: "キャラ分類用のカテゴリを追加します。カテゴリ名は重複できません。parent_id を渡すとそのカテゴリの子（サブカテゴリ）として作成します。省略・null は最上位です。",
    request: z.object({
      name: z.string().trim().min(1).max(50),
      parent_id: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await allCategoryRows(db);
      if (rows.some((r) => r.name === args.name)) throw new Error("同じ名前のカテゴリが既にあります");
      const parentId = args.parent_id ?? null;
      if (parentId !== null && !rows.some((r) => r.id === parentId)) throw new Error("親カテゴリが見つかりません");
      const ins = await db.insert(schema.categories).values({ name: args.name, parentId }).returning({ id: schema.categories.id });
      // 親を指定して作った場合も、既存の全割り当てへ祖先除外ルールを適用し直す（v1.27）。
      if (parentId !== null) await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { id: ins[0]!.id, name: args.name, parent_id: parentId };
    },
  }),

  updateCategory: defineAction({
    description: "カテゴリの名前と親カテゴリを変更します。parent_id に null を渡すと最上位へ移動します。自分自身や自分の子孫を親にはできません（循環防止）。親子関係が変わった場合は、既存の全キャラの割り当てにも祖先除外ルール（子と祖先が重なったら子だけ残す）を適用し直します（設計書 v1.7.1）。",
    request: z.object({
      category_id: z.number().int().positive(),
      name: z.string().trim().min(1).max(50).optional(),
      parent_id: z.number().int().positive().nullable().optional(),
    }),
    response: z.object({ id: z.number(), name: z.string(), parent_id: z.number().nullable() }),
    async handler(ctx, args) {
      const db = getDb(ctx);
      const rows = await allCategoryRows(db);
      const target = rows.find((r) => r.id === args.category_id);
      if (!target) throw new Error("カテゴリが見つかりません");
      const nextName = args.name ?? target.name;
      if (args.name !== undefined && rows.some((r) => r.id !== target.id && r.name === args.name)) {
        throw new Error("同じ名前のカテゴリが既にあります");
      }
      let nextParent = target.parentId ?? null;
      if (args.parent_id !== undefined) {
        if (args.parent_id !== null) {
          if (!rows.some((r) => r.id === args.parent_id)) throw new Error("親カテゴリが見つかりません");
          // 循環防止: 自分自身と自分の子孫は親にできない。
          if (categoryDescendantIds(rows, target.id).has(args.parent_id)) {
            throw new Error("自分自身や自分の子カテゴリを親にはできません");
          }
        }
        nextParent = args.parent_id;
      }
      const parentChanged = nextParent !== (target.parentId ?? null);
      await db.update(schema.categories).set({ name: nextName, parentId: nextParent }).where(eq(schema.categories.id, target.id));
      // 親子関係が変わったら、既存の全割り当てを子だけに整理し直す（v1.27）。
      if (parentChanged) await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { id: target.id, name: nextName, parent_id: nextParent };
    },
  }),

  deleteCategory: defineAction({
    description: "カテゴリを削除します。子カテゴリは削除したカテゴリの親の下へ付け替えます（親が無ければ最上位）。そのカテゴリだけが各キャラから外れます（他のカテゴリは残ります。キャラ自体は消えません）。",
    request: z.object({ category_id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.categories).where(eq(schema.categories.id, args.category_id));
      const target = rows[0];
      if (!target) throw new Error("カテゴリが見つかりません");
      // 子カテゴリは、削除するカテゴリの親の下へ付け替える（親が無ければ最上位）。
      await db.update(schema.categories).set({ parentId: target.parentId ?? null }).where(eq(schema.categories.parentId, args.category_id));
      await db.delete(schema.characterCategories).where(eq(schema.characterCategories.categoryId, args.category_id));
      // 旧カラム（characters.category_id）の再同期は行わない（同期自体を停止済み。
      // 読み側は character_categories のみを参照する）。
      await db.delete(schema.categories).where(eq(schema.categories.id, args.category_id));
      // 子の付け替えで親子関係が変わるため、残った割り当ても子だけに整理し直す（v1.27）。
      await normalizeAllCharacterCategories(db);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCharacterCategory: defineAction({
    description: "キャラのカテゴリを1つだけ設定します（互換用）。null を渡すと全カテゴリを外します。通常は setCharacterCategories を使います。",
    request: z.object({
      character_id: z.number().int().positive(),
      category_id: z.number().int().positive().nullable(),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const rows = await db.select().from(schema.characters).where(eq(schema.characters.id, args.character_id));
      if (!rows[0]) throw new Error("キャラクターが見つかりません");
      if (args.category_id !== null) {
        const cats = await db.select().from(schema.categories).where(eq(schema.categories.id, args.category_id));
        if (!cats[0]) throw new Error("カテゴリが見つかりません");
      }
      await replaceCharacterCategories(db, args.character_id, args.category_id === null ? [] : [args.category_id]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setCharacterCategories: defineAction({
    description: "キャラのカテゴリを複数設定します。渡したカテゴリIDの一覧で丸ごと差し替えます（空配列で全て外して未分類にします）。同じカテゴリは複数のキャラに設定でき、1キャラが複数カテゴリに属せます。ただし子カテゴリとその祖先カテゴリ（親・祖父…）は同時には付けられません: 両方が含まれる場合は祖先側を落として子（より深い方）だけを保存します（設計書 v1.7.1）。",
    request: z.object({
      character_id: z.number().int().positive(),
      category_ids: z.array(z.number().int().positive()).max(100),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      const db = getDb(ctx);
      const c = await getCharacterOrThrow(db, args.character_id);
      const uniq = [...new Set(args.category_ids)];
      const catRows = await allCategoryRows(db);
      if (uniq.length > 0 && uniq.some((id) => !catRows.some((c) => c.id === id))) {
        throw new Error("カテゴリが見つかりません");
      }
      // 祖先除外（v1.27）: 子と祖先が両方含まれていたら祖先側を落としてから保存する。
      const pruned = pruneAncestorCategoryIds(catRows, uniq);
      await replaceCharacterCategories(db, args.character_id, pruned);
      const catNames = pruned.map((id) => catRows.find((c) => c.id === id)?.name).filter(Boolean);
      await addAppLog(
        db,
        "settings",
        `キャラ設定を変更: ${c.displayName}`,
        catNames.length ? `カテゴリを変更しました: ${catNames.join("、")}` : "カテゴリを全て外しました（未分類）。",
        "character",
        args.character_id,
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
};
