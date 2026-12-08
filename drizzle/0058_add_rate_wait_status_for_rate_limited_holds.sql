-- 使用量上限の制限待ち（rate_wait、2026-12-08）: reply_requests / reviews /
-- regenerations / novel_work_items の status へ "rate_wait" を追加する。
-- status 列は CHECK 制約の無い text 列で、値集合はコード側（schema.ts の
-- enum）が正のため、DDL の変更は不要。このマイグレーションは変更の記録
-- として置く。
SELECT 1;
