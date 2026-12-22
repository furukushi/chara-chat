-- 既存作品は空のまま、従来の文体指定と手本を使う。
ALTER TABLE novels ADD COLUMN style_design TEXT NOT NULL DEFAULT '';
