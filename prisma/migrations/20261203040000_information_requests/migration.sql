CREATE TYPE "AppealOutputType" AS ENUM ('appeal', 'information_request');
ALTER TYPE "ArchiveKind" ADD VALUE 'information_request';
ALTER TABLE "Run" ADD COLUMN "outputType" "AppealOutputType" NOT NULL DEFAULT 'appeal';
