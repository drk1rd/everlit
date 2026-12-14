import { useQuery } from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  useRouterState,
} from '@tanstack/react-router';
import { get } from './lib/api';
import { SessionPage } from './pages/session';
import { HomePage } from './pages/home';
import { NewSessionPage, SessionsPage } from './pages/sessions';
import {
  ApprovalsPage,
  DevicesPage,
  QueuePage,
  RepoPage,
  ReposPage,
  ReportsPage,
} from './pages/manage';
import { SettingsPage } from './pages/settings';
import { SetupPage, SignInPage } from './pages/auth';
import { MoreMenu, Shell } from './ui/shell';
import { PageTitle, Spinner } from './ui/kit';

interface AuthStatus {
  setup_required: boolean;
  signed_in: boolean;
}

/** Sends people to setup or sign-in until they are signed in. */
function Gate() {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const q = useQuery({
    queryKey: ['auth'],
    queryFn: () => get<AuthStatus>('/v1/auth/status'),
    staleTime: 30_000,
  });
  if (!q.data)
    return (
      <div className="flex min-h-dvh items-center justify-center bg-neutral-950">
        <Spinner />
      </div>
    );
  const { setup_required, signed_in } = q.data;
  if (setup_required && path !== '/setup') return <Navigate to="/setup" />;
  if (!setup_required && !signed_in && path !== '/signin') return <Navigate to="/signin" />;
  if (signed_in && (path === '/signin' || path === '/setup')) return <Navigate to="/" />;
  return <Outlet />;
}

const root = createRootRoute({ component: Gate });
const signin = createRoute({ getParentRoute: () => root, path: '/signin', component: SignInPage });
const setup = createRoute({ getParentRoute: () => root, path: '/setup', component: SetupPage });
const shell = createRoute({
  getParentRoute: () => root,
  id: 'shell',
  component: () => (
    <Shell>
      <Outlet />
    </Shell>
  ),
});
const home = createRoute({ getParentRoute: () => shell, path: '/', component: HomePage });
const sessions = createRoute({
  getParentRoute: () => shell,
  path: '/sessions',
  component: SessionsPage,
});
const newSession = createRoute({
  getParentRoute: () => shell,
  path: '/sessions/new',
  component: NewSessionPage,
});
const session = createRoute({
  getParentRoute: () => shell,
  path: '/sessions/$id',
  component: SessionPage,
});
const queue = createRoute({ getParentRoute: () => shell, path: '/queue', component: QueuePage });
const repos = createRoute({ getParentRoute: () => shell, path: '/repos', component: ReposPage });
const repo = createRoute({ getParentRoute: () => shell, path: '/repos/$id', component: RepoPage });
const approvals = createRoute({
  getParentRoute: () => shell,
  path: '/approvals',
  component: ApprovalsPage,
});
const reports = createRoute({
  getParentRoute: () => shell,
  path: '/reports',
  component: ReportsPage,
});
const devices = createRoute({
  getParentRoute: () => shell,
  path: '/devices',
  component: DevicesPage,
});
const settings = createRoute({
  getParentRoute: () => shell,
  path: '/settings',
  component: SettingsPage,
});
const more = createRoute({
  getParentRoute: () => shell,
  path: '/more',
  component: () => (
    <>
      <PageTitle>More</PageTitle>
      <MoreMenu />
    </>
  ),
});

const routeTree = root.addChildren([
  signin,
  setup,
  shell.addChildren([
    home,
    sessions,
    newSession,
    session,
    queue,
    repos,
    repo,
    approvals,
    reports,
    devices,
    settings,
    more,
  ]),
]);

export const router = createRouter({ routeTree, defaultPreload: 'intent' });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
