import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const secretsClient = new SecretsManagerClient({});

let cachedSecret: string | null = null;

export async function getSigningSecret(): Promise<string> {
  if (cachedSecret) return cachedSecret;

  const secretArn = process.env.SIGNING_SECRET_ARN;
  if (!secretArn) {
    throw new Error('SIGNING_SECRET_ARN environment variable is not configured');
  }

  const res = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );

  if (!res.SecretString) {
    throw new Error('Signing secret value is empty');
  }

  try {
    const parsed = JSON.parse(res.SecretString) as { secret?: string };
    cachedSecret = parsed.secret ?? res.SecretString;
  } catch {
    cachedSecret = res.SecretString;
  }

  return cachedSecret;
}
