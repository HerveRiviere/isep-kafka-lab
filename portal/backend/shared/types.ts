export type InstanceStatus =
  | 'PROVISIONING'
  | 'RUNNING'
  | 'TERMINATING'
  | 'TERMINATED'
  | 'EXPIRED'
  | 'SPOT_INTERRUPTED';

export const TERMINAL_STATUSES: ReadonlySet<InstanceStatus> = new Set<InstanceStatus>([
  'TERMINATED',
  'EXPIRED',
  'SPOT_INTERRUPTED',
]);

export interface PortalConfigRecord {
  isOpen: boolean;
  sessionCode: string | null;
  maxInstances: number;
  lifetimeMinutes: number;
  maxSessionsPerStudent: number | null;
  closesAt: string | null;
  idleShutdownMinutes: number | null;
  updatedAt: string;
}

export interface StudentRecord {
  email: string;
  studentNumberHash: string;
  studentNumberHint: string;
  fullName?: string;
  failedAttempts: number;
  lockedUntil?: string | null;
  sessionsUsed: number;
  lastSessionAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InstanceRecord {
  instanceId: string;
  email: string;
  username: string;
  password: string;
  authToken?: string;
  publicIp: string | null;
  dcvUrl: string | null;
  status: InstanceStatus;
  instanceType: string;
  availabilityZone: string;
  createdAt: string;
  expiresAt: string;
  terminatedAt?: string | null;
  scheduleName: string;
}

export interface StudentSessionPayload {
  email: string;
  iat: number;
  exp: number;
}

export interface ParsedStudentInput {
  email: string;
  studentNumber: string;
  fullName?: string;
}
