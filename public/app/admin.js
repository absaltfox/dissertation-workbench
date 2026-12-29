import {
  csrfHeaders,
  dom,
  escapeHtml,
  formatBytes,
  formatNum,
  getActiveAdminTab,
  getCurrentParams,
  jsonHeaders,
  setActiveAdminTab as setActiveAdminTabShell,
  setStatus,
  state,
} from './core.js';

const {
  adminContent,
  adminTabButtons,
  adminUserLabel,
  cacheFilterEl,
  catalogueLookupLimitEl,
  catalogueLookupPreviewEl,
  citationScanPageSizeEl,
  citationScanMaxDocumentsEl,
  citationScanRetryFailuresEl,
  citationScanAutoContinueEl,
  citationScanReprocessEl,
  previewCitationScanBtn,
  runCitationScanBtn,
  citationScanPreviewEl,
  citationScanStatusEl,
  conceptPipelineStatusEl,
  confirmOwnMfaBtn,
  createUserError,
  createUserForm,
  createUserResetLinkEl,
  deleteImportRuleBtn,
  documentSyncStatusEl,
  importAffiliationEl,
  importAllRuleBtn,
  importEnrichRuleBtn,
  importDegreeEl,
  importGeneratedTermEl,
  importIndexEl,
  importProgramEl,
  importQueryEl,
  importRuleForm,
  importRuleIdEl,
  importRuleNameEl,
  importRulePreviewEl,
  importRulesListEl,
  importRunScopeEl,
  importSourceEl,
  importContentModeEl,
  importContentFallbackEl,
  importExtractCitationsEl,
  importExtractCommitteeEl,
  importRunConceptsEl,
  importMaxContentBytesEl,
  importContentConcurrencyEl,
  importContentRateLimitEl,
  jobsStatusCardsEl,
  jobsTableEl,
  loginError,
  loginForm,
  loginGate,
  loginMfaCode,
  logoutBtn,
  mfaBackBtn,
  mfaChallengeError,
  mfaChallengeForm,
  mfaSetupCode,
  mfaSetupError,
  mfaSetupForm,
  mfaSetupSecret,
  mfaSetupToken,
  newImportRuleBtn,
  ownMfaCodeEl,
  ownMfaErrorEl,
  ownMfaSecretEl,
  ownMfaSetupEl,
  ownMfaTokenEl,
  passwordResetConfirmEl,
  passwordResetErrorEl,
  passwordResetForm,
  passwordResetPasswordEl,
  passwordResetTokenEl,
  previewCatalogueLookupsBtn,
  previewImportRuleBtn,
  publishPassingTopicLabelsBtn,
  rebuildConceptsBtn,
  recomputeThemesBtn,
  refreshCacheBtn,
  refreshJobsBtn,
  refreshTopicLabelsBtn,
  regenerateTopicLabelsBtn,
  reparseAllBtn,
  reparseCitationsBtn,
  runBertopicBtn,
  runCatalogueLookupsBtn,
  saveSettingsBtn,
  settingsForm,
  setupOwnMfaBtn,
  syncDocumentsBtn,
  syncRunsTableEl,
  topicLabelCountEl,
  topicLabelDetailPanelEl,
  topicLabelFilterEl,
  topicLabelSearchEl,
  topicLabelSummaryEl,
  topicLabelsPanelEl,
} = dom;

let adminInitialized = false;
let requestedAdminTab = 'settings';

function isKnownAdminTab(tabName) {
  return adminTabButtons.some((btn) => btn.dataset.adminTab === tabName);
}

function normalizeAdminTab(tabName) {
  return isKnownAdminTab(tabName) ? tabName : 'settings';
}

function initAdmin() {
  if (adminInitialized) return;
  adminInitialized = true;

  settingsForm?.addEventListener('submit', (event) => {
    event.preventDefault();
    handleSaveSettings();
  });
  saveSettingsBtn?.addEventListener('click', handleSaveSettings);
  syncDocumentsBtn?.addEventListener('click', handleSyncDocuments);
  rebuildConceptsBtn?.addEventListener('click', handleRebuildConcepts);
  recomputeThemesBtn?.addEventListener('click', handleRecomputeThemes);
  importRuleForm?.addEventListener('submit', handleSaveImportRule);
  newImportRuleBtn?.addEventListener('click', () => setImportRuleForm({}));
  previewImportRuleBtn?.addEventListener('click', handlePreviewImportRule);
  importAllRuleBtn?.addEventListener('click', () => handleRunImportRules('import_all', importAllRuleBtn));
  importEnrichRuleBtn?.addEventListener('click', () => handleRunImportRules('sync_missing_pdfs', importEnrichRuleBtn));
  deleteImportRuleBtn?.addEventListener('click', handleDeleteImportRule);

  for (const input of [importRuleNameEl, importDegreeEl, importProgramEl, importAffiliationEl, importIndexEl, importQueryEl, importSourceEl]) {
    input?.addEventListener('input', () => {
      updateImportGeneratedTerm();
      if (input !== importRuleNameEl) loadImportFacets();
    });
  }

  for (const btn of adminTabButtons) {
    btn.addEventListener('click', () => {
      if (!state.user) {
        showLoginGate();
        return;
      }
      activateAdminTab(btn.dataset.adminTab);
    });
  }

  loginForm?.addEventListener('submit', handleLogin);
  mfaChallengeForm?.addEventListener('submit', handleMfaChallenge);
  mfaBackBtn?.addEventListener('click', handleMfaBack);
  mfaSetupForm?.addEventListener('submit', handleMfaSetup);
  passwordResetForm?.addEventListener('submit', handlePasswordReset);
  logoutBtn?.addEventListener('click', handleLogout);
  createUserForm?.addEventListener('submit', handleCreateUser);
  setupOwnMfaBtn?.addEventListener('click', handleSetupOwnMfa);
  confirmOwnMfaBtn?.addEventListener('click', handleConfirmOwnMfa);
  dom.cancelOwnMfaBtn?.addEventListener('click', () => {
    ownMfaSetupEl.hidden = true;
    ownMfaTokenEl.value = '';
    ownMfaCodeEl.value = '';
    ownMfaErrorEl.hidden = true;
  });
  refreshCacheBtn?.addEventListener('click', handleRefreshCache);
  cacheFilterEl?.addEventListener('input', () => {
    state.cacheFilterText = cacheFilterEl.value.trim();
    renderCache(state.cacheEntries);
  });
  reparseAllBtn?.addEventListener('click', handleReparseAll);
  reparseCitationsBtn?.addEventListener('click', handleReparseCitations);
  refreshJobsBtn?.addEventListener('click', loadJobs);
  previewCatalogueLookupsBtn?.addEventListener('click', handlePreviewCatalogueLookups);
  runCatalogueLookupsBtn?.addEventListener('click', handleRunCatalogueLookups);
  previewCitationScanBtn?.addEventListener('click', handlePreviewCitationScan);
  runCitationScanBtn?.addEventListener('click', handleRunCitationScan);
  runBertopicBtn?.addEventListener('click', handleRunBertopic);
  refreshTopicLabelsBtn?.addEventListener('click', loadTopicLabels);
  document.getElementById('refreshResearchAreasBtn')?.addEventListener('click', () => loadResearchAreas());
  document.getElementById('rebuildResearchAreasBtn')?.addEventListener('click', handleRebuildResearchAreas);
  regenerateTopicLabelsBtn?.addEventListener('click', () => handleRegenerateTopicLabels());
  publishPassingTopicLabelsBtn?.addEventListener('click', handlePublishPassingTopicLabels);
  topicLabelFilterEl?.addEventListener('change', renderTopicLabels);
  topicLabelSearchEl?.addEventListener('input', () => {
    state.topicLabelSearchText = topicLabelSearchEl.value.trim();
    renderTopicLabels();
  });
}

function activateAdminTab(tabName, options = {}) {
  if (!state.user) {
    showLoginGate();
    return false;
  }
  const targetTab = normalizeAdminTab(tabName);
  setActiveAdminTabShell(targetTab, options);
  if (targetTab === 'jobs') loadJobs();
  if (targetTab === 'labels') { loadResearchAreas(); loadTopicLabels(); }
  return true;
}


// --- Auth ---

let jobsPollTimer = null;

async function checkSession({ requestedTab = 'settings' } = {}) {
  requestedAdminTab = normalizeAdminTab(requestedTab);
  try {
    const res = await fetch('/api/auth/session');
    if (res.ok) {
      const data = await res.json();
      state.user = { username: data.username };
      state.csrfToken = data.csrfToken || '';
      showAdminContent({ activeTab: requestedAdminTab });
      return true;
    } else {
      state.user = null;
      state.csrfToken = '';
      showLoginGate();
      return false;
    }
  } catch {
    state.user = null;
    state.csrfToken = '';
    showLoginGate();
    return false;
  }
}

function showLoginGate() {
  loginGate.hidden = false;
  adminContent.hidden = true;
  loginForm.hidden = false;
  mfaChallengeForm.hidden = true;
  mfaSetupForm.hidden = true;
  passwordResetForm.hidden = true;
  loginError.hidden = true;
  mfaChallengeError.hidden = true;
  mfaSetupError.hidden = true;
  passwordResetErrorEl.hidden = true;
  loginMfaCode.required = false;
  loginMfaCode.value = '';
  state.pendingLogin = null;
}

function showPasswordResetGate(token) {
  state.user = null;
  state.csrfToken = '';
  loginGate.hidden = false;
  adminContent.hidden = true;
  loginForm.hidden = true;
  mfaChallengeForm.hidden = true;
  mfaSetupForm.hidden = true;
  passwordResetForm.hidden = false;
  passwordResetTokenEl.value = token || '';
  passwordResetPasswordEl.value = '';
  passwordResetConfirmEl.value = '';
  passwordResetErrorEl.hidden = true;
  passwordResetPasswordEl.focus();
}

function showAdminContent({ activeTab = getActiveAdminTab() } = {}) {
  loginGate.hidden = true;
  adminContent.hidden = false;
  state.pendingLogin = null;
  adminUserLabel.textContent = `Signed in as ${state.user.username}`;
  const targetTab = normalizeAdminTab(activeTab);
  setActiveAdminTabShell(targetTab, { updateUrl: false });
  loadAdminData();
  if (targetTab === 'labels') { loadResearchAreas(); loadTopicLabels(); }
}

function showMfaChallenge() {
  loginForm.hidden = true;
  mfaChallengeForm.hidden = false;
  mfaSetupForm.hidden = true;
  loginMfaCode.required = true;
  loginMfaCode.value = '';
  mfaChallengeError.hidden = true;
  loginMfaCode.focus();
}

function completeLogin(data, username) {
  state.user = { username: data.username || username };
  state.csrfToken = data.csrfToken || '';
  loginForm.reset();
  mfaChallengeForm.reset();
  mfaSetupForm.reset();
  loginMfaCode.required = false;
  showAdminContent({ activeTab: requestedAdminTab });
}

async function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;

  loginError.hidden = true;
  state.pendingLogin = null;

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json();
    if (!res.ok) {
      loginError.textContent = data.error || 'Login failed';
      loginError.hidden = false;
      return;
    }
    if (data.mfaRequired) {
      state.pendingLogin = { username, password };
      showMfaChallenge();
      return;
    }
    if (data.mfaSetupRequired) {
      loginForm.hidden = true;
      mfaChallengeForm.hidden = true;
      mfaSetupForm.hidden = false;
      mfaSetupToken.value = data.setupToken || '';
      mfaSetupSecret.textContent = data.secret || '';
      mfaSetupError.hidden = true;
      mfaSetupCode.focus();
      return;
    }
    completeLogin(data, username);
  } catch (err) {
    loginError.textContent = 'Connection error';
    loginError.hidden = false;
  }
}

async function handleMfaChallenge(e) {
  e.preventDefault();
  mfaChallengeError.hidden = true;
  const pending = state.pendingLogin;
  if (!pending) {
    showLoginGate();
    return;
  }

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: pending.username,
        password: pending.password,
        mfaCode: loginMfaCode.value.trim()
      })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      mfaChallengeError.textContent = data.error || 'Invalid authenticator code';
      mfaChallengeError.hidden = false;
      loginMfaCode.focus();
      return;
    }
    completeLogin(data, pending.username);
  } catch {
    mfaChallengeError.textContent = 'Connection error';
    mfaChallengeError.hidden = false;
  }
}

function handleMfaBack() {
  state.pendingLogin = null;
  mfaChallengeForm.hidden = true;
  mfaChallengeForm.reset();
  mfaChallengeError.hidden = true;
  loginMfaCode.required = false;
  loginForm.hidden = false;
  document.getElementById('loginPassword').focus();
}

async function handleMfaSetup(e) {
  e.preventDefault();
  mfaSetupError.hidden = true;
  try {
    const res = await fetch('/api/auth/mfa/setup/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        setupToken: mfaSetupToken.value,
        code: mfaSetupCode.value.trim()
      })
    });
    const data = await res.json();
    if (!res.ok) {
      mfaSetupError.textContent = data.error || 'MFA setup failed';
      mfaSetupError.hidden = false;
      return;
    }
    state.user = { username: document.getElementById('loginUsername').value.trim() };
    state.csrfToken = data.csrfToken || '';
    loginForm.reset();
    mfaChallengeForm.reset();
    mfaSetupForm.reset();
    state.pendingLogin = null;
    showAdminContent({ activeTab: requestedAdminTab });
  } catch {
    mfaSetupError.textContent = 'Connection error';
    mfaSetupError.hidden = false;
  }
}

async function handleLogout() {
  try {
    await fetch('/api/auth/logout', { method: 'POST', headers: csrfHeaders() });
  } catch { /* ignore */ }
  state.user = null;
  state.csrfToken = '';
  showLoginGate();
}

async function handlePasswordReset(e) {
  e.preventDefault();
  passwordResetErrorEl.hidden = true;
  const password = passwordResetPasswordEl.value;
  const confirm = passwordResetConfirmEl.value;
  if (password !== confirm) {
    passwordResetErrorEl.textContent = 'Passwords do not match.';
    passwordResetErrorEl.hidden = false;
    return;
  }
  try {
    const res = await fetch('/api/auth/password-reset/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: passwordResetTokenEl.value, password })
    });
    const data = await res.json();
    if (!res.ok) {
      passwordResetErrorEl.textContent = data.errors ? data.errors.join(' ') : data.error || 'Password reset failed.';
      passwordResetErrorEl.hidden = false;
      return;
    }
    window.history.replaceState(null, '', '#/admin/settings');
    showLoginGate();
    loginError.textContent = 'Password set. Sign in with your new password.';
    loginError.hidden = false;
    document.getElementById('loginUsername').focus();
  } catch {
    passwordResetErrorEl.textContent = 'Connection error';
    passwordResetErrorEl.hidden = false;
  }
}

// --- Admin data loading ---

async function loadAdminData() {
  await Promise.all([loadUsers(), loadCache(), loadRuns(), loadSettings(), loadImportRules(), loadImportFacets(), loadConceptPipelineStatus(), loadJobs()]);
}

async function loadUsers() {
  try {
    const res = await fetch('/api/admin/users');
    if (!res.ok) return;
    const data = await res.json();
    renderUsers(data.users);
  } catch { /* ignore */ }
}

function renderUsers(users) {
  const el = document.getElementById('usersContent');
  if (!users?.length) {
    el.innerHTML = '<p class="meta">No users found.</p>';
    return;
  }
  el.innerHTML = `
    <table>
      <thead><tr><th>Name</th><th>Username</th><th>Email</th><th>MFA</th><th>Created</th><th></th></tr></thead>
      <tbody>
        ${users.map((u) => `
          <tr>
            <td>${escapeHtml([u.first_name, u.last_name].filter(Boolean).join(' ') || '-')}</td>
            <td>${escapeHtml(u.username)}</td>
            <td>${escapeHtml(u.email || '-')}</td>
            <td>${u.mfa_enabled ? 'Enabled' : 'Not enabled'}</td>
            <td>${new Date(u.created_at).toLocaleString()}</td>
            <td>
              <button class="btn ghost btn-sm" data-reset-password="${escapeHtml(u.username)}">Create Reset Link</button>
              <button class="btn ghost btn-sm" data-reset-mfa="${escapeHtml(u.username)}" ${u.mfa_enabled ? '' : 'disabled'}>Reset MFA</button>
              <button class="btn danger btn-sm" data-delete-user="${escapeHtml(u.username)}">Delete</button>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const btn of el.querySelectorAll('[data-reset-password]')) {
    btn.addEventListener('click', async () => {
      const username = btn.dataset.resetPassword;
      if (!confirm(`Create a password reset link for "${username}"? Existing unused links for this user will be invalidated.`)) return;
      try {
        const res = await fetch(`/api/admin/users/${encodeURIComponent(username)}/password-reset`, { method: 'POST', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Password reset link could not be created.');
          return;
        }
        showResetLinkResult(data.resetUrl, data.expiresAt);
      } catch { alert('Connection error'); }
    });
  }
  for (const btn of el.querySelectorAll('[data-reset-mfa]')) {
    btn.addEventListener('click', async () => {
      const username = btn.dataset.resetMfa;
      if (!confirm(`Reset MFA for "${username}"? They will enroll again on next required login.`)) return;
      try {
        const res = await fetch(`/api/admin/users/${encodeURIComponent(username)}/mfa`, { method: 'DELETE', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'MFA reset failed');
          return;
        }
        await loadUsers();
      } catch { alert('Connection error'); }
    });
  }
  for (const btn of el.querySelectorAll('[data-delete-user]')) {
    btn.addEventListener('click', async () => {
      const username = btn.dataset.deleteUser;
      if (!confirm(`Delete user "${username}"?`)) return;
      try {
        const res = await fetch(`/api/admin/users/${encodeURIComponent(username)}`, { method: 'DELETE', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Delete failed');
          return;
        }
        await loadUsers();
      } catch { alert('Connection error'); }
    });
  }
}

async function handleCreateUser(e) {
  e.preventDefault();
  const username = document.getElementById('newUsername').value.trim();
  const firstName = document.getElementById('newFirstName').value.trim();
  const lastName = document.getElementById('newLastName').value.trim();
  const email = document.getElementById('newEmail').value.trim();
  createUserError.hidden = true;
  createUserResetLinkEl.hidden = true;

  try {
    const res = await fetch('/api/admin/users', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ username, firstName, lastName, email })
    });
    const data = await res.json();
    if (!res.ok) {
      createUserError.textContent = data.errors ? data.errors.join(' ') : data.error || 'Create failed';
      createUserError.hidden = false;
      return;
    }
    createUserForm.reset();
    showResetLinkResult(data.resetUrl, data.expiresAt);
    await loadUsers();
  } catch {
    createUserError.textContent = 'Connection error';
    createUserError.hidden = false;
  }
}

function showResetLinkResult(resetUrl, expiresAt) {
  if (!createUserResetLinkEl) return;
  const expiry = expiresAt ? new Date(expiresAt).toLocaleString() : 'soon';
  createUserResetLinkEl.hidden = false;
  createUserResetLinkEl.innerHTML = `
    <p><strong>Password reset link created.</strong> Expires ${escapeHtml(expiry)}.</p>
    <div class="reset-link-row">
      <input type="text" readonly value="${escapeHtml(resetUrl || '')}" />
      <button type="button" class="btn ghost btn-sm">Copy</button>
    </div>
  `;
  const input = createUserResetLinkEl.querySelector('input');
  const button = createUserResetLinkEl.querySelector('button');
  button?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = 'Copied';
    } catch {
      input.select();
    }
  });
}

async function handleSetupOwnMfa() {
  ownMfaErrorEl.hidden = true;
  try {
    const res = await fetch('/api/admin/me/mfa/setup', { method: 'POST', headers: csrfHeaders() });
    const data = await res.json();
    if (!res.ok) {
      ownMfaErrorEl.textContent = data.error || 'MFA setup could not be started.';
      ownMfaErrorEl.hidden = false;
      ownMfaSetupEl.hidden = false;
      return;
    }
    ownMfaTokenEl.value = data.setupToken || '';
    ownMfaSecretEl.textContent = data.secret || '';
    ownMfaCodeEl.value = '';
    ownMfaSetupEl.hidden = false;
    ownMfaCodeEl.focus();
  } catch {
    ownMfaErrorEl.textContent = 'Connection error';
    ownMfaErrorEl.hidden = false;
    ownMfaSetupEl.hidden = false;
  }
}

async function handleConfirmOwnMfa() {
  ownMfaErrorEl.hidden = true;
  try {
    const res = await fetch('/api/auth/mfa/setup/confirm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupToken: ownMfaTokenEl.value, code: ownMfaCodeEl.value.trim() })
    });
    const data = await res.json();
    if (!res.ok) {
      ownMfaErrorEl.textContent = data.error || 'MFA setup failed.';
      ownMfaErrorEl.hidden = false;
      return;
    }
    state.csrfToken = data.csrfToken || state.csrfToken;
    ownMfaSetupEl.hidden = true;
    setStatus('MFA enabled for your account.');
    await loadUsers();
  } catch {
    ownMfaErrorEl.textContent = 'Connection error';
    ownMfaErrorEl.hidden = false;
  }
}

function getImportRuleFormData() {
  return {
    id: importRuleIdEl?.value.trim() || '',
    name: importRuleNameEl?.value.trim() || '',
    degree: importDegreeEl?.value.trim() || '',
    program: importProgramEl?.value.trim() || '',
    affiliation: importAffiliationEl?.value.trim() || '',
    index: importIndexEl?.value.trim() || '',
    query: importQueryEl?.value.trim() || '',
    source: importSourceEl?.value.trim() || document.getElementById('s-source')?.value.trim() || '',
    contentMode: importContentModeEl?.value || 'metadata_only',
    contentFallback: importContentFallbackEl?.value || 'fail_document',
    extractCitations: Boolean(importExtractCitationsEl?.checked),
    extractCommittee: importExtractCommitteeEl?.checked !== false,
    runConcepts: importRunConceptsEl?.checked !== false,
    maxContentBytes: Number(importMaxContentBytesEl?.value || 209715200),
    contentConcurrency: Number(importContentConcurrencyEl?.value || 1),
    contentRateLimit: Number(importContentRateLimitEl?.value || 0)
  };
}

const IMPORT_CONTENT_MODE_LABELS = {
  metadata_only: 'Metadata only',
  full_text_only: 'Extracted full text only',
  pdf_stream: 'Stream PDF',
  pdf_cache: 'Cache PDF',
};

function importContentModeLabel(mode) {
  return IMPORT_CONTENT_MODE_LABELS[mode] || mode || IMPORT_CONTENT_MODE_LABELS.metadata_only;
}

function importRuleTerm(rule = getImportRuleFormData()) {
  return [
    ['degree.raw', rule.degree],
    ['program.raw', rule.program],
    ['affiliation.raw', rule.affiliation]
  ]
    .filter(([, value]) => value)
    .map(([field, value]) => `${field},${value}`)
    .join(';');
}

function updateImportGeneratedTerm() {
  if (!importGeneratedTermEl) return;
  const term = importRuleTerm();
  importGeneratedTermEl.textContent = term || 'No rule filters selected.';
}

function summarizeImportRule(rule) {
  const parts = [
    rule.degree ? `Degree: ${rule.degree}` : '',
    rule.program ? `Program: ${rule.program}` : '',
    rule.affiliation ? `Affiliation: ${rule.affiliation}` : ''
  ].filter(Boolean);
  parts.push(`Content: ${importContentModeLabel(rule.contentMode)}`);
  parts.push(`Fallback: ${(rule.contentFallback || 'fail_document').replaceAll('_', ' ')}`);
  parts.push(`Concurrency: ${rule.contentConcurrency || 1}`);
  return parts.join(' · ');
}

function renderImportRules() {
  if (!importRulesListEl) return;
  if (!state.importRules.length) {
    importRulesListEl.innerHTML = '<p class="meta">No saved import rules yet.</p>';
    return;
  }
  importRulesListEl.innerHTML = state.importRules.map((rule) => `
    <div class="import-rule-card${rule.id === state.selectedImportRuleId ? ' active' : ''}">
      <label class="import-rule-check">
        <input type="checkbox" data-import-rule-check="${escapeHtml(rule.id)}" ${state.checkedImportRuleIds.has(rule.id) ? 'checked' : ''} />
        <span class="sr-only">Select ${escapeHtml(rule.name || 'import rule')}</span>
      </label>
      <button type="button" class="import-rule-open" data-import-rule-id="${escapeHtml(rule.id)}">
        <strong>${escapeHtml(rule.name || 'Untitled rule')}</strong>
        <span>${escapeHtml(summarizeImportRule(rule))}</span>
      </button>
    </div>
  `).join('');
  for (const btn of importRulesListEl.querySelectorAll('[data-import-rule-id]')) {
    btn.addEventListener('click', () => {
      const rule = state.importRules.find((r) => r.id === btn.dataset.importRuleId);
      if (rule) setImportRuleForm(rule);
    });
  }
  for (const check of importRulesListEl.querySelectorAll('[data-import-rule-check]')) {
    check.addEventListener('change', () => {
      if (check.checked) state.checkedImportRuleIds.add(check.dataset.importRuleCheck);
      else state.checkedImportRuleIds.delete(check.dataset.importRuleCheck);
    });
  }
}

function setImportRuleForm(rule = {}) {
  if (!importRuleForm) return;
  state.selectedImportRuleId = rule.id || '';
  importRuleIdEl.value = rule.id || '';
  importRuleNameEl.value = rule.name || '';
  importDegreeEl.value = rule.degree || '';
  importProgramEl.value = rule.program || '';
  importAffiliationEl.value = rule.affiliation || '';
  importIndexEl.value = rule.index ?? document.getElementById('s-index')?.value ?? '';
  importQueryEl.value = rule.query ?? document.getElementById('s-query')?.value ?? '';
  importSourceEl.value = rule.source || document.getElementById('s-source')?.value || '';
  importContentModeEl.value = rule.contentMode || 'metadata_only';
  importContentFallbackEl.value = rule.contentFallback || 'fail_document';
  importExtractCitationsEl.checked = Boolean(rule.extractCitations);
  importExtractCommitteeEl.checked = rule.extractCommittee !== false;
  importRunConceptsEl.checked = rule.runConcepts !== false;
  importMaxContentBytesEl.value = rule.maxContentBytes || 209715200;
  importContentConcurrencyEl.value = rule.contentConcurrency || 1;
  importContentRateLimitEl.value = rule.contentRateLimit || 0;
  deleteImportRuleBtn.hidden = !rule.id;
  importRulePreviewEl.innerHTML = '';
  updateImportGeneratedTerm();
  renderImportRules();
  loadImportFacets();
}

async function loadImportRules() {
  if (!importRulesListEl) return;
  try {
    const res = await fetch('/api/admin/import-rules');
    if (!res.ok) return;
    const data = await res.json();
    state.importRules = data.rules || [];
    state.checkedImportRuleIds = new Set(
      Array.from(state.checkedImportRuleIds).filter((id) => state.importRules.some((rule) => rule.id === id))
    );
    renderImportRules();
    if (!state.selectedImportRuleId && state.importRules.length && !importRuleNameEl.value) {
      setImportRuleForm(state.importRules[0]);
    } else if (!importSourceEl.value) {
      setImportRuleForm({});
    }
  } catch { /* ignore */ }
}

function selectedImportRuleIdsForRun() {
  const scope = importRunScopeEl?.value || 'current';
  if (scope === 'all') return state.importRules.map((rule) => rule.id);
  if (scope === 'checked') return Array.from(state.checkedImportRuleIds);
  return state.selectedImportRuleId ? [state.selectedImportRuleId] : [];
}

function importScopeLabel() {
  const scope = importRunScopeEl?.value || 'current';
  if (scope === 'all') return 'all saved rules';
  if (scope === 'checked') return `${state.checkedImportRuleIds.size} checked rule${state.checkedImportRuleIds.size === 1 ? '' : 's'}`;
  const current = state.importRules.find((rule) => rule.id === state.selectedImportRuleId);
  return current ? `"${current.name}"` : 'the current rule';
}

function populateImportDatalist(id, buckets = []) {
  const list = document.getElementById(id);
  if (!list) return;
  list.innerHTML = buckets
    .map((bucket) => `<option value="${escapeHtml(bucket.value)}" label="${formatNum(bucket.count)}"></option>`)
    .join('');
}

async function loadImportFacets() {
  if (!importRuleForm) return;
  try {
    const params = new URLSearchParams(getImportRuleFormData());
    const res = await fetch(`/api/admin/open-collections/facets?${params.toString()}`);
    if (!res.ok) return;
    const data = await res.json();
    populateImportDatalist('importDegreeOptions', data.facets?.degree || []);
    populateImportDatalist('importProgramOptions', data.facets?.program || []);
    populateImportDatalist('importAffiliationOptions', data.facets?.affiliation || []);
  } catch { /* ignore */ }
}

async function handleSaveImportRule(e) {
  e.preventDefault();
  const rule = getImportRuleFormData();
  if (!rule.name) {
    importRuleNameEl.focus();
    return;
  }
  const url = rule.id ? `/api/admin/import-rules/${encodeURIComponent(rule.id)}` : '/api/admin/import-rules';
  const method = rule.id ? 'PUT' : 'POST';
  try {
    const res = await fetch(url, {
      method,
      headers: jsonHeaders(),
      body: JSON.stringify(rule)
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.errors ? data.errors.join(' ') : data.error || 'Rule could not be saved.');
      return;
    }
    setStatus('Import rule saved.');
    await loadImportRules();
    setImportRuleForm(data.rule);
  } catch {
    alert('Connection error');
  }
}

async function handlePreviewImportRule() {
  const params = new URLSearchParams({
    ...getImportRuleFormData(),
    maxRecords: document.getElementById('s-maxRecords')?.value || '9999',
    scanLimit: document.getElementById('s-scanLimit')?.value || '50000'
  });
  previewImportRuleBtn.disabled = true;
  previewImportRuleBtn.textContent = 'Previewing...';
  importRulePreviewEl.innerHTML = '<p class="meta">Checking Open Collections...</p>';
  try {
    const res = await fetch(`/api/admin/import-rules/preview?${params.toString()}`);
    const data = await res.json();
    if (!res.ok) {
      importRulePreviewEl.innerHTML = `<p class="meta">${escapeHtml(data.error || 'Preview failed.')}</p>`;
      return;
    }
    const samples = data.samples || [];
    const warnings = data.warnings || [];
    importRulePreviewEl.innerHTML = `
      <p class="settings-status-main">${formatNum(data.total || 0)} matching record${data.total === 1 ? '' : 's'}</p>
      ${warnings.map((warning) => `<p class="import-warning">${escapeHtml(warning)}</p>`).join('')}
      ${samples.length ? `
        <ul class="import-preview-list">
          ${samples.map((doc) => `
            <li><strong>${escapeHtml(doc.title || '(Untitled)')}</strong><br><span class="meta">${escapeHtml(doc.author || 'Unknown')} · ${doc.year || '-'} · ${escapeHtml(doc.degree || '-')}</span></li>
          `).join('')}
        </ul>
      ` : '<p class="meta">No sample records returned.</p>'}
    `;
  } catch {
    importRulePreviewEl.innerHTML = '<p class="meta">Connection error.</p>';
  } finally {
    previewImportRuleBtn.disabled = false;
    previewImportRuleBtn.textContent = 'Preview Matches';
  }
}

async function handleRunImportRules(mode, button) {
  const ruleIds = selectedImportRuleIdsForRun();
  const scope = importRunScopeEl?.value === 'all' ? 'all' : 'selected';
  if (!ruleIds.length) {
    alert(importRunScopeEl?.value === 'checked' ? 'Check at least one import rule.' : 'Select a saved import rule first.');
    return;
  }
  const labels = {
    import_all: 'Import metadata',
    sync_missing_pdfs: 'Import and enrich metadata'
  };
  const selectedRules = state.importRules.filter((rule) => ruleIds.includes(rule.id));
  const policyCounts = selectedRules.reduce((counts, rule) => {
    const label = importContentModeLabel(rule.contentMode);
    counts[label] = (counts[label] || 0) + 1;
    return counts;
  }, {});
  const policySummary = mode === 'sync_missing_pdfs'
    ? `\n\nContent policies:\n${Object.entries(policyCounts).map(([label, count]) => `- ${label}: ${count}`).join('\n')}`
    : '';
  const retrievesOriginalPdfs = mode === 'sync_missing_pdfs'
    && selectedRules.some((rule) => ['pdf_stream', 'pdf_cache'].includes(rule.contentMode));
  const originalPdfWarning = mode === 'sync_missing_pdfs'
    && retrievesOriginalPdfs
    ? '\n\nWarning: this run retrieves original PDFs for every in-scope document that still needs enrichment. It continues automatically in bounded worker batches.'
    : '';
  if (!confirm(`${labels[mode]} for ${importScopeLabel()}?${policySummary}${originalPdfWarning}`)) return;

  button.disabled = true;
  const originalHtml = button.innerHTML;
  button.innerHTML = '<span class="import-action-title">Running...</span>';
  try {
    const res = await fetch('/api/admin/import-rules/run', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        mode,
        scope,
        ruleIds,
        approveOriginalPdfRetrieval: retrievesOriginalPdfs,
        maxRecords: document.getElementById('s-maxRecords')?.value || '9999',
        pageSize: document.getElementById('s-pageSize')?.value || '20',
        scanLimit: document.getElementById('s-scanLimit')?.value || '50000'
      })
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Sync failed.');
      return;
    }
    if (data.status) renderDocumentSyncStatus(data.status);
    await loadJobs();
    if (data.alreadyRunning) {
      setStatus(`${labels[mode]} is already running.`);
    } else {
      setStatus(`${labels[mode]} worker started. Track progress in Admin > Jobs.`);
    }
  } catch {
    alert('Connection error');
  } finally {
    button.disabled = false;
    button.innerHTML = originalHtml;
  }
}

async function handleDeleteImportRule() {
  const id = importRuleIdEl.value;
  if (!id || !confirm('Delete this import rule?')) return;
  try {
    const res = await fetch(`/api/admin/import-rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: csrfHeaders()
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Delete failed.');
      return;
    }
    setStatus('Import rule deleted.');
    state.selectedImportRuleId = '';
    await loadImportRules();
    setImportRuleForm({});
  } catch {
    alert('Connection error');
  }
}

async function loadSettings() {
  try {
    const res = await fetch('/api/admin/settings');
    if (!res.ok) return;
    const data = await res.json();
    const s = data.settings || {};
    if (s.index) document.getElementById('s-index').value = s.index;
    if (s.query) document.getElementById('s-query').value = s.query;
    if (s.term) document.getElementById('s-term').value = s.term;
    if (s.source) document.getElementById('s-source').value = s.source;
    if (s.maxRecords) document.getElementById('s-maxRecords').value = s.maxRecords;
    if (s.pageSize) document.getElementById('s-pageSize').value = s.pageSize;
    if (s.scanLimit) document.getElementById('s-scanLimit').value = s.scanLimit;
    if (s.subjectLimit) document.getElementById('s-subjectLimit').value = s.subjectLimit;
    const apiKeyInput = document.getElementById('s-apiKey');
    apiKeyInput.value = '';
    apiKeyInput.disabled = Boolean(s.apiKeyManagedByEnv);
    apiKeyInput.placeholder = s.apiKeyManagedByEnv
      ? 'Managed by UBC_API_KEY environment variable'
      : s.apiKeyConfigured
      ? 'Stored on server (enter a new key to replace)'
      : 'No API key saved (optional)';
    if (s.downloadFiles) document.getElementById('s-downloadFiles').value = s.downloadFiles;
    if (s.recomputeFromCache) document.getElementById('s-recomputeFromCache').value = s.recomputeFromCache;
    if (importRuleForm && !state.selectedImportRuleId && !importSourceEl.value) {
      importIndexEl.value = document.getElementById('s-index').value;
      importQueryEl.value = document.getElementById('s-query').value;
      importSourceEl.value = document.getElementById('s-source').value;
      updateImportGeneratedTerm();
    }
    await loadDocumentSyncStatus();
  } catch { /* ignore */ }
}

async function handleSaveSettings() {
  const params = getCurrentParams({ includeApiKey: true });
  if (!params.apiKey) delete params.apiKey;
  try {
    const res = await fetch('/api/admin/settings', {
      method: 'PUT',
      headers: jsonHeaders(),
      body: JSON.stringify(params)
    });
    if (res.ok) {
      setStatus('Settings saved.');
    } else {
      const data = await res.json().catch(() => ({}));
      setStatus(data.error || 'Settings could not be saved.');
    }
  } catch { /* ignore */ }
}

function renderDocumentSyncStatus(status) {
  if (!documentSyncStatusEl) return;
  if (!status) {
    documentSyncStatusEl.innerHTML = `
      <p class="settings-status-title">Document Cache</p>
      <p class="settings-status-main">Status unavailable</p>
    `;
    return;
  }
  const cache = status.cache || {};
  const latest = status.latest || {};
  const total = Number(cache.total || 0);
  const lastSynced = cache.lastSyncedAt ? new Date(cache.lastSyncedAt).toLocaleString() : 'Never synced';
  const runStatus = status.running
    ? 'Sync running'
    : latest.status
      ? `Last sync ${latest.status}`
      : 'No Open Collections sync run yet';
  const saved = latest.status
    ? `${formatNum(latest.totalSaved || 0)} saved${latest.apiTotal ? ` of ${formatNum(latest.apiTotal)}` : ''}`
    : '';
  const main = total > 0
    ? `${formatNum(total)} cached document${total === 1 ? '' : 's'}`
    : 'No cached documents';
  documentSyncStatusEl.innerHTML = `
    <p class="settings-status-title">Document Cache</p>
    <p class="settings-status-main">${escapeHtml(main)}</p>
    <p class="settings-status-detail">${escapeHtml(runStatus)}${saved ? ` · ${escapeHtml(saved)}` : ''}</p>
    <p class="settings-status-detail">Last synced: ${escapeHtml(lastSynced)}</p>
  `;
}

async function loadDocumentSyncStatus() {
  try {
    const res = await fetch('/api/admin/documents/sync/status');
    if (!res.ok) return;
    const data = await res.json();
    renderDocumentSyncStatus(data.status);
  } catch { /* ignore */ }
}

async function handleSyncDocuments() {
  if (!syncDocumentsBtn) return;
  syncDocumentsBtn.disabled = true;
  syncDocumentsBtn.textContent = 'Syncing Metadata...';
  try {
    const params = getCurrentParams();
    const res = await fetch('/api/admin/documents/sync', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(params)
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Document sync failed');
      return;
    }
    renderDocumentSyncStatus(data.status);
    setStatus(data.alreadyRunning ? 'Document sync is already running.' : 'Document sync started.');
  } catch {
    alert('Connection error');
  } finally {
    syncDocumentsBtn.disabled = false;
    syncDocumentsBtn.textContent = 'Sync Open Collections Metadata';
  }
}

function renderConceptPipelineStatus(status) {
  if (!conceptPipelineStatusEl) return;
  if (!status) {
    conceptPipelineStatusEl.innerHTML = `
      <p class="settings-status-title">Concept Dictionary</p>
      <p class="settings-status-main">Status unavailable</p>
    `;
    return;
  }
  const stateLabel = status.status || 'idle';
  const updated = status.lastSuccessAt ? new Date(status.lastSuccessAt).toLocaleString() : 'Never rebuilt';
  const message = status.message || 'No recent rebuild message.';
  conceptPipelineStatusEl.innerHTML = `
    <p class="settings-status-title">Concept Dictionary</p>
    <p class="settings-status-main">${escapeHtml(stateLabel[0].toUpperCase() + stateLabel.slice(1))}</p>
    <p class="settings-status-detail">Last successful rebuild: ${escapeHtml(updated)}</p>
    <p class="settings-status-detail">${escapeHtml(message)}</p>
  `;
}

async function loadConceptPipelineStatus() {
  try {
    const res = await fetch('/api/admin/concepts/status');
    if (!res.ok) return;
    const data = await res.json();
    renderConceptPipelineStatus(data.status);
  } catch { /* ignore */ }
}

async function handleRebuildConcepts() {
  if (!rebuildConceptsBtn) return;
  rebuildConceptsBtn.disabled = true;
  rebuildConceptsBtn.textContent = 'Processing...';
  try {
    const res = await fetch('/api/admin/concepts/rebuild', { method: 'POST', headers: csrfHeaders() });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Concept rebuild failed');
      return;
    }
    setStatus(data.alreadyRunning
      ? `A concept partition is already processing as job ${data.jobId}.`
      : `The next changed concept partition started as job ${data.jobId}.`);
    await loadJobs();
    await loadConceptPipelineStatus();
  } catch {
    alert('Connection error');
  } finally {
    rebuildConceptsBtn.disabled = false;
    rebuildConceptsBtn.textContent = 'Process Next Concept Partition';
  }
}

async function handleRecomputeThemes() {
  if (!recomputeThemesBtn) return;
  recomputeThemesBtn.disabled = true;
  recomputeThemesBtn.textContent = 'Recomputing...';
  try {
    const res = await fetch('/api/admin/themes/recompute', { method: 'POST', headers: csrfHeaders() });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Theme recompute failed');
      return;
    }
    setStatus(data.alreadyRunning
      ? `Theme recompute is already running as job ${data.jobId}.`
      : `Theme recompute started as job ${data.jobId}.`);
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    recomputeThemesBtn.disabled = false;
    recomputeThemesBtn.textContent = 'Recompute Stored Themes';
  }
}

function formatJobDate(value) {
  return value ? new Date(value).toLocaleString() : '-';
}

function summarizeJobResult(job) {
  if (job.error) return job.error;
  const result = job.result || {};
  if (job.type === 'catalogue_lookup') {
    return `${formatNum(result.processed || 0)} checked, ${formatNum(result.found || 0)} found, ${formatNum(result.notFound || 0)} not found, ${formatNum(result.skipped || 0)} skipped, ${formatNum(result.failed || 0)} failed`;
  }
  if (job.type === 'bertopic') {
    return `${formatNum(result.topics || 0)} topics, ${formatNum(result.assignedDocuments || 0)} documents`;
  }
  if (job.type === 'concept_rebuild') {
    return `${formatNum(result.concepts || 0)} concepts, ${formatNum(result.candidates || 0)} candidates, ${formatNum(result.rejected || 0)} rejected`;
  }
  if (job.type === 'theme_recompute') {
    return `${formatNum(result.updated || 0)} updated, ${formatNum(result.failed || 0)} failed`;
  }
  if (job.type === 'document_sync' || job.type === 'import_rules_sync') {
    const deferred = Number(result.totalEmbargoedDeferred || 0);
    return `${formatNum(result.totalSaved || 0)} saved, ${formatNum(result.totalSkipped || 0)} skipped`
      + (deferred ? `, ${formatNum(deferred)} embargoed/deferred` : '');
  }
  if (job.type === 'cache_refresh_doc' || job.type === 'cache_reanalyze_doc') {
    return result.docId ? `${escapeHtml(result.docId)}: ${escapeHtml(result.status || job.status || '-')}` : '-';
  }
  if (job.type === 'cache_reextract_citations_doc') {
    return result.docId ? `${escapeHtml(result.docId)}: ${formatNum(result.citations || 0)} citations` : '-';
  }
  if (job.type === 'reparse_all') {
    return `${formatNum(result.processed || 0)} processed, ${formatNum(result.committees || 0)} with committee`;
  }
  if (job.type === 'reparse_citations') {
    return `${formatNum(result.processed || 0)} processed, ${formatNum(result.citations || 0)} citations`;
  }
  if (job.type === 'citation_scan') {
    return `${formatNum(result.processed || 0)} scanned, ${formatNum(result.citations || 0)} citations, ${formatNum(result.failed || 0)} failed`;
  }
  if (job.type === 'reparse_committee') {
    return `${result.dryRun ? 'dry run, ' : ''}${formatNum(result.processed || 0)} processed, ${formatNum(result.supervisorsFound || 0)} supervisors found, ${formatNum(result.stillMissingSupervisors || 0)} still missing, ${formatNum(result.failed || 0)} failed`;
  }
  return Object.keys(result).length ? JSON.stringify(result) : '-';
}

function workerJobDetail(job) {
  const parts = [];
  if (job.runnerType) parts.push(job.runnerType);
  if (job.runnerId) parts.push(job.runnerId);
  if (job.runnerState) parts.push(job.runnerState);
  if (job.timeoutAt && job.status === 'running') parts.push(`timeout ${formatJobDate(job.timeoutAt)}`);
  if (job.heartbeatAt && job.status === 'running') parts.push(`heartbeat ${formatJobDate(job.heartbeatAt)}`);
  return parts.join(' · ');
}

function formatJobCounts(counts = {}) {
  const parts = [];
  if (counts.pageProcessed != null && counts.pageTotal != null) {
    parts.push(`batch ${formatNum(counts.pageProcessed)} / ${formatNum(counts.pageTotal)}`);
  }
  if (counts.processed != null && counts.total != null) {
    parts.push(`${formatNum(counts.processed)} / ${formatNum(counts.total)}`);
  } else if (counts.processed != null) {
    parts.push(`${formatNum(counts.processed)} checked`);
  }
  if (counts.found != null) parts.push(`${formatNum(counts.found)} found`);
  if (counts.notFound != null) parts.push(`${formatNum(counts.notFound)} not found`);
  if (counts.skipped != null) parts.push(`${formatNum(counts.skipped)} skipped`);
  if (counts.candidates != null) parts.push(`${formatNum(counts.candidates)} candidates`);
  if (counts.accepted != null) parts.push(`${formatNum(counts.accepted)} accepted`);
  if (counts.rejected != null) parts.push(`${formatNum(counts.rejected)} rejected`);
  if (counts.concepts != null) parts.push(`${formatNum(counts.concepts)} concepts`);
  if (counts.aliases != null) parts.push(`${formatNum(counts.aliases)} aliases`);
  if (counts.updated != null) parts.push(`${formatNum(counts.updated)} updated`);
  if (counts.failed != null) parts.push(`${formatNum(counts.failed)} failed`);
  if (counts.citations != null) parts.push(`${formatNum(counts.citations)} citations`);
  if (counts.fuzzyMatches != null) parts.push(`${formatNum(counts.fuzzyMatches)} fuzzy`);
  if (counts.exactMatches != null) parts.push(`${formatNum(counts.exactMatches)} exact`);
  if (counts.newCitations != null) parts.push(`${formatNum(counts.newCitations)} new`);
  if (counts.truncatedBuckets) parts.push(`${formatNum(counts.truncatedBuckets)} truncated buckets`);
  if (counts.truncationBlockedMerges) parts.push(`${formatNum(counts.truncationBlockedMerges)} merges blocked by truncation`);
  if (counts.withCommittee != null) parts.push(`${formatNum(counts.withCommittee)} with committee`);
  if (counts.supervisorsFound != null) parts.push(`${formatNum(counts.supervisorsFound)} supervisors found`);
  if (counts.ocrRecovered != null) parts.push(`${formatNum(counts.ocrRecovered)} OCR-recovered`);
  if (counts.stillMissingSupervisors != null) parts.push(`${formatNum(counts.stillMissingSupervisors)} still missing supervisors`);
  if (counts.pages != null) parts.push(`${formatNum(counts.pages)} pages`);
  if (counts.words != null) parts.push(`${formatNum(counts.words)} words`);
  if (counts.saved != null) parts.push(`${formatNum(counts.saved)} saved`);
  return parts.join(' · ');
}

function renderJobProgress(job) {
  const progress = job.progress || {};
  const tasks = Array.isArray(progress.tasks) ? progress.tasks : [];
  if (!progress.currentTask && !tasks.length) return '';
  const visibleTasks = tasks.slice(-5);
  return `
    <div class="job-progress">
      ${progress.currentTask ? `<div class="job-progress-current">${escapeHtml(progress.currentTask)}</div>` : ''}
      ${visibleTasks.length ? `<div class="job-progress-steps">
        ${visibleTasks.map((task) => {
          const counts = formatJobCounts(task.counts || {});
          return `<div class="job-progress-step ${escapeHtml(task.status || 'running')}">
            <span>${escapeHtml(task.status || 'running')}</span>
            <strong>${escapeHtml(task.label || task.key || 'Task')}</strong>
            ${task.detail ? `<em>${escapeHtml(task.detail)}</em>` : ''}
            ${counts ? `<small>${escapeHtml(counts)}</small>` : ''}
          </div>`;
        }).join('')}
      </div>` : ''}
    </div>
  `;
}

function renderCitationScanStatus(status) {
  if (!citationScanStatusEl) return;
  if (!status) {
    citationScanStatusEl.innerHTML = `
      <p class="settings-status-title">Citation Scan</p>
      <p class="settings-status-main">Status unavailable</p>
    `;
    return;
  }
  const scheduleLine = status.enabled
    ? `Scheduled daily at ${String(status.hourLocal).padStart(2, '0')}:00 · next ${escapeHtml(formatJobDate(status.nextRun))}`
    : 'Nightly schedule disabled';
  const lastRun = status.lastRun
    ? `Last run ${escapeHtml(status.lastRun.status || 'unknown')} ${escapeHtml(formatJobDate(status.lastRun.finishedAt || status.lastRun.startedAt))}`
    : 'No citation scan has run yet';
  const pendingLine = status.pendingCount != null && Number.isFinite(Number(status.pendingCount))
    ? `${formatNum(Number(status.pendingCount))} pending`
    : 'Preview pending to calculate';
  citationScanStatusEl.innerHTML = `
    <p class="settings-status-title">Citation Scan</p>
    <p class="settings-status-main">${pendingLine}</p>
    <p class="settings-status-detail">${escapeHtml(scheduleLine)}</p>
    <p class="settings-status-detail">${lastRun}</p>
  `;
}

function renderJobs(data = {}) {
  const catalogue = data.catalogueStats || {};
  const topic = data.topicStatus || {};
  const docSync = data.documentSyncStatus || {};
  const concept = data.conceptStatus || {};
  renderCitationScanStatus(data.citationScanStatus);
  if (jobsStatusCardsEl) {
    jobsStatusCardsEl.innerHTML = `
      <div class="settings-status-card">
        <p class="settings-status-title">Catalogue Lookups</p>
        <p class="settings-status-main">${formatNum(catalogue.pending || 0)} pending</p>
        <p class="settings-status-detail">${formatNum(catalogue.total || 0)} checked · ${formatNum(catalogue.found || 0)} found · ${formatNum(catalogue.not_found || 0)} not found · ${formatNum(catalogue.skipped || 0)} skipped</p>
      </div>
      <div class="settings-status-card">
        <p class="settings-status-title">BERTopic</p>
        <p class="settings-status-main">${formatNum(topic.topics || 0)} topics</p>
        <p class="settings-status-detail">${formatNum(topic.assignedDocuments || 0)} assigned documents · built ${escapeHtml(formatJobDate(topic.createdAt))}</p>
      </div>
      <div class="settings-status-card">
        <p class="settings-status-title">Import/PDF Sync</p>
        <p class="settings-status-main">${docSync.running ? 'Running' : (docSync.latest?.status || 'Idle')}</p>
        <p class="settings-status-detail">${formatNum(docSync.latest?.totalSeen || 0)} seen · ${formatNum(docSync.latest?.totalSaved || 0)} saved</p>
      </div>
      <div class="settings-status-card">
        <p class="settings-status-title">Concept Dictionary</p>
        <p class="settings-status-main">${escapeHtml(concept.status || 'idle')}</p>
        <p class="settings-status-detail">Last success: ${escapeHtml(formatJobDate(concept.lastSuccessAt))}</p>
      </div>
    `;
  }

  if (jobsTableEl) {
    const jobs = data.jobs || [];
    const hasRunning = jobs.some((job) => job.status === 'running');
    if (hasRunning && !jobsPollTimer) {
      jobsPollTimer = setInterval(() => { if (!document.hidden) loadJobs(); }, 5000);
    } else if (!hasRunning && jobsPollTimer) {
      clearInterval(jobsPollTimer);
      jobsPollTimer = null;
    }
    jobsTableEl.innerHTML = jobs.length
      ? jobs.map((job) => `
        <tr>
          <td>${escapeHtml(job.label || job.type)}</td>
          <td>${escapeHtml(job.status || '-')}</td>
          <td>${escapeHtml(formatJobDate(job.startedAt))}</td>
          <td>${escapeHtml(formatJobDate(job.finishedAt))}</td>
          <td title="${escapeHtml(job.log || '')}">
            ${escapeHtml(summarizeJobResult(job))}
            ${renderJobProgress(job)}
            ${workerJobDetail(job) ? `<div class="meta">${escapeHtml(workerJobDetail(job))}</div>` : ''}
          </td>
          <td>
            ${job.status === 'running' && job.runnerType ? `<button class="btn danger btn-sm" data-cancel-job="${job.id}">Cancel</button>` : ''}
          </td>
        </tr>
      `).join('')
      : '<tr><td colspan="6">No jobs have run yet.</td></tr>';

    for (const btn of jobsTableEl.querySelectorAll('[data-cancel-job]')) {
      btn.addEventListener('click', async () => {
        if (!confirm('Cancel this worker job?')) return;
        btn.disabled = true;
        try {
          const res = await fetch(`/api/admin/jobs/${encodeURIComponent(btn.dataset.cancelJob)}/cancel`, {
            method: 'POST',
            headers: csrfHeaders(),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            alert(data.error || 'Job could not be cancelled.');
            return;
          }
          setStatus('Worker job cancelled.');
          await loadJobs();
        } catch {
          alert('Connection error');
        }
      });
    }
  }

  if (syncRunsTableEl) {
    const runs = data.syncRuns || [];
    syncRunsTableEl.innerHTML = runs.length
      ? runs.map((run) => `
        <tr>
          <td>${formatNum(run.id)}</td>
          <td>${escapeHtml(run.status || '-')}</td>
          <td>${formatNum(run.totalSeen || 0)}</td>
          <td>${formatNum(run.totalSaved || 0)}</td>
          <td>${escapeHtml(formatJobDate(run.startedAt))}</td>
          <td>${escapeHtml(run.error || formatJobDate(run.finishedAt))}</td>
        </tr>
      `).join('')
      : '<tr><td colspan="6">No import or PDF sync runs have run yet.</td></tr>';
  }
}

// Band names feed Topic Evolution, which is cached per filter set in the
// browser; drop those caches so the next Analytics view refetches the names.
function clearWorkbenchViewCaches() {
  state.tabData.visualizationsByFilterKey = new Map();
  state.tabData.analyticsByFilterKey = new Map();
}

function setResearchAreasStatus(message) {
  const el = document.getElementById('researchAreasStatus');
  if (el) el.textContent = message;
  setStatus(message);
}

async function loadResearchAreas({ focusBandId = null } = {}) {
  const listEl = document.getElementById('researchAreasList');
  if (!listEl) return;
  listEl.innerHTML = '<p class="meta">Loading research areas...</p>';
  try {
    const res = await fetch('/api/admin/topics/bands');
    if (!res.ok) {
      listEl.innerHTML = '<p class="meta">Research areas could not be loaded.</p>';
      return;
    }
    state.researchAreas = await res.json();
    renderResearchAreas();
    if (focusBandId != null) listEl.querySelector(`[data-band-input="${CSS.escape(String(focusBandId))}"]`)?.focus();
  } catch {
    listEl.innerHTML = '<p class="meta">Research areas could not be loaded.</p>';
  }
}

function renderResearchAreas() {
  const listEl = document.getElementById('researchAreasList');
  if (!listEl) return;
  const bands = state.researchAreas?.bands || [];
  if (!bands.length) {
    listEl.innerHTML = '<p class="meta">No research areas yet. Use Rebuild Research Areas to create them.</p>';
    return;
  }
  listEl.innerHTML = bands.map((band) => `
    <article class="research-area-row">
      <div class="research-area-main">
        <div class="research-area-head">
          <strong>${escapeHtml(band.label)}</strong>
          <span class="meta">${formatNum(band.docCount)} papers</span>
          ${band.hasOverride ? `<span class="topic-label-status warning">Manual (auto: ${escapeHtml(band.autoLabel)})</span>` : ''}
        </div>
        <p class="meta research-area-children">${band.children.map((c) => `${escapeHtml(c.label)} (${formatNum(c.docCount)})`).join(' · ')}</p>
      </div>
      <div class="research-area-edit">
        <input type="text" maxlength="120" value="${escapeHtml(band.label)}" aria-label="Name for research area ${band.bandId + 1}" data-band-input="${band.bandId}" />
        <button type="button" class="btn btn-sm" data-save-band="${band.bandId}" aria-label="Save name for ${escapeHtml(band.label)}">Save</button>
        ${band.hasOverride ? `<button type="button" class="btn ghost btn-sm" data-reset-band="${band.bandId}" aria-label="Reset name for ${escapeHtml(band.label)} to automatic">Reset to automatic</button>` : ''}
      </div>
    </article>
  `).join('');
  for (const input of listEl.querySelectorAll('[data-band-input]')) {
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      saveResearchAreaName(input.dataset.bandInput, input.value);
    });
  }
  for (const btn of listEl.querySelectorAll('[data-save-band]')) {
    btn.addEventListener('click', () => {
      const input = listEl.querySelector(`[data-band-input="${CSS.escape(btn.dataset.saveBand)}"]`);
      saveResearchAreaName(btn.dataset.saveBand, input?.value || '');
    });
  }
  for (const btn of listEl.querySelectorAll('[data-reset-band]')) {
    btn.addEventListener('click', () => resetResearchAreaName(btn.dataset.resetBand));
  }
}

async function saveResearchAreaName(bandId, label) {
  const trimmed = String(label || '').trim();
  if (!trimmed) {
    alert('A name is required.');
    return;
  }
  try {
    const res = await fetch(`/api/admin/topics/bands/${encodeURIComponent(bandId)}/label`, {
      method: 'PATCH',
      headers: jsonHeaders(),
      body: JSON.stringify({ label: trimmed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Name could not be saved.');
      return;
    }
    clearWorkbenchViewCaches();
    setResearchAreasStatus('Research area renamed.');
    await loadResearchAreas({ focusBandId: bandId });
  } catch {
    alert('Connection error');
  }
}

async function resetResearchAreaName(bandId) {
  try {
    const res = await fetch(`/api/admin/topics/bands/${encodeURIComponent(bandId)}/label/override`, {
      method: 'DELETE',
      headers: csrfHeaders(),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || 'Name could not be reset.');
      return;
    }
    clearWorkbenchViewCaches();
    setResearchAreasStatus('Research area name reset to automatic.');
    await loadResearchAreas({ focusBandId: bandId });
  } catch {
    alert('Connection error');
  }
}

async function handleRebuildResearchAreas() {
  if (!confirm('Rebuild research areas now? Manual names are kept for areas whose topics are unchanged; changed areas get fresh automatic names (old names are archived).')) return;
  const button = document.getElementById('rebuildResearchAreasBtn');
  if (button) button.disabled = true;
  try {
    const res = await fetch('/api/admin/topics/bands/rebuild', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Research area rebuild failed to start.');
      return;
    }
    clearWorkbenchViewCaches();
    setStatus(data.alreadyRunning
      ? 'A research-area rebuild is already running. Follow it in Admin > Jobs.'
      : 'Research-area rebuild started. Follow it in Admin > Jobs.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function loadTopicLabels() {
  if (!topicLabelsPanelEl) return;
  if (document.querySelector('#admin-labels.active')) {
    topicLabelsPanelEl.innerHTML = '<p class="meta">Loading topic labels...</p>';
    topicLabelDetailPanelEl.innerHTML = '<p class="meta">Loading review detail...</p>';
  }
  try {
    const res = await fetch('/api/admin/topics/labels');
    if (!res.ok) return;
    const data = await res.json();
    state.topicLabels = data;
    renderTopicLabels();
  } catch { /* ignore */ }
}

function topicLabelVisible(topic, filter) {
  if (filter === 'pending') return !!topic.pendingReview;
  if (filter === 'warnings') return !!topic.warnings?.length || topic.candidates?.some((candidate) => candidate.warnings?.length);
  if (filter === 'overrides') return !!topic.override;
  return true;
}

function getTopicLabelTerms(topic) {
  return (topic.topTerms || []).slice(0, 10).map((item) => Array.isArray(item) ? item[0] : item).filter(Boolean);
}

function getTopicLabelWarnings(topic) {
  return Array.from(new Set([
    ...(topic.warnings || []),
    ...(topic.candidates || []).flatMap((candidate) => candidate.warnings || [])
  ])).filter(Boolean);
}

function topicLabelStatus(topic) {
  const warnings = getTopicLabelWarnings(topic);
  if (topic.override) return { key: 'locked', label: 'Locked' };
  if (topic.pendingReview) return { key: 'pending', label: 'Review' };
  if (warnings.length) return { key: 'warning', label: 'Warning' };
  return { key: 'ready', label: 'Ready' };
}

function topicLabelMatchesSearch(topic, query) {
  if (!query) return true;
  const haystack = [
    topic.label,
    topic.topicId,
    ...getTopicLabelTerms(topic),
    ...(topic.representativeTitles || []),
    ...(topic.candidates || []).map((candidate) => candidate.label)
  ].join(' ').toLowerCase();
  return haystack.includes(query);
}

function renderTopicLabelSummary(summary = {}) {
  if (!topicLabelSummaryEl) return;
  const duplicateCount = summary.duplicateLabels?.length || 0;
  topicLabelSummaryEl.innerHTML = `
    <div class="topic-label-summary-card">
      <span>Topics</span>
      <strong>${formatNum(summary.total || 0)}</strong>
    </div>
    <div class="topic-label-summary-card attention">
      <span>Review</span>
      <strong>${formatNum(summary.pendingReview || 0)}</strong>
    </div>
    <div class="topic-label-summary-card">
      <span>Locked</span>
      <strong>${formatNum(summary.overrides || 0)}</strong>
    </div>
    <div class="topic-label-summary-card ${duplicateCount ? 'attention' : ''}">
      <span>Duplicates</span>
      <strong>${formatNum(duplicateCount)}</strong>
    </div>
  `;
}

function renderTopicLabelList(topics) {
  if (!topicLabelsPanelEl) return;
  if (topicLabelCountEl) {
    topicLabelCountEl.textContent = `${formatNum(topics.length)} shown`;
  }
  topicLabelsPanelEl.innerHTML = topics.length
    ? topics.map((topic) => {
      const status = topicLabelStatus(topic);
      const terms = getTopicLabelTerms(topic).slice(0, 4);
      const active = String(state.selectedTopicLabelId) === String(topic.topicId);
      return `
        <button type="button" class="topic-label-row ${active ? 'active' : ''}" data-topic-label-row="${topic.topicId}">
          <span class="topic-label-row-main">
            <strong>${escapeHtml(topic.label || 'Untitled topic')}</strong>
            <small>Topic ${formatNum(topic.topicId)} · ${formatNum(topic.docCount || 0)} docs${terms.length ? ` · ${escapeHtml(terms.join(', '))}` : ''}</small>
          </span>
          <span class="topic-label-status ${escapeHtml(status.key)}">${escapeHtml(status.label)}</span>
        </button>
      `;
    }).join('')
    : '<p class="meta">No topic labels match this filter.</p>';

  for (const btn of topicLabelsPanelEl.querySelectorAll('[data-topic-label-row]')) {
    btn.addEventListener('click', () => {
      state.selectedTopicLabelId = Number(btn.dataset.topicLabelRow);
      renderTopicLabels();
    });
  }
}

function renderTopicLabelDetail(topic) {
  if (!topicLabelDetailPanelEl) return;
  if (!topic) {
    topicLabelDetailPanelEl.innerHTML = '<p class="meta">Select a topic to review labels, evidence, and candidates.</p>';
    return;
  }
  const warnings = getTopicLabelWarnings(topic);
  const terms = getTopicLabelTerms(topic);
  const status = topicLabelStatus(topic);
  const candidates = topic.candidates || [];
  topicLabelDetailPanelEl.innerHTML = `
    <div class="topic-label-detail-header">
      <div>
        <p class="settings-status-title">Topic ${formatNum(topic.topicId)} · ${formatNum(topic.docCount || 0)} docs</p>
        <h3>${escapeHtml(topic.label || 'Untitled topic')}</h3>
        <p class="meta">${topic.override ? `Locked ${escapeHtml(topic.override.source || 'override')}` : topic.pendingReview ? 'Pending review' : 'Current public label'}</p>
      </div>
      <div class="row-actions">
        <span class="topic-label-status ${escapeHtml(status.key)}">${escapeHtml(status.label)}</span>
        <button type="button" class="btn ghost btn-sm" data-regenerate-topic-label="${topic.topicId}">Regenerate</button>
        ${topic.override ? `<button type="button" class="btn ghost btn-sm" data-unlock-topic-label="${topic.topicId}">Unlock</button>` : ''}
      </div>
    </div>
    ${warnings.length ? `<div class="topic-label-warning-list">${warnings.map((warning) => `<span>${escapeHtml(warning)}</span>`).join('')}</div>` : ''}
    <div class="topic-label-manual-edit">
      <label>
        <span>Published label</span>
        <input type="text" value="${escapeHtml(topic.label || '')}" data-topic-label-input="${topic.topicId}" />
      </label>
      <button type="button" class="btn btn-sm" data-save-topic-label="${topic.topicId}">Save Manual Label</button>
    </div>
    <section class="topic-label-detail-section">
      <div class="section-heading-row compact">
        <h4>Candidates</h4>
        <span class="meta">${formatNum(candidates.length)} generated</span>
      </div>
      <div class="topic-label-candidates">
        ${candidates.length ? candidates.slice(0, 5).map((candidate) => `
          <article class="topic-label-candidate ${candidate.id === topic.selectedCandidateId ? 'selected' : ''}">
            <div>
              <strong>${escapeHtml(candidate.label)}</strong>
              <small>${escapeHtml(candidate.source || 'generated')} · score ${formatNum(Math.round(candidate.score || 0))}${candidate.status ? ` · ${escapeHtml(candidate.status)}` : ''}</small>
              ${candidate.warnings?.length ? `<small class="topic-label-candidate-warning">${escapeHtml(candidate.warnings.join(', '))}</small>` : ''}
            </div>
            <button type="button" class="btn ghost btn-sm" data-select-topic-label="${topic.topicId}" data-candidate-id="${candidate.id}">Use</button>
          </article>
        `).join('') : '<p class="meta">No generated candidates are stored for this topic.</p>'}
      </div>
    </section>
    <section class="topic-label-detail-section">
      <h4>Evidence</h4>
      ${terms.length ? `<div class="topic-label-chip-list">${terms.map((term) => `<span>${escapeHtml(term)}</span>`).join('')}</div>` : '<p class="meta">No top terms stored.</p>'}
      ${topic.representativeTitles?.length ? `
        <ul class="topic-label-title-list">
          ${topic.representativeTitles.slice(0, 5).map((title) => `<li>${escapeHtml(title)}</li>`).join('')}
        </ul>
      ` : '<p class="meta">No representative titles stored.</p>'}
    </section>
  `;

  for (const btn of topicLabelDetailPanelEl.querySelectorAll('[data-select-topic-label]')) {
    btn.addEventListener('click', async () => {
      await selectTopicLabel(btn.dataset.selectTopicLabel, btn.dataset.candidateId);
    });
  }
  for (const btn of topicLabelDetailPanelEl.querySelectorAll('[data-save-topic-label]')) {
    btn.addEventListener('click', async () => {
      const topicId = btn.dataset.saveTopicLabel;
      const input = topicLabelDetailPanelEl.querySelector(`[data-topic-label-input="${CSS.escape(topicId)}"]`);
      await saveTopicLabel(topicId, input?.value || '');
    });
  }
  for (const btn of topicLabelDetailPanelEl.querySelectorAll('[data-unlock-topic-label]')) {
    btn.addEventListener('click', async () => {
      await unlockTopicLabel(btn.dataset.unlockTopicLabel);
    });
  }
  for (const btn of topicLabelDetailPanelEl.querySelectorAll('[data-regenerate-topic-label]')) {
    btn.addEventListener('click', async () => {
      await handleRegenerateTopicLabels(btn.dataset.regenerateTopicLabel);
    });
  }
}

function renderTopicLabels() {
  if (!topicLabelsPanelEl) return;
  const data = state.topicLabels || {};
  const topics = data.topics || [];
  renderTopicLabelSummary(data.summary || {});

  const filter = topicLabelFilterEl?.value || 'all';
  const query = String(state.topicLabelSearchText || '').trim().toLowerCase();
  const visibleTopics = topics
    .filter((topic) => topic.topicId !== -1)
    .filter((topic) => topicLabelVisible(topic, filter))
    .filter((topic) => topicLabelMatchesSearch(topic, query));

  if (!visibleTopics.some((topic) => String(topic.topicId) === String(state.selectedTopicLabelId))) {
    state.selectedTopicLabelId = visibleTopics[0]?.topicId ?? null;
  }
  const selectedTopic = visibleTopics.find((topic) => String(topic.topicId) === String(state.selectedTopicLabelId));
  renderTopicLabelList(visibleTopics);
  renderTopicLabelDetail(selectedTopic);
}

async function selectTopicLabel(topicId, candidateId) {
  try {
    const res = await fetch(`/api/admin/topics/${encodeURIComponent(topicId)}/labels/select`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ candidateId: Number(candidateId) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Label could not be selected.');
      return;
    }
    setStatus('Topic label selected.');
    await loadTopicLabels();
  } catch {
    alert('Connection error');
  }
}

async function saveTopicLabel(topicId, label) {
  const trimmed = String(label || '').trim();
  if (!trimmed) {
    alert('Label is required.');
    return;
  }
  try {
    const res = await fetch(`/api/admin/topics/${encodeURIComponent(topicId)}/label`, {
      method: 'PATCH',
      headers: jsonHeaders(),
      body: JSON.stringify({ label: trimmed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Label could not be saved.');
      return;
    }
    setStatus('Topic label saved.');
    await loadTopicLabels();
  } catch {
    alert('Connection error');
  }
}

async function unlockTopicLabel(topicId) {
  try {
    const res = await fetch(`/api/admin/topics/${encodeURIComponent(topicId)}/label/override`, {
      method: 'DELETE',
      headers: csrfHeaders(),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || 'Override could not be unlocked.');
      return;
    }
    setStatus('Topic label override unlocked.');
    await loadTopicLabels();
  } catch {
    alert('Connection error');
  }
}

async function handleRegenerateTopicLabels(topicId = null) {
  const button = topicId == null ? regenerateTopicLabelsBtn : null;
  if (button) button.disabled = true;
  try {
    const res = await fetch('/api/admin/topics/labels/regenerate', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(topicId == null ? {} : { topicId: Number(topicId) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Label regeneration failed to start.');
      return;
    }
    setStatus(data.alreadyRunning ? 'Topic label regeneration is already running.' : 'Topic label regeneration started.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function handlePublishPassingTopicLabels() {
  publishPassingTopicLabelsBtn.disabled = true;
  try {
    const res = await fetch('/api/admin/topics/labels/publish-passing', {
      method: 'POST',
      headers: csrfHeaders(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Passing labels could not be published.');
      return;
    }
    setStatus(`Published ${formatNum(data.published || 0)} passing topic label${data.published === 1 ? '' : 's'}.`);
    await loadTopicLabels();
  } catch {
    alert('Connection error');
  } finally {
    publishPassingTopicLabelsBtn.disabled = false;
  }
}

async function loadJobs() {
  if (!jobsTableEl) return;
  try {
    const res = await fetch('/api/admin/jobs');
    if (!res.ok) return;
    const data = await res.json();
    renderJobs(data);
  } catch { /* ignore */ }
}

async function handlePreviewCatalogueLookups() {
  if (!catalogueLookupPreviewEl) return;
  const limit = catalogueLookupLimitEl?.value || '100';
  previewCatalogueLookupsBtn.disabled = true;
  catalogueLookupPreviewEl.innerHTML = '<p class="meta">Checking pending citations...</p>';
  try {
    const res = await fetch('/api/admin/jobs/catalogue-lookup', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ limit, dryRun: true }),
    });
    const data = await res.json();
    if (!res.ok) {
      catalogueLookupPreviewEl.innerHTML = `<p class="form-error">${escapeHtml(data.error || 'Preview failed.')}</p>`;
      return;
    }
    const previews = data.previews || [];
    const previewLabel = data.previewTotal && data.previewTotal < data.total
      ? `Showing ${formatNum(data.previewTotal)} preview${data.previewTotal === 1 ? '' : 's'}.`
      : '';
    catalogueLookupPreviewEl.innerHTML = `
      <p class="settings-status-main">${formatNum(data.total || 0)} pending citation${data.total === 1 ? '' : 's'}</p>
      ${previewLabel ? `<p class="meta">${escapeHtml(previewLabel)}</p>` : ''}
      ${previews.slice(0, 5).map((item) => `<p class="meta">${escapeHtml(item.queryAuthor || 'Unknown author')} · ${escapeHtml(item.queryTitle || item.citationText || '')}</p>`).join('')}
    `;
  } catch {
    catalogueLookupPreviewEl.innerHTML = '<p class="form-error">Connection error.</p>';
  } finally {
    previewCatalogueLookupsBtn.disabled = false;
  }
}

async function handleRunCatalogueLookups() {
  const limit = catalogueLookupLimitEl?.value || '100';
  runCatalogueLookupsBtn.disabled = true;
  runCatalogueLookupsBtn.textContent = 'Starting...';
  try {
    const res = await fetch('/api/admin/jobs/catalogue-lookup', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ limit }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Catalogue lookup job failed to start.');
      return;
    }
    setStatus(data.alreadyRunning ? 'Catalogue lookup job is already running.' : 'Catalogue lookup job started.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    runCatalogueLookupsBtn.disabled = false;
    runCatalogueLookupsBtn.textContent = 'Run Pending Lookups';
  }
}

function citationScanBody(extra = {}) {
  return {
    pageSize: citationScanPageSizeEl?.value || '50',
    maxDocuments: citationScanMaxDocumentsEl?.value || '1000',
    retryFailures: Boolean(citationScanRetryFailuresEl?.checked),
    autoContinue: Boolean(citationScanAutoContinueEl?.checked),
    reprocess: Boolean(citationScanReprocessEl?.checked),
    ...extra,
  };
}

async function handlePreviewCitationScan() {
  if (!citationScanPreviewEl) return;
  previewCitationScanBtn.disabled = true;
  citationScanPreviewEl.innerHTML = '<p class="meta">Checking pending documents...</p>';
  try {
    const res = await fetch('/api/admin/jobs/citation-scan', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(citationScanBody({ dryRun: true })),
    });
    const data = await res.json();
    if (!res.ok) {
      citationScanPreviewEl.innerHTML = `<p class="form-error">${escapeHtml(data.error || 'Preview failed.')}</p>`;
      return;
    }
    const scope = data.reprocess
      ? ' (forced reprocess of all in-scope documents)'
      : data.retryFailures ? ' (including previous failures)' : '';
    citationScanPreviewEl.innerHTML = `
      <p class="settings-status-main">${formatNum(data.total || 0)} document${data.total === 1 ? '' : 's'} pending${escapeHtml(scope)}</p>
      <p class="meta">Each will be re-streamed once; nothing is cached.</p>
    `;
  } catch {
    citationScanPreviewEl.innerHTML = '<p class="form-error">Connection error.</p>';
  } finally {
    previewCitationScanBtn.disabled = false;
  }
}

async function handleRunCitationScan() {
  runCitationScanBtn.disabled = true;
  runCitationScanBtn.textContent = 'Starting...';
  try {
    const res = await fetch('/api/admin/jobs/citation-scan', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(citationScanBody()),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Citation scan job failed to start.');
      return;
    }
    setStatus(data.alreadyRunning ? 'Citation scan is already running.' : 'Citation scan started.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    runCitationScanBtn.disabled = false;
    runCitationScanBtn.textContent = 'Run Citation Scan';
  }
}

async function handleRunBertopic() {
  if (!confirm('Run BERTopic now? This can take several minutes and may use substantial CPU and memory.')) return;
  runBertopicBtn.disabled = true;
  runBertopicBtn.textContent = 'Starting...';
  try {
    const res = await fetch('/api/admin/jobs/bertopic', {
      method: 'POST',
      headers: csrfHeaders(),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'BERTopic job failed to start.');
      return;
    }
    setStatus(data.alreadyRunning ? 'BERTopic is already running.' : 'BERTopic job started.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    runBertopicBtn.disabled = false;
    runBertopicBtn.textContent = 'Run BERTopic';
  }
}

async function loadCache() {
  try {
    const [entriesRes, statsRes] = await Promise.all([
      fetch('/api/admin/cache'),
      fetch('/api/admin/cache/stats')
    ]);
    if (!entriesRes.ok || !statsRes.ok) return;
    const entriesData = await entriesRes.json();
    const statsData = await statsRes.json();
    state.cacheEntries = entriesData.entries || [];
    renderCacheStats(statsData.stats);
    renderCache(state.cacheEntries);
  } catch { /* ignore */ }
}

function renderCacheStats(stats) {
  const el = document.getElementById('cacheStats');
  if (!stats) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `
    Total entries: <strong>${formatNum(stats.total)}</strong> &middot;
    With PDF: <strong>${formatNum(stats.with_pdf)}</strong> &middot;
    Failed: <strong>${formatNum(stats.failed)}</strong> &middot;
    Total size: <strong>${formatBytes(stats.total_bytes)}</strong>
  `;
}

function renderCache(entries) {
  const el = document.getElementById('cacheTable');
  const filter = state.cacheFilterText.toLowerCase();
  const filtered = (entries || []).filter((e) => {
    if (!filter) return true;
    const haystack = [
      e.doc_id,
      e.title,
      e.author,
      ...(Array.isArray(e.supervisors) ? e.supervisors : [])
    ].join(' ').toLowerCase();
    return haystack.includes(filter);
  });
  if (!filtered.length) {
    el.innerHTML = `<tr><td colspan="8">${entries?.length ? 'No cache entries match the current filter.' : 'No cache entries.'}</td></tr>`;
    return;
  }
  el.innerHTML = filtered.slice(0, 200).map((e) => `
    <tr>
      <td title="${escapeHtml(e.doc_id)}">${escapeHtml(String(e.doc_id).slice(0, 30))}</td>
      <td>
        <strong>${escapeHtml(e.title || '(Untitled)')}</strong>
        <div class="meta">${escapeHtml([e.author, ...(Array.isArray(e.supervisors) ? e.supervisors : [])].filter(Boolean).join(' · ') || '-')}</div>
      </td>
      <td>${escapeHtml(e.status || '-')}</td>
      <td>${formatBytes(e.file_bytes)}</td>
      <td>${formatNum(e.page_count)}</td>
      <td>${formatNum(e.word_count)}</td>
      <td>${e.updated_at ? new Date(e.updated_at).toLocaleDateString() : '-'}</td>
      <td class="cache-actions">
        <button class="btn ghost btn-sm" data-reanalyze-cache="${escapeHtml(e.doc_id)}">Reanalyze Metrics</button>
        <button class="btn ghost btn-sm" data-reextract-citations="${escapeHtml(e.doc_id)}">Re-extract Citations</button>
        <button class="btn ghost btn-sm" data-refresh-cache="${escapeHtml(e.doc_id)}">Redownload &amp; Analyze</button>
        <button class="btn danger btn-sm" data-delete-cache="${escapeHtml(e.doc_id)}">Del</button>
      </td>
    </tr>
  `).join('');

  for (const btn of el.querySelectorAll('[data-refresh-cache]')) {
    btn.addEventListener('click', async () => {
      const docId = btn.dataset.refreshCache;
      btn.disabled = true;
      btn.textContent = 'Analyzing...';
      try {
        const res = await fetch(`/api/admin/cache/${encodeURIComponent(docId)}/refresh`, { method: 'POST', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'PDF redownload and analysis failed');
          return;
        }
        setStatus(data.alreadyRunning ? 'A worker job is already running.' : `PDF refresh worker started for ${docId}.`);
        await loadJobs();
      } catch {
        alert('Connection error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Redownload & Analyze';
      }
    });
  }

  for (const btn of el.querySelectorAll('[data-reanalyze-cache]')) {
    btn.addEventListener('click', async () => {
      const docId = btn.dataset.reanalyzeCache;
      btn.disabled = true;
      btn.textContent = 'Reanalyzing...';
      try {
        const res = await fetch(`/api/admin/cache/${encodeURIComponent(docId)}/reanalyze`, { method: 'POST', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Cached PDF reanalysis failed');
          return;
        }
        setStatus(data.alreadyRunning ? 'A worker job is already running.' : `Cached PDF metrics reanalysis worker started for ${docId}.`);
        await loadJobs();
      } catch {
        alert('Connection error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Reanalyze Metrics';
      }
    });
  }

  for (const btn of el.querySelectorAll('[data-reextract-citations]')) {
    btn.addEventListener('click', async () => {
      const docId = btn.dataset.reextractCitations;
      btn.disabled = true;
      btn.textContent = 'Extracting...';
      try {
        const res = await fetch(`/api/admin/cache/${encodeURIComponent(docId)}/citations/reextract`, { method: 'POST', headers: csrfHeaders() });
        const data = await res.json();
        if (!res.ok) {
          alert(data.error || 'Citation re-extraction failed');
          return;
        }
        setStatus(data.alreadyRunning ? 'A worker job is already running.' : `Citation re-extraction worker started for ${docId}.`);
        await loadJobs();
      } catch {
        alert('Connection error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Re-extract Citations';
      }
    });
  }

  for (const btn of el.querySelectorAll('[data-delete-cache]')) {
    btn.addEventListener('click', async () => {
      const docId = btn.dataset.deleteCache;
      try {
        const res = await fetch(`/api/admin/cache/${encodeURIComponent(docId)}`, { method: 'DELETE', headers: csrfHeaders() });
        if (res.ok) await loadCache();
      } catch { /* ignore */ }
    });
  }
}

async function handleRefreshCache() {
  try {
    await fetch('/api/admin/cache/refresh', { method: 'POST', headers: csrfHeaders() });
    setStatus('In-memory cache cleared. Next query will re-fetch.');
  } catch { /* ignore */ }
}

async function handleReparseAll() {
  reparseAllBtn.disabled = true;
  reparseAllBtn.textContent = 'Reparsing...';
  try {
    const res = await fetch('/api/admin/reparse-all', { method: 'POST', headers: csrfHeaders() });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Reparse failed');
      return;
    }
    setStatus(data.alreadyRunning ? 'A document reparse worker is already running.' : 'Document reparse worker started.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    reparseAllBtn.disabled = false;
    reparseAllBtn.textContent = 'Reparse Documents';
  }
}

async function handleReparseCitations() {
  reparseCitationsBtn.disabled = true;
  reparseCitationsBtn.textContent = 'Extracting...';
  try {
    const res = await fetch('/api/admin/reparse-citations', { method: 'POST', headers: csrfHeaders() });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Citation extraction failed');
      return;
    }
    setStatus(data.alreadyRunning
      ? 'A cached-content citation extraction worker is already running.'
      : 'Cached-content citation extraction started; catalogue resolution will remain separate.');
    await loadJobs();
  } catch {
    alert('Connection error');
  } finally {
    reparseCitationsBtn.disabled = false;
    reparseCitationsBtn.textContent = 'Extract Pending Citations';
  }
}

async function loadRuns() {
  try {
    const res = await fetch('/api/admin/runs');
    if (!res.ok) return;
    const data = await res.json();
    renderRuns(data.runs);
  } catch { /* ignore */ }
}

function renderRuns(runs) {
  const el = document.getElementById('runsTable');
  if (!runs?.length) {
    el.innerHTML = '<tr><td colspan="4">No runs recorded.</td></tr>';
    return;
  }
  el.innerHTML = runs.slice(0, 50).map((r) => {
    let summary = '-';
    try {
      const s = JSON.parse(r.source_json);
      summary = `index=${s.index || s.requestedIndex || '?'}, max=${s.maxRecords || '?'}`;
      if (s.term) summary += `, term=${String(s.term).slice(0, 40)}`;
    } catch { /* ignore */ }
    return `
      <tr>
        <td>${r.id}</td>
        <td title="${escapeHtml(r.run_key)}">${escapeHtml(String(r.run_key).slice(0, 12))}...</td>
        <td>${new Date(r.created_at).toLocaleString()}</td>
        <td>${escapeHtml(summary)}</td>
      </tr>
    `;
  }).join('');
}

export {
  activateAdminTab,
  checkSession,
  handleSaveSettings,
  initAdmin,
  loadJobs,
  loadTopicLabels,
  showPasswordResetGate,
};
