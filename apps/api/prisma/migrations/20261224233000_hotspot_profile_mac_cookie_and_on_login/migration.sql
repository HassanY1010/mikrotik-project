-- AlterTable
ALTER TABLE "hotspot_profiles"
  ADD COLUMN IF NOT EXISTS "addMacCookie" BOOLEAN,
  ADD COLUMN IF NOT EXISTS "macCookieTimeout" TEXT,
  ADD COLUMN IF NOT EXISTS "onLogin" TEXT,
  ADD COLUMN IF NOT EXISTS "onLoginMode" TEXT;
