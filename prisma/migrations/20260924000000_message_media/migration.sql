-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "latitude" DOUBLE PRECISION,
ADD COLUMN     "longitude" DOUBLE PRECISION,
ADD COLUMN     "media_duration" INTEGER,
ADD COLUMN     "media_file" TEXT,
ADD COLUMN     "media_mime" TEXT,
ADD COLUMN     "media_name" TEXT,
ADD COLUMN     "media_size" INTEGER;

