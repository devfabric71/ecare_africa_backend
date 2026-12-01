const setDefault = (key: string, value: string) => {
  if (!process.env[key]) {
    process.env[key] = value;
  }
};

// Tests require DATABASE_URL, or TEST_DB_PASSWORD plus optional TEST_DB_PORT
// matching the docker-compose.test.yml database.
if (!process.env.DATABASE_URL) {
  const testDbPassword = process.env.TEST_DB_PASSWORD;
  if (!testDbPassword) {
    throw new Error(
      "Set DATABASE_URL or TEST_DB_PASSWORD before running the test suite",
    );
  }

  const testDbPort = process.env.TEST_DB_PORT || "15432";
  process.env.DATABASE_URL = `postgresql://artic_user:${encodeURIComponent(
    testDbPassword,
  )}@localhost:${testDbPort}/ECAREAFRICA?schema=public&sslmode=disable`;
}
setDefault("JWT_SECRET", "test-jwt-secret");
setDefault("JWT_REFRESH_SECRET", "test-jwt-refresh-secret");
setDefault("PLATFORM_JWT_SECRET", "test-platform-jwt-secret");
setDefault("PLATFORM_JWT_REFRESH_SECRET", "test-platform-jwt-refresh-secret");
setDefault("JWT_EXPIRES_IN", "1h");
setDefault("JWT_REFRESH_EXPIRES_IN", "7d");
setDefault("PORT", "3001");
setDefault("NODE_ENV", "test");
setDefault("CORS_ORIGIN", "*");
setDefault("S3_ENDPOINT", "https://s3.example.com");
setDefault("S3_REGION", "us-east-1");
setDefault("S3_BUCKET", "ecareafrica-test");
setDefault("S3_ACCESS_KEY_ID", "test-access-key");
setDefault("S3_SECRET_ACCESS_KEY", "test-secret-key");
setDefault("S3_PUBLIC_URL", "https://cdn.example.com");
setDefault("SMTP_HOST", "smtp.example.com");
setDefault("SMTP_PORT", "2525");
setDefault("SMTP_USER", "test-user");
setDefault("SMTP_PASS", "test-pass");
setDefault("SMTP_FROM", "noreply@ecareafrica.test");
