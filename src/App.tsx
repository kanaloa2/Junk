import { HashRouter, NavLink, Route, Routes, useLocation } from 'react-router-dom';
import { useEffect } from 'react';
import { EmailsPage } from './pages/EmailsPage';
import { EmailPage } from './pages/EmailPage';
import { KeywordsPage } from './pages/KeywordsPage';
import { WhitelistPage } from './pages/WhitelistPage';
import { SettingsPage } from './pages/SettingsPage';
import { Empty } from './components/ui';
import { AuthGate } from './auth/AuthGate';
import { ToastProvider } from './components/Toast';

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

export default function App() {
  return (
    <AuthGate>
      <Shell />
    </AuthGate>
  );
}

function Shell() {
  return (
    <HashRouter>
      <ToastProvider>
        <ScrollToTop />
        <header className="topbar">
          <div className="topbar-inner">
            <NavLink to="/" className="brand" end>
              <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width={28} height={28} />
              Junk
            </NavLink>
            <div className="topbar-right">
              <nav className="topnav" aria-label="Main">
                <NavLink to="/" end>
                  Emails
                </NavLink>
                <NavLink to="/keywords">Keywords</NavLink>
                <NavLink to="/whitelist">Whitelist</NavLink>
                <NavLink to="/settings">Settings</NavLink>
              </nav>
            </div>
          </div>
        </header>
        <main className="main">
          <Routes>
            <Route path="/" element={<EmailsPage />} />
            <Route path="/email/:emailId" element={<EmailPage />} />
            <Route path="/keywords" element={<KeywordsPage />} />
            <Route path="/whitelist" element={<WhitelistPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Empty icon="🧭" title="Page not found" />} />
          </Routes>
        </main>
        <nav className="tabbar" aria-label="Main">
          <NavLink to="/" end>
            <span aria-hidden>📥</span>Emails
          </NavLink>
          <NavLink to="/keywords">
            <span aria-hidden>🔑</span>Keywords
          </NavLink>
          <NavLink to="/whitelist">
            <span aria-hidden>✅</span>Whitelist
          </NavLink>
          <NavLink to="/settings">
            <span aria-hidden>⚙️</span>Settings
          </NavLink>
        </nav>
      </ToastProvider>
    </HashRouter>
  );
}
