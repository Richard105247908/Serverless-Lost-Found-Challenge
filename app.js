// =============================================================================
// 1. CONFIGURATION — Replace these values after deploying your AWS stack
// =============================================================================
const CONFIG = {
  DEMO_MODE: true, // Set to false once API Gateway + Cognito are deployed
  API_BASE_URL: "https://YOUR_API_ID.execute-api.eu-west-2.amazonaws.com",
  COGNITO_DOMAIN: "https://YOUR_DOMAIN.auth.eu-west-2.amazoncognito.com",
  COGNITO_CLIENT_ID: "YOUR_PUBLIC_APP_CLIENT_ID",
  REDIRECT_URI: window.location.origin + window.location.pathname,
  MAX_FILE_BYTES: 5 * 1024 * 1024, // 5 MB
};

// =============================================================================
// 2. STATE & DEMO SEED DATA
// =============================================================================
const state = {
  filterType: "ALL",
  searchQuery: "",
  items: [],
  currentUserSub: null,
};

const DEMO_ITEMS = [
  {
    itemId: "itm_demo_01",
    reportType: "FOUND",
    status: "OPEN",
    title: "Black wireless earbuds case",
    location: "King's Cross Station, Concourse",
    description: "Found near the ticket machines. Small scratch on the lid.",
    userId: "demo-user",
    imageUrl: "https://images.unsplash.com/photo-1606220588913-b3aacb4d2f46?auto=format&fit=crop&w=600&q=70",
    aiLabels: ["Electronics", "Headphones", "Black"],
    createdAt: new Date(Date.now() - 3600 * 1000 * 3).toISOString(),
  },
  {
    itemId: "itm_demo_02",
    reportType: "LOST",
    status: "OPEN",
    title: "Brown leather bifold wallet",
    location: "Victoria Line northbound",
    description: "Contains railcard and library card. No cash needed, just cards.",
    userId: "other-user",
    imageUrl: "https://images.unsplash.com/photo-1627123424574-724758594e93?auto=format&fit=crop&w=600&q=70",
    aiLabels: ["Wallet", "Leather", "Accessory"],
    createdAt: new Date(Date.now() - 3600 * 1000 * 14).toISOString(),
  },
];

// =============================================================================
// 3. COGNITO MANAGED LOGIN (OAuth 2.0 Authorization Code Flow + PKCE)
// =============================================================================
function base64UrlEncode(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function generateRandomString(length = 64) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (v) => chars[v % chars.length]).join("");
}

async function sha256Base64Url(text) {
  const encoded = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return base64UrlEncode(digest);
}

function parseJwtSub(token) {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    return payload.sub || null;
  } catch {
    return null;
  }
}

function getAccessToken() {
  return sessionStorage.getItem("access_token");
}

async function startCognitoLogin() {
  if (CONFIG.DEMO_MODE) {
    sessionStorage.setItem("access_token", "demo-token");
    state.currentUserSub = "demo-user";
    updateAuthUI();
    renderItems();
    showToast("Signed in as Demo User");
    return;
  }

  const verifier = generateRandomString(64);
  const authState = generateRandomString(24);
  const challenge = await sha256Base64Url(verifier);

  sessionStorage.setItem("pkce_verifier", verifier);
  sessionStorage.setItem("oauth_state", authState);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CONFIG.COGNITO_CLIENT_ID,
    redirect_uri: CONFIG.REDIRECT_URI,
    scope: "openid email profile",
    state: authState,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

  window.location.href = `${CONFIG.COGNITO_DOMAIN}/oauth2/authorize?${params}`;
}

async function handleCognitoCallback() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const returnedState = params.get("state");

  if (!code) return;

  const expectedState = sessionStorage.getItem("oauth_state");
  const verifier = sessionStorage.getItem("pkce_verifier");
  sessionStorage.removeItem("oauth_state");
  sessionStorage.removeItem("pkce_verifier");

  // Clean authorization code from URL bar
  window.history.replaceState({}, document.title, CONFIG.REDIRECT_URI);

  if (!verifier || returnedState !== expectedState) {
    showToast("Sign-in verification failed. Please try again.");
    return;
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CONFIG.COGNITO_CLIENT_ID,
    code,
    redirect_uri: CONFIG.REDIRECT_URI,
    code_verifier: verifier,
  });

  const res = await fetch(`${CONFIG.COGNITO_DOMAIN}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    showToast("Could not complete Cognito sign-in.");
    return;
  }

  const tokens = await res.json();
  // API Gateway HTTP API JWT authorizer expects the Access Token
  sessionStorage.setItem("access_token", tokens.access_token);
  state.currentUserSub = parseJwtSub(tokens.access_token);
  updateAuthUI();
  showToast("Signed in successfully");
}

function logout() {
  sessionStorage.removeItem("access_token");
  state.currentUserSub = null;
  updateAuthUI();
  renderItems();

  if (!CONFIG.DEMO_MODE) {
    const params = new URLSearchParams({
      client_id: CONFIG.COGNITO_CLIENT_ID,
      logout_uri: CONFIG.REDIRECT_URI,
    });
    window.location.href = `${CONFIG.COGNITO_DOMAIN}/logout?${params}`;
  } else {
    showToast("Signed out");
  }
}

// =============================================================================
// 4. API CLIENT (Connects to Lambda 1: ItemsApiFunction & Direct S3 PUT)
// =============================================================================
async function apiFetch(path, options = {}) {
  const token = getAccessToken();
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${CONFIG.API_BASE_URL}${path}`, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `HTTP ${res.status}`);
  }
  return res.json();
}

async function loadItems() {
  if (CONFIG.DEMO_MODE) {
    if (!state.items.length) state.items = [...DEMO_ITEMS];
    renderItems();
    return;
  }

  try {
    const query = state.filterType === "ALL" ? "" : `?type=${state.filterType}`;
    const data = await apiFetch(`/items${query}`);
    state.items = Array.isArray(data) ? data : data.items || [];
    renderItems();
  } catch (err) {
    console.error(err);
    showToast("Failed to load items from API.");
  }
}

async function createReportAndUpload({ reportType, title, location, description, file }) {
  if (CONFIG.DEMO_MODE) {
    const previewUrl = URL.createObjectURL(file);
    const newItem = {
      itemId: `itm_${Date.now().toString(36)}`,
      reportType,
      status: "PENDING_UPLOAD",
      title,
      location,
      description,
      userId: state.currentUserSub || "demo-user",
      imageUrl: previewUrl,
      aiLabels: [],
      createdAt: new Date().toISOString(),
    };
    state.items.unshift(newItem);
    renderItems();
    showToast("Uploaded to S3! Lambda 2 is running Rekognition...");

    // Simulate async Lambda 2 (ImageMatcherFunction) finishing 1.5s later
    setTimeout(() => {
      newItem.status = "OPEN";
      newItem.aiLabels = ["Personal Item", "Object", "Auto-Tagged"];
      renderItems();
      showToast("Rekognition finished tagging your photo.");
    }, 1500);
    return;
  }

  // Step 1: Call Lambda 1 -> creates DynamoDB row (PENDING_UPLOAD) + presigned PUT URL
  const { uploadUrl } = await apiFetch("/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      reportType,
      title,
      location,
      description,
      contentType: file.type,
    }),
  });

  // Step 2: Upload photo straight to S3 (Content-Type MUST match what Lambda 1 signed)
  const uploadRes = await fetch(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": file.type },
    body: file,
  });

  if (!uploadRes.ok) {
    throw new Error(`S3 upload failed (${uploadRes.status})`);
  }

  showToast("Photo uploaded! AI tagging and match check running in the background.");
  await loadItems();
}

async function markResolved(itemId) {
  if (CONFIG.DEMO_MODE) {
    const item = state.items.find((i) => i.itemId === itemId);
    if (item) item.status = "RESOLVED";
    renderItems();
    showToast("Marked as resolved");
    return;
  }

  try {
    await apiFetch(`/items/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "RESOLVED" }),
    });
    showToast("Item marked as resolved");
    await loadItems();
  } catch (err) {
    console.error(err);
    showToast("Only the original poster can resolve this item.");
  }
}

// =============================================================================
// 5. RENDERING & UI EVENTS
// =============================================================================
const els = {
  modeBadge: document.getElementById("modeBadge"),
  authBtn: document.getElementById("authBtn"),
  openModalBtn: document.getElementById("openModalBtn"),
  closeModalBtn: document.getElementById("closeModalBtn"),
  cancelModalBtn: document.getElementById("cancelModalBtn"),
  reportModal: document.getElementById("reportModal"),
  reportForm: document.getElementById("reportForm"),
  submitBtn: document.getElementById("submitBtn"),
  photoInput: document.getElementById("photoInput"),
  photoPreview: document.getElementById("photoPreview"),
  searchInput: document.getElementById("searchInput"),
  refreshBtn: document.getElementById("refreshBtn"),
  itemsGrid: document.getElementById("itemsGrid"),
  emptyState: document.getElementById("emptyState"),
  toast: document.getElementById("toast"),
  tabs: document.querySelectorAll(".tab"),
};

function escapeHtml(str = "") {
  return String(str).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[m]));
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => els.toast.classList.add("hidden"), 3500);
}

function updateAuthUI() {
  const signedIn = Boolean(getAccessToken());
  els.authBtn.textContent = signedIn ? "Sign Out" : "Sign In";
  els.modeBadge.textContent = CONFIG.DEMO_MODE ? "Demo Mode" : "AWS Live";
}

function renderItems() {
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = state.items.filter((item) => {
    if (state.filterType !== "ALL" && item.reportType !== state.filterType) return false;
    if (!q) return true;
    const haystack = [
      item.title,
      item.location,
      item.description,
      ...(item.aiLabels || []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });

  els.emptyState.classList.toggle("hidden", filtered.length > 0);
  els.itemsGrid.innerHTML = filtered
    .map((item) => {
      const typeClass = item.reportType === "LOST" ? "badge-lost" : "badge-found";
      const statusBadge =
        item.status === "PENDING_UPLOAD"
          ? `<span class="badge badge-pending">AI TAGGING...</span>`
          : item.status === "RESOLVED"
          ? `<span class="badge badge-resolved">RESOLVED</span>`
          : "";

      const labelsHtml = (item.aiLabels || [])
        .map((lbl) => `<span class="label-chip">${escapeHtml(lbl)}</span>`)
        .join("");

      const isOwner = state.currentUserSub && item.userId === state.currentUserSub;
      const canResolve = isOwner && item.status !== "RESOLVED";
      const dateText = new Date(item.createdAt).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

      return `
        <article class="card">
          <div class="card-img-wrap">
            <img src="${escapeHtml(item.imageUrl || "")}" alt="${escapeHtml(item.title)}" loading="lazy" />
            <div class="card-badges">
              <span class="badge ${typeClass}">${escapeHtml(item.reportType)}</span>
              ${statusBadge}
            </div>
          </div>
          <div class="card-body">
            <h3 class="card-title">${escapeHtml(item.title)}</h3>
            <p class="card-meta">${escapeHtml(item.location)} &middot; ${escapeHtml(dateText)}</p>
            ${item.description ? `<p class="card-desc">${escapeHtml(item.description)}</p>` : ""}
            <div class="labels">${labelsHtml}</div>
          </div>
          <div class="card-footer">
            <span class="card-meta">ID: ${escapeHtml(item.itemId)}</span>
            ${
              canResolve
                ? `<button class="btn btn-secondary btn-sm resolve-btn" data-id="${escapeHtml(item.itemId)}">Mark Resolved</button>`
                : ""
            }
          </div>
        </article>
      `;
    })
    .join("");
}

function toggleModal(open) {
  els.reportModal.classList.toggle("hidden", !open);
  if (!open) {
    els.reportForm.reset();
    els.photoPreview.classList.add("hidden");
    els.photoPreview.src = "";
  }
}

// Event Listeners
els.authBtn.addEventListener("click", () => {
  if (getAccessToken()) logout();
  else startCognitoLogin();
});

els.openModalBtn.addEventListener("click", () => {
  if (!getAccessToken() && !CONFIG.DEMO_MODE) {
    showToast("Please sign in first to post a report.");
    startCognitoLogin();
    return;
  }
  toggleModal(true);
});

els.closeModalBtn.addEventListener("click", () => toggleModal(false));
els.cancelModalBtn.addEventListener("click", () => toggleModal(false));

els.photoInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > CONFIG.MAX_FILE_BYTES) {
    showToast("Image must be 5 MB or smaller.");
    els.photoInput.value = "";
    return;
  }
  els.photoPreview.src = URL.createObjectURL(file);
  els.photoPreview.classList.remove("hidden");
});

els.reportForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = els.photoInput.files[0];
  if (!file) return;

  els.submitBtn.disabled = true;
  els.submitBtn.textContent = "Uploading...";

  try {
    const formData = new FormData(els.reportForm);
    await createReportAndUpload({
      reportType: formData.get("reportType"),
      title: formData.get("title").trim(),
      location: formData.get("location").trim(),
      description: formData.get("description").trim(),
      file,
    });
    toggleModal(false);
  } catch (err) {
    console.error(err);
    showToast(`Upload failed: ${err.message}`);
  } finally {
    els.submitBtn.disabled = false;
    els.submitBtn.textContent = "Submit Report";
  }
});

els.tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    els.tabs.forEach((t) => {
      t.classList.remove("active");
      t.setAttribute("aria-selected", "false");
    });
    tab.classList.add("active");
    tab.setAttribute("aria-selected", "true");
    state.filterType = tab.dataset.type;
    loadItems();
  });
});

els.searchInput.addEventListener("input", (e) => {
  state.searchQuery = e.target.value;
  renderItems();
});

els.refreshBtn.addEventListener("click", loadItems);

els.itemsGrid.addEventListener("click", (e) => {
  const btn = e.target.closest(".resolve-btn");
  if (btn) markResolved(btn.dataset.id);
});

// Boot
(async function init() {
  if (!CONFIG.DEMO_MODE) {
    await handleCognitoCallback();
    const token = getAccessToken();
    if (token) state.currentUserSub = parseJwtSub(token);
  } else {
    // Auto-sign in demo user so "Mark Resolved" is visible on your own item
    sessionStorage.setItem("access_token", "demo-token");
    state.currentUserSub = "demo-user";
  }
  updateAuthUI();
  await loadItems();
})();