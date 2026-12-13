-- Respuestas citando otro mensaje
ALTER TABLE "messages" ADD COLUMN "quoted_key" TEXT,
ADD COLUMN "quoted_body" TEXT,
ADD COLUMN "quoted_type" TEXT,
ADD COLUMN "quoted_author" TEXT,
ADD COLUMN "quoted_from_me" BOOLEAN;
