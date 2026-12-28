import crypto from 'node:crypto';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  finalizeInstanceCreation,
  getActiveInstanceForEmail,
  getCapacitySummary,
  getPortalConfig,
  getStudent,
  isPortalEffectivelyOpen,
  markInstanceTerminated,
  recordFailedLogin,
  reserveInstanceSlot,
  resetStudentLock,
  rollbackReservation,
  setInstancePublicIp,
  updateInstanceRunning,
} from '../shared/dynamodb.js';
import {
  checkDcvHealth,
  describeInstanceInfo,
  launchSpotInstance,
  terminateEc2Instance,
} from '../shared/ec2.js';
import { getBearerToken, jsonResponse, parseJsonBody } from '../shared/http.js';
import { cancelAutoTermination, scheduleAutoTermination } from '../shared/scheduler.js';
import { getSigningSecret } from '../shared/secrets.js';
import {
  TERMINAL_STATUSES,
  type InstanceRecord,
  type PortalConfigRecord,
  type StudentRecord,
} from '../shared/types.js';
import {
  buildDcvUrl,
  constantTimeStringEquals,
  generateStudentCredentials,
  isAllowedEmail,
  normalizeEmail,
  signStudentToken,
  verifyStudentNumber,
  verifyStudentToken,
} from '../shared/validation.js';

const DEFAULT_MAX_INSTANCES = Number(process.env.DEFAULT_MAX_INSTANCES ?? '45');
const DEFAULT_LIFETIME_MINUTES = Number(process.env.INSTANCE_LIFETIME_HOURS ?? '6') * 60;
const DCV_USERNAME = process.env.DCV_USERNAME ?? 'student';
const MIN_READY_SECONDS = 60;
const MAX_PROVISIONING_WAIT_SECONDS = 150;

function buildPortalInfo(config: PortalConfigRecord) {
  return {
    isOpen: isPortalEffectivelyOpen(config),
    closesAt: config.closesAt,
    requiresSessionCode: Boolean(config.sessionCode),
    lifetimeMinutes: config.lifetimeMinutes,
    idleShutdownMinutes: config.idleShutdownMinutes,
  };
}

function buildQuotaInfo(student: StudentRecord, config: PortalConfigRecord) {
  const max = config.maxSessionsPerStudent;
  const used = student.sessionsUsed;
  return {
    sessionsUsed: used,
    maxSessionsPerStudent: max,
    sessionsRemaining: max !== null ? Math.max(0, max - used) : null,
  };
}

async function syncInstanceLiveState(inst: InstanceRecord): Promise<InstanceRecord | null> {
  if (TERMINAL_STATUSES.has(inst.status)) return null;

  let current = inst;

  if (current.status === 'PROVISIONING' || !current.publicIp) {
    const info = await describeInstanceInfo(current.instanceId);
    if (!info || info.state === 'terminated' || info.state === 'shutting-down') {
      await markInstanceTerminated(current.instanceId, 'TERMINATED');
      await cancelAutoTermination(current.scheduleName);
      return null;
    }

    if (info.publicIp && info.publicIp !== current.publicIp) {
      await setInstancePublicIp(current.instanceId, info.publicIp, current.authToken);
      current = {
        ...current,
        publicIp: info.publicIp,
        dcvUrl: buildDcvUrl(info.publicIp, current.authToken),
      };
    }

    if (current.status === 'PROVISIONING' && info.state === 'running' && current.publicIp) {
      const elapsedSec = (Date.now() - Date.parse(current.createdAt)) / 1000;
      if (elapsedSec >= MIN_READY_SECONDS) {
        const healthy =
          elapsedSec >= MAX_PROVISIONING_WAIT_SECONDS || (await checkDcvHealth(current.publicIp));
        if (healthy) {
          await updateInstanceRunning(current.instanceId, current.publicIp, current.authToken);
          return {
            ...current,
            status: 'RUNNING',
            dcvUrl: buildDcvUrl(current.publicIp, current.authToken),
          };
        }
      }
    }
  }

  return current;
}

function sanitizeInstanceForStudent(inst: InstanceRecord) {
  const isReady = inst.status === 'RUNNING' && Boolean(inst.publicIp);
  return {
    instanceId: inst.instanceId,
    status: inst.status,
    ready: isReady,
    publicIp: isReady ? inst.publicIp : null,
    dcvUrl: isReady ? inst.dcvUrl : null,
    username: isReady ? inst.username : null,
    password: isReady ? inst.password : null,
    instanceType: inst.instanceType,
    availabilityZone: inst.availabilityZone,
    createdAt: inst.createdAt,
    expiresAt: inst.expiresAt,
  };
}

async function handlePortalStatus(): Promise<APIGatewayProxyStructuredResultV2> {
  const config = await getPortalConfig(DEFAULT_MAX_INSTANCES, DEFAULT_LIFETIME_MINUTES);
  return jsonResponse(200, {
    isOpen: isPortalEffectivelyOpen(config),
    closesAt: config.closesAt,
    requiresSessionCode: Boolean(config.sessionCode),
  });
}

async function handleLogin(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const body = parseJsonBody<{
    email?: string;
    studentNumber?: string;
    sessionCode?: string;
  }>(event);

  if (!body || typeof body.email !== 'string' || typeof body.studentNumber !== 'string') {
    return jsonResponse(400, {
      error: 'Please enter your email address and student number.',
    });
  }

  const email = normalizeEmail(body.email);
  if (!isAllowedEmail(email)) {
    return jsonResponse(400, {
      error: 'Email address is not allowed (must be @isep.fr).',
    });
  }

  const [config, student, secret] = await Promise.all([
    getPortalConfig(DEFAULT_MAX_INSTANCES, DEFAULT_LIFETIME_MINUTES),
    getStudent(email),
    getSigningSecret(),
  ]);

  if (!student) {
    return jsonResponse(401, {
      error: 'Invalid credentials or student not found on the roster.',
    });
  }

  if (student.lockedUntil && Date.parse(student.lockedUntil) > Date.now()) {
    return jsonResponse(429, {
      error: 'Too many failed attempts. Please try again later or contact your instructor.',
    });
  }

  const validNum = verifyStudentNumber(body.studentNumber, student.studentNumberHash, secret);
  if (!validNum) {
    const { locked } = await recordFailedLogin(email);
    return jsonResponse(locked ? 429 : 401, {
      error: locked
        ? 'Account temporarily locked after 5 failed attempts (15 min).'
        : 'Invalid credentials.',
    });
  }

  if (config.sessionCode) {
    const providedCode = typeof body.sessionCode === 'string' ? body.sessionCode.trim() : '';
    if (
      !providedCode ||
      !constantTimeStringEquals(providedCode.toUpperCase(), config.sessionCode.toUpperCase())
    ) {
      return jsonResponse(403, {
        error: 'Invalid lab session code.',
      });
    }
  }

  if (student.failedAttempts > 0 || student.lockedUntil) {
    await resetStudentLock(email);
  }

  const tokenTtlSec = Math.max(config.lifetimeMinutes, 120) * 60;
  const token = signStudentToken(email, secret, tokenTtlSec);
  const [existing, capacity] = await Promise.all([
    getActiveInstanceForEmail(email),
    getCapacitySummary(config.maxInstances),
  ]);
  const synced = existing ? await syncInstanceLiveState(existing) : null;

  return jsonResponse(200, {
    token,
    student: {
      email: student.email,
      fullName: student.fullName ?? null,
    },
    portal: buildPortalInfo(config),
    quota: buildQuotaInfo(student, config),
    capacity,
    instance: synced ? sanitizeInstanceForStudent(synced) : null,
  });
}

async function authenticateStudent(
  event: APIGatewayProxyEventV2,
): Promise<{ email: string } | null> {
  const token = getBearerToken(event);
  if (!token) return null;
  const secret = await getSigningSecret();
  const payload = verifyStudentToken(token, secret);
  if (!payload) return null;
  return { email: payload.email };
}

async function handleGetInstance(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const auth = await authenticateStudent(event);
  if (!auth) {
    return jsonResponse(401, { error: 'Session expired. Please sign in again.' });
  }

  const [config, student, existing] = await Promise.all([
    getPortalConfig(DEFAULT_MAX_INSTANCES, DEFAULT_LIFETIME_MINUTES),
    getStudent(auth.email),
    getActiveInstanceForEmail(auth.email),
  ]);

  if (!student) {
    return jsonResponse(403, { error: 'Access revoked.' });
  }

  const [synced, capacity] = await Promise.all([
    existing ? syncInstanceLiveState(existing) : Promise.resolve(null),
    getCapacitySummary(config.maxInstances),
  ]);

  return jsonResponse(200, {
    portal: buildPortalInfo(config),
    quota: buildQuotaInfo(student, config),
    capacity,
    instance: synced ? sanitizeInstanceForStudent(synced) : null,
  });
}

async function handleCreateInstance(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const auth = await authenticateStudent(event);
  if (!auth) {
    return jsonResponse(401, { error: 'Session expired. Please sign in again.' });
  }

  const [config, student] = await Promise.all([
    getPortalConfig(DEFAULT_MAX_INSTANCES, DEFAULT_LIFETIME_MINUTES),
    getStudent(auth.email),
  ]);

  if (!student) {
    return jsonResponse(403, { error: 'Access revoked.' });
  }

  if (!isPortalEffectivelyOpen(config)) {
    const expiredByDate =
      config.isOpen && config.closesAt && Date.parse(config.closesAt) <= Date.now();
    return jsonResponse(403, {
      error: expiredByDate
        ? 'The self-service lab period has ended.'
        : 'The portal is currently closed by your instructor.',
    });
  }

  const existing = await getActiveInstanceForEmail(auth.email);
  if (existing) {
    const synced = await syncInstanceLiveState(existing);
    if (synced) {
      return jsonResponse(200, {
        instance: sanitizeInstanceForStudent(synced),
      });
    }
  }

  const reservationId = crypto.randomUUID();
  const slot = await reserveInstanceSlot(
    auth.email,
    config.maxInstances,
    reservationId,
    config.maxSessionsPerStudent,
  );
  if (!slot.ok) {
    if (slot.reason === 'ALREADY_HAS_INSTANCE') {
      return jsonResponse(409, {
        error: 'An instance is already provisioning or running for your account.',
      });
    }
    if (slot.reason === 'STUDENT_QUOTA_EXCEEDED') {
      return jsonResponse(403, {
        error: `You have used all ${config.maxSessionsPerStudent} allowed lab sessions for this period.`,
      });
    }
    return jsonResponse(503, {
      error: `All ${config.maxInstances} workstation slots are currently in use. Please try again shortly.`,
    });
  }

  const { username, password, authToken } = generateStudentCredentials(DCV_USERNAME);
  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + config.lifetimeMinutes * 60 * 1000);

  let launchedInstanceId: string | null = null;
  let scheduleName = '';

  try {
    const launchRes = await launchSpotInstance({
      email: auth.email,
      username,
      password,
      authToken,
      expiresAtIso: expiresAt.toISOString(),
      lifetimeMinutes: config.lifetimeMinutes,
      idleShutdownMinutes: config.idleShutdownMinutes,
    });
    launchedInstanceId = launchRes.instanceId;

    scheduleName = await scheduleAutoTermination(launchRes.instanceId, expiresAt);

    const record: InstanceRecord = {
      instanceId: launchRes.instanceId,
      email: auth.email,
      username,
      password,
      authToken,
      publicIp: launchRes.publicIp,
      dcvUrl: launchRes.publicIp ? buildDcvUrl(launchRes.publicIp, authToken) : null,
      status: 'PROVISIONING',
      instanceType: launchRes.instanceType,
      availabilityZone: launchRes.availabilityZone,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      scheduleName,
    };

    await finalizeInstanceCreation(record, reservationId);

    const updatedStudent: StudentRecord = {
      ...student,
      sessionsUsed: student.sessionsUsed + (slot.quotaCharged ? 1 : 0),
    };

    return jsonResponse(202, {
      instance: sanitizeInstanceForStudent(record),
      quota: buildQuotaInfo(updatedStudent, config),
    });
  } catch (err) {
    console.error('Failed to launch Spot instance for student', {
      email: auth.email,
      err: err instanceof Error ? err.message : String(err),
    });

    if (scheduleName) {
      await cancelAutoTermination(scheduleName);
    }
    if (launchedInstanceId) {
      await terminateEc2Instance(launchedInstanceId);
    }
    await rollbackReservation(auth.email, reservationId, slot.quotaCharged);

    return jsonResponse(503, {
      error:
        'Unable to launch a Spot instance right now (AWS capacity temporarily unavailable). Your session credit was not charged; please try again shortly.',
    });
  }
}

async function handleStopOwnInstance(
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  const auth = await authenticateStudent(event);
  if (!auth) {
    return jsonResponse(401, { error: 'Session expired. Please sign in again.' });
  }

  const existing = await getActiveInstanceForEmail(auth.email);
  if (!existing) {
    return jsonResponse(200, { terminated: false, message: 'No active instance.' });
  }

  await terminateEc2Instance(existing.instanceId);
  await cancelAutoTermination(existing.scheduleName);
  await markInstanceTerminated(existing.instanceId, 'TERMINATED');

  return jsonResponse(200, {
    terminated: true,
    instanceId: existing.instanceId,
  });
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const method = event.requestContext.http.method.toUpperCase();
  const path = event.rawPath;

  try {
    if (method === 'GET' && path === '/api/student/portal-status') {
      return await handlePortalStatus();
    }
    if (method === 'POST' && path === '/api/student/login') {
      return await handleLogin(event);
    }
    if (method === 'GET' && path === '/api/student/instance') {
      return await handleGetInstance(event);
    }
    if (method === 'POST' && path === '/api/student/instance') {
      return await handleCreateInstance(event);
    }
    if (method === 'DELETE' && path === '/api/student/instance') {
      return await handleStopOwnInstance(event);
    }

    return jsonResponse(404, { error: 'Route not found.' });
  } catch (err) {
    console.error('Unhandled error in student-api', {
      method,
      path,
      err: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error.' });
  }
};
