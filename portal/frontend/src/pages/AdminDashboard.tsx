import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  Settings,
  Shield,
  Skull,
  Trash2,
  Unlock,
  Upload,
  Users,
} from 'lucide-react';
import {
  adminDeleteStudent,
  adminImportStudents,
  adminKillAllInstances,
  adminKillInstance,
  adminListInstances,
  adminListStudents,
  adminResetAllQuotas,
  adminResetStudentQuota,
  adminUnlockStudent,
  adminUpdateConfig,
  type AdminInstance,
  type AdminStudent,
  type PortalConfig,
} from '../lib/api';
import {
  getAdminEmailFromToken,
  getAdminIdToken,
  logoutAdmin,
  startAdminLogin,
} from '../lib/cognito';
import { formatParisTime, formatRemaining, statusBadgeClass, statusLabel } from '../lib/format';

type Tab = 'instances' | 'config' | 'students';

const TERMINAL = new Set(['TERMINATED', 'EXPIRED', 'SPOT_INTERRUPTED']);

export function AdminDashboard() {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => Boolean(getAdminIdToken()));
  const [adminEmail, setAdminEmail] = useState<string | null>(() => getAdminEmailFromToken());
  const [activeTab, setActiveTab] = useState<Tab>('instances');

  const [instances, setInstances] = useState<AdminInstance[]>([]);
  const [activeCount, setActiveCount] = useState<number>(0);
  const [config, setConfig] = useState<PortalConfig>({
    isOpen: true,
    sessionCode: null,
    maxInstances: 45,
    lifetimeMinutes: 360,
    maxSessionsPerStudent: null,
    closesAt: null,
    idleShutdownMinutes: null,
    updatedAt: '',
  });
  const [students, setStudents] = useState<AdminStudent[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [onlyActive, setOnlyActive] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [cfgOpen, setCfgOpen] = useState(true);
  const [cfgSessionCode, setCfgSessionCode] = useState('');
  const [cfgMaxInstances, setCfgMaxInstances] = useState(45);
  const [cfgLifetimeMinutes, setCfgLifetimeMinutes] = useState(360);
  const [cfgMaxSessions, setCfgMaxSessions] = useState('');
  const [cfgIdleMinutes, setCfgIdleMinutes] = useState('');
  const [cfgClosesAt, setCfgClosesAt] = useState('');

  const [csvInput, setCsvInput] = useState('');
  const [singleEmail, setSingleEmail] = useState('');
  const [singleNum, setSingleNum] = useState('');
  const [singleName, setSingleName] = useState('');
  const [studentFilter, setStudentFilter] = useState('');
  const [importErrors, setImportErrors] = useState<Array<{ line: number; raw: string; reason: string }>>([]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  function toLocalDateTimeInput(iso: string | null): string {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  const loadInstancesAndConfig = useCallback(async () => {
    try {
      const res = await adminListInstances();
      setInstances(res.instances);
      setActiveCount(res.activeCount);
      setConfig(res.config);
      setCfgOpen(res.config.isOpen);
      setCfgSessionCode(res.config.sessionCode ?? '');
      setCfgMaxInstances(res.config.maxInstances);
      setCfgLifetimeMinutes(res.config.lifetimeMinutes);
      setCfgMaxSessions(
        res.config.maxSessionsPerStudent !== null ? String(res.config.maxSessionsPerStudent) : '',
      );
      setCfgIdleMinutes(
        res.config.idleShutdownMinutes !== null ? String(res.config.idleShutdownMinutes) : '',
      );
      setCfgClosesAt(toLocalDateTimeInput(res.config.closesAt));
    } catch (err) {
      if (!getAdminIdToken()) {
        setIsAuthenticated(false);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load instances.');
    }
  }, []);

  const loadStudents = useCallback(async () => {
    try {
      const res = await adminListStudents();
      setStudents(res.students);
    } catch (err) {
      if (!getAdminIdToken()) {
        setIsAuthenticated(false);
        return;
      }
      setError(err instanceof Error ? err.message : 'Failed to load student roster.');
    }
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return;
    setAdminEmail(getAdminEmailFromToken());
    void loadInstancesAndConfig();
    void loadStudents();
  }, [isAuthenticated, loadInstancesAndConfig, loadStudents]);

  useEffect(() => {
    if (!isAuthenticated || !autoRefresh || activeTab !== 'instances') return;
    const id = setInterval(() => {
      void loadInstancesAndConfig();
    }, 15_000);
    return () => clearInterval(id);
  }, [isAuthenticated, autoRefresh, activeTab, loadInstancesAndConfig]);

  const filteredInstances = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return instances.filter((inst) => {
      if (onlyActive && TERMINAL.has(inst.status)) return false;
      if (!q) return true;
      return (
        inst.email.toLowerCase().includes(q) ||
        inst.instanceId.toLowerCase().includes(q) ||
        (inst.publicIp ?? '').includes(q) ||
        inst.username.toLowerCase().includes(q)
      );
    });
  }, [instances, onlyActive, searchQuery]);

  const filteredStudents = useMemo(() => {
    const q = studentFilter.trim().toLowerCase();
    if (!q) return students;
    return students.filter(
      (s) =>
        s.email.toLowerCase().includes(q) ||
        (s.fullName ?? '').toLowerCase().includes(q),
    );
  }, [students, studentFilter]);

  async function handleLoginClick() {
    setError(null);
    try {
      await startAdminLogin();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to start Cognito sign-in.');
    }
  }

  async function handleKillOne(inst: AdminInstance) {
    const ok = window.confirm(
      `Terminate instance ${inst.instanceId} (${inst.email}) immediately?`,
    );
    if (!ok) return;
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      await adminKillInstance(inst.instanceId);
      setSuccessMsg(`Instance ${inst.instanceId} terminated.`);
      await loadInstancesAndConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to terminate instance.');
    } finally {
      setLoading(false);
    }
  }

  async function handleKillAll() {
    if (activeCount === 0) return;
    const ok = window.confirm(
      `WARNING: Terminate ALL ${activeCount} active instances immediately?`,
    );
    if (!ok) return;

    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const res = await adminKillAllInstances();
      setSuccessMsg(`${res.killedCount} instance(s) terminated.`);
      await loadInstancesAndConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Kill All failed.');
    } finally {
      setLoading(false);
    }
  }

  function applyTpPreset() {
    setCfgOpen(true);
    setCfgMaxInstances(45);
    setCfgLifetimeMinutes(360);
    setCfgMaxSessions('');
    setCfgIdleMinutes('');
    setCfgClosesAt('');
  }

  function applyPostLabPreset() {
    setCfgOpen(true);
    setCfgMaxInstances(5);
    setCfgLifetimeMinutes(90);
    setCfgMaxSessions('3');
    setCfgIdleMinutes('45');
    const inSevenDays = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    inSevenDays.setHours(23, 59, 0, 0);
    setCfgClosesAt(toLocalDateTimeInput(inSevenDays.toISOString()));
  }

  async function handleSaveConfig(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const closesAtIso = cfgClosesAt.trim() ? new Date(cfgClosesAt).toISOString() : null;
      const res = await adminUpdateConfig({
        isOpen: cfgOpen,
        sessionCode: cfgSessionCode.trim() ? cfgSessionCode.trim() : null,
        maxInstances: Number(cfgMaxInstances),
        lifetimeMinutes: Number(cfgLifetimeMinutes),
        maxSessionsPerStudent: cfgMaxSessions.trim() ? Number(cfgMaxSessions) : null,
        idleShutdownMinutes: cfgIdleMinutes.trim() ? Number(cfgIdleMinutes) : null,
        closesAt: closesAtIso,
      });
      setConfig(res.config);
      setSuccessMsg('Portal configuration saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save configuration.');
    } finally {
      setLoading(false);
    }
  }

  function generateRandomSessionCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
    setCfgSessionCode(`ISEP-${code}`);
  }

  async function handleImportCsv(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    setImportErrors([]);
    setLoading(true);
    try {
      const res = await adminImportStudents({ csv: csvInput });
      setSuccessMsg(`${res.imported} student(s) imported / updated.`);
      setImportErrors(res.errors);
      if (res.errors.length === 0) {
        setCsvInput('');
      }
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'CSV import failed.');
    } finally {
      setLoading(false);
    }
  }

  async function handleAddSingleStudent(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      await adminImportStudents({
        email: singleEmail.trim(),
        studentNumber: singleNum.trim(),
        fullName: singleName.trim() || undefined,
      });
      setSuccessMsg(`Student ${singleEmail.trim()} added / updated.`);
      setSingleEmail('');
      setSingleNum('');
      setSingleName('');
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add student.');
    } finally {
      setLoading(false);
    }
  }

  async function handleCsvFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setCsvInput(text);
  }

  async function handleDeleteStudent(email: string) {
    if (!window.confirm(`Remove ${email} from the student whitelist?`)) return;
    setError(null);
    try {
      await adminDeleteStudent(email);
      setSuccessMsg(`Student ${email} removed.`);
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete student.');
    }
  }

  async function handleUnlockStudent(email: string) {
    setError(null);
    try {
      await adminUnlockStudent(email);
      setSuccessMsg(`Account ${email} unlocked.`);
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlock account.');
    }
  }

  async function handleResetStudentQuota(email: string) {
    setError(null);
    try {
      await adminResetStudentQuota(email);
      setSuccessMsg(`Session quota reset for ${email}.`);
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset student quota.');
    }
  }

  async function handleResetAllQuotas() {
    if (!window.confirm('Reset session usage counters to 0 for ALL students?')) return;
    setError(null);
    setLoading(true);
    try {
      const res = await adminResetAllQuotas();
      setSuccessMsg(`Reset session quotas for ${res.resetCount} student(s).`);
      await loadStudents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset quotas.');
    } finally {
      setLoading(false);
    }
  }

  async function copyVal(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore
    }
  }

  if (!isAuthenticated) {
    return (
      <div className="container-narrow">
        <div className="card" style={{ textAlign: 'center' }}>
          <div
            className="brand-icon"
            style={{ margin: '0 auto 14px', width: 52, height: 52 }}
          >
            <Shield size={26} />
          </div>
          <h1 className="card-title">ISEP DCV Admin Console</h1>
          <p className="card-subtitle">
            Instructor-only access protected by Amazon Cognito and MFA.
          </p>
          {error && <div className="alert alert-error">{error}</div>}
          <button className="btn btn-primary btn-full" onClick={handleLoginClick}>
            <KeyRound size={18} />
            Sign In with Cognito
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="container">
      <div className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Shield size={22} />
          </div>
          <div>
            <h1>ISEP DCV Admin</h1>
            <p>{adminEmail ?? 'Authenticated administrator'}</p>
          </div>
        </div>
        <div className="row">
          <span className={config.isOpen ? 'badge badge-green' : 'badge badge-red'}>
            {config.isOpen ? 'Portal Open' : 'Portal Closed'}
          </span>
          <span className="badge badge-gray">
            {activeCount} / {config.maxInstances} active
          </span>
          <button className="btn btn-secondary btn-sm" onClick={() => void logoutAdmin()}>
            <LogOut size={15} />
            Sign Out
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {successMsg && <div className="alert alert-success">{successMsg}</div>}

      <div className="tabs">
        <button
          className={`tab-btn ${activeTab === 'instances' ? 'active' : ''}`}
          onClick={() => setActiveTab('instances')}
        >
          <Server size={16} />
          Instances ({activeCount})
        </button>
        <button
          className={`tab-btn ${activeTab === 'config' ? 'active' : ''}`}
          onClick={() => setActiveTab('config')}
        >
          <Settings size={16} />
          Portal Controls
        </button>
        <button
          className={`tab-btn ${activeTab === 'students' ? 'active' : ''}`}
          onClick={() => setActiveTab('students')}
        >
          <Users size={16} />
          Student Whitelist ({students.length})
        </button>
      </div>

      {activeTab === 'instances' && (
        <div className="card">
          <div className="row space-between" style={{ marginBottom: 16 }}>
            <div className="row">
              <input
                type="text"
                className="input"
                style={{ width: 260 }}
                placeholder="Filter by email, IP, instance ID..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <label className="row" style={{ fontSize: '0.85rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={onlyActive}
                  onChange={(e) => setOnlyActive(e.target.checked)}
                />
                Active only
              </label>
              <label className="row" style={{ fontSize: '0.85rem', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                />
                Auto-refresh 15s
              </label>
            </div>

            <div className="row">
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => void loadInstancesAndConfig()}
                disabled={loading}
              >
                <RefreshCw size={14} className={loading ? 'spin' : ''} />
                Refresh
              </button>
              <button
                className="btn btn-danger btn-sm"
                onClick={handleKillAll}
                disabled={loading || activeCount === 0}
              >
                <Skull size={14} />
                Kill All ({activeCount})
              </button>
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Status</th>
                  <th>Public IP / DCV</th>
                  <th>Username</th>
                  <th>Password</th>
                  <th>Time Left</th>
                  <th>Instance</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredInstances.length === 0 ? (
                  <tr>
                    <td colSpan={8} style={{ textAlign: 'center', color: 'var(--muted)', padding: 28 }}>
                      No instances to display.
                    </td>
                  </tr>
                ) : (
                  filteredInstances.map((inst) => {
                    const isTerminal = TERMINAL.has(inst.status);
                    const revealed = Boolean(revealedIds[inst.instanceId]);
                    return (
                      <tr key={inst.instanceId}>
                        <td className="mono">{inst.email}</td>
                        <td>
                          <span className={statusBadgeClass(inst.status)}>
                            {statusLabel(inst.status)}
                          </span>
                        </td>
                        <td className="mono">
                          {inst.publicIp ? (
                            <div className="row">
                              <a
                                href={inst.dcvUrl ?? `https://${inst.publicIp}:8443`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {inst.publicIp}:8443
                              </a>
                              <button
                                className="btn btn-secondary btn-sm"
                                onClick={() => copyVal(`ip-${inst.instanceId}`, inst.publicIp!)}
                              >
                                {copiedKey === `ip-${inst.instanceId}` ? (
                                  <Check size={12} />
                                ) : (
                                  <Copy size={12} />
                                )}
                              </button>
                            </div>
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="mono">
                          <div className="row">
                            <span>{inst.username}</span>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => copyVal(`u-${inst.instanceId}`, inst.username)}
                            >
                              {copiedKey === `u-${inst.instanceId}` ? (
                                <Check size={12} />
                              ) : (
                                <Copy size={12} />
                              )}
                            </button>
                          </div>
                        </td>
                        <td className="mono">
                          <div className="row">
                            <span>{revealed ? inst.password : '••••••••••••'}</span>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                setRevealedIds((prev) => ({
                                  ...prev,
                                  [inst.instanceId]: !prev[inst.instanceId],
                                }))
                              }
                            >
                              {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                            </button>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => copyVal(`p-${inst.instanceId}`, inst.password)}
                            >
                              {copiedKey === `p-${inst.instanceId}` ? (
                                <Check size={12} />
                              ) : (
                                <Copy size={12} />
                              )}
                            </button>
                          </div>
                        </td>
                        <td>
                          {isTerminal ? (
                            <span style={{ color: 'var(--muted)' }}>
                              Ended: {inst.terminatedAt ? formatParisTime(inst.terminatedAt) : '-'}
                            </span>
                          ) : (
                            <div>
                              <strong>{formatRemaining(inst.expiresAt, nowMs)}</strong>
                              <div style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                                Ends {formatParisTime(inst.expiresAt)}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="mono" style={{ fontSize: '0.78rem' }}>
                          <div>{inst.instanceId}</div>
                          <div style={{ color: 'var(--muted)' }}>
                            {inst.instanceType} ({inst.availabilityZone})
                          </div>
                        </td>
                        <td>
                          {!isTerminal && (
                            <button
                              className="btn btn-danger btn-sm"
                              onClick={() => void handleKillOne(inst)}
                              disabled={loading}
                            >
                              <Trash2 size={13} />
                              Kill
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {activeTab === 'config' && (
        <div className="card" style={{ maxWidth: 680 }}>
          <h2 className="card-title">Portal Controls</h2>
          <p className="card-subtitle">
            Switch between Lab Mode (TP) and Post-Lab Self-Service Mode, or customize limits manually.
          </p>

          <div className="row" style={{ marginBottom: 18 }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={applyTpPreset}>
              Apply Lab Mode (45 max, 6h, unlimited)
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={applyPostLabPreset}>
              Apply Post-Lab Mode (5 max, 90m, 3 sessions, 45m idle)
            </button>
          </div>

          <form onSubmit={handleSaveConfig}>
            <div className="field">
              <label className="row" style={{ cursor: 'pointer', fontSize: '0.95rem' }}>
                <input
                  type="checkbox"
                  checked={cfgOpen}
                  onChange={(e) => setCfgOpen(e.target.checked)}
                />
                <strong>Portal Open</strong> (allow students to start new instances)
              </label>
            </div>

            <div className="grid-2">
              <div className="field">
                <label htmlFor="maxInst">Global Concurrent Cap</label>
                <input
                  id="maxInst"
                  type="number"
                  min={1}
                  max={200}
                  className="input"
                  value={cfgMaxInstances}
                  onChange={(e) => setCfgMaxInstances(Number(e.target.value))}
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="lifeMin">Session Duration (minutes, 15-360)</label>
                <input
                  id="lifeMin"
                  type="number"
                  min={15}
                  max={360}
                  className="input"
                  value={cfgLifetimeMinutes}
                  onChange={(e) => setCfgLifetimeMinutes(Number(e.target.value))}
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="maxSess">Max Sessions per Student (blank = unlimited)</label>
                <input
                  id="maxSess"
                  type="number"
                  min={1}
                  max={50}
                  className="input"
                  placeholder="Unlimited"
                  value={cfgMaxSessions}
                  onChange={(e) => setCfgMaxSessions(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="idleMin">Idle Auto-Shutdown (min, blank = off)</label>
                <input
                  id="idleMin"
                  type="number"
                  min={10}
                  max={240}
                  className="input"
                  placeholder="Disabled"
                  value={cfgIdleMinutes}
                  onChange={(e) => setCfgIdleMinutes(e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label htmlFor="closesAt">Auto-Close Date/Time (optional, local time)</label>
              <div className="row">
                <input
                  id="closesAt"
                  type="datetime-local"
                  className="input"
                  style={{ flex: 1 }}
                  value={cfgClosesAt}
                  onChange={(e) => setCfgClosesAt(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setCfgClosesAt('')}
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="field">
              <label htmlFor="tpCode">Lab Session Code (optional — leave empty to disable)</label>
              <div className="row">
                <input
                  id="tpCode"
                  type="text"
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="No session code required"
                  value={cfgSessionCode}
                  onChange={(e) => setCfgSessionCode(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={generateRandomSessionCode}
                >
                  Generate
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setCfgSessionCode('')}
                >
                  Clear
                </button>
              </div>
            </div>

            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? <Loader2 size={16} className="spin" /> : null}
              Save Configuration
            </button>
          </form>
        </div>
      )}

      {activeTab === 'students' && (
        <div>
          <div className="grid-2" style={{ marginBottom: 20 }}>
            <div className="card">
              <h2 className="card-title">Import CSV Roster</h2>
              <p className="card-subtitle">
                Format per line: <span className="mono">email,student_number[,full_name]</span> (comma or semicolon separated).
              </p>

              <form onSubmit={handleImportCsv}>
                <div className="field">
                  <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
                    <Upload size={14} />
                    Upload .csv file
                    <input
                      type="file"
                      accept=".csv,.txt"
                      style={{ display: 'none' }}
                      onChange={handleCsvFileUpload}
                    />
                  </label>
                </div>

                <div className="field">
                  <textarea
                    className="textarea"
                    placeholder={`email,student_number,full_name\njean.dupont@isep.fr,62001,Jean Dupont\nriviere.herve.isep@gmail.com,ADMIN01,Herve Riviere`}
                    value={csvInput}
                    onChange={(e) => setCsvInput(e.target.value)}
                    required
                  />
                </div>

                <button type="submit" className="btn btn-primary" disabled={loading}>
                  Import Students
                </button>
              </form>

              {importErrors.length > 0 && (
                <div className="alert alert-error" style={{ marginTop: 14 }}>
                  <strong>Skipped rows ({importErrors.length}):</strong>
                  <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                    {importErrors.slice(0, 10).map((err) => (
                      <li key={`${err.line}-${err.raw}`}>
                        Line {err.line}: {err.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="card">
              <h2 className="card-title">Add Single Student</h2>
              <p className="card-subtitle">
                Quickly add a student or your instructor test account.
              </p>

              <form onSubmit={handleAddSingleStudent}>
                <div className="field">
                  <label>Email (@isep.fr or riviere.herve.isep@gmail.com)</label>
                  <input
                    type="email"
                    className="input"
                    placeholder="firstname.lastname@isep.fr"
                    value={singleEmail}
                    onChange={(e) => setSingleEmail(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label>Student Number</label>
                  <input
                    type="text"
                    className="input"
                    placeholder="62001"
                    value={singleNum}
                    onChange={(e) => setSingleNum(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label>Full Name (optional)</label>
                  <input
                    type="text"
                    className="input"
                    placeholder="First Last"
                    value={singleName}
                    onChange={(e) => setSingleName(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn btn-primary" disabled={loading}>
                  Add / Update
                </button>
              </form>
            </div>
          </div>

          <div className="card">
            <div className="row space-between" style={{ marginBottom: 14 }}>
              <h2 className="card-title" style={{ margin: 0 }}>
                Authorized Students ({filteredStudents.length})
              </h2>
              <div className="row">
                <input
                  type="text"
                  className="input"
                  style={{ width: 240 }}
                  placeholder="Search student..."
                  value={studentFilter}
                  onChange={(e) => setStudentFilter(e.target.value)}
                />
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleResetAllQuotas()}
                  disabled={loading}
                >
                  <RefreshCw size={13} />
                  Reset All Quotas
                </button>
              </div>
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Name</th>
                    <th>Student Number</th>
                    <th>Sessions</th>
                    <th>Security</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredStudents.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', color: 'var(--muted)', padding: 24 }}>
                        No students registered yet. Import your CSV roster above.
                      </td>
                    </tr>
                  ) : (
                    filteredStudents.map((s) => {
                      const isLocked = Boolean(s.lockedUntil && Date.parse(s.lockedUntil) > nowMs);
                      const quotaMax = config.maxSessionsPerStudent;
                      const quotaHit = quotaMax !== null && s.sessionsUsed >= quotaMax;
                      return (
                        <tr key={s.email}>
                          <td className="mono">{s.email}</td>
                          <td>{s.fullName ?? '-'}</td>
                          <td className="mono">{s.studentNumberHint}</td>
                          <td>
                            <span className={quotaHit ? 'badge badge-red' : 'badge badge-gray'}>
                              {quotaMax !== null ? `${s.sessionsUsed} / ${quotaMax}` : `${s.sessionsUsed}`}
                            </span>
                          </td>
                          <td>
                            {isLocked ? (
                              <span className="badge badge-red">Locked (5 failures)</span>
                            ) : s.failedAttempts > 0 ? (
                              <span className="badge badge-yellow">{s.failedAttempts} failure(s)</span>
                            ) : (
                              <span className="badge badge-green">OK</span>
                            )}
                          </td>
                          <td>
                            <div className="row">
                              {s.sessionsUsed > 0 && (
                                <button
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => void handleResetStudentQuota(s.email)}
                                >
                                  Reset Quota
                                </button>
                              )}
                              {(isLocked || s.failedAttempts > 0) && (
                                <button
                                  className="btn btn-secondary btn-sm"
                                  onClick={() => void handleUnlockStudent(s.email)}
                                >
                                  <Unlock size={13} />
                                  Unlock
                                </button>
                              )}
                              <button
                                className="btn btn-danger btn-sm"
                                onClick={() => void handleDeleteStudent(s.email)}
                              >
                                <Trash2 size={13} />
                                Remove
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
