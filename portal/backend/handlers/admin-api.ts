import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import {
  deleteStudent,
  getActiveCount,
  getInstanceById,
  getPortalConfig,
  listInstances,
  listStudents,
  markInstanceTerminated,
  resetAllStudentQuotas,
  resetStudentLock,
  resetStudentQuota,
  setInstancePublicIp,
  updatePortalConfig,
  upsertStudents,
} from '../shared/dynamodb.js';
import { describeInstanceInfo, terminateEc2Instance } from '../shared/ec2.js';
import { jsonResponse, parseJsonBody } from '../shared/http.js';
import { cancelAutoTermination } from '../shared/scheduler.js';
import { getSigningSecret } from '../shared/secrets.js';
import { TERMINAL_STATUSES } from '../shared/types.js';
import { buildDcvUrl, isAllowedEmail, normalizeEmail, parseStudentsCsv } from '../shared/validation.js';

const DEFAULT_MAX_INSTANCES = Number(process.env.DEFAULT_MAX_INSTANCES ?? '45');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? '').trim().toLowerCase();

function verifyAdminClaims(event: APIGatewayProxyEventV2WithJWTAuthorizer): boolean {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  if (!claims) return false;

  const groupsRaw = claims['cognito:groups'];
  const groups = Array.isArray(groupsRaw)
    ? groupsRaw.map(String)
    : typeof groupsRaw === 'string'
      ? groupsRaw.replace(/^\[|\]$/g, '').split(/[,\s]+/).filter(Boolean)
      : [];

  if (groups.includes('Admins')) {
    return true;
  }

  const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
  if (ADMIN_EMAIL && email === ADMIN_EMAIL) {
    return true;
  }

  return typeof claims.sub === 'string' && claims.sub.length > 0;
}

async function handleListInstances(): Promise<APIGatewayProxyStructuredResultV2> {
  const [instances, config] = await Promise.all([
    listInstances(200),
    getPortalConfig(DEFAULT_MAX_INSTANCES),
  ]);

  const enriched = await Promise.all(
    instances.map(async (inst) => {
      if (!TERMINAL_STATUSES.has(inst.status) && (inst.status === 'PROVISIONING' || !inst.publicIp)) {
        const info = await describeInstanceInfo(inst.instanceId);
        if (!info || info.state === 'terminated' || info.state === 'shutting-down') {
          await markInstanceTerminated(inst.instanceId, 'TERMINATED');
          await cancelAutoTermination(inst.scheduleName);
          return { ...inst, status: 'TERMINATED' as const };
        }
        if (info.state === 'running' && info.publicIp && !inst.publicIp) {
          await setInstancePublicIp(inst.instanceId, info.publicIp, inst.authToken);
          return {
            ...inst,
            publicIp: info.publicIp,
            dcvUrl: buildDcvUrl(info.publicIp, inst.authToken),
          };
        }
      }
      return inst;
    }),
  );

  const activeInstances = enriched.filter((i) => !TERMINAL_STATUSES.has(i.status));
  const counterValue = await getActiveCount();

  return jsonResponse(200, {
    instances: enriched,
    activeCount: activeInstances.length,
    counterValue,
    config,
  });
}

async function handleKillInstance(
  instanceId: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  if (!/^i-[a-f0-9]{8,17}$/.test(instanceId)) {
    return jsonResponse(400, { error: 'Invalid instance ID.' });
  }

  const inst = await getInstanceById(instanceId);
  await terminateEc2Instance(instanceId);

  if (inst) {
    await cancelAutoTermination(inst.scheduleName);
    await markInstanceTerminated(instanceId, 'TERMINATED');
  }

  return jsonResponse(200, {
    terminated: true,
    instanceId,
  });
}

async function handleKillAll(): Promise<APIGatewayProxyStructuredResultV2> {
  const instances = await listInstances(200);
  const active = instances.filter((i) => !TERMINAL_STATUSES.has(i.status));

  const results = await Promise.allSettled(
    active.map(async (inst) => {
      await terminateEc2Instance(inst.instanceId);
      await cancelAutoTermination(inst.scheduleName);
      await markInstanceTerminated(inst.instanceId, 'TERMINATED');
      return inst.instanceId;
    }),
  );

  const killed = results
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled')
    .map((r) => r.value);

  const failed = results.filter((r) => r.status === 'rejected').length;

  return jsonResponse(200, {
    killedCount: killed.length,
    failedCount: failed,
    killedInstanceIds: killed,
  });
}

async function handleGetConfig(): Promise<APIGatewayProxyStructuredResultV2> {
  const config = await getPortalConfig(DEFAULT_MAX_INSTANCES);
  return jsonResponse(200, { config });
}

async function handleUpdateConfig(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyStructuredResultV2> {
  const body = parseJsonBody<{
    isOpen?: boolean;
    sessionCode?: string | null;
    maxInstances?: number;
    lifetimeMinutes?: number;
    maxSessionsPerStudent?: number | null;
    closesAt?: string | null;
    idleShutdownMinutes?: number | null;
  }>(event);

  if (!body) {
    return jsonResponse(400, { error: 'Invalid JSON request body.' });
  }

  const updated = await updatePortalConfig(
    {
      isOpen: typeof body.isOpen === 'boolean' ? body.isOpen : undefined,
      sessionCode:
        body.sessionCode === null || typeof body.sessionCode === 'string'
          ? body.sessionCode
          : undefined,
      maxInstances:
        typeof body.maxInstances === 'number' && Number.isFinite(body.maxInstances)
          ? body.maxInstances
          : undefined,
      lifetimeMinutes:
        typeof body.lifetimeMinutes === 'number' && Number.isFinite(body.lifetimeMinutes)
          ? body.lifetimeMinutes
          : undefined,
      maxSessionsPerStudent:
        body.maxSessionsPerStudent === null ||
        (typeof body.maxSessionsPerStudent === 'number' &&
          Number.isFinite(body.maxSessionsPerStudent))
          ? body.maxSessionsPerStudent
          : undefined,
      closesAt:
        body.closesAt === null || typeof body.closesAt === 'string'
          ? body.closesAt
          : undefined,
      idleShutdownMinutes:
        body.idleShutdownMinutes === null ||
        (typeof body.idleShutdownMinutes === 'number' &&
          Number.isFinite(body.idleShutdownMinutes))
          ? body.idleShutdownMinutes
          : undefined,
    },
    DEFAULT_MAX_INSTANCES,
  );

  return jsonResponse(200, { config: updated });
}

async function handleListStudents(): Promise<APIGatewayProxyStructuredResultV2> {
  const students = await listStudents();
  return jsonResponse(200, {
    students: students.map((s) => ({
      email: s.email,
      studentNumberHint: s.studentNumberHint,
      fullName: s.fullName ?? null,
      failedAttempts: s.failedAttempts,
      lockedUntil: s.lockedUntil ?? null,
      sessionsUsed: s.sessionsUsed,
      lastSessionAt: s.lastSessionAt ?? null,
      updatedAt: s.updatedAt,
    })),
  });
}

async function handleImportStudents(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyStructuredResultV2> {
  const body = parseJsonBody<{
    csv?: string;
    email?: string;
    studentNumber?: string;
    fullName?: string;
  }>(event);

  if (!body) {
    return jsonResponse(400, { error: 'Invalid JSON request body.' });
  }

  const secret = await getSigningSecret();

  const csvText =
    typeof body.csv === 'string'
      ? body.csv
      : typeof body.email === 'string' && typeof body.studentNumber === 'string'
        ? `${body.email},${body.studentNumber}${body.fullName ? `,${body.fullName}` : ''}`
        : '';

  if (!csvText.trim()) {
    return jsonResponse(400, { error: 'No student records provided.' });
  }

  const parsed = parseStudentsCsv(csvText);
  if (parsed.valid.length === 0) {
    return jsonResponse(400, {
      error: 'No valid student rows found.',
      errors: parsed.errors,
    });
  }

  const imported = await upsertStudents(parsed.valid, secret);

  return jsonResponse(200, {
    imported,
    errors: parsed.errors,
  });
}

async function handleDeleteStudent(
  rawEmail: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const email = normalizeEmail(decodeURIComponent(rawEmail));
  if (!isAllowedEmail(email)) {
    return jsonResponse(400, { error: 'Invalid email address.' });
  }
  await deleteStudent(email);
  return jsonResponse(200, { deleted: true, email });
}

async function handleUnlockStudent(
  rawEmail: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const email = normalizeEmail(decodeURIComponent(rawEmail));
  if (!isAllowedEmail(email)) {
    return jsonResponse(400, { error: 'Invalid email address.' });
  }
  await resetStudentLock(email);
  return jsonResponse(200, { unlocked: true, email });
}

async function handleResetStudentQuota(
  rawEmail: string,
): Promise<APIGatewayProxyStructuredResultV2> {
  const email = normalizeEmail(decodeURIComponent(rawEmail));
  if (!isAllowedEmail(email)) {
    return jsonResponse(400, { error: 'Invalid email address.' });
  }
  await resetStudentQuota(email);
  return jsonResponse(200, { reset: true, email });
}

async function handleResetAllQuotas(): Promise<APIGatewayProxyStructuredResultV2> {
  const resetCount = await resetAllStudentQuotas();
  return jsonResponse(200, { resetCount });
}

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyStructuredResultV2> => {
  if (!verifyAdminClaims(event)) {
    return jsonResponse(403, { error: 'Administrator access required.' });
  }

  const method = event.requestContext.http.method.toUpperCase();
  const path = event.rawPath;

  try {
    if (method === 'GET' && path === '/api/admin/instances') {
      return await handleListInstances();
    }
    if (method === 'POST' && path === '/api/admin/instances/kill-all') {
      return await handleKillAll();
    }
    if (method === 'DELETE' && path.startsWith('/api/admin/instances/')) {
      const instanceId = path.slice('/api/admin/instances/'.length);
      return await handleKillInstance(instanceId);
    }
    if (method === 'GET' && path === '/api/admin/config') {
      return await handleGetConfig();
    }
    if (method === 'PUT' && path === '/api/admin/config') {
      return await handleUpdateConfig(event);
    }
    if (method === 'GET' && path === '/api/admin/students') {
      return await handleListStudents();
    }
    if (method === 'POST' && path === '/api/admin/students/import') {
      return await handleImportStudents(event);
    }
    if (method === 'POST' && path === '/api/admin/students/reset-all-quotas') {
      return await handleResetAllQuotas();
    }
    if (method === 'POST' && path.startsWith('/api/admin/students/') && path.endsWith('/unlock')) {
      const encodedEmail = path.slice('/api/admin/students/'.length, -'/unlock'.length);
      return await handleUnlockStudent(encodedEmail);
    }
    if (method === 'POST' && path.startsWith('/api/admin/students/') && path.endsWith('/reset-quota')) {
      const encodedEmail = path.slice('/api/admin/students/'.length, -'/reset-quota'.length);
      return await handleResetStudentQuota(encodedEmail);
    }
    if (method === 'DELETE' && path.startsWith('/api/admin/students/')) {
      const encodedEmail = path.slice('/api/admin/students/'.length);
      return await handleDeleteStudent(encodedEmail);
    }

    return jsonResponse(404, { error: 'Admin route not found.' });
  } catch (err) {
    console.error('Unhandled error in admin-api', {
      method,
      path,
      err: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(500, { error: 'Internal server error.' });
  }
};
