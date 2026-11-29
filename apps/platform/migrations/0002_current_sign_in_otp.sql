DELETE FROM "verification" WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY identifier ORDER BY "createdAt" DESC, id DESC) AS generation
    FROM "verification" WHERE identifier LIKE 'sign-in-otp-%'
  ) generations WHERE generation > 1
);

CREATE UNIQUE INDEX momo_current_sign_in_otp_idx ON "verification" (identifier)
WHERE identifier LIKE 'sign-in-otp-%';
