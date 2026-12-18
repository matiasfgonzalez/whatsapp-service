-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "starred_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "messages_chat_id_starred_at_idx" ON "messages"("chat_id", "starred_at");
