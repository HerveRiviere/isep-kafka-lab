import { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  LogOut,
  Monitor,
  Play,
  Power,
  RefreshCw,
} from 'lucide-react';
import {
  ApiError,
  getPortalStatus,
  studentGetInstance,
  studentLaunchInstance,
  studentLogin,
  studentStopInstance,
  type CapacityInfo,
  type StudentInstance,
  type StudentQuotaInfo,
} from '../lib/api';
import { formatParisTime, formatRemaining, statusBadgeClass, statusLabel } from '../lib/format';

const STORAGE_STUDENT_TOKEN = 'isep_student_token';
const STORAGE_STUDENT_EMAIL = 'isep_student_email';

function formatDurationLabel(minutes: number): string {
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return `${minutes} minutes`;
}

export function StudentPortal() {
  const [token, setToken] = useState<string | null>(() =>
    sessionStorage.getItem(STORAGE_STUDENT_TOKEN),
  );
  const [studentEmail, setStudentEmail] = useState<string>(
    () => sessionStorage.getItem(STORAGE_STUDENT_EMAIL) ?? '',
  );

  const [portalOpen, setPortalOpen] = useState<boolean>(true);
  const [closesAt, setClosesAt] = useState<string | null>(null);
  const [requiresSessionCode, setRequiresSessionCode] = useState<boolean>(false);
  const [lifetimeMinutes, setLifetimeMinutes] = useState<number>(360);
  const [idleShutdownMinutes, setIdleShutdownMinutes] = useState<number | null>(null);
  const [quota, setQuota] = useState<StudentQuotaInfo | null>(null);
  const [capacity, setCapacity] = useState<CapacityInfo | null>(null);

  const [emailInput, setEmailInput] = useState('');
  const [studentNumberInput, setStudentNumberInput] = useState('');
  const [sessionCodeInput, setSessionCodeInput] = useState('');

  const [instance, setInstance] = useState<StudentInstance | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const [showPassword, setShowPassword] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!instance) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [instance]);

  useEffect(() => {
    getPortalStatus()
      .then((s) => {
        setPortalOpen(s.isOpen);
        setClosesAt(s.closesAt);
        setRequiresSessionCode(s.requiresSessionCode);
      })
      .catch(() => {
        // Ignore transient status errors
      });
  }, []);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    const fetchState = async () => {
      try {
        const res = await studentGetInstance(token);
        if (cancelled) return;
        setPortalOpen(res.portal.isOpen);
        setClosesAt(res.portal.closesAt);
        setRequiresSessionCode(res.portal.requiresSessionCode);
        setLifetimeMinutes(res.portal.lifetimeMinutes);
        setIdleShutdownMinutes(res.portal.idleShutdownMinutes);
        setQuota(res.quota);
        setCapacity(res.capacity);
        setInstance(res.instance);
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          handleLogout();
        }
      }
    };

    void fetchState();
    return () => {
      cancelled = true;
    };
  }, [token]);

  // Poll every 5s while provisioning or waiting for readiness healthcheck
  useEffect(() => {
    if (!token || !instance) return;
    if (instance.status === 'RUNNING' && instance.dcvUrl) return;

    const timer = setInterval(async () => {
      try {
        const res = await studentGetInstance(token);
        setInstance(res.instance);
        setQuota(res.quota);
        setCapacity(res.capacity);
        if (res.instance?.status === 'RUNNING') {
          setInfoMsg(null);
        }
      } catch {
        // Retry on next tick
      }
    }, 5000);

    return () => clearInterval(timer);
  }, [token, instance]);

  function handleLogout() {
    sessionStorage.removeItem(STORAGE_STUDENT_TOKEN);
    sessionStorage.removeItem(STORAGE_STUDENT_EMAIL);
    setToken(null);
    setStudentEmail('');
    setInstance(null);
    setQuota(null);
    setCapacity(null);
    setError(null);
    setInfoMsg(null);
  }

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setInfoMsg(null);
    setLoading(true);

    try {
      const res = await studentLogin({
        email: emailInput.trim(),
        studentNumber: studentNumberInput.trim(),
        sessionCode: requiresSessionCode ? sessionCodeInput.trim() : undefined,
      });

      sessionStorage.setItem(STORAGE_STUDENT_TOKEN, res.token);
      sessionStorage.setItem(STORAGE_STUDENT_EMAIL, res.student.email);
      setToken(res.token);
      setStudentEmail(res.student.email);
      setPortalOpen(res.portal.isOpen);
      setClosesAt(res.portal.closesAt);
      setRequiresSessionCode(res.portal.requiresSessionCode);
      setLifetimeMinutes(res.portal.lifetimeMinutes);
      setIdleShutdownMinutes(res.portal.idleShutdownMinutes);
      setQuota(res.quota);
      setCapacity(res.capacity);
      setInstance(res.instance);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleLaunch() {
    if (!token) return;
    setError(null);
    setInfoMsg(null);
    setLoading(true);
    try {
      const res = await studentLaunchInstance(token);
      setInstance(res.instance);
      if (res.quota) setQuota(res.quota);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start instance.');
      // Refresh capacity/quota after an error
      try {
        const st = await studentGetInstance(token);
        setQuota(st.quota);
        setCapacity(st.capacity);
        setPortalOpen(st.portal.isOpen);
      } catch {
        // ignore
      }
    } finally {
      setLoading(false);
    }
  }

  async function handleStop() {
    if (!token) return;
    const confirmed = window.confirm(
      'Are you sure you want to terminate your instance? Make sure you saved your lab report locally — any unsaved work will be permanently lost.',
    );
    if (!confirmed) return;

    setError(null);
    setInfoMsg(null);
    setLoading(true);
    try {
      await studentStopInstance(token);
      setInstance(null);
      setInfoMsg('Your instance has been terminated.');
      const st = await studentGetInstance(token);
      setQuota(st.quota);
      setCapacity(st.capacity);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to terminate instance.');
    } finally {
      setLoading(false);
    }
  }

  async function handleRefresh() {
    if (!token) return;
    setLoading(true);
    try {
      const res = await studentGetInstance(token);
      setInstance(res.instance);
      setPortalOpen(res.portal.isOpen);
      setClosesAt(res.portal.closesAt);
      setLifetimeMinutes(res.portal.lifetimeMinutes);
      setIdleShutdownMinutes(res.portal.idleShutdownMinutes);
      setQuota(res.quota);
      setCapacity(res.capacity);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh status.');
    } finally {
      setLoading(false);
    }
  }

  async function copyToClipboard(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Fallback ignored
    }
  }

  const quotaExhausted =
    quota !== null &&
    quota.maxSessionsPerStudent !== null &&
    (quota.sessionsRemaining ?? 0) <= 0;
  const capacityFull = capacity !== null && capacity.activeCount >= capacity.maxInstances;

  return (
    <div className="container-narrow">
      <div className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Monitor size={22} />
          </div>
          <div>
            <h1>ISEP Cloud Lab</h1>
            <p>Ubuntu Amazon DCV Student Portal</p>
          </div>
        </div>
        <span className={portalOpen ? 'badge badge-green' : 'badge badge-red'}>
          {portalOpen ? 'Portal Open' : 'Portal Closed'}
        </span>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {infoMsg && <div className="alert alert-info">{infoMsg}</div>}

      {!token ? (
        <div className="card">
          <h2 className="card-title">Student Sign-In</h2>
          <p className="card-subtitle">
            Sign in with your ISEP email address and student number to launch or access your Kafka lab workstation.
          </p>

          <form onSubmit={handleLoginSubmit}>
            <div className="field">
              <label htmlFor="email">ISEP Email Address</label>
              <input
                id="email"
                type="email"
                className="input"
                placeholder="firstname.lastname@isep.fr"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                required
                autoComplete="email"
              />
            </div>

            <div className="field">
              <label htmlFor="studentNumber">Student Number</label>
              <input
                id="studentNumber"
                type="password"
                className="input"
                placeholder="Your student number"
                value={studentNumberInput}
                onChange={(e) => setStudentNumberInput(e.target.value)}
                required
                autoComplete="current-password"
              />
            </div>

            {requiresSessionCode && (
              <div className="field">
                <label htmlFor="sessionCode">Lab Session Code (provided by instructor)</label>
                <input
                  id="sessionCode"
                  type="text"
                  className="input"
                  placeholder="e.g. ISEP-A1B2C3"
                  value={sessionCodeInput}
                  onChange={(e) => setSessionCodeInput(e.target.value)}
                  required
                />
              </div>
            )}

            <button
              type="submit"
              className="btn btn-primary btn-full"
              disabled={loading}
            >
              {loading ? <Loader2 size={18} className="spin" /> : null}
              {loading ? 'Verifying...' : 'Sign In'}
            </button>
          </form>
        </div>
      ) : (
        <div className="card">
          <div className="row space-between" style={{ marginBottom: 16 }}>
            <div>
              <h2 className="card-title" style={{ marginBottom: 2 }}>
                My Kafka Lab Workstation
              </h2>
              <p className="card-subtitle" style={{ marginBottom: 0 }}>
                Signed in as <strong className="mono">{studentEmail}</strong>
              </p>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={handleLogout}>
              <LogOut size={15} />
              Sign Out
            </button>
          </div>

          {!instance ? (
            <div>
              <div className="row" style={{ marginBottom: 14 }}>
                {quota && quota.maxSessionsPerStudent !== null && (
                  <span className={quotaExhausted ? 'badge badge-red' : 'badge badge-green'}>
                    {quota.sessionsRemaining} / {quota.maxSessionsPerStudent} sessions remaining
                  </span>
                )}
                {capacity && (
                  <span className={capacityFull ? 'badge badge-yellow' : 'badge badge-gray'}>
                    {capacity.activeCount} / {capacity.maxInstances} slots in use
                  </span>
                )}
                {closesAt && (
                  <span className="badge badge-gray">
                    Open until {formatParisTime(closesAt)}
                  </span>
                )}
              </div>

              <div className="alert alert-info">
                Each workstation runs as an <strong>EC2 Spot</strong> instance (Ubuntu + Kafka + Amazon DCV) for up to{' '}
                <strong>{formatDurationLabel(lifetimeMinutes)}</strong>
                {idleShutdownMinutes
                  ? ` (or ${idleShutdownMinutes} minutes of inactivity)`
                  : ''}
                . <strong>Remember to save your lab report locally before the session ends.</strong>
              </div>

              {!portalOpen ? (
                <div className="alert alert-error">
                  The portal is currently closed{closesAt ? ` (period ended ${formatParisTime(closesAt)})` : ''}.
                </div>
              ) : quotaExhausted ? (
                <div className="alert alert-error">
                  You have used all {quota?.maxSessionsPerStudent} allowed sessions for this period. Contact your instructor if you need additional access.
                </div>
              ) : capacityFull ? (
                <div>
                  <div className="alert alert-error">
                    All {capacity?.maxInstances} workstation slots are currently busy.
                    {capacity?.nextAvailableAt
                      ? ` Next slot expected around ${formatParisTime(capacity.nextAvailableAt)} (Paris time).`
                      : ' Please check back in a few minutes.'}
                  </div>
                  <button
                    className="btn btn-secondary btn-full"
                    onClick={handleRefresh}
                    disabled={loading}
                  >
                    <RefreshCw size={15} className={loading ? 'spin' : ''} />
                    Check availability
                  </button>
                </div>
              ) : (
                <button
                  className="btn btn-primary btn-full"
                  onClick={handleLaunch}
                  disabled={loading}
                >
                  {loading ? <Loader2 size={18} className="spin" /> : <Play size={18} />}
                  {loading ? 'Launching...' : 'Start my Kafka lab instance'}
                </button>
              )}
            </div>
          ) : instance.status === 'PROVISIONING' || !instance.dcvUrl || !instance.username || !instance.password ? (
            (() => {
              const elapsedSec = Math.max(
                0,
                Math.floor((nowMs - Date.parse(instance.createdAt)) / 1000),
              );
              const remainingWarmup = Math.max(0, 60 - elapsedSec);
              const progressPct = Math.min(95, Math.max(8, Math.round((elapsedSec / 65) * 100)));
              return (
                <div>
                  <div className="row space-between" style={{ marginBottom: 14 }}>
                    <span className={statusBadgeClass(instance.status)}>
                      <Loader2 size={14} className="spin" />
                      {statusLabel(instance.status)}
                    </span>
                    <span className="cred-label mono">{instance.instanceId}</span>
                  </div>

                  <div className="cred-box" style={{ textAlign: 'center', padding: '24px 18px' }}>
                    <Loader2 size={32} className="spin" style={{ color: '#60a5fa' }} />
                    <h3 style={{ margin: '12px 0 6px', fontSize: '1.05rem' }}>
                      Preparing your Kafka lab workstation...
                    </h3>
                    <p style={{ margin: 0, fontSize: '0.88rem', color: 'var(--muted)' }}>
                      {remainingWarmup > 0
                        ? `Booting Ubuntu, Kafka & Amazon DCV (~${remainingWarmup}s remaining before healthcheck)...`
                        : 'Running Amazon DCV healthcheck on port 8443...'}
                    </p>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${progressPct}%` }} />
                    </div>
                    <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--muted)' }}>
                      Your connection link and credentials will appear automatically once the server responds healthy.
                    </p>
                  </div>

                  <div className="row space-between" style={{ marginTop: 14 }}>
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={handleRefresh}
                      disabled={loading}
                    >
                      <RefreshCw size={15} />
                      Refresh
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={handleStop}
                      disabled={loading}
                    >
                      <Power size={15} />
                      Cancel / Terminate
                    </button>
                  </div>
                </div>
              );
            })()
          ) : (
            (() => {
              const remainingMs = Date.parse(instance.expiresAt) - nowMs;
              const isEndingSoon = Number.isFinite(remainingMs) && remainingMs <= 10 * 60 * 1000;
              return (
                <div>
                  <div className="row space-between" style={{ marginBottom: 14 }}>
                    <span className={statusBadgeClass(instance.status)}>
                      {statusLabel(instance.status)}
                    </span>
                    <span className={isEndingSoon ? 'badge badge-red' : 'badge badge-gray'}>
                      <Clock size={14} />
                      Remaining: {formatRemaining(instance.expiresAt, nowMs)}
                    </span>
                  </div>

                  {isEndingSoon && (
                    <div className="alert alert-error" style={{ fontSize: '0.85rem' }}>
                      Less than 10 minutes remaining! Save and download your lab report locally now before automatic shutdown.
                    </div>
                  )}

                  <div className="cred-box">
                    <div className="cred-row">
                      <div>
                        <div className="cred-label">Amazon DCV URL (port 8443)</div>
                        <div className="cred-value">
                          <a href={instance.dcvUrl} target="_blank" rel="noreferrer">
                            {instance.dcvUrl}
                          </a>
                        </div>
                      </div>
                      <div className="row">
                        <a
                          className="btn btn-primary btn-sm"
                          href={instance.dcvUrl}
                          target="_blank"
                          rel="noreferrer"
                        >
                          <ExternalLink size={14} />
                          Open
                        </a>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => copyToClipboard('url', instance.dcvUrl!)}
                        >
                          {copiedKey === 'url' ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                      </div>
                    </div>

                    <div className="cred-row">
                      <div>
                        <div className="cred-label">Username</div>
                        <div className="cred-value">{instance.username}</div>
                      </div>
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => copyToClipboard('user', instance.username!)}
                      >
                        {copiedKey === 'user' ? <Check size={14} /> : <Copy size={14} />}
                        {copiedKey === 'user' ? 'Copied' : 'Copy'}
                      </button>
                    </div>

                    <div className="cred-row">
                      <div>
                        <div className="cred-label">Password</div>
                        <div className="cred-value">
                          {showPassword ? instance.password : '••••••••••••••••'}
                        </div>
                      </div>
                      <div className="row">
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => setShowPassword((v) => !v)}
                        >
                          {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => copyToClipboard('pass', instance.password!)}
                        >
                          {copiedKey === 'pass' ? <Check size={14} /> : <Copy size={14} />}
                          {copiedKey === 'pass' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>

                    <div className="cred-row">
                      <div>
                        <div className="cred-label">Auto-termination (Paris time)</div>
                        <div className="cred-value">{formatParisTime(instance.expiresAt)}</div>
                      </div>
                      <span className="cred-label mono">{instance.instanceId}</span>
                    </div>
                  </div>

                  <div className="alert alert-info" style={{ fontSize: '0.82rem' }}>
                    Your workstation passed the Amazon DCV healthcheck and is ready. Remember to save your lab report locally before the session ends
                    {idleShutdownMinutes ? ` (or after ${idleShutdownMinutes} min of inactivity)` : ''}.
                  </div>

                  <div className="row space-between">
                    <button
                      className="btn btn-secondary btn-sm"
                      onClick={handleRefresh}
                      disabled={loading}
                    >
                      <RefreshCw size={15} />
                      Refresh
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={handleStop}
                      disabled={loading}
                    >
                      <Power size={15} />
                      Terminate My Instance
                    </button>
                  </div>
                </div>
              );
            })()
          )}
        </div>
      )}
    </div>
  );
}
