import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  PUBLIC_API_URL: z.url(),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((value) =>
      value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),

  FIREBASE_PROJECT_ID: z.string().min(1),
  FIREBASE_CLIENT_EMAIL: z.string().min(1),
  FIREBASE_PRIVATE_KEY: z
    .string()
    .min(1)
    .transform((value) => value.replace(/\\n/g, '\n')),

  DATABASE_URL: z.string().min(1),
  DIRECT_URL: z.string().min(1),

  GEMINI_API_KEY: z.string().min(1),
  GEMINI_MODEL: z.string().default('gemini-2.5-flash'),

  PLATFORM_AWS_ACCESS_KEY_ID: z.string().min(1),
  PLATFORM_AWS_SECRET_ACCESS_KEY: z.string().min(1),
  PLATFORM_AWS_ACCOUNT_ID: z.string().regex(/^\d{12}$/),
  PLATFORM_AWS_REGION: z.string().default('us-east-1'),

  CFN_TEMPLATE_S3_URL: z.url(),

  // Base64-encoded 32-byte key for AES-256-GCM encryption of temporary passwords.
  ARTIFACT_ENCRYPTION_KEY: z
    .string()
    .refine((value) => Buffer.from(value, 'base64').length === 32, {
      message: 'must be a base64-encoded 32-byte key',
    }),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${details}`);
}

export const env = parsed.data;
