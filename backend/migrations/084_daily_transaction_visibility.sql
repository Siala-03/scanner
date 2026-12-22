
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'restaurants'
      AND column_name = 'settings'
  ) THEN
    ALTER TABLE restaurants ADD COLUMN settings jsonb DEFAULT '{}'::jsonb;
  END IF;
END $$;
