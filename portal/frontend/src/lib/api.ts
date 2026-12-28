import { clearAdminSession, getAdminIdToken } from './cognito';

export type InstanceStatus =
  | 'PROVISIONING'
  | 'RUNNING'
  | 'TERMINATING'
  | 'TERMINATED'
  | 'EXPIRED'
  | 'SPOT_INTERRUPTED';

export interface StudentInstance {
  instanceId: string;
  status: InstanceStatus;
  ready?: boolean;
  publicIp: string | null;
  dcvUrl: string | null;
  username: string | null;
  password: string | null;
  instanceType: string;
  availabilityZone: string;
  createdAt: string;
  expiresAt: string;
}

export interface AdminInstance extends Omit<StudentInstance, 'username' | 'password'> {
  email: string;
  username: string;
  password: string;
  terminatedAt?: string | null;
}

export interface PortalConfig {
  isOpen: boolean;
  sessionCode: string | null;
  maxInstances: number;
  lifetimeMinutes: number;
  maxSessionsPerStudent: number | null;
  closesAt: string | null;
  idleShutdownMinutes: number | null;
  updatedAt: string;
}

export interface StudentPortalInfo {
  isOpen: boolean;
  closesAt: string | null;
  requiresSessionCode: boolean;
  lifetimeMinutes: number;
  idleShutdownMinutes: number | null;
}

export interface StudentQuotaInfo {
  sessionsUsed: number;
  maxSessionsPerStudent: number | null;
  sessionsRemaining: number | null;
}

export interface CapacityInfo {
  activeCount: number;
  maxInstances: number;
  nextAvailableAt: string | null;
}

export interface AdminStudent {
  email: string;
  studentNumberHint: string;
  fullName: string | null;
  failedAttempts: number;
  lockedUntil: string | null;
  sessionsUsed: number;
  lastSessionAt: string | null;
  updatedAt: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // ignore non-json error body
    }
  }
  if (!res.ok) {
    const msg =
      typeof data.error === 'string' ? data.error : `HTTP error ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

// --- Student API ---

export async function getPortalStatus(): Promise<{
  isOpen: boolean;
  closesAt: string | null;
  requiresSessionCode: boolean;
}> {
  return requestJson('/api/student/portal-status');
}

export async function studentLogin(payload: {
  email: string;
  studentNumber: string;
  sessionCode?: string;
}): Promise<{
  token: string;
  student: { email: string; fullName: string | null };
  portal: StudentPortalInfo;
  quota: StudentQuotaInfo;
  capacity: CapacityInfo;
  instance: StudentInstance | null;
}> {
  return requestJson('/api/student/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function studentGetInstance(token: string): Promise<{
  portal: StudentPortalInfo;
  quota: StudentQuotaInfo;
  capacity: CapacityInfo;
  instance: StudentInstance | null;
}> {
  return requestJson('/api/student/instance', {
    headers: { authorization: `Bearer ${token}` },
  });
}

export async function studentLaunchInstance(token: string): Promise<{
  instance: StudentInstance;
  quota?: StudentQuotaInfo;
}> {
  return requestJson('/api/student/instance', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
  });
}

export async function studentStopInstance(token: string): Promise<{
  terminated: boolean;
}> {
  return requestJson('/api/student/instance', {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token}` },
  });
}

// --- Admin API ---

async function adminRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getAdminIdToken();
  if (!token) {
    throw new ApiError(401, 'Admin session expired.');
  }
  try {
    return await requestJson<T>(url, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        authorization: `Bearer ${token}`,
      },
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearAdminSession();
    }
    throw err;
  }
}

export async function adminListInstances(): Promise<{
  instances: AdminInstance[];
  activeCount: number;
  config: PortalConfig;
}> {
  return adminRequest('/api/admin/instances');
}

export async function adminKillInstance(instanceId: string): Promise<{
  terminated: boolean;
  instanceId: string;
}> {
  return adminRequest(`/api/admin/instances/${encodeURIComponent(instanceId)}`, {
    method: 'DELETE',
  });
}

export async function adminKillAllInstances(): Promise<{
  killedCount: number;
  failedCount: number;
}> {
  return adminRequest('/api/admin/instances/kill-all', {
    method: 'POST',
  });
}

export async function adminUpdateConfig(patch: {
  isOpen?: boolean;
  sessionCode?: string | null;
  maxInstances?: number;
  lifetimeMinutes?: number;
  maxSessionsPerStudent?: number | null;
  closesAt?: string | null;
  idleShutdownMinutes?: number | null;
}): Promise<{ config: PortalConfig }> {
  return adminRequest('/api/admin/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function adminListStudents(): Promise<{
  students: AdminStudent[];
}> {
  return adminRequest('/api/admin/students');
}

export async function adminImportStudents(payload: {
  csv?: string;
  email?: string;
  studentNumber?: string;
  fullName?: string;
}): Promise<{
  imported: number;
  errors: Array<{ line: number; raw: string; reason: string }>;
}> {
  return adminRequest('/api/admin/students/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function adminDeleteStudent(email: string): Promise<void> {
  await adminRequest(`/api/admin/students/${encodeURIComponent(email)}`, {
    method: 'DELETE',
  });
}

export async function adminUnlockStudent(email: string): Promise<void> {
  await adminRequest(`/api/admin/students/${encodeURIComponent(email)}/unlock`, {
    method: 'POST',
  });
}

export async function adminResetStudentQuota(email: string): Promise<void> {
  await adminRequest(`/api/admin/students/${encodeURIComponent(email)}/reset-quota`, {
    method: 'POST',
  });
}

export async function adminResetAllQuotas(): Promise<{ resetCount: number }> {
  return adminRequest('/api/admin/students/reset-all-quotas', {
    method: 'POST',
  });
}
