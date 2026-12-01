ALTER TABLE comments ADD COLUMN visibility TEXT NOT NULL DEFAULT 'club' CHECK (visibility IN ('club', 'private'));
