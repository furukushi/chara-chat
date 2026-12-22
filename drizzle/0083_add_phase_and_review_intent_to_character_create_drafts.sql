-- キャラクター自動作成の生成後見直し:
-- phase は生成（create）と生成後の設定見直し（review、全体設定のAI）の
-- 工程、review_intent は見直しの意図。既存の下書きは生成工程として扱う。
ALTER TABLE character_create_drafts ADD COLUMN phase TEXT NOT NULL DEFAULT 'create';
--> statement-breakpoint
ALTER TABLE character_create_drafts ADD COLUMN review_intent TEXT NOT NULL DEFAULT '';
