export function formatRemaining(expiresAtIso: string, nowMs: number): string {
  const diffMs = Date.parse(expiresAtIso) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Expired';
  const totalSec = Math.floor(diffMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
}

export function formatParisTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '-';
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function statusBadgeClass(status: string): string {
  switch (status) {
    case 'RUNNING':
      return 'badge badge-green';
    case 'PROVISIONING':
      return 'badge badge-yellow';
    case 'SPOT_INTERRUPTED':
      return 'badge badge-red';
    default:
      return 'badge badge-gray';
  }
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'RUNNING':
      return 'Running';
    case 'PROVISIONING':
      return 'Starting...';
    case 'TERMINATING':
      return 'Stopping...';
    case 'EXPIRED':
      return 'Expired (6h)';
    case 'SPOT_INTERRUPTED':
      return 'Spot Interrupted';
    case 'TERMINATED':
      return 'Terminated';
    default:
      return status;
  }
}
