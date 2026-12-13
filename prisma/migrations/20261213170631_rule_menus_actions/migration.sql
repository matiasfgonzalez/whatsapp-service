-- AlterTable
ALTER TABLE "auto_reply_rules" ADD COLUMN     "add_tag_id" TEXT,
ADD COLUMN     "after_rule_id" TEXT,
ADD COLUMN     "pause_minutes" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "chats" ADD COLUMN     "bot_paused_until" TIMESTAMP(3),
ADD COLUMN     "last_auto_rule_id" TEXT;

-- CreateIndex
CREATE INDEX "auto_reply_rules_after_rule_id_idx" ON "auto_reply_rules"("after_rule_id");

-- AddForeignKey
ALTER TABLE "auto_reply_rules" ADD CONSTRAINT "auto_reply_rules_after_rule_id_fkey" FOREIGN KEY ("after_rule_id") REFERENCES "auto_reply_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auto_reply_rules" ADD CONSTRAINT "auto_reply_rules_add_tag_id_fkey" FOREIGN KEY ("add_tag_id") REFERENCES "tags"("id") ON DELETE SET NULL ON UPDATE CASCADE;
