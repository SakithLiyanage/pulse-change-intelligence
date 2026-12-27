import { lazy, StrictMode, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Link, Navigate, Outlet, Route, RouterProvider, Routes, useLocation } from 'react-router-dom';
import type { CapabilitiesDto, UserDto } from '@pulse/shared';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './styles.css';
import './motion.css';
import './landing.css';
import { api, ApiError } from './api';
import { useSpotlight } from './motion';
import { Button, Empty, Page, Session, ToastProvider } from './ui';
import { Shell } from './shell';
import { AuthPage, ForgotPassword, ResetPassword, VerifyEmail } from './pages/auth';
import { Overview } from './pages/overview';
import { ChangeDetail, Changes } from './pages/changes';
import { MonitorDetail, Monitors } from './pages/monitors';
import { Notifications, Timeline } from './pages/activity';
import { Collections } from './pages/collections';
import { Insights } from './pages/insights';
import { Integrations } from './pages/integrations';
import { Developers } from './pages/developers';
import { Settings } from './pages/settings';
import { Onboarding } from './pages/onboarding';

const Landing = lazy(() => import('./pages/landing'));

const NotFound = () => <Page title="Page not found"><Empty title="There is nothing at this address"><Link className="btn" to="/app">Go to overview</Link></Empty></Page>;
const Splash = () => <div className="auth plain" aria-busy="true"><img src="/icon.svg" width="40" alt="Loading PULSE" /></div>;

function ScrollToTop() {
  const { pathname } = useLocation();
  // Braces matter: newer browsers return a promise from scroll methods, which React would call as a cleanup.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

function App() {
  useSpotlight();
  const [user, setUser] = useState<UserDto | null | undefined>(undefined);
  const [caps, setCaps] = useState<CapabilitiesDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const fail = (e: ApiError) => setError(e.message);
    api<{ user: UserDto }>('/auth/me').then((r) => setUser(r.user), (e: ApiError) => (e.status === 401 ? setUser(null) : fail(e)));
    api<CapabilitiesDto>('/auth/capabilities').then(setCaps, fail);
    const out = () => setUser(null);
    window.addEventListener('pulse:signed-out', out);
    return () => window.removeEventListener('pulse:signed-out', out);
  }, []);
  if (error) return <main className="auth plain"><div className="banner error row" role="alert"><span>{error}</span><Button onClick={() => location.reload()}>Try again</Button></div></main>;
  if (user === undefined || !caps) return <Splash />;

  const home = user && !user.onboardingCompleted ? '/onboarding' : '/app';
  return (
    <Routes>
      <Route path="/" element={<Suspense fallback={<Splash />}><Landing signedIn={Boolean(user)} /></Suspense>} />
      <Route path="/login" element={user ? <Navigate to={home} replace /> : <AuthPage mode="login" caps={caps} onUser={setUser} />} />
      <Route path="/register" element={user ? <Navigate to={home} replace /> : <AuthPage mode="register" caps={caps} onUser={setUser} />} />
      <Route path="/forgot-password" element={<ForgotPassword caps={caps} />} />
      <Route path="/reset-password" element={<ResetPassword onDone={() => setUser(null)} />} />
      <Route path="/verify-email" element={<VerifyEmail signedIn={Boolean(user)} onVerified={() => setUser((u) => u && { ...u, emailVerified: true })} />} />
      {user ? (
        <Route element={<Session.Provider value={{ user, setUser, caps }}><Outlet /></Session.Provider>}>
          <Route path="/onboarding" element={<Onboarding />} />
          <Route path="/app" element={<Shell />}>
            <Route index element={<Overview />} />
            <Route path="changes" element={<Changes />} />
            <Route path="changes/:id" element={<ChangeDetail />} />
            <Route path="monitors" element={<Monitors />} />
            <Route path="monitors/:id" element={<MonitorDetail />} />
            <Route path="insights" element={<Insights />} />
            <Route path="timeline" element={<Timeline />} />
            <Route path="collections" element={<Collections />} />
            <Route path="notifications" element={<Notifications />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="developers" element={<Developers />} />
            <Route path="settings/:section?" element={<Settings />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Route>
      ) : (
        <Route path="*" element={<Navigate to="/login" replace />} />
      )}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

// A data router, because only it can wrap navigations in view transitions. App still declares its own routes.
const router = createBrowserRouter([{ path: '*', element: <><ScrollToTop /><App /></> }]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider><RouterProvider router={router} /></ToastProvider>
  </StrictMode>,
);
