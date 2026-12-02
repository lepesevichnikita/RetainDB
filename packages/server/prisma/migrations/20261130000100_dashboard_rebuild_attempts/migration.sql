-- A rebuild that dies on a provider hiccup must resume where it stopped. The
-- graph path now applies each chunk as it is extracted, so the only thing that
-- has to survive a requeue is the cursor plus a bounded number of attempts.
ALTER TABLE dashboard_rebuilds ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
