export interface RuntimeConfig {
  cognitoDomain: string;
  cognitoClientId: string;
  region: string;
  lifetimeHours: number;
}

const STORAGE_ID_TOKEN = 'isep_admin_id_token';
const STORAGE_ACCESS_TOKEN = 'isep_admin_access_token';
const STORAGE_PKCE_VERIFIER = 'isep_admin_pkce_verifier';
const STORAGE_OAUTH_STATE = 'isep_admin_oauth_state';

let cachedConfig: RuntimeConfig | null = null;

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  if (cachedConfig) return cachedConfig;

  try {
    const res = await fetch('/config.json', { cache: 'no-store' });
    if (res.ok) {
      cachedConfig = (await res.json()) as RuntimeConfig;
      return cachedConfig;
    }
  } catch {
    // Fallback for local dev
  }

  cachedConfig = {
    cognitoDomain: '',
    cognitoClientId: '',
    region: 'eu-west-3',
    lifetimeHours: 6,
  };
  return cachedConfig;
}

function randomBase64Url(bytesCount = 32): string {
  const bytes = new Uint8Array(bytesCount);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Base64Url(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function startAdminLogin(): Promise<void> {
  const cfg = await loadRuntimeConfig();
  if (!cfg.cognitoDomain || !cfg.cognitoClientId) {
    throw new Error('Missing Cognito configuration (/config.json not found).');
  }

  const verifier = randomBase64Url(48);
  const challenge = await sha256Base64Url(verifier);
  const state = randomBase64Url(24);

  sessionStorage.setItem(STORAGE_PKCE_VERIFIER, verifier);
  sessionStorage.setItem(STORAGE_OAUTH_STATE, state);

  const redirectUri = `${window.location.origin}/admin/callback`;
  const params = new URLSearchParams({
    client_id: cfg.cognitoClientId,
    response_type: 'code',
    scope: 'openid email profile',
    redirect_uri: redirectUri,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state,
  });

  window.location.assign(`${cfg.cognitoDomain}/oauth2/authorize?${params.toString()}`);
}

export async function handleAdminCallback(): Promise<boolean> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const error = url.searchParams.get('error');

  if (error) {
    throw new Error(`Cognito error: ${error}`);
  }
  if (!code) return false;

  const expectedState = sessionStorage.getItem(STORAGE_OAUTH_STATE);
  const verifier = sessionStorage.getItem(STORAGE_PKCE_VERIFIER);
  sessionStorage.removeItem(STORAGE_OAUTH_STATE);
  sessionStorage.removeItem(STORAGE_PKCE_VERIFIER);

  if (!expectedState || state !== expectedState || !verifier) {
    throw new Error('Invalid PKCE/state verification. Please try signing in again.');
  }

  const cfg = await loadRuntimeConfig();
  const redirectUri = `${window.location.origin}/admin/callback`;

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: cfg.cognitoClientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

  const tokenRes = await fetch(`${cfg.cognitoDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Cognito token exchange failed (${tokenRes.status}): ${errText}`);
  }

  const data = (await tokenRes.json()) as {
    id_token?: string;
    access_token?: string;
  };

  if (!data.id_token) {
    throw new Error('Missing ID token in Cognito response.');
  }

  sessionStorage.setItem(STORAGE_ID_TOKEN, data.id_token);
  if (data.access_token) {
    sessionStorage.setItem(STORAGE_ACCESS_TOKEN, data.access_token);
  }
  return true;
}

export function getAdminIdToken(): string | null {
  const token = sessionStorage.getItem(STORAGE_ID_TOKEN);
  if (!token) return null;

  try {
    const payloadPart = token.split('.')[1];
    if (!payloadPart) return null;
    const json = atob(payloadPart.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json) as { exp?: number };
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + 15_000) {
      clearAdminSession();
      return null;
    }
    return token;
  } catch {
    clearAdminSession();
    return null;
  }
}

export function getAdminEmailFromToken(): string | null {
  const token = getAdminIdToken();
  if (!token) return null;
  try {
    const payloadPart = token.split('.')[1];
    if (!payloadPart) return null;
    const json = atob(payloadPart.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json) as { email?: string };
    return payload.email ?? null;
  } catch {
    return null;
  }
}

export function clearAdminSession(): void {
  sessionStorage.removeItem(STORAGE_ID_TOKEN);
  sessionStorage.removeItem(STORAGE_ACCESS_TOKEN);
}

export async function logoutAdmin(): Promise<void> {
  clearAdminSession();
  const cfg = await loadRuntimeConfig();
  if (!cfg.cognitoDomain || !cfg.cognitoClientId) {
    window.location.assign('/admin');
    return;
  }
  const params = new URLSearchParams({
    client_id: cfg.cognitoClientId,
    logout_uri: `${window.location.origin}/admin`,
  });
  window.location.assign(`${cfg.cognitoDomain}/logout?${params.toString()}`);
}
