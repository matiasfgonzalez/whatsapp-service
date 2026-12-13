-- AlterTable
ALTER TABLE "scheduled_messages" ADD COLUMN     "recurrence" TEXT,
ADD COLUMN     "recurrence_until" TIMESTAMP(3),
ADD COLUMN     "series_id" TEXT,
ADD COLUMN     "series_start" TIMESTAMP(3),
ADD COLUMN     "time_zone" TEXT;

-- CreateIndex
CREATE INDEX "scheduled_messages_series_id_idx" ON "scheduled_messages"("series_id");
