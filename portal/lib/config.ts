export type DcvSessionType = 'console' | 'virtual';

export interface PortalConfig {
  /** AWS deployment region (Paris by default) */
  readonly region: string;
  /** Custom Ubuntu AMI ID with Amazon DCV pre-installed */
  readonly amiId: string;
  /** EC2 Spot instance type (e.g. g4dn.xlarge, t3.large, m6i.large) */
  readonly instanceType: string;
  /** Fallback Spot instance types if primary lacks capacity in an AZ */
  readonly fallbackInstanceTypes: string[];
  /** Root EBS volume size in GiB (must be >= AMI snapshot size) */
  readonly rootVolumeSizeGb: number;
  /** Amazon DCV session type: 'console' (GPU/single display) or 'virtual' (Linux multi-session) */
  readonly dcvSessionType: DcvSessionType;
  /** Default global cap on concurrent active student instances */
  readonly defaultMaxInstances: number;
  /** Hard auto-termination lifetime in hours */
  readonly instanceLifetimeHours: number;
  /** Admin email address (allowed in student portal for testing & used as Cognito admin reference) */
  readonly adminEmail: string;
  /** Allowed student email domain */
  readonly allowedDomain: string;
  /** Unique prefix for Cognito Hosted UI domain (must be globally unique in the AWS region) */
  readonly cognitoDomainPrefix: string;
  /** Prefix used for AWS resource naming */
  readonly projectName: string;
}

/**
 * Default template configuration for the ISEP Amazon DCV Portal.
 * Override values directly here, via CDK context (`-c amiId=ami-... -c instanceType=...`),
 * or via environment variables (`AMI_ID`, `INSTANCE_TYPE`, `DCV_SESSION_TYPE`, `COGNITO_DOMAIN_PREFIX`).
 */
export const DEFAULT_PORTAL_CONFIG: PortalConfig = {
  region: 'eu-west-3',
  amiId: 'ami-00000000000000000', // TEMPLATE: replace with your Ubuntu Amazon DCV AMI ID in eu-west-3
  instanceType: 'g4dn.xlarge', // TEMPLATE: replace with your target Spot instance type (e.g. t3.large, g4dn.xlarge)
  fallbackInstanceTypes: [], // Optional fallback types if primary Spot capacity is unavailable
  rootVolumeSizeGb: 50,
  dcvSessionType: 'console', // 'console' for GPU/standard DCV desktop, or 'virtual' for virtual Linux sessions
  defaultMaxInstances: 45,
  instanceLifetimeHours: 6,
  adminEmail: 'riviere.herve.isep@gmail.com',
  allowedDomain: 'isep.fr',
  cognitoDomainPrefix: 'isep-dcv-portal-admin',
  projectName: 'isep-dcv-portal',
};

export function resolvePortalConfig(
  getContext: (key: string) => unknown,
  env: NodeJS.ProcessEnv = process.env,
): PortalConfig {
  const str = (key: string, envKey: string, fallback: string): string => {
    const ctxVal = getContext(key);
    if (typeof ctxVal === 'string' && ctxVal.trim().length > 0) return ctxVal.trim();
    const envVal = env[envKey];
    if (typeof envVal === 'string' && envVal.trim().length > 0) return envVal.trim();
    return fallback;
  };

  const num = (key: string, envKey: string, fallback: number): number => {
    const raw = str(key, envKey, String(fallback));
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };

  const sessionTypeRaw = str('dcvSessionType', 'DCV_SESSION_TYPE', DEFAULT_PORTAL_CONFIG.dcvSessionType);
  const dcvSessionType: DcvSessionType = sessionTypeRaw === 'virtual' ? 'virtual' : 'console';

  const fallbackTypesRaw = str(
    'fallbackInstanceTypes',
    'FALLBACK_INSTANCE_TYPES',
    DEFAULT_PORTAL_CONFIG.fallbackInstanceTypes.join(','),
  );
  const fallbackInstanceTypes = fallbackTypesRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    region: str('region', 'AWS_REGION', DEFAULT_PORTAL_CONFIG.region),
    amiId: str('amiId', 'AMI_ID', DEFAULT_PORTAL_CONFIG.amiId),
    instanceType: str('instanceType', 'INSTANCE_TYPE', DEFAULT_PORTAL_CONFIG.instanceType),
    fallbackInstanceTypes,
    rootVolumeSizeGb: num('rootVolumeSizeGb', 'ROOT_VOLUME_SIZE_GB', DEFAULT_PORTAL_CONFIG.rootVolumeSizeGb),
    dcvSessionType,
    defaultMaxInstances: num('defaultMaxInstances', 'DEFAULT_MAX_INSTANCES', DEFAULT_PORTAL_CONFIG.defaultMaxInstances),
    instanceLifetimeHours: num(
      'instanceLifetimeHours',
      'INSTANCE_LIFETIME_HOURS',
      DEFAULT_PORTAL_CONFIG.instanceLifetimeHours,
    ),
    adminEmail: str('adminEmail', 'ADMIN_EMAIL', DEFAULT_PORTAL_CONFIG.adminEmail).toLowerCase(),
    allowedDomain: str('allowedDomain', 'ALLOWED_DOMAIN', DEFAULT_PORTAL_CONFIG.allowedDomain).toLowerCase(),
    cognitoDomainPrefix: str(
      'cognitoDomainPrefix',
      'COGNITO_DOMAIN_PREFIX',
      DEFAULT_PORTAL_CONFIG.cognitoDomainPrefix,
    ),
    projectName: str('projectName', 'PROJECT_NAME', DEFAULT_PORTAL_CONFIG.projectName),
  };
}
