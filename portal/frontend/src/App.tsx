import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { handleAdminCallback } from './lib/cognito';
import { AdminDashboard } from './pages/AdminDashboard';
import { StudentPortal } from './pages/StudentPortal';

function AdminCallbackPage() {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    handleAdminCallback()
      .then(() => {
        window.location.replace('/admin');
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Authentication failed.');
      });
  }, []);

  if (error) {
    return (
      <div className="container-narrow">
        <div className="card">
          <div className="alert alert-error">{error}</div>
          <a href="/admin" className="btn btn-primary btn-full">
            Back to Admin Console
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="container-narrow" style={{ textAlign: 'center', paddingTop: 80 }}>
      <Loader2 size={32} className="spin" />
      <p style={{ color: 'var(--muted)' }}>Completing secure sign-in...</p>
    </div>
  );
}

export function App() {
  const pathname = window.location.pathname;

  if (pathname === '/admin/callback') {
    return <AdminCallbackPage />;
  }
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    return <AdminDashboard />;
  }
  return <StudentPortal />;
}
