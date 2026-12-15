DROP TRIGGER "credit_entry_append_only" ON "CreditEntry";
DROP FUNCTION "credit_entry_append_only"();
DROP TRIGGER "CreditEntry_no_delete" ON "CreditEntry";
DROP TRIGGER "CreditEntry_no_truncate" ON "CreditEntry";
DROP TRIGGER "LaunchpadRun_no_delete" ON "LaunchpadRun";
DROP TRIGGER "LaunchpadRun_no_truncate" ON "LaunchpadRun";

DELETE FROM "LaunchpadRun" WHERE "status" IN ('COMPLETED', 'CANCELLED', 'FAILED');
