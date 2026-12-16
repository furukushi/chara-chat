-- 指示書に沿って整理（2026-12-16）: reviews.review_kind へ "tidy" を、
-- reviews.status へ "awaiting_approval"（承認待ち）と "rejected"（却下）を
-- 追加する。どちらの列も CHECK 制約の無い text 列で、値集合はコード側
-- （schema.ts の enum）が正のため、DDL の変更は不要。このマイグレーションは
-- 変更の記録として置く（0057 と同じ形）。
SELECT 1;
