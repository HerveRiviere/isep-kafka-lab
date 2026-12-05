#!/usr/bin/env tsx
/**
 * Seeds the 3 pre-configured test students directly into the deployed DynamoDB table
 * using the HMAC signing secret from AWS Secrets Manager.
 *
 * Usage:
 *   npm run seed:test
 *   # or with custom env:
 *   AWS_REGION=eu-west-3 TABLE_NAME=isep-dcv-portal-table SIGNING_SECRET_ARN=isep-dcv-portal/student-signing-secret npm run seed:test
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { upsertStudents } from '../backend/shared/dynamodb.js';
import { getSigningSecret } from '../backend/shared/secrets.js';
import { parseStudentsCsv } from '../backend/shared/validation.js';

async function main(): Promise<void> {
  process.env.AWS_REGION = process.env.AWS_REGION ?? 'eu-west-3';
  process.env.TABLE_NAME = process.env.TABLE_NAME ?? 'isep-dcv-portal-table';
  process.env.SIGNING_SECRET_ARN =
    process.env.SIGNING_SECRET_ARN ?? 'isep-dcv-portal/student-signing-secret';

  const csvPath = path.resolve(process.cwd(), 'scripts', 'test-students.csv');
  const csvText = fs.readFileSync(csvPath, 'utf8');
  const parsed = parseStudentsCsv(csvText);

  if (parsed.errors.length > 0) {
    console.error('CSV parse errors:', parsed.errors);
    process.exit(1);
  }

  const secret = await getSigningSecret();
  const count = await upsertStudents(parsed.valid, secret);

  console.log(`Seeded ${count} test student(s) into ${process.env.TABLE_NAME}:`);
  for (const s of parsed.valid) {
    console.log(`  - ${s.email} | student_number=${s.studentNumber} | ${s.fullName ?? ''}`);
  }
}

main().catch((err) => {
  console.error('Failed to seed test students:', err);
  process.exit(1);
});
