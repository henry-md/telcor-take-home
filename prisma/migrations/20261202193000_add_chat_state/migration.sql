CREATE TABLE "ChatState" (
    "id" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "ChatState_pkey" PRIMARY KEY ("id")
);

INSERT INTO "ChatState" ("id", "version") VALUES (1, 0);
