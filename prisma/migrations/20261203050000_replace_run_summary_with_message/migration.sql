-- Keep the physical column while the deployed client still reads summary.
ALTER TABLE "Run" ALTER COLUMN "summary" DROP NOT NULL;
