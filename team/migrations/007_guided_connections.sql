ALTER TABLE opsdeck_connections ADD COLUMN guided_target jsonb,
  ADD CONSTRAINT opsdeck_guided_target CHECK (
    guided_target IS NULL OR (provider IN ('aws','postgresql','mongodb') AND jsonb_typeof(guided_target) = 'object')
  );
