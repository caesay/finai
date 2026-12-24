import { Route, Routes } from 'react-router-dom';

import { ChatProvider } from './chat/ChatContext.js';
import { ChatWidget } from './chat/ChatWidget.js';
import { Shell } from './components/Shell.js';
import { AccountsPage } from './pages/AccountsPage.js';
import { AuditPage } from './pages/AuditPage.js';
import { BudgetsPage } from './pages/BudgetsPage.js';
import { CategoriesPage } from './pages/CategoriesPage.js';
import { ConnectionReviewPage } from './pages/ConnectionReviewPage.js';
import { ConnectionsPage } from './pages/ConnectionsPage.js';
import { DecisionsPage } from './pages/DecisionsPage.js';
import { OverviewPage } from './pages/OverviewPage.js';
import { ReviewRunPage } from './pages/ReviewRunPage.js';
import { ReviewRunsPage } from './pages/ReviewRunsPage.js';
import { RulesPage } from './pages/RulesPage.js';
import { SubscriptionPage } from './pages/SubscriptionPage.js';
import { SubscriptionsPage } from './pages/SubscriptionsPage.js';
import { TransactionsPage } from './pages/TransactionsPage.js';

export function App() {
  return (
    <ChatProvider>
      <Shell>
        <Routes>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/accounts" element={<AccountsPage />} />
          <Route path="/transactions" element={<TransactionsPage />} />
          <Route path="/decisions" element={<DecisionsPage />} />
          <Route path="/rules" element={<RulesPage />} />
          <Route path="/budgets" element={<BudgetsPage />} />
          <Route path="/subscriptions" element={<SubscriptionsPage />} />
          <Route path="/subscriptions/:id" element={<SubscriptionPage />} />
          <Route path="/connections" element={<ConnectionsPage />} />
          <Route path="/connections/:id/review" element={<ConnectionReviewPage />} />
          <Route path="/categories" element={<CategoriesPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="/audit/reviews" element={<ReviewRunsPage />} />
          <Route path="/audit/reviews/:id" element={<ReviewRunPage />} />
          <Route path="*" element={<OverviewPage />} />
        </Routes>
        <ChatWidget />
      </Shell>
    </ChatProvider>
  );
}
