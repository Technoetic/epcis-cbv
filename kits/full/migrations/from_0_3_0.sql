-- Upgrade a stock Full kit of 0.3.0 to 0.16.x to database schema 0.17. The SQL
-- did not change between those releases. Run as installation administrator.
-- First rehearse on a restored copy. Pause writers and back up the database.
--
-- No row is deleted. Rows of the default partition that belong to a month from
-- now on move into a partition of that month. Links to another plant are kept and
-- named in a WARNING. Existing audit rows keep their hash. Running this again
-- changes nothing except that months which have come due get their partition.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '10s';
\ir check_role.sql
\ir steps_0_17_0.sql
COMMIT;
